// The Log appender (D120, D122 §7; design §4; spec #64, 14). Every state change of a sent order,
// sitting, pause, alert, waiter call, setting, role and permission is one append-only row of
// `log_entries`. Each kind has its retention class fixed here, so a writer can't keep a guard
// change for 31 days or a night's detail for 18 months: `night` entries go after 31 days, `record`
// entries (guard and permission changes) after 18 months. The purge compares the class and the
// service day only; an organisation's entry has no service day, so there it compares the time.
//
// `appendLogEntry` is also the one crossing the write-target guard allows from the menu side: a
// menu-side writer whose change the Log must show calls it inside its own transaction with its
// own provenance (design §2.6).

import { logEntries } from '@restro/db'
import type { WriteTx } from '@restro/db/write'
import { z } from 'zod'

import { idSchema, isId } from '../ids'
import { serviceDate } from '../service-day'
import { type Provenance, VIA_VALUES, type Via } from './context'

/** How long a Log entry is kept (D122 §7, §9). */
export type LogRetention = 'night' | 'record'

/** Days a `night` entry is kept after its service day. */
export const NIGHT_RETENTION_DAYS = 31

/** Months a `record` entry is kept after its service day. */
export const RECORD_RETENTION_MONTHS = 18

/**
 * The Log's kinds and their retention class. A ticket that logs a new kind adds it here; a kind
 * moves from `night` to `record` only, never back (it would erase a record early).
 */
export const LOG_KINDS = {
  'sitting.opened': 'night',
  'sitting.ended': 'night',
  'sent_order.state': 'night',
  // An Unconfirmed sent order found on the POS bill by a later reading (#135).
  'sent_order.landed_late': 'night',
  // An empty bill whose items were paid from the phones: gone after Restro's own call, or left for
  // staff to close (#1465).
  'bill.closed': 'night',
  'bill.left_open': 'night',
  'pause.started': 'night',
  'pause.lifted': 'night',
  'alert.raised': 'night',
  'alert.done': 'night',
  // The day's close cleared an alert nobody answered (#162).
  'alert.cleared': 'night',
  'waiter_call.called': 'night',
  'waiter_call.done': 'night',
  'waiter_call.lapsed': 'night',
  // A paid receipt marked Brought, or put back by Undo (#200).
  'receipt.brought': 'night',
  // An item marked sold out for the night, or put back on sale, by whoever reviews orders
  // (D147, #437). The mark lapses with the service day, so its entry is the night’s.
  'sold_out.marked': 'night',
  'sold_out.cleared': 'night',
  'lease.taken_over': 'night',
  'service_day.closed': 'night',
  'guard.tripped': 'record',
  // The provider refused Restro's access and paying paused (#1290): the cause as the reason, and
  // what the proof's reads answered.
  'paying.stopped': 'record',
  'settings.changed': 'record',
  /**
   * The provider said, or a read proved, that Restro's access to an account of the venue is gone
   * for good (#1290, D213): `access_removed`, or `account_closed`. One entry per removal, of the
   * current account, a disconnected one or an earlier one (`account` in its details), and never
   * the account's own reference (rule 3). The payments it ended point at it by `cause_seq`.
   */
  'payment_account.removed': 'record',
  'role.changed': 'record',
  'assignment.changed': 'record',
  'staff.changed': 'record',
  'pin.changed': 'record',
  'pin.revealed': 'record',
  'device.changed': 'record',
  'table_code.reissued': 'record',
  'table_code.revealed': 'record',
  // A payment's route (#111): held, moved, closed, captured, released, unconfirmed, capture failed,
  // and the staff's answers to an unconfirmed close. Money records, kept with the payment.
  'payment.state': 'record',
  'payment.answered': 'record',
  /**
   * The provider's answer about a payment that had already ended (#1290, D213): `charged` or
   * `not_charged`. The payment stays as it ended. One entry per payment and answer.
   */
  'payment.late_answer': 'record',
  // A hold the last check could not read (RR-18): the count that bounds its tries.
  'payment.hold_unread': 'record',
  // One guest's hold of a group payment (#543): asked, held, let go, captured or not. The money
  // record of each card under its payment; the payment's own steps are `payment.state`.
  'payment.hold': 'record',
  /**
   * What a reading of the POS said of the items a stopped payment left on its payment table (#1290):
   * a `LinesReading` as its reason, the first time and again when it changes. `back` freed them.
   */
  'payment.lines_checked': 'record',
  /**
   * Why Restro could not end a payment by itself after its account was removed (#1290): one of
   * `NOT_ENDED_CODES` as its reason, once per payment, code and removal (`cause_seq`).
   */
  'payment.not_ended': 'record',
  /**
   * Restro's team was told of a payment (#1290): that it is not moving on, or that a card was charged
   * and Restro could not record it (`TEAM_TOLD_REASONS`), with its state and the last call as codes.
   */
  'payment.team_told': 'record',
  // A refund the venue made in its provider's dashboard, read back (lg_pay_refund), its storno
  // done or put back (lg_pay_storno), and a dispute opened or closed (lg_pay_dispute) (#222).
  'payment.refund_seen': 'record',
  // Restro's own refund of a line staff marked "Not served" (148): asked by a person, then sent.
  'payment.refund_requested': 'record',
  'payment.refund_sent': 'record',
  'payment.storno': 'record',
  // A refund that did not go through, seen by a manager or owner, or put back (#234).
  'payment.refund_failed_seen': 'record',
  // A refund whose result nobody knows (#1290): Restro says so, a person answers or takes it back,
  // and a person says that no receipt was printed for money that went back.
  'payment.refund_unknown': 'record',
  'payment.refund_answered': 'record',
  'payment.no_receipt': 'record',
  'payment.dispute': 'record',
  // Reservations (#323; D141: one Log for the night, readable by night and by reservation, and
  // never a guest's contact details). Tonight's own moves are the night's; what outlives the
  // night — the plan, the spots, the settings and the guest records — is a record, as every other
  // settings change here is.
  'reservation.created': 'night',
  'reservation.changed': 'night',
  'reservation.status': 'night',
  'reservation.spots': 'night',
  'reservation.restored': 'night',
  // The pay rule a party carries (#334; D135, D122 §7): a `record`, like every other level's
  // change, because it is a guard over the money and the club must still be able to read who set
  // it months later.
  'reservation.pay_rule': 'record',
  // A booking's prepayment asked, held, taken, released or changed (#582; D136).
  'reservation.prepayment': 'record',
  // A prepayment's receipt (#585; D175): issued by the POS, due at the till, its number typed.
  // A kind of its own: the "Prepayment taken" email checks that its entry is still the latest
  // `reservation.prepayment` one. A money record, kept with the payment.
  'prepayment.receipt': 'record',
  // The money on a booking (#584; D136): recorded by hand, how it came, and whether it was kept or
  // given back, at cancel or delete, or by a refund the venue made in its provider's dashboard.
  'reservation.money': 'record',
  'night.closed': 'night',
  'night.swept': 'night',
  'plan.changed': 'record',
  'spot.changed': 'record',
  'reservation_settings.changed': 'record',
  'guest.changed': 'record',
  // What was erased and when, for the audit D140 asks for; never what was erased (the name, the
  // number). The entry names the guest's own id, which points at an emptied record.
  'guest.erased': 'record',
  // Song requests (#521; D162 to D171). Every entry about one request is a `record`, because each
  // of them is about money: what was asked, what each guest paid, and how it ended. None of
  // them ever carries the guest's session, his name or a greeting's words — the request's id and a
  // code, nothing else (D111, rule 3).
  'song_request.asked': 'record',
  'song_request.supported': 'record',
  // Where the request went, as `fromState` to `toState` over `SONG_REQUEST_STATUSES`: this is what
  // tells a withdrawal, a refusal, the ninety-minute release and the night's sweep apart, each
  // with its own reason code.
  'song_request.status': 'record',
  // One guest's money: held, captured at the play-mark, or released (D163). A release is never
  // written here as a refund, and the refund kinds above are never written by a song command: a
  // released hold was never captured, so there is nothing to refund (decision log row 1.18).
  'song_request.money': 'record',
  // A guest's report on his own request, filed, being looked at, or closed with a reply (#530,
  // row 1.18). The reason's code and the state only: never the reply's words.
  'song_request.report': 'record',
  // The venue's door to new requests, opened or closed, by a person or by the automatic stop
  // (D168): the night's own, like every other pause of a night.
  'songs.door': 'night',
  // The night's end released every request still held (decision log row 1.13).
  'songs.night_end': 'night',
  'song_settings.changed': 'record',
  // What Restro's team changed at the venue where the change itself stores nobody (D211, #1226;
  // `restro-trace.ts`): the part it touched as the reason (`CHANGED_PARTS`), and the venue made,
  // deleted or brought back. Written for the team only, never for the venue's own people. Each time
  // the team enters the organisation is a line too, in every one of its venues.
  'restro.entered': 'record',
  'restro.changed': 'record',
  'restro.venue_created': 'record',
  'restro.venue_deleted': 'record',
  'restro.venue_restored': 'record',
} as const satisfies Record<string, LogRetention>

/** One kind of Log entry. */
export type LogKind = keyof typeof LOG_KINDS

/** The retention class of a kind. */
export function retentionOf(kind: LogKind): LogRetention {
  return LOG_KINDS[kind]
}

/** A state or reason as the Log keeps it: a short code, never free text. */
const CodeSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)

/**
 * An entry's details: flat facts with short keys. Never a note, never guest data, never a POS id
 * (rule 3); the Log shows Restro's ids and codes.
 */
const LogDetailsSchema = z.record(
  z.string().regex(/^[a-z][A-Za-z0-9]{0,39}$/),
  z.union([z.string().max(200), z.number(), z.boolean(), z.null()]),
)

/**
 * What a payment's amount and tip were before the entry's own move changed them (#1290: a group
 * payment stopped with some cards charged keeps only what was charged). The Log shows the payment's
 * earlier entries with these amounts, as they were then.
 */
export const AMOUNT_BEFORE_DETAIL = 'amountBeforeMinor'
export const TIP_BEFORE_DETAIL = 'tipBeforeMinor'

/**
 * On an entry of what stops paying (#1290): card payments were on until then, so they stopped because
 * of it. Absent where they were already off, and on entries from before it was kept.
 */
export const PAYING_STOPPED_DETAIL = 'payingStopped'

/** The details of a payment's alert that choose its words (`alertMessage`), kept on the Log's line. */
export const ALERT_SAID = [
  'reason',
  'outcome',
  'billClosed',
  'step',
  'code',
  'receiptNotKnown',
] as const

/** What a writer logs; the appender adds the venue, the day, the time and the provenance. */
export const LogEntryInputSchema = z.strictObject({
  kind: z.enum(Object.keys(LOG_KINDS) as [LogKind, ...LogKind[]]),
  sentOrderId: idSchema('so').optional(),
  paymentId: idSchema('py').optional(),
  tableId: idSchema('tb').optional(),
  sittingId: idSchema('st').optional(),
  /** The reservation this entry is about (D141): every reservation entry names it. */
  reservationId: idSchema('rv').optional(),
  /** The guest record this entry is about (D140): the id alone, never what it held. */
  guestId: idSchema('gu').optional(),
  /**
   * The song request this entry is about (#521): every song-request entry names it, so a night can
   * be read either way around. The id alone — never the guest's session, his name or a greeting.
   */
  songRequestId: idSchema('sq').optional(),
  fromState: CodeSchema.optional(),
  toState: CodeSchema.optional(),
  reason: CodeSchema.optional(),
  /** The entry of what stopped or ended this payment (#1290, `stop-cause.ts`): the same venue's. */
  causeSeq: z.number().int().positive().optional(),
  details: LogDetailsSchema.optional(),
})

/** The table an alert's details name (our `tb_` id), as a Log entry's `tableId`; nothing if none. */
export function tableOfAlert(details: Record<string, unknown>): { tableId?: string } {
  const table = details.tableId
  return typeof table === 'string' && /^tb_[0-9A-Za-z]+$/.test(table) ? { tableId: table } : {}
}

/**
 * What the line that closes an alert keeps of it (#1412): a refund's alert that asks for a storno only
 * "if a receipt was printed" is closed in the same words, naming the same provider, for a table and for
 * a booking, whose line is told from a table's by its payment.
 */
export function saidAtClosing(details: Record<string, unknown>): {
  paymentId?: string
  details: Record<string, string | boolean>
} {
  if (details.receiptNotKnown !== true) return { details: {} }
  const { paymentId, providerKind } = details
  return {
    ...(isId('py', paymentId) ? { paymentId } : {}),
    details: {
      receiptNotKnown: true,
      ...(typeof providerKind === 'string' ? { providerKind } : {}),
    },
  }
}

/** What a writer logs. */
export type LogEntryInput = z.input<typeof LogEntryInputSchema>

/** Where the entry belongs and who wrote it: the transaction's, not the writer's choice. */
export interface LogEntryScope {
  readonly tenantId: string
  readonly venueId: string
  /** The venue's service day (`YYYY-MM-DD`). */
  readonly serviceDate: string
  readonly provenance: Provenance
  readonly via: Via | null
}

/**
 * Appends one Log entry inside `tx`. The entry is checked with Zod first, so a bad entry throws
 * before the database is asked and the caller's transaction rolls back.
 */
export async function appendLogEntry(
  tx: WriteTx,
  scope: LogEntryScope,
  input: LogEntryInput,
): Promise<{ readonly seq: number; readonly at: Date }> {
  return insertEntry(tx, scope, LogEntryInputSchema.parse(input))
}

/** Where an organisation's entry belongs: no venue, so no service day either. */
export type OrganizationLogScope = Omit<LogEntryScope, 'venueId' | 'serviceDate'>

/** What only a venue has: an entry that names one of these belongs in that venue's Log. */
const VENUE_ONLY = [
  'sentOrderId',
  'paymentId',
  'tableId',
  'sittingId',
  'reservationId',
  'guestId',
  'songRequestId',
] as const satisfies readonly (keyof LogEntryInput)[]

/**
 * Appends one entry that belongs to the organisation and to no venue (D212): it carries its time
 * and no service day. Only a `record` kind may: a night's entry is always a venue's.
 */
export async function appendOrganizationLogEntry(
  tx: WriteTx,
  scope: OrganizationLogScope,
  input: LogEntryInput,
): Promise<{ readonly seq: number; readonly at: Date }> {
  const entry = LogEntryInputSchema.parse(input)
  if (retentionOf(entry.kind) !== 'record') {
    throw new TypeError(`a ${entry.kind} entry belongs to a venue`)
  }
  const named = VENUE_ONLY.find((key) => entry[key] !== undefined)
  if (named !== undefined) {
    throw new TypeError(`an entry of the organisation names no ${named}`)
  }
  return insertEntry(tx, { ...scope, venueId: null, serviceDate: null }, entry)
}

async function insertEntry(
  tx: WriteTx,
  scope: LogEntryScope | (OrganizationLogScope & { venueId: null; serviceDate: null }),
  entry: z.output<typeof LogEntryInputSchema>,
): Promise<{ readonly seq: number; readonly at: Date }> {
  if (scope.via !== null && !(VIA_VALUES as readonly string[]).includes(scope.via)) {
    throw new TypeError(`unknown via ${scope.via}`)
  }
  const [row] = await tx
    .insert(logEntries)
    .values({
      tenantId: scope.tenantId,
      venueId: scope.venueId,
      serviceDate: scope.serviceDate,
      kind: entry.kind,
      sentOrderId: entry.sentOrderId ?? null,
      paymentId: entry.paymentId ?? null,
      tableId: entry.tableId ?? null,
      sittingId: entry.sittingId ?? null,
      reservationId: entry.reservationId ?? null,
      guestId: entry.guestId ?? null,
      songRequestId: entry.songRequestId ?? null,
      fromState: entry.fromState ?? null,
      toState: entry.toState ?? null,
      reason: entry.reason ?? null,
      causeSeq: entry.causeSeq ?? null,
      via: scope.via,
      details: entry.details ?? {},
      retention: retentionOf(entry.kind),
      source: scope.provenance.source,
      actor: scope.provenance.actor,
      jobId: scope.provenance.jobId,
    })
    .returning({ seq: logEntries.seq, at: logEntries.at })
  if (row === undefined) throw new Error('the Log entry could not be written')
  return row
}

/**
 * A list (permissions, roles) as Log details: comma-joined under `key`, spilling into `key2` when it is
 * longer than one detail may be.
 */
export function listDetails(key: string, list: readonly string[]): Record<string, string> {
  const details: Record<string, string> = {}
  let part = 1
  let current = ''
  for (const item of list) {
    const next = current === '' ? item : `${current},${item}`
    if (next.length > 200) {
      details[part === 1 ? key : `${key}${part}`] = current
      part += 1
      current = item
    } else {
      current = next
    }
  }
  if (current !== '') details[part === 1 ? key : `${key}${part}`] = current
  return details
}

/**
 * When a row kept as a record (a sitting, a sent order, an archived staff member) may be erased:
 * 18 months after `from`, as the `retain_until` the service path sets (design §4).
 */
export function recordRetainUntil(from: Date): Date {
  const until = new Date(from.getTime())
  until.setUTCMonth(until.getUTCMonth() + RECORD_RETENTION_MONTHS)
  return until
}

/**
 * `months` calendar months before `at`, at the same time of day. A day the earlier month lacks
 * (the 31st, a 29 February) becomes that month's last day, so the result is never later than the
 * true one: a cutoff made from it can only keep a row longer.
 */
export function monthsBefore(at: Date, months: number): Date {
  const year = at.getUTCFullYear()
  const month = at.getUTCMonth() - months
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
  const until = new Date(at.getTime())
  until.setUTCFullYear(year, month, Math.min(at.getUTCDate(), lastDay))
  return until
}

/**
 * The first service day still kept at `now`, per retention class, in the venue's own service days
 * (its time zone and the hour its day ends): a row of service day D is due for the purge when D
 * comes before it. `night` keeps a day for 31 days after it ended; `record` for 18 months. A day
 * is due only once it ended that long ago: the service day of the instant 31 days (18 months)
 * back had not ended then, so every earlier day had.
 */
export function serviceRetentionCutoffs(
  now: Date,
  timezone: string,
  dayEndsAt: string,
): { readonly night: string; readonly record: string } {
  const nightAgo = new Date(now.getTime() - NIGHT_RETENTION_DAYS * 24 * 60 * 60 * 1000)
  return {
    night: serviceDate(nightAgo, timezone, dayEndsAt),
    record: serviceDate(monthsBefore(now, RECORD_RETENTION_MONTHS), timezone, dayEndsAt),
  }
}
