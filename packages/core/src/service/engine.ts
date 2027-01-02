// The engine behind `applyService` (design §2.1, §2.3, §2.4; D72, D117, D122 §9). One command runs
// as one short tenant transaction, in this order:
// 1. the command's schema and its origin, and for a settings change a fresh sign-in, before the
//    database is asked;
// 2. `lock_timeout` 2 s and `statement_timeout` 5 s, then the venue locked `FOR SHARE` and live,
//    and for a staff or guest command, its module switched on (`module_off`, D155); a command that
//    changes who holds what locks every live venue instead, its own in its place among them, and
//    the organisation (`organizationLock`);
// 3. the table, where the command names one (somebody signed in hears that there is none only after
//    the permission), and for a guest the table code it came with: the code must still be the
//    table's and the table must still have a guest page (`code_retired`);
//    for a located guest command, the sitting its location pass names must still be the table's
//    open sitting (`location_needed`, #76);
// 4. the permission, read in the same transaction;
// 5. `not_built` for a command whose ticket hasn't built it;
// 6. the repeat check: the order row's ring of action ids, or the sent order made by the same
//    action id; a repeat gets the first answer. Then the tap's age (`stale_action`) and, for an
//    order edit, the table's rate (`rate_limited`, 60 a minute): neither goes into the ring, and a
//    rate trip writes its Log entry and its alert to Restro's admin team (#75);
// 7. the handler, inside a savepoint, so a refusal rolls its writes back, except the ones it set
//    aside for its refusal (`keepOnRefusal`: a guard trip's pause and Log entry, #78);
// 8. the version of every table the handler touched rises once, and an order edit's answer goes
//    into the ring;
// 9. for an accepted answer, the jobs it owes, which the caller queues in this same transaction
//    (`queueJobs`, #592), with the guest emails the handler owed beyond its answer (#578).
// The answer is always accepted or refused with a code (D72). Nothing here, and nothing a handler
// gets, can call a POS or a payment provider: the transaction holds row locks for milliseconds.

import type { KeyObject } from 'node:crypto'

import {
  areas,
  type DbPool,
  payments,
  sentOrders,
  sittings,
  tableOrders,
  venueTables,
} from '@restro/db'
import { withTenantWrite } from '@restro/db/write'
import { and, eq, isNull, ne, sql } from 'drizzle-orm'

import {
  ACTION_SIGN_IN,
  PERMISSION_LIST,
  type PermissionKey,
  signInReaches,
  type Where,
} from '../access'
import { type QueueExecutor, queueExecutorOf } from '../apply/queue-executor'
import { lockLiveVenue } from '../apply/venue-lock'
import { recordEvents as recordGuestEvents } from '../events'
import { type GuestEmailJob, GuestEmailJobSchema, type PaymentJob, PaymentJobSchema } from '../jobs'
import { readModules, type VenueModule } from '../modules'
import { serviceDate } from '../service-day'
import { ORDER_CHANGES_PER_MINUTE } from '../table-order'
import { standingIn } from './access'
import { proofOfCommand } from './access/passed'
import { actionsSince, findInRing, pushToRing } from './action-ring'
import {
  isFreshSignIn,
  provenanceOf,
  type ServiceContext,
  ServiceContextSchema,
  viaOf,
} from './context'
import type { CommandDefinition, CommandRegistry, ServiceTx } from './definition'
import { resolveGrants } from './grants'
import { appendLogEntry } from './log'
import { tripOrderRate } from './order-rate'
import { lockWholeOrganization } from './owners'
import { watchPayingState } from './paying-phones'
import { rerollClosedNights } from './reservation-counts'
import { fallOf, pinFallActionAt, readPinActions } from './reservations/pin-fall'
import { accepted, refused, type ServiceResult } from './results'
import { RowLocks } from './rows'
import type { SendMenu } from './send-menu'
import { extendDevicePerson } from './shared-device'
import { UNDO_AT_KEY, UNDO_ENTRY_KEY, undoExpired } from './undo'

/** How long a service write waits for a row lock before it answers `busy` (design §2.3). */
export const SERVICE_LOCK_TIMEOUT = '2s'
/** How long one statement of a service write may run. */
export const SERVICE_STATEMENT_TIMEOUT = '5s'

/** Postgres's `lock_not_available` (a `lock_timeout`) and `query_canceled` (a statement timeout). */
const BUSY_CODES = new Set(['55P03', '57014'])

/** Postgres's `deadlock_detected`. */
const DEADLOCK = '40P01'

/** A refusal thrown inside the transaction to roll it back; caught by `executeCommand`. */
class Refusal extends Error {
  constructor(readonly result: ServiceResult) {
    super(result.status === 'refused' ? result.code : 'refused')
  }
}

/** A handler's refusal thrown to roll its savepoint back. */
class HandlerRefusal extends Error {
  constructor(readonly result: ServiceResult) {
    super('handler refused')
  }
}

/** The Postgres error code anywhere in the error's cause chain (Drizzle wraps driver errors). */
export function postgresCode(error: unknown): string | null {
  let current: unknown = error
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    const code = (current as { code?: unknown }).code
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code
    current = current.cause
  }
  return null
}

/** What a caller may hand the engine beside the context: keys from its environment. */
export interface ServiceOptions {
  /**
   * The worker's public seal key (`SEAL_PUBLIC_KEY`), for the commands that issue a table code or
   * a PIN.
   */
  readonly sealPublicKey?: KeyObject | string
  /** The PIN pepper (`STAFF_PIN_PEPPER`), for the commands that issue a PIN. */
  readonly pinPepper?: string
  /** The bill-id key (`BILL_ID_KEY`), for recording a reading of a table's bill (#74). */
  readonly billIdKey?: string
  /**
   * The guest-link key (`GUEST_LINK_KEY`, #579), for a booking request: its link's token hash is
   * written with it. Without it a request is taken with no link.
   */
  readonly guestLinkKey?: string
  /** The table's menu for a Send (`loadSendMenu`), read before the transaction (#77). */
  readonly sendMenu?: SendMenu
  /**
   * Queues the jobs an accepted answer owes in the command's own transaction (the outbox pattern,
   * #592): called once the answer is accepted, before the commit, with `queue` running SQL on that
   * same transaction, so the queue entry is saved with the write or neither is. `queue` is for a
   * job queue's insert only (pg-boss's `send` with `{ db: queue }`), never a service row (rule 1).
   * A throw rolls the command back and reaches the caller. Not called for a refusal or a repeat.
   * `owed` carries the jobs the handler owed beyond its answer (`stx.oweGuestEmail`, #578).
   */
  readonly queueJobs?: (
    result: ServiceResult,
    queue: QueueExecutor,
    owed: OwedJobs,
  ) => Promise<void>
}

/**
 * The jobs a handler owed beyond its answer's details: the night's end's guest emails (#578), and
 * the payments whose next worker step a reservation's answer decided (#582, `payment-prepare`).
 */
export interface OwedJobs {
  readonly guestEmails: readonly GuestEmailJob[]
  readonly paymentSteps: readonly PaymentJob[]
}

// The transaction as a job queue's `db` is core/apply's (`queue-executor.ts`): the Table manager
// writes queue the booking file through it too.
export type { QueueExecutor }

/** What the command carries that the engine reads: its type, table and action id, when it has them. */
interface Envelope {
  readonly type: string
  /** `null` is "no Table" (`spot.save` unlinks a spot with it): the engine reads it as not naming one. */
  readonly tableId?: string | null
  readonly actionId?: string
  /** Milliseconds since the guest's tap, for a command with a `maxAgeMs`. */
  readonly ageMs?: number
  /** For a staff Undo: the Log entry of the write it undoes (#219). */
  readonly undo?: { readonly entry: number }
}

/**
 * True for a command whose permission a PIN never reaches (D122 §7: a guessed PIN never reaches
 * settings): it needs the person's own sign-in.
 */
function needsOwnSignIn(definition: CommandDefinition, command: unknown): boolean {
  const byPin = (key: PermissionKey) => signInReaches('pin', PERMISSION_LIST[key].signIn)
  const every = definition.asksOf?.(command as never)
  if (every !== undefined) return !every.every(byPin)
  const { asks } = definition
  if (asks === undefined) return false
  if (typeof asks === 'string') return !byPin(asks)
  if ('any' in asks) return !asks.any.some(byPin)
  return !signInReaches('pin', ACTION_SIGN_IN[asks.action].signIn)
}

/**
 * Runs one command against a registry. `applyService` passes the real one with each command's
 * module (`COMMAND_MODULES`); tests pass their own definitions to drive the machinery. A context that doesn't parse is the caller's bug and
 * throws; a command that doesn't parse is the phone's and is refused `invalid_command`.
 */
export async function executeCommand(
  pool: DbPool,
  registry: CommandRegistry,
  input: unknown,
  contextInput: ServiceContext,
  options: ServiceOptions = {},
  commandModules: Readonly<Record<string, VenueModule | null>> = {},
): Promise<ServiceResult> {
  const context = ServiceContextSchema.parse(contextInput)
  const rawActionId =
    typeof input === 'object' && input !== null && 'actionId' in input ? input.actionId : null
  const echoedActionId =
    typeof rawActionId === 'string' && /^[0-9a-f-]{36}$/i.test(rawActionId) ? rawActionId : null

  const type =
    typeof input === 'object' && input !== null && 'type' in input ? String(input.type) : ''
  const definition = Object.hasOwn(registry, type) ? registry[type] : undefined
  if (definition === undefined) {
    return refused(echoedActionId, 'invalid_command', { reason: 'unknown_type' })
  }
  const parsed = definition.schema.safeParse(input)
  if (!parsed.success) return refused(echoedActionId, 'invalid_command')
  const envelope = parsed.data as Envelope
  // A `null` Table names none: every Table check below sees it as left out, not as an id to find.
  const command = { ...envelope, tableId: envelope.tableId ?? undefined }
  const actionId = command.actionId ?? null

  if (!definition.origins.includes(context.origin)) {
    return refused(actionId, 'origin_not_allowed')
  }
  if (context.actor.kind === 'staff' && needsOwnSignIn(definition, parsed.data)) {
    return refused(actionId, 'own_sign_in_required')
  }

  const provenance = provenanceOf(context)
  const via = viaOf(context)
  const now = context.now ?? new Date()
  const signInTooOld = definition.freshSignIn === true && !isFreshSignIn(context.signedInAt, now)

  try {
    return await withTenantWrite(pool, context.tenantId, async (tx) => {
      await tx.execute(sql.raw(`set local lock_timeout = '${SERVICE_LOCK_TIMEOUT}'`))
      await tx.execute(sql.raw(`set local statement_timeout = '${SERVICE_STATEMENT_TIMEOUT}'`))

      const own = { venueId: context.venueId, strength: definition.venueLock ?? 'share' } as const
      const liveVenues =
        definition.organizationLock === undefined
          ? []
          : await lockWholeOrganization(tx, context.tenantId, definition.organizationLock, own)
      // After those it holds the venue already, and only reads it.
      const live = await lockLiveVenue(tx, own.venueId, own.strength)
      if (live.refused !== null) throw new Refusal(refused(actionId, live.refused))
      const venue = live.venue

      // A module the venue switched off refuses its commands (D155, K12a), read under the same
      // lock `setModules` takes the row `FOR UPDATE` with. The worker's steps finish what was
      // started before the switch, so they are never refused.
      const module = commandModules[type] ?? null
      if (module !== null && context.origin !== 'worker' && !readModules(venue.settings)[module]) {
        throw new Refusal(refused(actionId, 'module_off'))
      }

      let noSuchTable = false
      if (command.tableId !== undefined) {
        const [table] = await tx
          .select({ id: venueTables.id })
          .from(venueTables)
          .where(and(eq(venueTables.id, command.tableId), eq(venueTables.venueId, venue.id)))
        noSuchTable = table === undefined
        // Somebody signed in hears it after the permission below.
        if (noSuchTable && context.origin !== 'staff')
          throw new Refusal(refused(actionId, 'table_missing'))
      }
      if (context.tableCodeHash !== undefined) {
        const guestPage =
          command.tableId === undefined
            ? []
            : await tx
                .select({ id: venueTables.id })
                .from(venueTables)
                .innerJoin(areas, eq(areas.id, venueTables.areaId))
                .where(
                  and(
                    eq(venueTables.id, command.tableId),
                    eq(venueTables.qrCodeHash, context.tableCodeHash),
                    isNull(venueTables.archivedAt),
                    eq(venueTables.tag, 'guest'),
                    eq(venueTables.hidden, false),
                    eq(areas.hidden, false),
                    isNull(areas.archivedAt),
                  ),
                )
        if (guestPage.length === 0) throw new Refusal(refused(actionId, 'code_retired'))
      }
      if (context.sittingId !== undefined) {
        // A located command (#76): its pass names a sitting, which must still be the table's open
        // one. Checked here, under the venue's lock, so a sitting ended since the pass was read
        // stops it.
        const [open] =
          command.tableId === undefined
            ? []
            : await tx
                .select({ id: sittings.id })
                .from(sittings)
                .where(and(eq(sittings.tableId, command.tableId), isNull(sittings.endedAt)))
        if (open?.id !== context.sittingId) {
          throw new Refusal(refused(actionId, 'location_needed'))
        }
      }

      // Where the PIN falls on a shared device. Outside reservations the command says it itself
      // (`quickOnSharedDevice`). For a reservation action the venue's own list decides (D141,
      // #324): its stored choice, else D141's default, which is what the flags below say. Read
      // only for a shared device's own account, the one actor whose answer it can change, and
      // only for a reservation action — one primary-key lookup, in this same transaction.
      const reservationAction = await pinFallActionAt(tx, venue.id, type, parsed.data)
      const quick =
        reservationAction !== null && context.actor.kind === 'user'
          ? fallOf(await readPinActions(tx, venue.id), reservationAction) === 'tap'
          : definition.quickOnSharedDevice === true
      const grants = await resolveGrants(tx, context.tenantId, venue.id, context.actor, { quick })
      if (!grants.ok) throw new Refusal(refused(actionId, grants.code))
      // The permission of the command (D212), asked here, under the same locks.
      const every = definition.asksOf?.(parsed.data)
      const asks = definition.asks
      const action = typeof asks === 'object' && 'action' in asks ? asks.action : undefined
      const any =
        typeof asks === 'string'
          ? [asks]
          : asks !== undefined && 'any' in asks
            ? asks.any
            : undefined
      const keys = every ?? any
      let may: ServiceTx['may'] = () => false
      let inRole: ServiceTx['inRole'] = () => false
      let permitted: boolean
      /** Their roles have it, and only the sign-in is too old: the one thing they can put right. */
      let signInAgain = false
      if (keys === undefined && action === undefined) {
        // A command that names none is a guest's or the worker's: no person runs it.
        permitted = ['guest', 'system', 'integration'].includes(context.actor.kind)
      } else {
        const { access, whyNot } = await standingIn(tx, {
          tenantId: context.tenantId,
          actor: context.actor,
          signedInAt: context.signedInAt,
          now,
          rolesOnly: true,
          ...(reservationAction === null || keys === undefined
            ? {}
            : { movable: { venueId: venue.id, action: reservationAction, keys } }),
        })
        may = (key) => access.holds(key, { venueId: venue.id })
        inRole = (key) => access.inRole(key, { venueId: venue.id })
        const holds = (key: PermissionKey) =>
          access.holds(key, { venueId: venue.id } as Where<PermissionKey>)
        permitted =
          action !== undefined
            ? access.mayDo(action, { venueId: venue.id })
            : every === undefined
              ? (keys ?? []).some(holds)
              : every.every(holds)
        const waits = (key: PermissionKey) => {
          const why = whyNot(key, { venueId: venue.id } as Where<PermissionKey>)
          return why.length === 1 && why[0] === 'sign_in_again'
        }
        signInAgain =
          !permitted &&
          (every === undefined
            ? (keys ?? []).some(waits)
            : every.every((key) => holds(key) || waits(key)))
      }
      if (!permitted) {
        // A reservation action the venue put on one tap, from a device with nobody on it: the
        // device's own account holds only what Staff hold, and two of D141's taps (seating a
        // walk-in, changing the guest count) are the booking book's permission. So the door is
        // asked for the four digits rather than told no, and the person's own session carries the
        // rest of the run (D141 12.11, #324). With someone on the device this never fires.
        const code =
          reservationAction !== null && grants.device === true
            ? 'pin_required'
            : signInAgain
              ? 'sign_in_again'
              : 'permission_denied'
        throw new Refusal(refused(actionId, code))
      }
      if (signInTooOld) throw new Refusal(refused(actionId, 'sign_in_again'))
      if (noSuchTable) throw new Refusal(refused(actionId, 'table_missing'))

      const proves = definition.provesOf?.(parsed.data) ?? definition.proves
      if (definition.handle === null) throw new Refusal(refused(actionId, 'not_built'))

      // The person's own session on a shared device keeps going while they work (D141 12.11,
      // #324): their write pushes the device's clock forward, so a run of record work is typed
      // once and nobody is cut off mid-task. Outside the handler's savepoint, so a refusal the
      // handler gives still counts as the person being there.
      if (context.actor.kind === 'staff') {
        await extendDevicePerson(tx, {
          venueId: venue.id,
          sessionId: context.actor.sessionId,
          staffMemberId: context.actor.staffMemberId,
          at: now,
          provenance,
        })
      }

      const rows = new RowLocks(tx, context.tenantId, venue.id, provenance)
      if (definition.organizationLock !== undefined) rows.claim('organization', [context.tenantId])
      const day = serviceDate(now, venue.timezone, venue.serviceDayEndsAt)
      let clock: Promise<Date> | null = null
      const dbNow = (): Promise<Date> => {
        clock ??= tx
          .execute<{ ms: string }>(sql`select floor(extract(epoch from now()) * 1000)::text as ms`)
          .then((result) => new Date(Number(result.rows[0]?.ms)))
        return clock
      }
      const touchedNights = new Set<string>()
      const guestEmails: GuestEmailJob[] = []
      const paymentSteps: PaymentJob[] = []
      const kept: (() => Promise<void>)[] = []
      const logged: { readonly seq: number; readonly at: Date; readonly kind: string }[] = []
      const stx: ServiceTx = {
        tx,
        tenantId: context.tenantId,
        venueId: venue.id,
        provenance,
        rows,
        venue,
        liveVenues,
        serviceDate: day,
        now,
        origin: context.origin,
        via,
        actor: context.actor,
        signedInAt: context.signedInAt,
        may,
        inRole,
        proof: (key) =>
          proofOfCommand(
            proves,
            key,
            { tenantId: context.tenantId, venueId: venue.id },
            context.actor,
          ),
        sealPublicKey: options.sealPublicKey ?? null,
        pinPepper: options.pinPepper ?? null,
        billIdKey: options.billIdKey ?? null,
        guestLinkKey: options.guestLinkKey ?? null,
        consentVersion: context.consentVersion ?? null,
        sendMenu: options.sendMenu ?? null,
        dbNow,
        log: async (entry) => {
          const written = await appendLogEntry(
            tx,
            { tenantId: context.tenantId, venueId: venue.id, serviceDate: day, provenance, via },
            entry,
          )
          logged.push({ ...written, kind: entry.kind })
          return written
        },
        recordEvents: async (tableId, events) => {
          await recordGuestEvents(
            tx,
            {
              tenantId: context.tenantId,
              venueId: venue.id,
              tableId,
              serviceDate: day,
              ...provenance,
            },
            events,
          )
        },
        lastLogged: (kinds) =>
          logged.findLast((entry) => kinds.includes(entry.kind as never)) ?? null,
        touchNight: (serviceDate) => {
          touchedNights.add(serviceDate)
        },
        oweGuestEmail: (email) => {
          guestEmails.push(
            GuestEmailJobSchema.parse({ tenantId: context.tenantId, venueId: venue.id, ...email }),
          )
        },
        owePaymentStep: (paymentId) => {
          if (paymentSteps.some((job) => job.paymentId === paymentId)) return
          paymentSteps.push(
            PaymentJobSchema.parse({ tenantId: context.tenantId, venueId: venue.id, paymentId }),
          )
        },
        keepOnRefusal: (write) => {
          kept.push(write)
        },
      }

      // The repeat check. An order edit and a Send lock the table's order first: both change it.
      const ring = definition.idempotency === 'order_ring'
      if (ring || definition.idempotency === 'sent_order') {
        if (command.tableId === undefined || actionId === null) {
          throw new Error(`${type}: ${definition.idempotency} needs a tableId and an actionId`)
        }
        const order = await rows.tableOrder(command.tableId)
        if (order === null) throw new Refusal(refused(actionId, 'table_not_open'))
        const first = ring
          ? findInRing(order.recentActions, actionId)
          : await sentOrderAnswer(stx, command.tableId, actionId, payFirstHandleOf(command))
        if (first !== null) return first
      }
      if (
        definition.maxAgeMs !== undefined &&
        command.ageMs !== undefined &&
        command.ageMs > definition.maxAgeMs
      ) {
        throw new Refusal(refused(actionId, 'stale_action'))
      }
      if (ring && command.tableId !== undefined) {
        const order = rows.heldOrder(command.tableId)
        const minuteAgo = new Date((await dbNow()).getTime() - 60_000)
        if (
          order !== null &&
          actionsSince(order.recentActions, minuteAgo) >= ORDER_CHANGES_PER_MINUTE
        ) {
          // Committed: the trip's Log entry and alert stay, and the refusal is not remembered.
          await tripOrderRate(stx, command.tableId, order.sittingId)
          return refused(actionId, 'rate_limited', { perMinute: ORDER_CHANGES_PER_MINUTE })
        }
      }

      // A staff Undo with its token (#219): too old is refused before anything is read or written.
      const undo = command.undo
      if (undo !== undefined && (await undoExpired(stx, undo))) {
        throw new Refusal(refused(actionId, 'undo_expired'))
      }

      // Held before the handler's own locks: the fixed order puts the tables' orders first.
      const payingMoved =
        definition.payingState === true || definition.payingState?.(parsed.data) === true
          ? await watchPayingState(stx)
          : null

      await tx.execute(sql`savepoint service_command`)
      let result: ServiceResult
      try {
        result = await definition.handle(stx, parsed.data)
        if (result.status === 'refused') throw new HandlerRefusal(result)
        // Changed again since the write it undoes: rolled back with the handler's writes, so the
        // newer change stands.
        if (undo !== undefined && (await definition.undoStale?.(stx, parsed.data, undo.entry))) {
          throw new HandlerRefusal(refused(actionId, 'undo_stale'))
        }
        await tx.execute(sql`release savepoint service_command`)
      } catch (error) {
        if (!(error instanceof HandlerRefusal)) throw error
        await tx.execute(sql`rollback to savepoint service_command`)
        rows.discardTouches()
        touchedNights.clear()
        result = error.result
        for (const write of kept) await write()
      }

      // The token of a write Tonight offers an Undo for: the Log entry it wrote and its time.
      const written =
        result.status === 'accepted' && definition.undoable !== undefined && via === 'tonight'
          ? stx.lastLogged(definition.undoable.kinds)
          : null
      if (result.status === 'accepted' && written !== null) {
        result = {
          ...result,
          details: {
            ...result.details,
            [UNDO_ENTRY_KEY]: written.seq,
            [UNDO_AT_KEY]: written.at.toISOString(),
          },
        }
      }

      if (result.status === 'accepted') await payingMoved?.()
      // D144: a reservation write on a night already closed re-rolls that night's door counts.
      if (result.status === 'accepted') await rerollClosedNights(stx, touchedNights)
      const versions = await rows.bumpTouched()
      if (ring && command.tableId !== undefined && actionId !== null) {
        const order = rows.heldOrder(command.tableId)
        if (order !== null) {
          const version = versions.get(command.tableId) ?? order.version
          await tx
            .update(tableOrders)
            .set({
              recentActions: pushToRing(order.recentActions, {
                actionId,
                result,
                version,
                at: (await dbNow()).toISOString(),
              }),
              ...provenance,
              updatedAt: sql`now()`,
            })
            .where(eq(tableOrders.id, order.id))
        }
      }
      // The jobs the answer owes ride in this transaction (#592): committed with it or not at all.
      if (result.status === 'accepted' && options.queueJobs !== undefined) {
        await options.queueJobs(result, queueExecutorOf(tx), { guestEmails, paymentSteps })
      }
      return result
    })
  } catch (error) {
    if (error instanceof Refusal) return error.result
    const code = postgresCode(error)
    if (code !== null && BUSY_CODES.has(code)) return refused(actionId, 'busy')
    // It waited for something that waited for it: one gives way and is asked again.
    if (code === DEADLOCK && definition.organizationLock !== undefined) {
      return refused(actionId, 'busy')
    }
    throw error
  }
}

/** The answer a Send with this action id got: the sent order it made, or null. */
async function sentOrderAnswer(
  stx: ServiceTx,
  tableId: string,
  actionId: string,
  handleHash: string | null,
): Promise<ServiceResult | null> {
  // An action id another table's Send used gets nothing of it: no ids, no handle (as `pay.start`).
  const elsewhere = [
    ...(await stx.tx
      .select({ id: payments.id })
      .from(payments)
      .where(and(eq(payments.actionId, actionId), ne(payments.tableId, tableId)))),
    ...(await stx.tx
      .select({ id: sentOrders.id })
      .from(sentOrders)
      .where(and(eq(sentOrders.actionId, actionId), ne(sentOrders.tableId, tableId)))),
  ]
  if (elsewhere.length > 0) return refused(actionId, 'invalid_command')
  const [sent] = await stx.tx
    .select({ id: sentOrders.id, reference: sentOrders.reference })
    .from(sentOrders)
    .where(and(eq(sentOrders.actionId, actionId), eq(sentOrders.tableId, tableId)))
  // A Send with pay-first lines made a payment under the same action id (#113), with or without
  // an on-the-bill sent order. The phone that repeats never got the first answer (or lost it), so
  // the handle it holds now is the new one: the hash is replaced, as `pay.start` does.
  const [payment] = await stx.tx
    .select({ id: payments.id, state: payments.state, sentOrderId: payments.sentOrderId })
    .from(payments)
    .where(
      and(
        eq(payments.actionId, actionId),
        eq(payments.kind, 'pay_first'),
        eq(payments.tableId, tableId),
      ),
    )
  if (sent === undefined && payment === undefined) return null
  if (payment !== undefined && handleHash !== null) {
    stx.rows.claim('payment', [payment.id])
    await stx.tx
      .update(payments)
      .set({ handleHash, ...stx.provenance, updatedAt: sql`now()` })
      .where(eq(payments.id, payment.id))
  }
  let reference = sent?.reference ?? null
  if (reference === null && payment?.sentOrderId != null) {
    const [own] = await stx.tx
      .select({ reference: sentOrders.reference })
      .from(sentOrders)
      .where(eq(sentOrders.id, payment.sentOrderId))
    reference = own?.reference ?? null
  }
  return accepted(actionId, {
    ...(reference === null ? {} : { ref: reference }),
    details: {
      ...(sent === undefined ? {} : { sentOrderId: sent.id }),
      ...(payment === undefined ? {} : { paymentId: payment.id, state: payment.state }),
    },
  })
}

/** The handle hash of a Send's pay-first part, or null (#113). */
function payFirstHandleOf(command: object): string | null {
  const part = (command as { readonly payFirst?: unknown }).payFirst
  if (typeof part !== 'object' || part === null || !('handleHash' in part)) return null
  return typeof part.handleHash === 'string' ? part.handleHash : null
}
