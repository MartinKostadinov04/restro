// The read side of Tonight's other three screens (#86; plans
// `docs/deliverables/2026-10-27-tonight-{sent-orders,log,end-of-night}-plan.md`): the day's sent
// orders (list and one order's sheet), the Log, and the end of the night. Read-only on `withTenant`,
// no POS call (rule 4's spirit), our ids and public fields only (rule 3). What the actor holds
// decides what is read at all: a part the actor may not see is refused, never emptied.
//
// - sent orders: `tonight.orders_see` for today's, `records.past` for an earlier day's, and one of
//   them by id to whoever reads the Log too, which opens it (#1243). Bill amounts are shown; tips are
//   not part of a sent order.
// - the Log: `records.log`; by the provider's payment id, `payments.find`.
// - the end of the night: `records.night` (sections 1–3 and part 1's totals, no tips), an earlier
//   one `records.past`; the tips `records.tips`, and part 2's money lines `records.money`, which
//   needs `records.tips` because its totals hold the tips too (#220).
//
// Times are `Date`s; the screen words them in the venue's zone.

import {
  alerts,
  bars,
  type DbPool,
  devicePairingCodes,
  logEntries,
  pauses,
  payments,
  type ReadTx,
  reservationNights,
  reservationSettings,
  roles,
  sentOrderNotes,
  sentOrders,
  serviceDays,
  sharedDevices,
  songRequests,
  songs,
  staffMembers,
  venues,
  venueTables,
  withTenant,
} from '@restro/db'
import {
  and,
  asc,
  desc,
  eq,
  ilike,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
  type SQL,
  sql,
} from 'drizzle-orm'
import {
  type Can,
  PERMISSION_KEYS,
  PERMISSION_LIST,
  proves,
  type VenueKey,
  type Where,
} from '../access'
import { offSaleOf, soldOutTonightOf } from '../apply/sold-out'
import { type LocalizedText, LocalizedTextSchema } from '../locales'
import { serviceDate } from '../service-day'
import { standingIn } from './access'
import type { ActorFacts } from './access/facts'
import { TEAM_ALERT_KINDS } from './alert-rules'
import { type FailureView, failureOfLogDetails, failureView } from './connection-diagnosis'
import type { ServiceActor } from './context'
import { resolveGrants } from './grants'
import { LATE_ANSWER_KIND } from './late-answer'
import {
  ALERT_SAID,
  AMOUNT_BEFORE_DETAIL,
  type LogKind,
  PAYING_STOPPED_DETAIL,
  TIP_BEFORE_DETAIL,
} from './log'
import { isLogGroup, type LogGroup, logKindsOf } from './log-view'
import { becauseOf, cardsStopped, type LogCard, type PaymentBecause } from './payment-because'
import { type PaymentSong, songOf } from './payment-song'
import { NOT_ENDED_KIND, TEAM_TOLD_KIND } from './payment-trace'
import {
  noShowRatePercent,
  RESERVATION_COUNT_KEYS,
  RESERVATION_DOOR_KEYS,
  type ReservationCounts,
  type ReservationDoor,
  reservationCounts,
  storedReservationCounts,
  storedReservationDoor,
} from './reservation-counts'
import { sentOrderLinesOf } from './sent-lines'
import { type ReadServiceDayTotals, readStoredTotals, serviceDayTotals } from './service-day-close'
import { itemIdsOfLogEntry } from './sold-out-mark'
import { withoutTipMinor } from './staff-amount'
import { RESTRO, type Who, whoOf } from './staff-names'
import {
  countEnded,
  type EndedCount,
  endedBy,
  PAYMENT_ENDING_KINDS,
  type StopKind,
  saysAnEnding,
  stopOfEntry,
} from './stop-chain'
import { shownPaymentStep } from './whole-bill'
import { mayHaveMoved } from './whole-bill-route'

export { type EndedCount, RESTRO, type StopKind, type Who, whoOf }

/** Why Tonight was refused. */
export type TonightRefusal =
  | 'origin_not_allowed'
  | 'permission_denied'
  | 'pin_required'
  | 'actor_unknown'
  | 'venue_missing'
  | 'venue_archived'

/**
 * The Log kinds that name a refund's own amount, which may hold the tip: those who read no tips never
 * see them (#222). A refund Restro sent for a line staff marked "Not served" is one (148).
 */
const REFUND_LOG_KINDS = [
  'payment.refund_seen',
  'payment.refund_requested',
  'payment.refund_sent',
  'payment.refund_unknown',
  'payment.refund_answered',
] as const

/** The states that never reached the bill: what "Not added" counts. */
export const NOT_ADDED_STATES = ['not_sent', 'unconfirmed'] as const

/** The reasons the answer to an Unconfirmed sent order leaves on it (`sent-order-answer.ts`). */
export const ANSWER_REASONS = { staff_found: 'found', staff_not_found: 'not_found' } as const

/** The most rows one read returns. */
export const MAX_ROWS = 2000

/** Rows to a page of the sent orders and the Log. */
export const PAGE_SIZE = 100

/** The refusals of these reads. */
export type NightRefusal = TonightRefusal

export interface Reader {
  readonly venue: {
    readonly id: string
    readonly name: string
    readonly timezone: string
    readonly dayEndsAt: string
    readonly currency: string
  }
  /** Whether they hold this permission of the new list here (D212). */
  may(key: VenueKey): boolean
  /** A shared device's own account: a person's PIN names who answers (D122 §7). */
  readonly device: boolean
  /** Restro's team: only they read the team's own alerts in the Log (D122 §7). */
  readonly operator: boolean
  readonly today: string
}

/** Who is reading and where: what the screen needs beside the data. */
export interface NightAccess {
  readonly venue: Reader['venue']
  /** What they hold of what the night's screens show and offer (D212). */
  readonly keys: readonly VenueKey[]
  readonly device: boolean
  /** The venue's current service day. */
  readonly today: string
}

/** The Log's filter for a reader who isn't Restro's team: none of the team's own alerts (D122 §7). */
const venueSeesOnly = (reader: Reader) =>
  reader.operator
    ? undefined
    : or(
        notInArray(logEntries.kind, ['alert.raised', 'alert.done', 'alert.cleared']),
        isNull(logEntries.reason),
        notInArray(logEntries.reason, [...TEAM_ALERT_KINDS]),
      )

/** The permissions the night's screens ask: all of Tonight's and the money's, and five of others. */
const NIGHT_KEYS = PERMISSION_KEYS.filter((key): key is VenueKey => {
  const { area } = PERMISSION_LIST[key]
  return (
    area === 'tonight' ||
    area === 'money' ||
    key === 'bookings.see' ||
    key === 'bookings.end_night' ||
    key === 'booking_money.rule' ||
    key === 'booking_money.till' ||
    key === 'menu.item_sold_out' ||
    key === 'account.connect'
  )
})

/** What the reader holds of them, for the screen: what it offers asks nothing else. */
export const nightKeysOf = (reader: Pick<Reader, 'may'>): VenueKey[] =>
  NIGHT_KEYS.filter((key) => reader.may(key))

export const accessOf = (reader: Reader): NightAccess => ({
  venue: reader.venue,
  keys: nightKeysOf(reader),
  device: reader.device,
  today: reader.today,
})

export type Opened =
  | { readonly ok: true; readonly reader: Reader }
  | { readonly ok: false; readonly code: NightRefusal }

export interface ReadInput {
  readonly tenantId: string
  readonly venueId: string
  readonly actor: ServiceActor
  readonly now?: Date
  /** What the same request has already read of the actor. */
  readonly facts?: ActorFacts | undefined
}

/** The actor's grants at the venue, as `readTonight` checks them. */
export async function open(tx: ReadTx, input: ReadInput): Promise<Opened> {
  if (
    input.actor.kind !== 'user' &&
    input.actor.kind !== 'staff' &&
    input.actor.kind !== 'operator'
  ) {
    return { ok: false, code: 'origin_not_allowed' }
  }
  const [venue] = await tx.select().from(venues).where(eq(venues.id, input.venueId))
  if (venue === undefined) return { ok: false, code: 'venue_missing' }
  if (venue.archivedAt !== null) return { ok: false, code: 'venue_archived' }
  const grants = await resolveGrants(tx, input.tenantId, venue.id, input.actor, {
    quick: true,
    facts: input.facts,
  })
  if (!grants.ok) return { ok: false, code: grants.code }
  if (!grants.reads) return { ok: false, code: 'permission_denied' }
  const { whyNot } = await standingIn(tx, {
    tenantId: input.tenantId,
    actor: input.actor,
    facts: input.facts,
    rolesOnly: true,
  })
  // What asks for the password again is still offered: the write asks when it is made. A module
  // that is off takes nothing from what the person holds: the screens' own rules answer for it.
  const may = (key: VenueKey) =>
    whyNot(key, { venueId: venue.id } as Where<VenueKey>).every(
      (why) => why === 'sign_in_again' || why === 'module_off',
    )
  return {
    ok: true,
    reader: {
      venue: {
        id: venue.id,
        name: venue.name,
        timezone: venue.timezone,
        dayEndsAt: String(venue.serviceDayEndsAt).slice(0, 5),
        currency: venue.currency,
      },
      may,
      device: grants.device === true,
      operator: input.actor.kind === 'operator',
      today: serviceDate(input.now ?? new Date(), venue.timezone, venue.serviceDayEndsAt),
    },
  }
}

/** What the actor holds at the venue, for the tab bar to show only the screens they may open. */
export async function readNightAccess(
  pool: DbPool,
  input: ReadInput,
): Promise<
  | { readonly ok: true; readonly access: NightAccess }
  | { readonly ok: false; readonly code: NightRefusal }
> {
  return withTenant(pool, input.tenantId, async (tx) => {
    const opened = await open(tx, input)
    return opened.ok ? ({ ok: true, access: accessOf(opened.reader) } as const) : opened
  })
}

const DAY = /^\d{4}-\d{2}-\d{2}$/

/** The day asked for, or today: a day that is not a date, or lies ahead, is today. */
export function dayOf(asked: string | undefined, today: string): string {
  return asked !== undefined && DAY.test(asked) && asked <= today ? asked : today
}

/** Escapes `%`, `_` and `\` so a search is text, not a pattern. */
function like(text: string): string {
  return text.replace(/[\\%_]/g, (char) => `\\${char}`)
}

// ───────────────────────────── sent orders ─────────────────────────────

/** One sent order as the list shows it. */
export interface SentOrderRow {
  readonly id: string
  readonly reference: string
  readonly tableId: string
  readonly table: string
  /** The table is named by its number only: the screen words it "Table 7". */
  readonly numbered: boolean
  /** Units on it (the sum of the quantities). */
  readonly itemCount: number
  readonly totalMinor: number
  readonly state: string
  readonly reason: string | null
  readonly createdAt: Date
  /** When Restro found an Unconfirmed one on the bill by itself (#135). */
  readonly landedAt: Date | null
  /** The staff answer to an Unconfirmed one, and who gave it. */
  readonly answer: {
    readonly answer: 'found' | 'not_found'
    readonly who: Who
    readonly via: string | null
  } | null
}

/** A page of the day's sent orders. */
export interface SentOrderPage {
  readonly day: string
  readonly rows: readonly SentOrderRow[]
  /** More rows match than were returned. */
  readonly hasMore: boolean
  /** The day's counts, whatever is searched. */
  readonly counts: {
    readonly all: number
    readonly notAdded: number
    readonly added: number
    readonly notSent: number
    readonly unconfirmed: number
  }
}

interface SentFilter {
  readonly day: string
  readonly search: string
  readonly notAddedOnly: boolean
  readonly limit: number
}

async function sentOrderPage(
  tx: ReadTx,
  reader: Reader,
  filter: SentFilter,
): Promise<SentOrderPage> {
  const { venue } = reader
  const q = filter.search.trim()
  const where = and(
    eq(sentOrders.venueId, venue.id),
    eq(sentOrders.serviceDate, filter.day),
    filter.notAddedOnly ? inArray(sentOrders.state, [...NOT_ADDED_STATES]) : undefined,
    q === ''
      ? undefined
      : or(
          ilike(sentOrders.reference, `${like(q)}%`),
          ilike(venueTables.number, `${like(q)}%`),
          ilike(venueTables.name, `%${like(q)}%`),
        ),
  )
  const limit = Math.min(Math.max(filter.limit, 1), MAX_ROWS)
  const found = await tx
    .select({
      id: sentOrders.id,
      reference: sentOrders.reference,
      tableId: sentOrders.tableId,
      tableName: venueTables.name,
      tableNumber: venueTables.number,
      lines: sentOrders.lines,
      totalMinor: sentOrders.totalMinor,
      state: sentOrders.state,
      reason: sentOrders.reason,
      createdAt: sentOrders.createdAt,
    })
    .from(sentOrders)
    .innerJoin(venueTables, eq(venueTables.id, sentOrders.tableId))
    .where(where)
    .orderBy(desc(sentOrders.createdAt), desc(sentOrders.id))
    .limit(limit + 1)
  const page = found.slice(0, limit)

  const ids = page.map((row) => row.id)
  const steps =
    ids.length === 0
      ? []
      : await tx
          .select({
            sentOrderId: logEntries.sentOrderId,
            kind: logEntries.kind,
            reason: logEntries.reason,
            at: logEntries.at,
            actor: logEntries.actor,
            via: logEntries.via,
          })
          .from(logEntries)
          .where(
            and(
              inArray(logEntries.sentOrderId, ids),
              inArray(logEntries.kind, ['sent_order.state', 'sent_order.landed_late']),
            ),
          )
          .orderBy(asc(logEntries.seq))
  const landed = new Map<string, Date>()
  const answered = new Map<string, (typeof steps)[number]>()
  for (const step of steps) {
    if (step.sentOrderId === null) continue
    if (step.kind === 'sent_order.landed_late') landed.set(step.sentOrderId, step.at)
    else if (step.reason !== null && Object.hasOwn(ANSWER_REASONS, step.reason)) {
      answered.set(step.sentOrderId, step)
    }
  }
  const names = await whoOf(
    tx,
    [...answered.values()].map((step) => step.actor),
  )

  const [count] = await tx
    .select({
      all: sql<string>`count(*)`,
      added: sql<string>`count(*) filter (where ${sentOrders.state} = 'added')`,
      notSent: sql<string>`count(*) filter (where ${sentOrders.state} = 'not_sent')`,
      unconfirmed: sql<string>`count(*) filter (where ${sentOrders.state} = 'unconfirmed')`,
    })
    .from(sentOrders)
    .where(and(eq(sentOrders.venueId, venue.id), eq(sentOrders.serviceDate, filter.day)))
  const notSent = Number(count?.notSent ?? 0)
  const unconfirmed = Number(count?.unconfirmed ?? 0)

  return {
    day: filter.day,
    rows: page.map((row) => {
      const step = answered.get(row.id)
      const reason = step?.reason ?? null
      return {
        id: row.id,
        reference: row.reference,
        tableId: row.tableId,
        table: row.tableName ?? row.tableNumber ?? '',
        numbered: row.tableName === null && row.tableNumber !== null,
        itemCount: sentOrderLinesOf(row.lines).reduce((sum, line) => sum + line.qty, 0),
        totalMinor: row.totalMinor,
        state: row.state,
        reason: row.reason,
        createdAt: row.createdAt,
        landedAt: landed.get(row.id) ?? null,
        answer:
          step === undefined || reason === null || !Object.hasOwn(ANSWER_REASONS, reason)
            ? null
            : {
                answer: ANSWER_REASONS[reason as keyof typeof ANSWER_REASONS],
                who: names.get(step.actor) ?? RESTRO,
                via: step.via,
              },
      }
    }),
    hasMore: found.length > limit,
    counts: {
      all: Number(count?.all ?? 0),
      notAdded: notSent + unconfirmed,
      added: Number(count?.added ?? 0),
      notSent,
      unconfirmed,
    },
  }
}

/** True when the reader may list the sent orders of `day`: an earlier day is the night screens'. */
function readsSentOrdersOf(reader: Reader, day: string): boolean {
  return day === reader.today ? reader.may('tonight.orders_see') : reader.may('records.past')
}

/**
 * The service day's sent orders, newest first. `day` other than today is for the end of the night
 * and needs `records.past`. The search matches a reference from its first
 * character, or a table's number or name; it covers the whole day, not only the rows returned.
 */
export async function readSentOrders(
  pool: DbPool,
  input: ReadInput & {
    readonly day?: string
    readonly search?: string
    readonly notAddedOnly?: boolean
    readonly limit?: number
  },
): Promise<
  | { readonly ok: true; readonly access: NightAccess; readonly page: SentOrderPage }
  | { readonly ok: false; readonly code: NightRefusal }
> {
  return withTenant(pool, input.tenantId, async (tx) => {
    const opened = await open(tx, input)
    if (!opened.ok) return opened
    const { reader } = opened
    const day = dayOf(input.day, reader.today)
    if (!readsSentOrdersOf(reader, day)) return { ok: false, code: 'permission_denied' } as const
    const page = await sentOrderPage(tx, reader, {
      day,
      search: input.search ?? '',
      notAddedOnly: input.notAddedOnly === true,
      limit: input.limit ?? PAGE_SIZE,
    })
    return { ok: true, access: accessOf(reader), page } as const
  })
}

/** One step of a sent order, from the Log. */
export interface SentOrderStep {
  readonly at: Date
  readonly kind: 'sent_order.state' | 'sent_order.landed_late'
  readonly toState: string | null
  readonly reason: string | null
  readonly who: Who
  readonly via: string | null
}

/** Everything about one sent order (plan O4). */
export interface SentOrderDetail {
  readonly order: SentOrderRow
  readonly lines: readonly {
    /** Our own item id (rule 3), so the screen can mark the item sold out (#437). */
    readonly itemId: string
    readonly qty: number
    readonly name: string
    readonly optionNames: readonly string[]
    readonly unitMinor: number
    readonly note: string | null
    /** The item carries tonight's sold-out mark, whatever night this order is from. */
    readonly soldOut: boolean
    /** The menu has it off sale otherwise (`till`: the POS's flag): no mark of ours undoes it (rule 5). */
    readonly offSale: 'till' | 'other' | null
  }[]
  readonly sentAt: Date | null
  /** The POS bill it joined, as staff know it there (rule 3: staff screens only). */
  readonly posBillRef: string | null
  readonly steps: readonly SentOrderStep[]
}

/**
 * One sent order of the venue, with its lines, notes and steps; null when there is none. An earlier
 * day's needs what that day's list needs, or `records.log`: the Log of an earlier day opens its orders
 * in this sheet, as it opens its payments (`readPaymentDetail`).
 */
export async function readSentOrderDetail(
  pool: DbPool,
  input: ReadInput & { readonly sentOrderId: string },
): Promise<
  | { readonly ok: true; readonly access: NightAccess; readonly detail: SentOrderDetail | null }
  | { readonly ok: false; readonly code: NightRefusal }
> {
  return withTenant(pool, input.tenantId, async (tx) => {
    const opened = await open(tx, input)
    if (!opened.ok) return opened
    const { reader } = opened
    const [row] = await tx
      .select({
        id: sentOrders.id,
        serviceDate: sentOrders.serviceDate,
        lines: sentOrders.lines,
        sentAt: sentOrders.sentAt,
        posBillRef: sentOrders.posBillRef,
        reference: sentOrders.reference,
      })
      .from(sentOrders)
      .where(and(eq(sentOrders.id, input.sentOrderId), eq(sentOrders.venueId, reader.venue.id)))
    if (row === undefined) return { ok: true, access: accessOf(reader), detail: null } as const
    if (!readsSentOrdersOf(reader, row.serviceDate) && !reader.may('records.log')) {
      return { ok: false, code: 'permission_denied' } as const
    }
    const page = await sentOrderPage(tx, reader, {
      day: row.serviceDate,
      search: row.reference,
      notAddedOnly: false,
      limit: MAX_ROWS,
    })
    const order = page.rows.find((candidate) => candidate.id === row.id)
    if (order === undefined) return { ok: true, access: accessOf(reader), detail: null } as const
    const noted = await tx
      .select({ lineId: sentOrderNotes.lineId, note: sentOrderNotes.note })
      .from(sentOrderNotes)
      .where(eq(sentOrderNotes.sentOrderId, row.id))
    const notes = new Map(noted.map((entry) => [entry.lineId, entry.note]))
    const stepRows = await tx
      .select({
        at: logEntries.at,
        kind: logEntries.kind,
        toState: logEntries.toState,
        reason: logEntries.reason,
        actor: logEntries.actor,
        via: logEntries.via,
      })
      .from(logEntries)
      .where(
        and(
          eq(logEntries.sentOrderId, row.id),
          inArray(logEntries.kind, ['sent_order.state', 'sent_order.landed_late']),
        ),
      )
      .orderBy(asc(logEntries.seq))
    const names = await whoOf(
      tx,
      stepRows.map((step) => step.actor),
    )
    // Tonight's marks, not the order's night: the tap on a line says where the item stands now.
    const lines = sentOrderLinesOf(row.lines)
    const markedTonight = await soldOutTonightOf(tx, {
      itemIds: lines.map((line) => line.itemId),
      day: reader.today,
    })
    const offSale = await offSaleOf(tx, {
      itemIds: lines.map((line) => line.itemId),
      venueId: reader.venue.id,
      day: reader.today,
    })
    return {
      ok: true,
      access: accessOf(reader),
      detail: {
        order,
        lines: lines.map((line) => ({
          itemId: line.itemId,
          qty: line.qty,
          name: line.name,
          optionNames: line.optionNames,
          unitMinor: line.unitMinor,
          note: notes.get(line.id) ?? null,
          soldOut: markedTonight.has(line.itemId),
          offSale: offSale.get(line.itemId) ?? null,
        })),
        sentAt: row.sentAt,
        posBillRef: row.posBillRef,
        steps: stepRows.map((step) => ({
          at: step.at,
          kind: step.kind as SentOrderStep['kind'],
          toState: step.toState,
          reason: step.reason,
          who: names.get(step.actor) ?? RESTRO,
          via: step.via,
        })),
      },
    } as const
  })
}

// ───────────────────────────────── the Log ─────────────────────────────────

/**
 * The steps of setting up a person's own phone, a shared tablet and a passkey of somebody's own
 * account (#1280), as their entries carry them: the code, what became of it, and the device.
 */
export const SET_UP_STEPS = [
  'phone_code_issued',
  'phone_code_cancelled',
  'phone_code_locked',
  'own_phone_added',
  'own_phone_ended',
  'passkey_added',
  'passkey_removed',
  'code_issued',
  'code_cancelled',
  'code_locked',
  'paired',
] as const

/** One of those steps, on the line of the Log about it. Never the code. */
export interface LogSetUp {
  readonly step: (typeof SET_UP_STEPS)[number]
  /** What the phone, or the device of a passkey, is, where its browser said. */
  readonly device: string | null
  /**
   * Who answers for a phone: whoever gave its code, or the phone the person made the code on
   * (`ownPhone`). Null for everything else, and where nobody is named any more.
   */
  readonly giver: Who | null
  /** The person made the code on a phone of their own, so nobody gave it to them. */
  readonly ownPhone: boolean
  /** Why a phone ended, in `PhoneEndReason`'s words. */
  readonly why: string | null
  /** The code took the place of one still waiting. */
  readonly replaced: boolean
}

/** One line of the Log, with everything its sentence needs; the screen words it. */
export interface LogLine {
  readonly seq: number
  readonly at: Date
  /** The entry's service day; null only for the organisation's own entries. */
  readonly day?: string | null
  readonly kind: LogKind
  readonly tableId: string | null
  readonly table: string | null
  readonly numbered: boolean
  readonly sentOrderId: string | null
  readonly reference: string | null
  readonly paymentId: string | null
  /** The song request a song payment's line is about (#796): such a payment has no table. */
  readonly songRequestId?: string | null
  /**
   * What the request this line is about is: a song, or a greeting of its own (D203). Null for every
   * line that names no request, and for one whose request has since been erased.
   */
  readonly songKind?: string | null
  /** The request itself, on the lines that name it: its payment's, and what was said of it (#1290). */
  readonly song?: PaymentSong
  readonly fromState: string | null
  readonly toState: string | null
  readonly reason: string | null
  readonly who: Who
  readonly via: string | null
  /** A pause's reach: the whole venue, one bar (by name), one table, or the POS connection. */
  readonly scope: {
    readonly kind: 'venue' | 'bar' | 'table' | 'connection'
    readonly name: string | null
  } | null
  /** A pause's cause (`staff`, `order_unconfirmed`, …). */
  readonly cause: string | null
  /** The staff member, role or device a settings entry is about, by name. */
  readonly subject: string | null
  /**
   * How many permissions a role holds after a `role.changed` entry (#366), so the Log says what
   * the role holds now and not only that it changed; the keys themselves are in the entry's
   * details. Null for every other entry, and for role entries written before this was kept.
   */
  readonly heldCount: number | null
  /** A `sitting.opened` staff confirmed outside opening hours (#1338). */
  readonly outsideHours: boolean
  /** How many codes a `table_code.revealed` entry showed at once; null for any other entry. */
  readonly codeCount: number | null
  /**
   * How many tables an `alert.raised` entry of a floor alert counts (#960: new or gone tables), so
   * its words say the count; absent or null for any other entry.
   */
  readonly alertCount?: number | null
  /** What an `alert.raised` entry of a payment's alert keeps of it, which its words are chosen by. */
  readonly alertSaid?: Readonly<Record<string, unknown>>
  /** A payment's amount in minor units: with the tip for `records.tips`, else without it. */
  readonly amountMinor: number | null
  /** The provider the entry names, or its payment's for how that ended (its kind); null for others. */
  readonly providerKind: string | null
  /** For `payment_account.removed` only (#1290): it was an account the venue used before. */
  readonly earlierAccount?: boolean
  /** The sent orders a closed night held. */
  readonly sentOrdersOfDay: number | null
  /** The bills still open when the night ended (`night.closed`, #332); null for any other entry. */
  readonly openBills: number | null
  /**
   * A waiter call entry's kinds (#180): the one a `waiter_call.called` entry added, or every kind
   * of the call in a Handled or lapsed entry; empty for any other entry.
   */
  readonly callKinds: readonly string[]
  /**
   * The settings keys a `settings.changed` entry names (its details' `keys`, never their values),
   * so the Log says which setting changed (S15); empty for any other entry and where none are kept.
   */
  readonly settingKeys: readonly string[]
  /**
   * The items a sold-out mark or an item's alert names (#514), in the entry's order, each by the
   * public name the guest menu shows now (`publicItemNames`), or null for an item no published
   * menu of the venue holds any more. Never an id (rule 3). Empty for every other entry.
   */
  readonly items: readonly (LogItemName | null)[]
  /**
   * Why a connection pause started (#918), on its `pause.started` entry: the failure's class and
   * time, and its fixed codes for Restro's team only. Null for every other entry and for an entry
   * written before it was kept.
   */
  readonly failure: FailureView | null
  /** The step of setting up a phone or a tablet it is about (#1280); absent for every other entry. */
  readonly setUp?: LogSetUp
  /** What stopped paying, for an entry that says so (#1290); absent for every other entry. */
  readonly stop?: LogStop
  /** The entry that says why this payment ended (#1290); absent where none does, or it was erased. */
  readonly why?: LogWhy
  /** What the entry itself keeps of why its payment ended (#1290); absent where it keeps nothing. */
  readonly because?: PaymentBecause
  /** The cards of a group payment that stopped, on the line that says how it stands (#1290). */
  readonly cards?: readonly LogCard[]
  /** What the provider said once the payment had ended, in a stop's own list only (#1290). */
  readonly laterAnswers?: readonly LaterAnswer[]
}

/** The provider's answer after a payment had ended, as a stop's list shows it under the payment. */
export interface LaterAnswer {
  readonly charged: boolean
  readonly providerKind: string | null
  readonly at: Date
  readonly day: string | null
}

/** An entry that stopped paying, and the payments it ended, counted when it is read. */
export interface LogStop {
  readonly kind: StopKind
  /** Card payments were on until then, and stopped because of it. */
  readonly payingStopped: boolean
  /** Null where it ended none. */
  readonly ended: EndedCount | null
}

/** Why a payment ended: the entry of what stopped it, and the service day that entry is on. */
export interface LogWhy {
  readonly seq: number
  readonly kind: StopKind
  readonly providerKind: string | null
  readonly day: string
  readonly at: Date
}

/** An item's public name in the guest menu, with that menu's default language to fall back on. */
export interface LogItemName {
  readonly name: LocalizedText
  /** The snapshot's `locales.default` (`bg_BG`); null where the snapshot names none. */
  readonly defaultLocale: string | null
}

/** The kinds whose entries may name items (`itemIdsOfLogEntry`): sold-out marks and alerts. */
const ITEM_LOG_KINDS: ReadonlySet<string> = new Set([
  'sold_out.marked',
  'sold_out.cleared',
  'alert.raised',
  'alert.done',
  'alert.cleared',
])

/** The item ids a Log entry names: a sold-out mark's or an item alert's; none for other kinds. */
function itemIdsOfLine(kind: string, details: Readonly<Record<string, unknown>>): string[] {
  return ITEM_LOG_KINDS.has(kind) ? itemIdsOfLogEntry(details) : []
}

/**
 * The guest menu's public names of these items (#514): each item's `name` in the current
 * snapshot of one of the venue's menus, which is what the guests' phones show now, so a renamed
 * item reads by its new name. One query for the whole page. An item no published menu holds (put
 * in the bin, hidden, never published) has no entry; the Log words that without the item. A
 * menu in the bin names nothing, though its pointer stays. An item on several menus takes its
 * name from the first menu by id: the same item reads the same on every line of the page.
 */
async function publicItemNames(
  tx: ReadTx,
  venueId: string,
  itemIds: readonly string[],
): Promise<ReadonlyMap<string, LogItemName>> {
  const names = new Map<string, LogItemName>()
  if (itemIds.length === 0) return names
  const found = await tx.execute<{ item_id: string; name: unknown; default_locale: unknown }>(sql`
    select ids.id as item_id, s.body -> 'items' -> ids.id -> 'name' as name,
           s.body -> 'locales' ->> 'default' as default_locale
    from restro.publish_pointers p
    join restro.menus m on m.id = p.menu_id and m.deleted_at is null
    join restro.snapshots s on s.id = p.current_snapshot_id
    cross join unnest(${sql.param([...itemIds])}::text[]) as ids(id)
    where p.venue_id = ${venueId}
      and s.body -> 'items' -> ids.id -> 'name' is not null
    order by p.menu_id`)
  for (const row of found.rows) {
    if (names.has(row.item_id)) continue
    const name = LocalizedTextSchema.safeParse(row.name)
    if (!name.success || Object.keys(name.data).length === 0) continue
    const defaultLocale = typeof row.default_locale === 'string' ? row.default_locale : null
    names.set(row.item_id, { name: name.data, defaultLocale })
  }
  return names
}

/** A page of the Log for one day. */
export interface LogPage {
  readonly day: string
  readonly today: boolean
  readonly rows: readonly LogLine[]
  readonly hasMore: boolean
  /** Service days with an entry, newest first, for the picker (the others are greyed). */
  readonly days: readonly string[]
}

/**
 * The kinds a waiter call's Log entry names (#180): the kind a `waiter_call.called` entry added,
 * every kind of the call in a Handled or lapsed one (comma-joined in the entry). An entry from before kinds were kept is the
 * plain call.
 */
function callKindsOf(kind: string, details: Record<string, unknown>): readonly string[] {
  if (!kind.startsWith('waiter_call.')) return []
  const asked = details[kind === 'waiter_call.called' ? 'kind' : 'kinds']
  const kinds = typeof asked === 'string' ? asked.split(',').filter((entry) => entry !== '') : []
  return kinds.length === 0 ? ['waiter'] : kinds
}

/** The people an entry is about: one, or for PINs shown together the list `listDetails` wrote. */
const peopleOf = (details: Record<string, unknown>): string[] =>
  Object.entries(details).flatMap(([key, value]) =>
    typeof value === 'string' && /^staffMemberId(s\d*)?$/.test(key) ? value.split(',') : [],
  )

const detailText = (details: Record<string, unknown>, key: string): string | null => {
  const value = details[key]
  return typeof value === 'string' && value !== '' ? value : null
}

/**
 * Who an entry about a person's own phone or a shared tablet is by, where the device wrote it before
 * anybody was signed in on it (#1280): the person whose phone it is now, or Restro, which ended a code
 * after too many wrong tries, or paired the tablet. Null for every other entry: its actor says it.
 */
function whoOfSetUp(row: LogRow, subjectName: ReadonlyMap<string, string>): Who | null {
  if (row.actor !== 'guest') return null
  if (row.kind !== 'staff.changed' && row.kind !== 'device.changed') return null
  if (row.toState !== 'own_phone_added') return RESTRO
  const name = subjectName.get(detailText(row.details, 'staffMemberId') ?? '')
  return name === undefined ? RESTRO : { kind: 'person', name }
}

/** The step an entry about a phone or a tablet is, with who gave the phone's code. */
function setUpOf(
  row: LogRow,
  subjectName: ReadonlyMap<string, string>,
): { readonly setUp?: LogSetUp } {
  if (row.kind !== 'staff.changed' && row.kind !== 'device.changed') return {}
  const step = SET_UP_STEPS.find((one) => one === row.toState)
  if (step === undefined) return {}
  const givenBy = detailText(row.details, 'givenBy')
  const name = subjectName.get(givenBy ?? '')
  return {
    setUp: {
      step,
      device: detailText(row.details, 'device'),
      giver:
        givenBy === 'restro'
          ? { kind: 'restro_team' }
          : name === undefined
            ? null
            : { kind: 'person', name },
      ownPhone: row.details.ownPhone === true,
      why: step === 'own_phone_ended' ? row.reason : null,
      replaced: row.details.replaced === true,
    },
  }
}

/**
 * The amounts payments had before Restro stopped them with some cards charged (#1290), which left the
 * payment only what was charged, and the entry that says so: every entry before it was about these.
 */
async function amountsBeforeStop(
  tx: ReadTx,
  venueId: string,
  paymentIds: readonly string[],
): Promise<Map<string, { seq: number; amountMinor: number; tipMinor: number }>> {
  const before = new Map<string, { seq: number; amountMinor: number; tipMinor: number }>()
  if (paymentIds.length === 0) return before
  const rows = await tx
    .select({ seq: logEntries.seq, paymentId: logEntries.paymentId, details: logEntries.details })
    .from(logEntries)
    .where(
      and(
        eq(logEntries.venueId, venueId),
        inArray(logEntries.paymentId, [...new Set(paymentIds)]),
        eq(logEntries.kind, 'payment.state'),
        eq(logEntries.toState, 'unconfirmed'),
      ),
    )
  for (const { seq, paymentId, details } of rows) {
    const amountMinor = details[AMOUNT_BEFORE_DETAIL]
    const tipMinor = details[TIP_BEFORE_DETAIL]
    if (paymentId === null || typeof amountMinor !== 'number') continue
    before.set(paymentId, {
      seq,
      amountMinor,
      tipMinor: typeof tipMinor === 'number' ? tipMinor : 0,
    })
  }
  return before
}

/** The Log's rows, with what the entries name; every read of it adds its own filter. */
const logRows = (tx: ReadTx) =>
  tx
    .select({
      seq: logEntries.seq,
      day: logEntries.serviceDate,
      causeSeq: logEntries.causeSeq,
      at: logEntries.at,
      kind: logEntries.kind,
      tableId: logEntries.tableId,
      tableName: venueTables.name,
      tableNumber: venueTables.number,
      sentOrderId: logEntries.sentOrderId,
      reference: sentOrders.reference,
      paymentId: logEntries.paymentId,
      songRequestId: logEntries.songRequestId,
      // A greeting is its own order (D203), and its lines are its own words: the Log reads the
      // kind off the request the entry names rather than off the entry, so every line of it —
      // the oldest included — is told apart by the same fact.
      songKind: songRequests.kind,
      songTitle: songs.title,
      songArtist: songs.artist,
      fromState: logEntries.fromState,
      toState: logEntries.toState,
      reason: logEntries.reason,
      actor: logEntries.actor,
      via: logEntries.via,
      details: logEntries.details,
      amountMinor: payments.amountMinor,
      tipMinor: payments.tipMinor,
      reservationId: logEntries.reservationId,
      paymentState: payments.state,
      paymentProvider: payments.providerKind,
      shared: sql<boolean>`coalesce(${payments.sharedMinor} is not null, false)`,
    })
    .from(logEntries)
    .leftJoin(venueTables, eq(venueTables.id, logEntries.tableId))
    .leftJoin(sentOrders, eq(sentOrders.id, logEntries.sentOrderId))
    .leftJoin(payments, eq(payments.id, logEntries.paymentId))
    .leftJoin(songRequests, eq(songRequests.id, logEntries.songRequestId))
    .leftJoin(songs, eq(songs.id, songRequests.songId))

type LogRow = Awaited<ReturnType<typeof logRows>>[number]

/** The entries that say how a payment stands, with its own provider where they name none. */
const PAYMENT_SAID_KINDS: readonly string[] = [
  ...PAYMENT_ENDING_KINDS,
  NOT_ENDED_KIND,
  TEAM_TOLD_KIND,
]

/** The entries of a request's payment that name the song. */
const SONG_NAMED_KINDS: readonly string[] = [
  LATE_ANSWER_KIND,
  'song_request.money',
  NOT_ENDED_KIND,
  TEAM_TOLD_KIND,
]

/** The song of its payment's lines; every other line of a request leaves it unnamed. */
function songOfPayment(row: LogRow): { readonly song?: PaymentSong } {
  const song = SONG_NAMED_KINDS.includes(row.kind) ? songOf(row) : null
  return song === null ? {} : { song }
}

/** What a reader of the Log may see of a venue's entries, whatever day or search asks for them. */
const logOf = (reader: Reader, group: LogGroup | null) =>
  and(
    eq(logEntries.venueId, reader.venue.id),
    inArray(logEntries.kind, [...logKindsOf(group)]),
    venueSeesOnly(reader),
    // A refund's amount may hold the tip: those who read no tips never see the line (#222).
    reader.may('records.tips') ? undefined : notInArray(logEntries.kind, [...REFUND_LOG_KINDS]),
  )

/** The entries that ended these rows' payments, for a reader who may see them, by their `seq`. */
async function causesOf(
  tx: ReadTx,
  reader: Reader,
  page: readonly LogRow[],
): Promise<ReadonlyMap<number, LogWhy>> {
  const seqs = page.flatMap((row) => (saysAnEnding(row) ? (row.causeSeq ?? []) : []))
  const causes = new Map<number, LogWhy>()
  if (seqs.length === 0) return causes
  const found = await tx
    .select({
      seq: logEntries.seq,
      at: logEntries.at,
      day: logEntries.serviceDate,
      kind: logEntries.kind,
      reason: logEntries.reason,
      details: logEntries.details,
    })
    .from(logEntries)
    .where(and(logOf(reader, null), inArray(logEntries.seq, [...new Set(seqs)])))
  for (const { seq, at, day, kind, reason, details } of found) {
    const stop = stopOfEntry({ kind, reason, details })
    if (stop === null || day === null) continue
    causes.set(seq, {
      seq,
      kind: stop,
      providerKind: detailText(details, 'providerKind'),
      day,
      at,
    })
  }
  return causes
}

/** These rows as lines, with every name, amount and count a sentence needs. */
async function logLinesOf(
  tx: ReadTx,
  reader: Reader,
  page: readonly LogRow[],
): Promise<readonly LogLine[]> {
  // A payment's amount carries its tip: the tip comes off for those who never see tips (#220).
  const fullNight = reader.may('records.tips')
  const pauseIds = page.flatMap((row) => {
    const id = detailText(row.details, 'pauseId')
    return id === null ? [] : [id]
  })
  const pauseRows =
    pauseIds.length === 0
      ? []
      : await tx
          .select({ id: pauses.id, scope: pauses.scope, targetId: pauses.targetId })
          .from(pauses)
          .where(inArray(pauses.id, pauseIds))
  const pauseOf = new Map(pauseRows.map((pause) => [pause.id, pause]))
  const barIds = [
    ...new Set([
      ...pauseRows.filter((pause) => pause.scope === 'bar').map((pause) => pause.targetId),
      ...page.flatMap((row) => {
        const id = detailText(row.details, 'barId')
        return id === null ? [] : [id]
      }),
    ]),
  ]
  const barNames = new Map<string, string>()
  if (barIds.length > 0) {
    for (const bar of await tx
      .select({ id: bars.id, name: bars.name })
      .from(bars)
      .where(inArray(bars.id, barIds))) {
      barNames.set(bar.id, bar.name)
    }
  }
  const subjectIds = {
    staff: [
      ...new Set(
        page
          .flatMap((r) => [...peopleOf(r.details), detailText(r.details, 'givenBy') ?? []])
          .flat(),
      ),
    ],
    role: [...new Set(page.flatMap((r) => detailText(r.details, 'roleId') ?? []))],
    device: [...new Set(page.flatMap((r) => detailText(r.details, 'deviceId') ?? []))],
  }
  const subjectName = new Map<string, string>()
  if (subjectIds.staff.length > 0) {
    for (const member of await tx
      .select({ id: staffMembers.id, name: staffMembers.displayName })
      .from(staffMembers)
      .where(inArray(staffMembers.id, subjectIds.staff))) {
      subjectName.set(member.id, member.name)
    }
  }
  if (subjectIds.role.length > 0) {
    for (const role of await tx
      .select({ id: roles.id, name: roles.name })
      .from(roles)
      .where(inArray(roles.id, subjectIds.role))) {
      subjectName.set(role.id, role.name)
    }
  }
  if (subjectIds.device.length > 0) {
    for (const device of await tx
      .select({ id: sharedDevices.id, name: sharedDevices.name })
      .from(sharedDevices)
      .where(inArray(sharedDevices.id, subjectIds.device))) {
      subjectName.set(device.id, device.name)
    }
    // A device whose code was issued but never used has no shared device: its code names it.
    const unpaired = subjectIds.device.filter((id) => !subjectName.has(id))
    if (unpaired.length > 0) {
      for (const code of await tx
        .select({ id: devicePairingCodes.deviceId, name: devicePairingCodes.name })
        .from(devicePairingCodes)
        .where(inArray(devicePairingCodes.deviceId, unpaired))) {
        subjectName.set(code.id, code.name)
      }
    }
  }
  const amountsThen = await amountsBeforeStop(
    tx,
    reader.venue.id,
    page.flatMap((row) => row.paymentId ?? []),
  )
  // Only the lines that claim a payment table after the money ask whether anything moved (#1510).
  const moved = await mayHaveMoved(
    { tx },
    page.flatMap((row) =>
      row.kind === 'payment.state' &&
      row.paymentId !== null &&
      typeof row.details.paymentTableId === 'string'
        ? [row.paymentId]
        : [],
    ),
  )
  const names = await whoOf(
    tx,
    page.map((row) => row.actor),
  )
  const itemNames = await publicItemNames(tx, reader.venue.id, [
    ...new Set(page.flatMap((row) => itemIdsOfLine(row.kind, row.details))),
  ])
  const stops = page.flatMap((row) => (stopOfEntry(row) === null ? [] : [row.seq]))
  const ended = countEnded(await endedBy(tx, reader.venue.id, stops, logOf(reader, null)))
  const causes = await causesOf(tx, reader, page)
  const becauses = await becauseOf(tx, reader.venue.id, page)
  const cardsAt = await cardsStopped(tx, reader.venue.id, page, fullNight, becauses)
  const stopOf = (row: LogRow): { readonly stop?: LogStop } => {
    const kind = stopOfEntry(row)
    if (kind === null) return {}
    const payingStopped = row.details[PAYING_STOPPED_DETAIL] === true
    return { stop: { kind, payingStopped, ended: ended.get(row.seq) ?? null } }
  }
  const whyOf = (row: LogRow): { readonly why?: LogWhy } => {
    const why = saysAnEnding(row) ? causes.get(row.causeSeq ?? 0) : undefined
    return why === undefined ? {} : { why }
  }

  return page.map((row): LogLine => {
    const because = becauses.get(row.seq)
    const cards = cardsAt.get(row.seq)
    const pause = pauseOf.get(detailText(row.details, 'pauseId') ?? '')
    const barId = pause?.scope === 'bar' ? pause.targetId : detailText(row.details, 'barId')
    const scopeText = detailText(row.details, 'scope') ?? pause?.scope ?? null
    const isPause = row.kind === 'pause.started' || row.kind === 'pause.lifted'
    const closesAlert = row.kind === 'alert.done' || row.kind === 'alert.cleared'
    const people = peopleOf(row.details)
    // An entry about a tablet names its role too, and is about the tablet.
    const subjectKey = detailText(row.details, 'deviceId') ?? detailText(row.details, 'roleId')
    const sentOrdersOfDay = row.details.sentOrders
    // A line from before a group payment kept only what was charged shows the amount as it was.
    const stop = amountsThen.get(row.paymentId ?? '')
    const then = stop !== undefined && row.seq < stop.seq ? stop : row
    return {
      seq: row.seq,
      at: row.at,
      day: row.day,
      kind: row.kind as LogKind,
      tableId: row.tableId,
      table: row.tableName ?? row.tableNumber ?? null,
      numbered: row.tableName === null && row.tableNumber !== null,
      sentOrderId: row.sentOrderId,
      reference: row.reference ?? null,
      paymentId: row.paymentId,
      songRequestId: row.songRequestId,
      songKind: row.songKind,
      ...songOfPayment(row),
      fromState: row.fromState,
      toState:
        row.kind === 'payment.state'
          ? shownPaymentStep(row.toState, row.details, moved.has(row.paymentId ?? ''))
          : row.toState,
      reason: row.reason,
      who: whoOfSetUp(row, subjectName) ?? names.get(row.actor) ?? RESTRO,
      via: row.via,
      scope: !isPause
        ? null
        : row.tableId !== null || scopeText === 'table'
          ? { kind: 'table', name: null }
          : scopeText === 'bar'
            ? { kind: 'bar', name: barNames.get(barId ?? '') ?? null }
            : scopeText === 'connection'
              ? { kind: 'connection', name: null }
              : { kind: 'venue', name: null },
      cause: row.kind === 'pause.started' ? row.reason : detailText(row.details, 'cause'),
      subject:
        people.flatMap((id) => subjectName.get(id) ?? []).join(', ') ||
        (subjectKey === null ? null : (subjectName.get(subjectKey) ?? null)),
      heldCount: typeof row.details.holdsCount === 'number' ? row.details.holdsCount : null,
      outsideHours: row.kind === 'sitting.opened' && row.details.outsideHours === true,
      codeCount:
        row.kind === 'table_code.revealed' && typeof row.details.count === 'number'
          ? row.details.count
          : null,
      alertCount:
        row.kind === 'alert.raised' && typeof row.details.count === 'number'
          ? row.details.count
          : null,
      ...(row.kind === 'alert.raised' || closesAlert
        ? {
            alertSaid: Object.fromEntries(
              ALERT_SAID.flatMap((key) =>
                row.details[key] === undefined ? [] : [[key, row.details[key]]],
              ),
            ),
          }
        : {}),
      // A refund line names the refund's own amount, not the payment's (#222).
      amountMinor:
        (REFUND_LOG_KINDS as readonly string[]).includes(row.kind) &&
        typeof row.details.amountMinor === 'number'
          ? row.details.amountMinor
          : // What closes an alert moved no money (#1412).
            closesAlert
            ? null
            : fullNight
              ? (then.amountMinor ?? null)
              : withoutTipMinor(then.amountMinor ?? null, then.tipMinor ?? 0),
      providerKind:
        detailText(row.details, 'providerKind') ??
        (PAYMENT_SAID_KINDS.includes(row.kind) ? row.paymentProvider : null),
      ...(row.kind === 'payment_account.removed'
        ? { earlierAccount: row.details.account === 'earlier' }
        : {}),
      sentOrdersOfDay: typeof sentOrdersOfDay === 'number' ? sentOrdersOfDay : null,
      openBills:
        row.kind === 'night.closed' && typeof row.details.openBills === 'number'
          ? row.details.openBills
          : null,
      callKinds: callKindsOf(row.kind, row.details),
      settingKeys:
        row.kind === 'settings.changed'
          ? (detailText(row.details, 'keys')
              ?.split(',')
              .filter((key) => key !== '') ?? [])
          : [],
      items: itemIdsOfLine(row.kind, row.details).map((id) => itemNames.get(id) ?? null),
      failure:
        row.kind === 'pause.started' && scopeText === 'connection'
          ? failureView(failureOfLogDetails(row.details), reader.operator)
          : null,
      ...setUpOf(row, subjectName),
      ...stopOf(row),
      ...whyOf(row),
      ...(because === undefined ? {} : { because }),
      ...(cards === undefined ? {} : { cards }),
    }
  })
}

/**
 * The Log of one service day, newest first, for `records.log`. The kinds the venue never sees
 * (`lease.taken_over`, `payment.hold_unread`) are left out. Search and the kind filter cover the whole day.
 */
export async function readLog(
  pool: DbPool,
  input: ReadInput & {
    readonly day?: string
    readonly search?: string
    readonly group?: string
    readonly limit?: number
    /** An entry to read down to, whatever the limit (#1290): what a payment's "Why" opens. */
    readonly reach?: number
  },
): Promise<
  | { readonly ok: true; readonly access: NightAccess; readonly page: LogPage }
  | { readonly ok: false; readonly code: NightRefusal }
> {
  return withTenant(pool, input.tenantId, async (tx) => {
    const opened = await open(tx, input)
    if (!opened.ok) return opened
    const { reader } = opened
    if (!reader.may('records.log')) return { ok: false, code: 'permission_denied' } as const
    const day = dayOf(input.day, reader.today)
    const group: LogGroup | null = isLogGroup(input.group) ? input.group : null
    const q = (input.search ?? '').trim()
    const byRef = q !== '' && reader.may('payments.find')
    const asked = and(
      logOf(reader, group),
      // Said again where the Log's own columns are, so a search too is read by the indexes (#1553):
      // the other half of the condition names a column of the joined payment.
      byRef
        ? or(
            eq(logEntries.serviceDate, day),
            sql`${logEntries.paymentId} = any(array(select ${payments.id} from ${payments}
              where ${payments.providerPaymentRef} = ${q}))`,
          )
        : undefined,
      or(
        and(
          eq(logEntries.serviceDate, day),
          q === ''
            ? undefined
            : or(
                ilike(sentOrders.reference, `${like(q)}%`),
                ilike(venueTables.number, `${like(q)}%`),
                ilike(venueTables.name, `%${like(q)}%`),
              ),
        ),
        // The provider's payment id, typed exactly, which the provider's dispute shows: it
        // finds the payment on any day of the venue (log 5.14).
        byRef ? eq(payments.providerPaymentRef, q) : undefined,
      ),
    )
    const down = input.reach === undefined ? 0 : await rowsDownTo(tx, asked, input.reach)
    const limit = Math.min(Math.max(input.limit ?? PAGE_SIZE, down, 1), MAX_ROWS)
    const found = await logRows(tx)
      .where(asked)
      .orderBy(desc(logEntries.seq))
      .limit(limit + 1)

    const days = await logDays(tx, reader)

    return {
      ok: true,
      access: accessOf(reader),
      page: {
        day,
        today: day === reader.today,
        hasMore: found.length > limit,
        days,
        rows: await logLinesOf(tx, reader, found.slice(0, limit)),
      },
    } as const
  })
}

/**
 * The newest 60 service days the venue's Log has a line of for this reader, newest first. Each is
 * found from the one before it by the index, so the cost is the days', not the lines' (#1553). An
 * entry of a venue always has its day; only the organisation's own have none.
 */
async function logDays(tx: ReadTx, reader: Reader): Promise<string[]> {
  const newest = (older: SQL | undefined) =>
    sql`(select ${logEntries.serviceDate} from ${logEntries}
      where ${and(eq(logEntries.venueId, reader.venue.id), venueSeesOnly(reader), older)}
      order by ${logEntries.serviceDate} desc limit 1)`
  const found = await tx.execute<{ day: string }>(sql`
    with recursive found(day) as (
      select ${newest(isNotNull(logEntries.serviceDate))}
      union all
      select ${newest(sql`${logEntries.serviceDate} < found.day`)} from found
      where found.day is not null
    )
    select day::text as day from found where day is not null limit 60`)
  return found.rows.map((row) => row.day)
}

/** How many rows a read must hold to reach this entry, or 0 where it is none of them. */
async function rowsDownTo(tx: ReadTx, asked: SQL | undefined, seq: number): Promise<number> {
  const [counted] = await tx
    .select({
      rows: sql<number>`count(*)::int`,
      there: sql<boolean>`coalesce(bool_or(${logEntries.seq} = ${seq}), false)`,
    })
    .from(logEntries)
    .leftJoin(venueTables, eq(venueTables.id, logEntries.tableId))
    .leftJoin(sentOrders, eq(sentOrders.id, logEntries.sentOrderId))
    .leftJoin(payments, eq(payments.id, logEntries.paymentId))
    .where(and(asked, sql`${logEntries.seq} >= ${seq}`))
  return counted?.there === true ? counted.rows : 0
}

/** What the provider said of these rows' payments once they had ended, oldest first. */
async function laterAnswersOf(
  tx: ReadTx,
  reader: Reader,
  rows: readonly LogRow[],
): Promise<ReadonlyMap<string, readonly LaterAnswer[]>> {
  const said = new Map<string, LaterAnswer[]>()
  const ids = rows.flatMap((row) => row.paymentId ?? [])
  if (ids.length === 0) return said
  const found = await tx
    .select({
      paymentId: logEntries.paymentId,
      answer: logEntries.toState,
      details: logEntries.details,
      at: logEntries.at,
      day: logEntries.serviceDate,
    })
    .from(logEntries)
    .where(
      and(
        logOf(reader, null),
        eq(logEntries.kind, LATE_ANSWER_KIND),
        inArray(logEntries.paymentId, [...new Set(ids)]),
      ),
    )
    .orderBy(asc(logEntries.seq))
  for (const { paymentId, answer, details, at, day } of found) {
    if (paymentId === null || (answer !== 'charged' && answer !== 'not_charged')) continue
    const providerKind = detailText(details, 'providerKind')
    const its = said.get(paymentId) ?? []
    said.set(paymentId, [...its, { charged: answer === 'charged', providerKind, at, day }])
  }
  return said
}

/** The payments one entry ended, each by the entry that ended it, and the day of the entry itself. */
export interface LogEnded {
  /** Null where the reader sees no such entry. */
  readonly day: string | null
  readonly rows: readonly LogLine[]
}

/**
 * The payments an entry of the Log ended (#1290), newest ending first, whatever service day they
 * ended on: exactly those its count counts. For `records.log`, and only for an entry this reader may
 * see at this venue; any other `seq` finds nothing.
 */
export async function readLogEnded(
  pool: DbPool,
  input: ReadInput & { readonly seq: number },
): Promise<
  | { readonly ok: true; readonly access: NightAccess; readonly ended: LogEnded }
  | { readonly ok: false; readonly code: NightRefusal }
> {
  return withTenant(pool, input.tenantId, async (tx) => {
    const opened = await open(tx, input)
    if (!opened.ok) return opened
    const { reader } = opened
    if (!reader.may('records.log')) return { ok: false, code: 'permission_denied' } as const
    const access = accessOf(reader)
    const [cause] = await tx
      .select({
        day: logEntries.serviceDate,
        kind: logEntries.kind,
        reason: logEntries.reason,
        details: logEntries.details,
      })
      .from(logEntries)
      .where(and(logOf(reader, null), eq(logEntries.seq, input.seq)))
    if (cause === undefined || stopOfEntry(cause) === null) {
      return { ok: true, access, ended: { day: null, rows: [] } } as const
    }
    const seqs = (await endedBy(tx, reader.venue.id, [input.seq], logOf(reader, null))).map(
      (entry) => entry.seq,
    )
    const rows =
      seqs.length === 0
        ? []
        : await logRows(tx)
            .where(and(logOf(reader, null), inArray(logEntries.seq, seqs)))
            .orderBy(desc(logEntries.seq))
    const said = await laterAnswersOf(tx, reader, rows)
    const lines = await logLinesOf(tx, reader, rows)
    const ended = {
      day: cause.day,
      rows: lines.map((line) => {
        const laterAnswers = said.get(line.paymentId ?? '')
        return laterAnswers === undefined ? line : { ...line, laterAnswers }
      }),
    }
    return { ok: true, access, ended } as const
  })
}

// ───────────────────────────── the end of the night ─────────────────────────────

/** A problem the end of the night lists (section 1): an Unconfirmed sent order. */
export interface NightFixRow {
  readonly alertId: string | null
  readonly sentOrderId: string
  readonly reference: string
  readonly tableId: string
  readonly table: string
  readonly numbered: boolean
  readonly items: readonly {
    readonly name: string
    readonly options: readonly string[]
    readonly qty: number
  }[]
  /** When it was raised, for "N min ago". */
  readonly at: Date
  readonly sentAt: Date | null
  readonly billBeforeMinor: number | null
  readonly landedAt: Date | null
  /** Set once answered; an answered problem is listed on an earlier night only. */
  readonly answer: SentOrderRow['answer']
}

/** What part 2 fills in: carried only for `records.money` (it holds the tips), counted live or from the close. */
export interface NightMoney {
  readonly payments: number
  readonly capturedMinor: number
  readonly tipMinor: number
  /** Payments that carried a tip; null on a night closed before it was counted (unknown). */
  readonly paymentsTipped: number | null
  /** Payments left `unconfirmed` and what they hold on cards (#115): answered after the close. */
  readonly paymentsUnconfirmed: number
  readonly unconfirmedMinor: number
}

/** The end of one service day. */
export interface NightRead {
  readonly day: string
  /** Service days with records, newest first, for the picker. */
  readonly days: readonly string[]
  readonly today: boolean
  readonly hasService: boolean
  /** The hour the service day ends (`HH:mm`, the venue's zone). */
  readonly dayEndsAt: string
  /** When the day was closed (`service_days`), or null while it runs or before the worker closes it. */
  readonly closedAt: Date | null
  /** Staff ended this night (`reservation_nights.closed_at`): nothing ends it again. */
  readonly ended: boolean
  /** When staff ended it (`reservation_nights.closed_at`); null while it has not been ended. */
  readonly endedAt: Date | null
  /** `records.tips`: the tips, and the sections whose amounts hold them. */
  readonly full: boolean
  readonly fix: readonly NightFixRow[]
  readonly sent: {
    readonly counts: SentOrderPage['counts']
    /** The ones that never reached the bill, newest first (the first page). */
    readonly notAdded: SentOrderPage
  }
  /**
   * Part 1's totals: no payments, no tips. The phone's funnel (#358) is in them; on a
   * night closed before it was written each of its numbers is null, unknown and never 0.
   */
  readonly totals: Omit<
    ReadServiceDayTotals,
    | 'payments'
    | 'capturedMinor'
    | 'tipMinor'
    | 'paymentsTipped'
    | 'paymentsUnconfirmed'
    | 'unconfirmedMinor'
  >
  readonly money: NightMoney | null
  /**
   * The door's counts (D144 §3, #408): no money in them. Null when the venue does not
   * work reservations (no saved settings and nothing on this night).
   */
  readonly reservations: NightReservations | null
}

/** The night's reservation group: D144's counts and its no-show rate. */
export interface NightReservations extends ReservationCounts {
  /** Whole percent, or null when no booking was due to arrive or fail to. */
  readonly noShowRate: number | null
  /**
   * The rest of the door (#360). A key is null where it is unknown: a night closed before it was
   * written, or a median with nothing to measure. `resPrepayMinor` names money, so it is null for a
   * reader without `records.tips`, as the tips are.
   */
  readonly door: {
    readonly [K in keyof ReservationDoor]: ReservationDoor[K] | null
  }
}

/** True when the reader may read the end of this night: an earlier one is a permission of its own. */
export function readsNightOf(reader: Pick<Reader, 'may' | 'today'>, day: string): boolean {
  return reader.may('records.night') && (day === reader.today || reader.may('records.past'))
}

/** The service day's totals: the closed day's, written once, else counted now. */
async function totalsOfDay(
  tx: ReadTx,
  venueId: string,
  day: string,
): Promise<{
  readonly totals: ReadServiceDayTotals
  readonly closedAt: Date | null
  readonly written: Readonly<Record<string, unknown>> | null
}> {
  const [closed] = await tx
    .select({ totals: serviceDays.totals, closedAt: serviceDays.closedAt })
    .from(serviceDays)
    .where(and(eq(serviceDays.venueId, venueId), eq(serviceDays.serviceDate, day)))
  if (closed === undefined)
    return { totals: await serviceDayTotals(tx, venueId, day), closedAt: null, written: null }
  // What the close wrote, and only that: a key an older close didn't write reads as unknown
  // (`null`), and the live count fills no gap in a closed day (#358).
  return {
    totals: readStoredTotals(closed.totals),
    closedAt: closed.closedAt,
    written: closed.totals,
  }
}

/**
 * The door's counts of `day`: a closed night's written ones (a night closed before they were
 * written is counted from the rows, which never expire), else counted now.
 */
async function reservationsOfDay(
  tx: ReadTx,
  venueId: string,
  day: string,
  closedTotals: Readonly<Record<string, unknown>> | null,
  full: boolean,
): Promise<NightReservations | null> {
  const stored = closedTotals === null ? null : storedReservationCounts(closedTotals)
  const live = stored === null ? await reservationCounts(tx, venueId, day) : null
  const counts = Object.fromEntries(
    RESERVATION_COUNT_KEYS.map((key) => [key, (stored ?? live)?.[key]]),
  ) as unknown as ReservationCounts
  // A night still open is counted now; a closed one reads what its close wrote, and a key it never
  // wrote is unknown (the live count fills no gap in a closed night, #358).
  const door =
    closedTotals === null && live !== null ? live : storedReservationDoor(closedTotals ?? {})
  const [settings] = await tx
    .select({ venueId: reservationSettings.venueId })
    .from(reservationSettings)
    .where(eq(reservationSettings.venueId, venueId))
  const any = Object.values(counts).some((value) => value > 0)
  if (settings === undefined && !any) return null
  return {
    ...counts,
    noShowRate: noShowRatePercent(counts),
    // The prepayment's money is `records.tips`', with the tips: the key never reaches a reader
    // without it, whatever the stored or live source.
    door: {
      ...Object.fromEntries(RESERVATION_DOOR_KEYS.map((key) => [key, door[key]])),
      resPrepayMinor: full ? door.resPrepayMinor : null,
    } as unknown as ReservationDoor,
  }
}

/** The end of the night for one service day (`day`, default today). */
export async function readNight(
  pool: DbPool,
  input: ReadInput & { readonly day?: string },
): Promise<
  | { readonly ok: true; readonly access: NightAccess; readonly night: NightRead }
  | { readonly ok: false; readonly code: NightRefusal }
> {
  return withTenant(pool, input.tenantId, async (tx) => {
    const opened = await open(tx, input)
    if (!opened.ok) return opened
    const { reader } = opened
    const day = dayOf(input.day, reader.today)
    if (!readsNightOf(reader, day)) return { ok: false, code: 'permission_denied' } as const
    const today = day === reader.today
    const { venue } = reader

    const { totals, closedAt, written } = await totalsOfDay(tx, venue.id, day)
    const [record] = await tx
      .select({ closedAt: reservationNights.closedAt })
      .from(reservationNights)
      .where(and(eq(reservationNights.venueId, venue.id), eq(reservationNights.serviceDate, day)))
    const reservations = await reservationsOfDay(
      tx,
      venue.id,
      day,
      written,
      reader.may('records.tips'),
    )
    const sent = await sentOrderPage(tx, reader, {
      day,
      search: '',
      notAddedOnly: true,
      // The ones that did not reach the bill always show, however many (plan §5 "Many").
      limit: MAX_ROWS,
    })

    // Section 1: an Unconfirmed sent order; on an earlier night also the ones answered since.
    const problems = await tx
      .select({
        id: sentOrders.id,
        reference: sentOrders.reference,
        tableId: sentOrders.tableId,
        tableName: venueTables.name,
        tableNumber: venueTables.number,
        lines: sentOrders.lines,
        billBeforeMinor: sentOrders.billBeforeMinor,
        sentAt: sentOrders.sentAt,
        createdAt: sentOrders.createdAt,
        state: sentOrders.state,
        reason: sentOrders.reason,
      })
      .from(sentOrders)
      .innerJoin(venueTables, eq(venueTables.id, sentOrders.tableId))
      .where(
        and(
          eq(sentOrders.venueId, venue.id),
          eq(sentOrders.serviceDate, day),
          // A pay-first sent order is answered through its payment (#113), which To fix lists itself.
          eq(sentOrders.kind, 'on_bill'),
          today
            ? eq(sentOrders.state, 'unconfirmed')
            : or(
                eq(sentOrders.state, 'unconfirmed'),
                inArray(sentOrders.reason, Object.keys(ANSWER_REASONS)),
              ),
        ),
      )
      .orderBy(asc(sentOrders.createdAt), asc(sentOrders.id))
      .limit(MAX_ROWS)
    const problemIds = problems.map((row) => row.id)
    const alertRows =
      problemIds.length === 0
        ? []
        : await tx
            .select({ id: alerts.id, subjectId: alerts.subjectId, raisedAt: alerts.raisedAt })
            .from(alerts)
            .where(
              and(
                eq(alerts.venueId, venue.id),
                eq(alerts.kind, 'order_unconfirmed'),
                inArray(alerts.subjectId, problemIds),
              ),
            )
    const alertOf = new Map(alertRows.map((row) => [row.subjectId, row]))
    const steps =
      problemIds.length === 0
        ? []
        : await tx
            .select({
              sentOrderId: logEntries.sentOrderId,
              kind: logEntries.kind,
              reason: logEntries.reason,
              at: logEntries.at,
              actor: logEntries.actor,
              via: logEntries.via,
            })
            .from(logEntries)
            .where(
              and(
                inArray(logEntries.sentOrderId, problemIds),
                inArray(logEntries.kind, ['sent_order.state', 'sent_order.landed_late']),
              ),
            )
            .orderBy(asc(logEntries.seq))
    const landed = new Map<string, Date>()
    const answeredBy = new Map<string, (typeof steps)[number]>()
    for (const step of steps) {
      if (step.sentOrderId === null) continue
      if (step.kind === 'sent_order.landed_late') landed.set(step.sentOrderId, step.at)
      else if (step.reason !== null && Object.hasOwn(ANSWER_REASONS, step.reason)) {
        answeredBy.set(step.sentOrderId, step)
      }
    }
    const names = await whoOf(
      tx,
      [...answeredBy.values()].map((step) => step.actor),
    )
    const fix = problems.map((row): NightFixRow => {
      const step = answeredBy.get(row.id)
      const answer =
        row.state === 'unconfirmed' || step === undefined || step.reason === null
          ? null
          : {
              answer: ANSWER_REASONS[step.reason as keyof typeof ANSWER_REASONS],
              who: names.get(step.actor) ?? RESTRO,
              via: step.via,
            }
      return {
        alertId: alertOf.get(row.id)?.id ?? null,
        sentOrderId: row.id,
        reference: row.reference,
        tableId: row.tableId,
        table: row.tableName ?? row.tableNumber ?? '',
        numbered: row.tableName === null && row.tableNumber !== null,
        items: sentOrderLinesOf(row.lines).map((line) => ({
          name: line.name,
          options: line.optionNames,
          qty: line.qty,
        })),
        at: alertOf.get(row.id)?.raisedAt ?? row.createdAt,
        sentAt: row.sentAt,
        billBeforeMinor: row.billBeforeMinor,
        landedAt: landed.get(row.id) ?? null,
        answer,
      }
    })

    const {
      payments: paymentCount,
      capturedMinor,
      tipMinor,
      paymentsTipped,
      paymentsUnconfirmed,
      unconfirmedMinor,
      ...part1
    } = totals
    const dayList = await tx.execute<{ day: string }>(sql`
      select day::text as day from (
        select service_date as day from restro.service_days where venue_id = ${venue.id}
        union select service_date from restro.sent_orders where venue_id = ${venue.id}
      ) days order by day desc limit 60`)
    return {
      ok: true,
      access: accessOf(reader),
      night: {
        days: dayList.rows.map((row) => row.day),
        day,
        today,
        hasService:
          totals.sittings +
            totals.sentOrders +
            totals.waiterCalls +
            totals.alerts +
            totals.pauses +
            paymentCount >
          0,
        dayEndsAt: venue.dayEndsAt,
        closedAt,
        ended: record?.closedAt != null,
        endedAt: record?.closedAt ?? null,
        full: reader.may('records.tips'),
        fix,
        sent: { counts: sent.counts, notAdded: sent },
        totals: part1,
        reservations,
        money: reader.may('records.money')
          ? {
              payments: paymentCount,
              capturedMinor,
              tipMinor,
              paymentsTipped,
              paymentsUnconfirmed,
              unconfirmedMinor,
            }
          : null,
      },
    } as const
  })
}

// ──────────────────────── the message at the service day's close ────────────────────────

/** What the Telegram message at a day's close needs: counts and the problems, nothing personal. */
export interface NightReport {
  readonly venueName: string
  readonly day: string
  readonly settings: Record<string, unknown>
  readonly defaultLocale: string
  readonly sentOrders: number
  readonly added: number
  readonly notSent: number
  readonly unconfirmed: number
  /** Sent orders still Unconfirmed, with their table's name and number (the caller words it). */
  readonly fix: readonly {
    readonly reference: string
    readonly name: string | null
    readonly number: string | null
  }[]
}

/**
 * The report of a closed day, for the worker (no actor: it reads its own tenant's counts). Null
 * when the venue or the day's `service_days` row is gone.
 */
export async function readNightReport(
  pool: DbPool,
  input: {
    readonly tenantId: string
    readonly venueId: string
    readonly day: string
  },
): Promise<NightReport | null> {
  return withTenant(pool, input.tenantId, async (tx) => {
    const [venue] = await tx.select().from(venues).where(eq(venues.id, input.venueId))
    if (venue === undefined) return null
    const [closed] = await tx
      .select({ totals: serviceDays.totals })
      .from(serviceDays)
      .where(and(eq(serviceDays.venueId, venue.id), eq(serviceDays.serviceDate, input.day)))
    if (closed === undefined) return null
    const rows = await tx
      .select({
        reference: sentOrders.reference,
        name: venueTables.name,
        number: venueTables.number,
      })
      .from(sentOrders)
      .innerJoin(venueTables, eq(venueTables.id, sentOrders.tableId))
      .where(
        and(
          eq(sentOrders.venueId, venue.id),
          eq(sentOrders.serviceDate, input.day),
          eq(sentOrders.kind, 'on_bill'),
          eq(sentOrders.state, 'unconfirmed'),
        ),
      )
      .orderBy(asc(sentOrders.createdAt), asc(sentOrders.id))
      .limit(MAX_ROWS)
    const count = (key: string) => Number(closed.totals[key] ?? 0)
    return {
      venueName: venue.name,
      day: input.day,
      settings: venue.settings,
      defaultLocale: venue.defaultLocale,
      sentOrders: count('sentOrders'),
      added: count('sentOrdersAdded'),
      notSent: count('sentOrdersNotSent'),
      unconfirmed: count('sentOrdersUnconfirmed'),
      fix: rows.map((row) => ({ reference: row.reference, name: row.name, number: row.number })),
    }
  })
}

// ───────────────────────────── the export of a date range ─────────────────────────────

/** The longest range an export may span in service days: 18 months of records, and a margin. */
export const MAX_EXPORT_DAYS = 600

/** What an export of a date range reads. */
export interface ExportDays {
  readonly access: NightAccess
  /** Service days of the range with at least one sent order, oldest first. */
  readonly sentDays: readonly string[]
  /** Service days of the range with at least one Log line the venue sees, oldest first. */
  readonly logDays: readonly string[]
}

/**
 * Which service days of `from`…`to` (both included) hold something to export (#87; plan
 * `2026-10-27-settings-alerts-export-plan.md` §B), for whoever passed the check of `records.export`;
 * the screens' own readers then fill each day. A day the venue no longer keeps simply has nothing: a wider range downloads what is held.
 */
export async function readExportDays(
  pool: DbPool,
  can: Can<'records.export'>,
  input: ReadInput & { readonly from: string; readonly to: string },
): Promise<
  | ({ readonly ok: true } & ExportDays)
  | { readonly ok: false; readonly code: NightRefusal | 'invalid_range' }
> {
  return withTenant(pool, input.tenantId, async (tx) => {
    const opened = await open(tx, input)
    if (!opened.ok) return opened
    const { reader } = opened
    if (!proves(can, 'records.export', { tenantId: input.tenantId, venueId: input.venueId })) {
      return { ok: false, code: 'permission_denied' } as const
    }
    const { from, to } = input
    const span = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000
    if (!DAY.test(from) || !DAY.test(to) || !(span >= 0 && span < MAX_EXPORT_DAYS)) {
      return { ok: false, code: 'invalid_range' } as const
    }
    const sent = await tx
      .selectDistinct({ day: sentOrders.serviceDate })
      .from(sentOrders)
      .where(
        and(
          eq(sentOrders.venueId, reader.venue.id),
          sql`${sentOrders.serviceDate} >= ${from} and ${sentOrders.serviceDate} <= ${to}`,
        ),
      )
      .orderBy(asc(sentOrders.serviceDate))
    const log = await tx
      .selectDistinct({ day: logEntries.serviceDate })
      .from(logEntries)
      .where(
        and(
          eq(logEntries.venueId, reader.venue.id),
          inArray(logEntries.kind, [...logKindsOf(null)]),
          venueSeesOnly(reader),
          sql`${logEntries.serviceDate} >= ${from} and ${logEntries.serviceDate} <= ${to}`,
        ),
      )
      .orderBy(asc(logEntries.serviceDate))
    return {
      ok: true,
      access: accessOf(reader),
      sentDays: sent.map((row) => row.day),
      logDays: log.flatMap((row) => row.day ?? []),
    } as const
  })
}
