'use server'

// Tonight's table actions (#73; the screen is #85): thin wrappers. Each checks the input with Zod,
// finds who is asking (`requireTenant`: the tenant is the person's organisation, never the
// request's), that the venue is theirs, and on a shared device the person whose PIN came with the
// action — or, with no PIN, the person whose own short session is still on the device (D141 12.11,
// #324); then it calls tables.ts, whose service write path checks the permission. The mark of a
// payment table is a settings change: it takes no PIN, only the person's own sign-in.
import { idSchema, readModules } from '@restro/core'
import {
  endpointHashOf,
  PushSubscribeSchema,
  paymentWorkerJob,
  REFUND_ANSWERS,
  ReceiptNumberSchema,
  readNightEndPreview,
  readTablesTonight,
  type ServiceActor,
} from '@restro/core/service'
import { z } from 'zod'
import { revalidateVenueScreens } from '@/server/revalidate-venue'

import { type Allowed, action, type Refusal, type RefusalDetail } from '../action'
import { getPool } from '../db'
import { queuePaymentStep } from '../guest-api'
import { enqueueJob, enqueueJobIn } from '../jobs'
import { logError, logWarn } from '../log'
import { personRecord } from '../restro-record'
import { requireTenant } from '../session'
import { signedInActor } from '../staff/acting'
import { identifyAtSharedDevice, personAtSharedDevice } from '../staff/service'
import { opensScreenAt, venuePersonOf } from '../venue-viewer'
import { getVenue } from '../venues'
import { loadTableSheet, type TableSheetBill, type TableSheetGroup } from './load'
import { clockIn } from './night-view'
import {
  endNight,
  markItemSoldOut,
  markPaymentTable,
  runTableCommand,
  type TableCommand,
  type TonightResult,
  type TonightScope,
} from './tables'

const venueId = idSchema('vn')
const tableId = idSchema('tb')
/** A staff member's 4-digit PIN, entered on a shared device. */
const pin = z
  .string()
  .regex(/^\d{4}$/)
  .optional()

/** The token a write answered with, sent back by its Undo (#219). */
const undo = z.strictObject({ entry: z.int().positive() }).optional()

/** Said by whoever answered yes to opening outside opening hours (#1338). */
const confirmedOutsideHours = z.literal(true).optional()

const OnTable = z.strictObject({ venueId, tableId, pin })
const OnTableUndo = OnTable.extend({ undo })
const OpenTable = OnTableUndo.extend({ confirmedOutsideHours })
const NewGuests = OnTable.extend({
  sittingId: idSchema('st').optional(),
  confirmedOutsideHours,
})
const OnVenue = z.strictObject({ venueId, pin })
const OpenAll = OnVenue.extend({ confirmedOutsideHours })
const MarkPayment = z.strictObject({ venueId, tableId, isPaymentTable: z.boolean() })

const PushDevice = PushSubscribeSchema.omit({ type: true }).extend({ venueId })
const PushEnd = PushDevice.pick({ venueId: true, endpoint: true })

const INVALID: TonightResult = { ok: false, error: 'invalid' }
const NOT_FOUND: TonightResult = { ok: false, error: 'venue_missing' }

/**
 * Runs one action for a venue of the signed-in person's organisation, as the account or as the
 * person a PIN names, then refreshes the venue's pages. `asAccount` keeps the account acting even
 * while a shared device remembers a person: the device's own work (its push address) and what only
 * Restro's team does are never that person's.
 */
async function perform(
  input: { readonly venueId: string; readonly pin?: string | undefined },
  act: (scope: TonightScope) => Promise<TonightResult>,
  options: { readonly asAccount?: boolean } = {},
): Promise<TonightResult> {
  try {
    const { organization, user, sessionId, signedInAt } = await requireTenant()
    // Another tenant's venue and a made-up id both come back as null (row-level security).
    const venue = await getVenue(organization.id, input.venueId)
    if (!venue) return NOT_FOUND
    let actor: ServiceActor = await signedInActor({
      tenantId: organization.id,
      userId: user.id,
      sessionId,
    })
    let named: string | null = null
    /** True when the person acting is the one the device remembers, not a PIN typed just now. */
    let fromSession = false
    if (input.pin !== undefined) {
      const identity = await identifyAtSharedDevice({
        tenantId: organization.id,
        venueId: venue.id,
        userId: user.id,
        sessionId,
        pin: input.pin,
      })
      if (!identity.ok) {
        return identity.code === 'device_waiting'
          ? { ok: false, error: identity.code, retryAfterSeconds: identity.retryAfterSeconds }
          : { ok: false, error: identity.code }
      }
      actor = { kind: 'staff', staffMemberId: identity.staffMemberId, sessionId }
      named = identity.name
    } else if (options.asAccount !== true) {
      // No PIN with this action: on a shared device the person who typed one a moment ago is
      // still on it, and their own short session acts (D141 12.11). Elsewhere there is no such
      // person and the account acts, exactly as before.
      const person = await personAtSharedDevice({
        tenantId: organization.id,
        venueId: venue.id,
        sessionId,
      })
      if (person !== null) {
        actor = { kind: 'staff', staffMemberId: person.staffMemberId, sessionId }
        named = person.name
        fromSession = true
      }
    }
    const { actor: account } = await personRecord({
      tenantId: organization.id,
      userId: user.id,
      sessionId,
    })
    const result = await act({
      pool: getPool(),
      tenantId: organization.id,
      venueId: venue.id,
      actor,
      // A menu change's actor can only be the account, whoever tapped (#437).
      account,
      signedInAt,
    })
    if (result.ok) revalidateVenueScreens(venue.id)
    // The person the device remembers may not do this one: the sheet asks for a PIN, so whoever
    // may (a manager's PIN lifts a pause) can type theirs, instead of the tablet saying no to
    // somebody who never asked. A PIN typed for this very action keeps its own refusal.
    if (!result.ok && fromSession && result.error === 'permission_denied') {
      return { ok: false, error: 'pin_required' }
    }
    // The toast names whom the PIN named (plan §5: "· {who}").
    return result.ok && named !== null
      ? { ...result, details: { ...result.details, who: named } }
      : result
  } catch (error) {
    // redirect() and notFound() are control flow, not failures.
    if (error instanceof Error && 'digest' in error) throw error
    logError('tonight_table_action_failed', error)
    return { ok: false, error: 'failed' }
  }
}

function command(scope: TonightScope, value: TableCommand): Promise<TonightResult> {
  return runTableCommand(scope, value)
}

/**
 * Opens a table for phones; on an open table, says who opened it. Outside opening hours it answers
 * `outside_hours` and opens nothing until the person confirms (#1338).
 */
export async function openTableAction(input: unknown): Promise<TonightResult> {
  const parsed = OpenTable.safeParse(input)
  if (!parsed.success) return INVALID
  const { tableId: table, undo: token, confirmedOutsideHours } = parsed.data
  return perform(parsed.data, (scope) =>
    command(scope, {
      type: 'table.open',
      tableId: table,
      ...(token === undefined ? {} : { undo: token }),
      ...(confirmedOutsideHours === undefined ? {} : { confirmedOutsideHours }),
    }),
  )
}

/** Closes a table for phones: its sitting ends, its unsent order goes. */
export async function closeTableAction(input: unknown): Promise<TonightResult> {
  const parsed = OnTableUndo.safeParse(input)
  if (!parsed.success) return INVALID
  const { tableId: table, undo: token } = parsed.data
  return perform(parsed.data, (scope) =>
    command(scope, {
      type: 'table.close',
      tableId: table,
      ...(token === undefined ? {} : { undo: token }),
    }),
  )
}

/** Ends the sitting shown (`sittingId`) and starts the next group's. */
export async function newGuestsAction(input: unknown): Promise<TonightResult> {
  const parsed = NewGuests.safeParse(input)
  if (!parsed.success) return INVALID
  const { tableId: table, sittingId, confirmedOutsideHours } = parsed.data
  return perform(parsed.data, (scope) =>
    command(scope, {
      type: 'table.new_guests',
      tableId: table,
      ...(sittingId === undefined ? {} : { sittingId }),
      ...(confirmedOutsideHours === undefined ? {} : { confirmedOutsideHours }),
    }),
  )
}

/** Opens every table phones may use; outside opening hours, once the person confirms. */
export async function openAllTablesAction(input: unknown): Promise<TonightResult> {
  const parsed = OpenAll.safeParse(input)
  if (!parsed.success) return INVALID
  const { confirmedOutsideHours } = parsed.data
  return perform(parsed.data, (scope) =>
    command(scope, {
      type: 'tables.open_all',
      ...(confirmedOutsideHours === undefined ? {} : { confirmedOutsideHours }),
    }),
  )
}

/** Closes every table open for phones. */
export async function closeAllTablesAction(input: unknown): Promise<TonightResult> {
  const parsed = OnVenue.safeParse(input)
  if (!parsed.success) return INVALID
  return perform(parsed.data, (scope) => command(scope, { type: 'tables.close_all' }))
}

/** The early end's preview as the dialog draws it (#332): counts, and times in the venue's zone. */
export interface NightEndPreviewView {
  readonly ended: boolean
  readonly finished: number
  readonly noShow: number
  readonly notSeated: number
  /** Online requests nobody answered, which the night's end declines (#578). */
  readonly declined: number
  readonly codesClose: number
  readonly codesKept: number
  readonly openBills: number
  /** Before the club's closing hour: its hour and the hour now, `HH:mm`; null otherwise. */
  readonly early: { readonly closes: string; readonly now: string } | null
}

const OnVenueRead = z.strictObject({ venueId })

/**
 * What ending the night now would change (#332; RS-48): the dialog's preview, read before she
 * confirms. Read as the account itself: on a shared device the action is present and its write
 * asks for the PIN (D141), so the device's own account reads the preview, whoever typed a PIN last.
 * Nothing is written.
 */
export async function nightEndPreviewAction(
  input: unknown,
): Promise<
  | { readonly ok: true; readonly preview: NightEndPreviewView }
  | { readonly ok: false; readonly error: string }
> {
  const parsed = OnVenueRead.safeParse(input)
  if (!parsed.success) return { ok: false, error: 'invalid' }
  try {
    const tenant = await requireTenant()
    const { organization } = tenant
    const person = venuePersonOf(tenant)
    const venue = await getVenue(organization.id, parsed.data.venueId)
    // An off Ordering (D155, #461) is refused like a missing venue: its screens are gone.
    if (!venue || !readModules(venue.settings).ordering)
      return { ok: false, error: 'venue_missing' }
    const now = new Date()
    const read = await readNightEndPreview(getPool(), {
      tenantId: organization.id,
      venueId: venue.id,
      actor: await signedInActor(person),
      facts: person.facts,
      now,
    })
    if (!read.ok) return { ok: false, error: read.code }
    const { preview } = read
    const clock = clockIn(venue.timezone)
    return {
      ok: true,
      preview: {
        ended: preview.ended,
        finished: preview.finished,
        noShow: preview.noShow,
        notSeated: preview.notSeated,
        declined: preview.declined,
        codesClose: preview.codesClose,
        codesKept: preview.codesKept,
        openBills: preview.openBills,
        early:
          preview.early && preview.closesAt !== null
            ? { closes: clock(preview.closesAt) ?? '', now: clock(now) ?? '' }
            : null,
      },
    }
  } catch (error) {
    if (error instanceof Error && 'digest' in error) throw error
    logError('tonight_night_end_preview_failed', error)
    return { ok: false, error: 'failed' }
  }
}

/**
 * Ends the night now (#332; D138): every table code closes but one a card keeps until its payment
 * ends, and the night's parties are swept. Early when the club's closing hour has not come yet.
 */
export async function endNightAction(input: unknown): Promise<TonightResult> {
  const parsed = OnVenue.safeParse(input)
  if (!parsed.success) return INVALID
  return perform(parsed.data, (scope) =>
    endNight(scope, { enqueueIn: (queue, name, data) => enqueueJobIn(queue, name, data) }),
  )
}

/** Marks a table as a payment table, or takes the mark away (the person's own sign-in). */
export async function markPaymentTableAction(input: unknown): Promise<TonightResult> {
  const parsed = MarkPayment.safeParse(input)
  if (!parsed.success) return INVALID
  const { venueId: venue, ...mark } = parsed.data
  return perform({ venueId: venue }, (scope) =>
    markPaymentTable(scope, { enqueue: (name, data) => enqueueJob(name, data) }, mark),
  )
}

const OnCall = z.strictObject({ venueId, waiterCallId: idSchema('wc'), pin })
const OnPause = z.strictObject({ venueId, pauseId: idSchema('pa'), pin })
const OnBar = z.strictObject({ venueId, barId: idSchema('br').nullable(), pin, undo })
const OnSentOrder = z.strictObject({
  venueId,
  sentOrderId: idSchema('so'),
  answer: z.enum(['found', 'not_found']),
  pin,
})
const OnItemSoldOut = z.strictObject({ venueId, itemId: idSchema('nd'), soldOut: z.boolean(), pin })
const UndoOpenAll = z.strictObject({ venueId, pin, undo: undo.unwrap() })
const OnTableRead = z.strictObject({ venueId, tableId })

/** Marks a waiter call handled: no PIN, the device's account is named in the Log (D122 §7). */
export async function handleWaiterCallAction(input: unknown): Promise<TonightResult> {
  const parsed = OnCall.safeParse(input)
  if (!parsed.success) return INVALID
  return perform(parsed.data, (scope) =>
    command(scope, { type: 'waiter_call.done', waiterCallId: parsed.data.waiterCallId }),
  )
}

const UndoCall = z.strictObject({ venueId, waiterCallId: idSchema('wc'), undo: undo.unwrap() })

/** The Undo of "Handled" (RR-58): no PIN, as "Handled" itself. */
export async function undoWaiterCallAction(input: unknown): Promise<TonightResult> {
  const parsed = UndoCall.safeParse(input)
  if (!parsed.success) return INVALID
  const { waiterCallId, undo: token } = parsed.data
  return perform(parsed.data, (scope) =>
    command(scope, { type: 'waiter_call.undone', waiterCallId, undo: token }),
  )
}

const OnReceipt = z.strictObject({ venueId, paymentId: idSchema('py'), undo })

/**
 * Marks a payment's paper receipt Brought (#200): no PIN, even on a shared device; the Log names
 * the device's account (D122 §7). A repeat changes nothing (`changed: false`).
 */
export async function receiptBroughtAction(input: unknown): Promise<TonightResult> {
  const parsed = OnReceipt.safeParse(input)
  if (!parsed.success) return INVALID
  return perform(parsed.data, (scope) =>
    command(scope, { type: 'receipt.brought', paymentId: parsed.data.paymentId }),
  )
}

const OnPrepaymentReceipt = z.strictObject({
  venueId,
  paymentId: idSchema('py'),
  receiptNumber: ReceiptNumberSchema,
})

/**
 * The number of a prepayment's receipt issued at the till (#585, D175): the to-do in Needs you
 * closes and the number goes on the prepayment. Whoever may answer Needs you types it; as with
 * "Brought", no PIN even on a shared device, and the Log names the device's account. The same
 * number again changes nothing; another one after it is refused (`receipt_entered`).
 */
export async function prepaymentReceiptNumberAction(input: unknown): Promise<TonightResult> {
  const parsed = OnPrepaymentReceipt.safeParse(input)
  if (!parsed.success) return INVALID
  const { paymentId, receiptNumber } = parsed.data
  return perform(parsed.data, (scope) =>
    command(scope, { type: 'prepayment.receipt_number', paymentId, receiptNumber }),
  )
}

const OnShare = z.strictObject({ venueId, tableId, paymentId: idSchema('py'), pin })

/**
 * "Cancel sharing" (#545; D160 §3, decision log 2.16): lets every hold of the table's share go, so
 * the guests can pay another way, cash included. The same class of write as closing a table: the
 * right to open and close tables decides, on a shared tablet as on a phone, with no PIN of its own
 * (nothing is charged and nothing is lost but the holds the guests chose to give). The holds are
 * released by the worker, which is queued at once, as for a payment's answer. A repeat, or a share
 * that was covered meanwhile, is the engine's: its refusal comes back and the sheet shows what the
 * share became.
 */
export async function cancelShareAction(input: unknown): Promise<TonightResult> {
  const parsed = OnShare.safeParse(input)
  if (!parsed.success) return INVALID
  const { tableId: table, paymentId } = parsed.data
  return perform(parsed.data, async (scope) => {
    const result = await command(scope, { type: 'share.cancel', tableId: table, paymentId })
    if (!result.ok) return result
    const state = result.details.state
    if (typeof state === 'string') {
      const step = paymentWorkerJob({ state, reason: null })
      if (step !== null) {
        try {
          await queuePaymentStep(
            { tenantId: scope.tenantId, venueId: scope.venueId, paymentId },
            step,
          )
        } catch (error) {
          // The cancel is saved; the recovery tick picks the share up within a minute.
          logError('payment_worker_not_queued', error)
        }
      }
    }
    return result
  })
}

/** Undo of "Brought": the receipt is to be brought again. */
export async function receiptUnbroughtAction(input: unknown): Promise<TonightResult> {
  const parsed = OnReceipt.safeParse(input)
  if (!parsed.success) return INVALID
  const { paymentId, undo: token } = parsed.data
  return perform(parsed.data, (scope) =>
    command(scope, {
      type: 'receipt.unbrought',
      paymentId,
      ...(token === undefined ? {} : { undo: token }),
    }),
  )
}

/** Pauses ordering at every bar (`barId` null) or one. Only makes the menu more cautious. */
export async function pauseOrderingAction(input: unknown): Promise<TonightResult> {
  const parsed = OnBar.safeParse(input)
  if (!parsed.success) return INVALID
  const { barId, undo: token } = parsed.data
  return perform(parsed.data, (scope) =>
    command(scope, {
      type: 'ordering.pause',
      barId,
      ...(token === undefined ? {} : { undo: token }),
    }),
  )
}

/** Lifts a pause staff started: a manager's PIN on a shared device. */
export async function liftOrderingAction(input: unknown): Promise<TonightResult> {
  const parsed = OnPause.safeParse(input)
  if (!parsed.success) return INVALID
  const { pauseId } = parsed.data
  return perform(parsed.data, (scope) => command(scope, { type: 'ordering.lift', pauseId }))
}

const RestroPause = z.strictObject({ venueId, pauseId: idSchema('pa') })

/**
 * Lifts a pause Restro started: Restro's admin team only (D120, D122 §6). Anyone else stays the
 * account they are, and core refuses them `restro_pause`.
 */
export async function liftRestroPauseAction(input: unknown): Promise<TonightResult> {
  const parsed = RestroPause.safeParse(input)
  if (!parsed.success) return INVALID
  const { pauseId } = parsed.data
  return perform(parsed.data, (scope) => command(scope, { type: 'ordering.lift', pauseId }), {
    asAccount: true,
  })
}

const RestroRefunds = z.strictObject({ venueId })

/**
 * Switches refunds from Restro back on at a venue after a stray refund stopped them: Restro's admin
 * team only, once it has checked (#503, Martin 11-28). Like a Restro pause, anyone else stays the
 * account they are, an owner included, and core refuses them `restro_only`; a PIN is no way in.
 */
export async function switchRefundsOnAction(input: unknown): Promise<TonightResult> {
  const parsed = RestroRefunds.safeParse(input)
  if (!parsed.success) return INVALID
  return perform(
    parsed.data,
    (scope) => command(scope, { type: 'payment_account.refund_route_on' }),
    { asAccount: true },
  )
}

const UndoPause = z.strictObject({ venueId, pauseId: idSchema('pa'), undo: undo.unwrap() })

/** The Undo of the person's own pause (RR-58): no PIN and no manager, inside its 30 seconds. */
export async function undoPauseAction(input: unknown): Promise<TonightResult> {
  const parsed = UndoPause.safeParse(input)
  if (!parsed.success) return INVALID
  const { pauseId, undo: token } = parsed.data
  return perform(parsed.data, (scope) =>
    command(scope, { type: 'ordering.undo_pause', pauseId, undo: token }),
  )
}

/** Resumes a table whose guard paused it. */
export async function resumeTableAction(input: unknown): Promise<TonightResult> {
  const parsed = OnTable.safeParse(input)
  if (!parsed.success) return INVALID
  return perform(parsed.data, (scope) =>
    command(scope, { type: 'table.resume', tableId: parsed.data.tableId }),
  )
}

/**
 * Staff's answer to a sent order the POS never confirmed, after looking at the bill: "Found on the
 * bill" or "Not on the bill". One command settles the order, lifts the table's pause and closes the
 * alert; on a shared device it names the person by their own PIN.
 */
export async function answerSentOrderAction(input: unknown): Promise<TonightResult> {
  const parsed = OnSentOrder.safeParse(input)
  if (!parsed.success) return INVALID
  return perform(parsed.data, (scope) =>
    command(scope, {
      type: 'sent_order.answer',
      sentOrderId: parsed.data.sentOrderId,
      answer: parsed.data.answer,
    }),
  )
}

/**
 * Marks one item sold out for the night, or puts it back on sale, from the sheet of a sent order
 * (D147, #437). Whoever may review orders may mark: on a shared device the tablet’s own account
 * does it without a PIN, as it answers an Unconfirmed order. The menu change is queued for the
 * guest pages at once; the Log keeps who tapped.
 */
export async function markSoldOutAction(input: unknown): Promise<TonightResult> {
  const parsed = OnItemSoldOut.safeParse(input)
  if (!parsed.success) return INVALID
  const { itemId, soldOut } = parsed.data
  return perform(parsed.data, (scope) =>
    markItemSoldOut(
      scope,
      { enqueue: (name, data) => enqueueJob(name, data) },
      { itemId, soldOut },
    ),
  )
}

/**
 * Undoes "Open all" with its token (#219): one command ends the sittings Open all began, all or
 * none. If a guest has used one of them it ends none and answers `undo_stale`; a table closed or
 * opened again by someone else is left alone.
 */
export async function undoOpenAllAction(input: unknown): Promise<TonightResult> {
  const parsed = UndoOpenAll.safeParse(input)
  if (!parsed.success) return INVALID
  const { undo: token } = parsed.data
  return perform(parsed.data, (scope) =>
    command(scope, { type: 'tables.undo_open_all', undo: token }),
  )
}

/**
 * The bill of a table as last read, and its linked group where it is in one (#540), for its sheet
 * (read-only). `group` is left out, not null, for a table in no group. It answers whoever the
 * Tonight screen opens for and nobody else, by the page guard's own rule (`opensScreenAt`; D157,
 * D171, #1243): its venue's tablet reads, another venue's doesn't (RR-84), and neither does a DJ's
 * sign-in or a member with no role there.
 */
export async function tableBillAction(input: unknown): Promise<
  | {
      readonly ok: true
      readonly bill: TableSheetBill | null
      readonly group?: TableSheetGroup
    }
  | { readonly ok: false }
> {
  const parsed = OnTableRead.safeParse(input)
  if (!parsed.success) return { ok: false }
  try {
    const tenant = await requireTenant()
    // An archived venue comes back as null, as another tenant's does.
    const venue = await getVenue(tenant.organization.id, parsed.data.venueId)
    if (!venue) return { ok: false }
    if (!(await opensScreenAt(venuePersonOf(tenant), venue, 'tonight'))) return { ok: false }
    const sheet = await loadTableSheet({
      tenantId: tenant.organization.id,
      venueId: venue.id,
      tableId: parsed.data.tableId,
    })
    return { ok: true, bill: sheet.bill, ...(sheet.group === null ? {} : { group: sheet.group }) }
  } catch (error) {
    if (error instanceof Error && 'digest' in error) throw error
    logError('tonight_table_bill_failed', error)
    return { ok: false }
  }
}

/** What the warning says before a waiter opens a table that is held later tonight (#329). */
export interface TableBookedLater {
  /** The party holding it; null for a block, which is nobody's booking. */
  readonly name: string | null
  /** Whether it is a block the venue put on, so the sentence says that instead of a name. */
  readonly block: boolean
  /** The hour they hold it from, on the venue's clock. */
  readonly time: string
}

/**
 * Whether this table is reserved later tonight, or blocked (#329): the one case where opening a
 * table nobody was seated at is worth a question first. Every other table opens in silence, and a
 * read that does not get through opens it in silence too — the warning is advice, never a gate.
 */
export async function tableBookedLaterAction(
  input: unknown,
): Promise<
  { readonly ok: true; readonly booked: TableBookedLater | null } | { readonly ok: false }
> {
  const parsed = OnTableRead.safeParse(input)
  if (!parsed.success) return { ok: false }
  try {
    const tenant = await requireTenant()
    const { organization } = tenant
    const person = venuePersonOf(tenant)
    const venue = await getVenue(organization.id, parsed.data.venueId)
    if (!venue || !readModules(venue.settings).ordering) return { ok: false }
    const read = await readTablesTonight(getPool(), {
      tenantId: organization.id,
      venueId: venue.id,
      actor: await signedInActor(person),
      facts: person.facts,
      tableIds: [parsed.data.tableId],
    })
    if (!read.ok) return { ok: false }
    const clock = clockIn(venue.timezone)
    const [held] = read.tables
    return {
      ok: true,
      booked:
        held === undefined
          ? null
          : { name: held.name, block: held.kind === 'block', time: clock(held.from) ?? '' },
    }
  } catch (error) {
    if (error instanceof Error && 'digest' in error) throw error
    logError('tonight_table_booked_later_failed', error)
    return { ok: false }
  }
}

const OnNotServed = z.strictObject({
  venueId,
  paymentId: idSchema('py'),
  /** The line's place in the payment. */
  position: z.int().min(1).max(10_000),
  /** For part of a line (1 of 2): the quantity not served, a decimal text; all of it when left out. */
  quantity: z
    .string()
    .regex(/^\d{1,12}(?:\.\d{1,6})?$/)
    .optional(),
  pin,
})

/**
 * "Not served" on a paid line (the 11-18 refund decision, 148): a person who may answer alerts says
 * the guest paid for a line that was never served. The refund row is written first and the worker
 * sends it (the payment's refund job); nothing here calls the provider. A shared device asks the
 * person's own PIN, so the Log and the end of the night name who tapped. No Undo: the money is on
 * its way.
 */
export async function notServedAction(input: unknown): Promise<TonightResult> {
  const parsed = OnNotServed.safeParse(input)
  if (!parsed.success) return INVALID
  const { paymentId, position, quantity } = parsed.data
  return perform(parsed.data, (scope) =>
    command(scope, {
      type: 'payment.refund_line',
      paymentId,
      position,
      ...(quantity === undefined ? {} : { quantity }),
    }),
  )
}

const OnRefund = z.strictObject({ venueId, refundId: idSchema('rf'), pin })
const OnRefundUndo = OnRefund.extend({ undo: z.strictObject({ entry: z.int().positive() }) })

/**
 * "Storno done" (#222): a manager or owner says the storno of a refund was made at the till. A
 * manager's PIN on a shared device; the Log names who. A second answer is refused
 * (`storno_answered`). Restro never checks the POS.
 */
export async function stornoDoneAction(input: unknown): Promise<TonightResult> {
  const parsed = OnRefund.safeParse(input)
  if (!parsed.success) return INVALID
  return perform(parsed.data, (scope) =>
    command(scope, { type: 'payment.storno_done', refundId: parsed.data.refundId }),
  )
}

/**
 * Undo of "Storno done": the refund waits for its storno again. It needs the token the answer was
 * given with, so nobody can wipe someone else's answer.
 */
export async function stornoUndoAction(input: unknown): Promise<TonightResult> {
  const parsed = OnRefundUndo.safeParse(input)
  if (!parsed.success) return INVALID
  const { refundId, undo: token } = parsed.data
  return perform(parsed.data, (scope) =>
    command(scope, { type: 'payment.storno_undo', refundId, undo: token }),
  )
}

/**
 * "Got it" on a refund that did not go through (#234): a manager or owner says they saw it, and
 * Tonight stops showing it. A manager's PIN on a shared device; the Log names who.
 */
export async function refundFailedSeenAction(input: unknown): Promise<TonightResult> {
  const parsed = OnRefund.safeParse(input)
  if (!parsed.success) return INVALID
  return perform(parsed.data, (scope) =>
    command(scope, { type: 'payment.refund_failed_seen', refundId: parsed.data.refundId }),
  )
}

/** Undo of "Got it": the refund shows again. It needs the token the answer was given with. */
export async function refundFailedUnseenAction(input: unknown): Promise<TonightResult> {
  const parsed = OnRefundUndo.safeParse(input)
  if (!parsed.success) return INVALID
  const { refundId, undo: token } = parsed.data
  return perform(parsed.data, (scope) =>
    command(scope, { type: 'payment.refund_failed_seen_undo', refundId, undo: token }),
  )
}

const AnswerRefund = OnRefund.extend({ answer: z.enum(REFUND_ANSWERS) })
const REFUND_ANSWER_FAILED = 'tonight_refund_answer_failed'

/** What an answer about a refund says when the permission check stands in its way. */
function refundRefused(why: readonly Refusal[], detail: RefusalDetail = {}): TonightResult {
  const first = (
    [
      'failed',
      'invalid',
      'venue_missing',
      'device_waiting',
      'pin_wrong',
      'not_shared_device',
      'actor_unknown',
      'pin_required',
    ] as const
  ).find((reason) => why.includes(reason))
  return { ok: false, error: first ?? 'permission_denied', ...detail }
}

/** Runs one answer about a refund as whoever the check let through, then refreshes the pages. */
async function onRefund(
  { input, person, actor, named }: Allowed<'payments.answer', { readonly venueId: string }>,
  value: TableCommand,
): Promise<TonightResult> {
  const tenantId = person.organization.id
  const { sessionId, signedInAt } = person
  const { actor: account } = await personRecord({ tenantId, userId: person.user.id, sessionId })
  const scope = { pool: getPool(), tenantId, venueId: input.venueId, actor, account, signedInAt }
  const result = await command(scope, value)
  if (result.ok) revalidateVenueScreens(input.venueId)
  // As in `perform`: the toast names whom the PIN named.
  return result.ok && named !== null
    ? { ...result, details: { ...result.details, who: named } }
    : result
}

/**
 * "It was refunded" or "It wasn't refunded" (#1290, D214): what a person found at the provider about
 * a refund Restro lost sight of. It never sends or repeats a refund, and it is not the provider's own
 * confirmation. A second answer is refused with the first (`refund_answered`).
 */
export const answerRefundAction = action(
  {
    permission: 'payments.answer',
    input: AnswerRefund,
    venue: (input) => input.venueId,
    pinPerson: true,
    pin: (input) => input.pin,
    refused: refundRefused,
    event: REFUND_ANSWER_FAILED,
  },
  (allowed) =>
    onRefund(allowed, {
      type: 'payment.refund_answer',
      refundId: allowed.input.refundId,
      answer: allowed.input.answer,
    }),
)

/** Undo of the answer: nobody knows again. It needs the token the answer was given with. */
export const answerRefundUndoAction = action(
  {
    permission: 'payments.answer',
    input: OnRefundUndo,
    venue: (input) => input.venueId,
    pinPerson: true,
    pin: (input) => input.pin,
    refused: refundRefused,
    event: REFUND_ANSWER_FAILED,
  },
  (allowed) =>
    onRefund(allowed, {
      type: 'payment.refund_answer_undo',
      refundId: allowed.input.refundId,
      undo: allowed.input.undo,
    }),
)

/**
 * "No receipt was printed" (#1290, D214): money went back before anybody knew whether the till had
 * printed a receipt, and a person says none was. No storno is asked for, unless a receipt turns up.
 */
export const noReceiptAction = action(
  {
    permission: 'payments.answer',
    input: OnRefund,
    venue: (input) => input.venueId,
    pinPerson: true,
    pin: (input) => input.pin,
    refused: refundRefused,
    event: REFUND_ANSWER_FAILED,
  },
  (allowed) => onRefund(allowed, { type: 'payment.no_receipt', refundId: allowed.input.refundId }),
)

/** Undo of "No receipt was printed": the storno is asked about again. */
export const noReceiptUndoAction = action(
  {
    permission: 'payments.answer',
    input: OnRefundUndo,
    venue: (input) => input.venueId,
    pinPerson: true,
    pin: (input) => input.pin,
    refused: refundRefused,
    event: REFUND_ANSWER_FAILED,
  },
  (allowed) =>
    onRefund(allowed, {
      type: 'payment.no_receipt_undo',
      refundId: allowed.input.refundId,
      undo: allowed.input.undo,
    }),
)

const OnAlert = z.strictObject({ venueId, alertId: idSchema('al'), pin })
const OnPayment = z.strictObject({
  venueId,
  paymentId: idSchema('py'),
  answering: z.enum(['close', 'lines_not_back']),
  answer: z.enum([
    'receipt_printed',
    'no_receipt',
    'on_till',
    'not_on_till',
    'close_on_till',
    'paid_twice',
  ]),
  pin,
})

/**
 * Marks an alert done: the acknowledgement of a card payment's items that may not be back on the
 * guests' table, of a payment stopped before closing and of the owners' money alerts (#115). The service path refuses a payment
 * question (`alert_needs_answer`), so a hidden button is not the only guard.
 */
export async function doneAlertAction(input: unknown): Promise<TonightResult> {
  const parsed = OnAlert.safeParse(input)
  if (!parsed.success) return INVALID
  return perform(parsed.data, (scope) =>
    command(scope, { type: 'alert.done', alertId: parsed.data.alertId }),
  )
}

/**
 * A manager's or owner's answer to a payment question (#115): "Receipt printed" / "No receipt", or
 * for a pay-first sent order "On the till" / "Not on the till". The answer moves the payment on, so the
 * worker is queued at once (`paymentWorkerJob`, #113) and does not wait for the recovery tick.
 */
export async function answerPaymentAction(input: unknown): Promise<TonightResult> {
  const parsed = OnPayment.safeParse(input)
  if (!parsed.success) return INVALID
  const { paymentId, answering, answer } = parsed.data
  return perform(parsed.data, async (scope) => {
    const result = await command(scope, { type: 'payment.answer', paymentId, answering, answer })
    if (!result.ok) return result
    const state = result.details.state
    if (typeof state === 'string') {
      const step = paymentWorkerJob({
        state,
        reason: typeof result.details.answer === 'string' ? result.details.answer : null,
      })
      if (step !== null) {
        try {
          await queuePaymentStep(
            { tenantId: scope.tenantId, venueId: scope.venueId, paymentId },
            step,
          )
        } catch (error) {
          // The answer is saved; the recovery tick picks the payment up within a minute.
          logError('payment_worker_not_queued', error)
        }
      }
    }
    return result
  })
}

/**
 * A browser's real push service missing from core's list would otherwise refuse phones with no trace.
 * The host alone: the endpoint's path is the device's secret.
 */
function logRefusedPushHost(input: unknown): void {
  const endpoint = (input as { endpoint?: unknown } | null)?.endpoint
  if (typeof endpoint !== 'string' || !URL.canParse(endpoint)) return
  logWarn('push_endpoint_refused', { host: new URL(endpoint).hostname.slice(0, 253) })
}

/**
 * Registers this browser for the signed-in account's alerts (RR-86, D120), or says it again so a
 * rotated endpoint doesn't silently stop. On a shared device that is the device's own account, with
 * no PIN, at the device's own venue: core refuses any other.
 */
export async function subscribePushAction(input: unknown): Promise<TonightResult> {
  const parsed = PushDevice.safeParse(input)
  if (!parsed.success) {
    logRefusedPushHost(input)
    return INVALID
  }
  const { endpoint, p256dh, auth } = parsed.data
  // The device's account, never the person it remembers after a PIN (screen review 11-18, C1):
  // core takes a push address only from an account, so that person would turn the alerts off.
  return perform(
    parsed.data,
    (scope) => command(scope, { type: 'push.subscribe', endpoint, p256dh, auth }),
    { asAccount: true },
  )
}

/** Ends this browser's alerts on a person's own sign-in. A shared device needs a PIN: refused. */
export async function revokePushAction(input: unknown): Promise<TonightResult> {
  const parsed = PushEnd.safeParse(input)
  if (!parsed.success) return INVALID
  const endpointHash = endpointHashOf(parsed.data.endpoint)
  return perform(parsed.data, (scope) => command(scope, { type: 'push.revoke', endpointHash }))
}
