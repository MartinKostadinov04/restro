// The read side of the end of the night's payments and of one payment's sheet (#115; plans
// `docs/deliverables/2026-10-29-tonight-paying-plan.md`, `2026-10-27-tonight-end-of-night-plan.md`
// §3 sections 3–6, and the Log plan's "Everything about one thing"). Read-only on `withTenant`, no
// provider call, our ids and public fields only (rule 3): never a provider's or a POS reference.
//
// - The list of what to fix reads the payments by their state (`unconfirmed`, `stranded`,
//   `capture_failed`, a hold that `expired`, a capture with no receipt number), never the alerts:
//   the day's close clears some alerts, and a cleared alert must not drop a payment from the page
//   (#162). The open alert of a payment is attached, for the answer that closes it.
// - Tips are read only for `records.tips` (staff never see them, decision log 3.4). Without it
//   every amount of a payment is the amount without the tip, so total minus lines gives nothing
//   away (#220).
// - A payment nobody knows the end of (`outcome_unknown`, D213) is a list of its own
//   (`night-unknown.ts`): from its state alone, with no answer, for `payments.todo_see`.
// - On today's page the list of what to fix also holds the earlier nights' payments that still wait
//   for a person (#220), each with its service day; a past night's page lists its own day only.
// - Sections 4–6 (money alerts and their answers, refunds, disputes) are for `records.tips` only,
//   and what is read of refunds, stornos and disputes is what `payment.observe` recorded.
// - A booking's prepayment (#582) has no table: it belongs to its booking's night (`service_date`,
//   #584) and the report names the booking (party name, start time, party size), never a table and
//   never a phone number or an email (#690). It is listed with the night's prepayments, its refund
//   is a refund of the night, and its dispute is a dispute of the night and counts as open.
// - A song request's payment (#796, D163) has no table either: it belongs to its request's night
//   (the payment's `service_date` is the request's) and the report names the song request (title
//   and artist), never the guest. It is listed with the night's song payments; its refund and its
//   dispute are the night's, as a prepayment's are. Its refund has no storno (#869): no POS bill,
//   no receipt.
//
// Times are `Date`s; the screen words them in the venue's zone.

import {
  alerts,
  bars,
  type DbPool,
  guests,
  logEntries,
  paymentAccounts,
  paymentHolds,
  paymentLines,
  paymentRefunds,
  payments,
  type ReadTx,
  reservations,
  sentOrders,
  songRequests,
  songs,
  TABLE_PAYMENT_KINDS,
  venueTables,
  withTenant,
} from '@restro/db'
import { and, asc, desc, eq, inArray, isNull, lt, ne, not, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { serviceDate } from '../service-day'
import {
  PAYMENT_ALERT_KINDS,
  PAYMENT_CAPTURE_FAILED_KIND,
  PAYMENT_HOLD_EXPIRED_KIND,
  PAYMENT_LINES_NOT_BACK_KIND,
  PAYMENT_REFUND_ALARM_KIND,
  PAYMENT_STRANDED_KIND,
  PAYMENT_UNCONFIRMED_KIND,
  somethingToCollect,
} from './alert-rules'
import { CANCELLED, type Cancel, type Cancels, cancelsOf } from './cancelled-by'
import type { DisputeEvidenceInput, EvidenceWho } from './dispute-evidence'
import { lineRefundStanding, type StaffLineRefundState } from './line-refund-state'
import type { NightPayWhat } from './night-export'
import {
  accessOf,
  dayOf,
  type NightAccess,
  type NightRefusal,
  open,
  RESTRO,
  type ReadInput,
  readsNightOf,
  type Who,
  whoOf,
} from './night-read'
import { type NightUnknownPayment, readUnknownPayments } from './night-unknown'
import { PAID_TWICE, PAID_TWICE_DETAIL, paidTwice } from './paid-twice'
import { PAID_NOT_CLOSED, PAYMENT_ANSWERS, PAYMENT_UNCONFIRMED_REASONS } from './pay-route'
import { type CardsStopped, type PayingProblem, readPayingNow } from './paying-problem'
import { type LogCard, stoppedCardsOf } from './payment-because'
import { loadPayingConnection } from './payment-connection'
import { foundByTable, isTablePaymentKind } from './payment-kind'
import { paymentNumberOf } from './payment-number'
import { type PaymentSong, songColumns, songOf } from './payment-song'
import {
  FAILED_REFUND_SEEN_KINDS,
  failedRefundSeen,
  failedRefundStanding,
  noReceiptSaidSql,
  refundedOf,
  refundShownMinor,
  refundsToDo,
} from './payment-todos'
import { type ReceiptNotBrought, receiptsNotBrought } from './receipt-rows'
import { advanceLineRefunds } from './refund-advance'
import { refundAskers, UNKNOWN_ASKER } from './refund-asker'
import { ownRefund } from './refund-origins'
import { receiptNotKnownSql, refundOwesNoStorno } from './refund-receipt'
import {
  heldOutsideSql,
  type RefundAnswer,
  type RefundResultRow,
  refundAnswerColumns,
  refundAskedAgainSql,
  refundHeld,
  refundMadeInFull,
  refundMadeMinor,
  refundNotKnown,
  refundNotKnownSql,
  refundsHeldSql,
  refundUnderWay,
  standingAnswer,
} from './refund-result'
import { refundWaitsForAccessSql } from './refund-steps'
import { withoutTipMinor } from './staff-amount'
import { OWN_TABLE_DETAIL, shownPaymentStep } from './whole-bill'
import { mayHaveMoved } from './whole-bill-route'

export { PAYMENT_ALERT_KINDS }

/** Who recorded something, and when. */
export interface RecordedBy {
  readonly who: Who
  readonly at: Date
}

/** What is recorded of a refund nobody knew the end of, and of its receipt (#1290, D214). */
export interface RefundRecord {
  /** Nobody knows whether it went through: a person looks at the provider and records it. */
  readonly unknown: boolean
  /**
   * That person's answer; null while none stands, or once the provider's own word came. "It wasn't
   * refunded" is null too once the same money was asked for again (#1412): nobody pays it twice.
   */
  readonly answer: (RecordedBy & { readonly value: RefundAnswer }) | null
  /** Nobody knows whether a receipt was printed: a storno only if one was (`receiptNotKnown`). */
  readonly receiptUnknown: boolean
  /** Who recorded that none was; null once a receipt is known, so a storno is asked for again. */
  readonly noReceiptSaid: RecordedBy | null
}

interface AnsweredRow extends RefundResultRow {
  readonly answeredAt: Date | null
  readonly answeredBy: string | null
}

interface RecordRow extends AnsweredRow {
  /** Another refund of the same money was made, is under way or isn't known (#1412). */
  readonly askedAgain: boolean
  readonly noReceipt: boolean
  readonly receiptUnknown: boolean
  readonly noReceiptAt: Date | null
  readonly noReceiptBy: string | null
}

/** What {@link refundRecordOf} needs of a refund whose payment is joined. */
const recordColumns = {
  ...refundAnswerColumns,
  noReceiptAt: paymentRefunds.noReceiptAt,
  noReceiptBy: paymentRefunds.noReceiptBy,
  receiptUnknown: receiptNotKnownSql,
  askedAgain: refundAskedAgainSql,
} as const

/** Whom these rows' answers are signed by, for one read of the names. */
const answerActors = (
  rows: readonly { readonly answeredBy: string | null; readonly noReceiptBy?: string | null }[],
): readonly string[] =>
  rows.flatMap((row) =>
    [row.answeredBy, row.noReceiptBy].flatMap((actor) => (actor == null ? [] : [actor])),
  )

function answerOf(row: AnsweredRow, names: ReadonlyMap<string, Who>): RefundRecord['answer'] {
  const value = standingAnswer(row)
  if (value === null || row.answeredBy === null || row.answeredAt === null) return null
  return { value, who: names.get(row.answeredBy) ?? RESTRO, at: row.answeredAt }
}

function refundRecordOf(row: RecordRow, names: ReadonlyMap<string, Who>): RefundRecord {
  const receiptUnknown = row.receiptUnknown && !row.noReceipt
  const answer = answerOf(row, names)
  return {
    unknown: refundNotKnown(row),
    answer: answer?.value === 'not_refunded' && row.askedAgain ? null : answer,
    receiptUnknown,
    noReceiptSaid:
      !receiptUnknown || row.noReceiptAt === null || row.noReceiptBy === null
        ? null
        : { who: names.get(row.noReceiptBy) ?? RESTRO, at: row.noReceiptAt },
  }
}

/** What is wrong with a payment at the end of the night. */
export type NightPayProblem =
  | 'unconfirmed'
  | 'capture_failed'
  | 'stranded'
  | 'expired'
  | 'no_receipt'

/** The question an unconfirmed payment asks. */
export type PayQuestion = 'close' | 'till' | 'lines_not_back'

/** The most payments one read returns. */
export const PAYMENTS_MAX_ROWS = 2000

/** The booking a prepayment is of, as Tonight's booking sheet names it: no phone, no email (#690). */
export interface NightBooking {
  /** The party's name: the booking's label, else its guest's name. */
  readonly partyLabel: string
  readonly startsAt: Date
  readonly partySize: number | null
}

/** One booking's prepayment taken online, on the night of its booking (#690). */
export interface NightPrepayment {
  readonly id: string
  readonly paymentNumber: string
  readonly booking: NightBooking
  readonly amountMinor: number | null
  readonly refundedMinor: number
  readonly currency: string
  readonly dispute: string | null
  readonly at: Date
}

/** One song request's card payment taken, on its request's night (#796). */
export interface NightSongPayment {
  readonly id: string
  readonly paymentNumber: string
  readonly song: PaymentSong
  readonly amountMinor: number | null
  readonly refundedMinor: number
  readonly currency: string
  readonly dispute: string | null
  readonly at: Date
}

/** One payment of the day. */
export interface NightPaymentRow {
  readonly id: string
  readonly tableId: string
  readonly table: string
  readonly numbered: boolean
  /** The bar whose queue it joined, or null. */
  readonly bar: string | null
  /** The payment table it was paid at, by its label, or null before it got one. */
  readonly payTable: string | null
  readonly kind: string
  readonly state: string
  readonly reason: string | null
  /** Who cancelled it, where its reason is that and the Log proves who; absent is not known. */
  readonly cancelledBy?: Cancel['cancelledBy']
  /** A pay-first sent order's order reference. */
  readonly reference: string | null
  /** Without the tip for a role that never sees tips. */
  readonly amountMinor: number | null
  /** Null for a role that never sees tips. */
  readonly tipMinor: number | null
  /** Without the tip for a role that never sees tips. */
  readonly capturedMinor: number | null
  /**
   * What was made of its refunds (`refundMadeMinor`). Read for `records.tips` only (a refund may hold
   * the tip): 0 for the rest.
   */
  readonly refundedMinor: number
  readonly dispute: string | null
  readonly receiptNumber: string | null
  readonly currency: string
  readonly at: Date
  /** Until when the hold may be captured (an unconfirmed payment's end), or null. */
  readonly captureBefore: Date | null
  /** The cards of a group payment that stopped, on the list's own rows only (#1290). */
  readonly cards?: readonly LogCard[]
}

/** One guest's card that was charged though its group payment ended, and whose refund failed. */
export interface NightCardRefund {
  readonly refundId: string
  readonly paymentId: string
  readonly paymentNumber: string
  readonly table: string
  readonly numbered: boolean
  /** What the card was charged; without its tip for a reader who sees no tips (Martin 10-29). */
  readonly amountMinor: number
  readonly currency: string
  /** The provider the money is given back in (its kind). */
  readonly providerKind: string | null
}

/** A payment the page lists under "To fix", with the open alert that asks for its answer. */
export interface NightPayFix {
  readonly payment: NightPaymentRow
  readonly problem: NightPayProblem
  /** `paid`: paid by card before the close (D202), as its alert on Tonight asks. */
  readonly question: PayQuestion | typeof PAID_NOT_CLOSED | null
  /** The service day of a payment from an earlier night, on today's page; else null. */
  readonly earlier: string | null
  /**
   * The charge with its tip, only for a reader who answers the question and does not read tips
   * (the shared device): its confirmation tells what the card will bear. Null otherwise.
   */
  readonly chargeMinor: number | null
  /** A capture that failed with the bill still open on the POS (#1290). */
  readonly billOpen?: true
  /** The bill in question is on the guests' own table, not on a payment table (D221). */
  readonly ownTable?: true
  /** Answered "Paid twice" (D221): only the card's refund is left, and nothing is asked. */
  readonly paidTwice?: true
  /** What the table still owes of a group payment only some of whose cards were charged (#1290). */
  readonly toCollectMinor?: number
  readonly alert: {
    readonly id: string
    readonly kind: string
    readonly raisedAt: Date
  } | null
}

/** A money alert and its answer (section 4). */
export interface NightMoneyAlert {
  readonly alertId: string
  readonly kind: string
  readonly paymentId: string
  readonly table: string
  readonly numbered: boolean
  readonly raisedAt: Date
  /** Items left on a payment table by a payment nobody knows the end of (D213): its own words. */
  readonly outcomeUnknown: boolean
  /** A capture that failed with the bill still open on the POS (#1290). */
  readonly billOpen?: true
  /** Only some of the cards were charged, and something was still to be collected (#1290). */
  readonly partPaid?: true
  /** Null while open. */
  readonly answer: {
    /** A payment answer's code, `seen` (an acknowledgement) or `expired` (the hold ran out). */
    readonly code: (typeof PAYMENT_ANSWERS)[number] | 'seen' | 'expired'
    readonly who: Who
    readonly via: string | null
    readonly at: Date
  } | null
}

/** The money of the day beyond the payments themselves, for managers and owners. */
export interface NightMoneySections {
  readonly alerts: readonly NightMoneyAlert[]
  /**
   * The refunds seen on the day, then every refund of an earlier day still waiting for its storno
   * (#222; decision log 5.17), as `payment.observe` recorded them.
   */
  readonly refunds: readonly NightRefund[]
  /**
   * The night's refunds Restro sent passed the alarm (148; `REFUND_ALARM`): the page says so above
   * its refunds. It blocks nothing.
   */
  readonly refundAlarm: boolean
  readonly disputes: {
    /** The disputes opened on the day. */
    readonly rows: readonly NightDispute[]
    /** Disputes still open at the venue, whatever their day. */
    readonly openCount: number
  }
}

/** One refund of section 5. */
export interface NightRefund extends RefundRecord {
  readonly refundId: string
  readonly paymentId: string
  readonly paymentNumber: string
  readonly table: string
  readonly numbered: boolean
  /** The booking whose prepayment this is the refund of (no table then); null for a table's. */
  readonly booking: NightBooking | null
  /** The song request whose payment this is the refund of (no table then), #796; else null. */
  readonly song: PaymentSong | null
  readonly amountMinor: number
  readonly currency: string
  /** The POS's receipt number of the payment, where it gave one. */
  readonly receiptNumber: string | null
  /** The service day the refund was seen on. */
  readonly serviceDate: string
  /** Seen on an earlier day and still waiting for its storno. */
  readonly earlier: boolean
  /** The refund did not go through at the provider. */
  readonly failed: boolean
  /** The provider has the refund and hasn't made it yet (#1398): held by `providerKind`. */
  readonly held: boolean
  readonly providerKind: string
  /**
   * For a refund Restro sent for a line staff marked "Not served" (148): who asked for it, read from
   * its request in the Log (`refundAskers`), not from the row's actor, which is whoever wrote the row
   * last (#1211); Restro where the Log holds no request. An automatic retry names the one who asked
   * for the refund it follows. Null for a refund the venue made at the provider and for a card's
   * whole capture given back when its group payment ended (`share_ended`).
   */
  readonly requestedBy: Who | null
  /** Restro sent it and the provider's list does not show it yet. */
  readonly sending: boolean
  /** Not sent: the provider refuses Restro's access, and it goes once access is back (#1290). */
  readonly waitsForAccess: boolean
  /**
   * No receipt covers the card's money (`noReceiptFor`, D202, #1068, #1290), whoever gave it back: no
   * storno is owed.
   */
  readonly noReceipt: boolean
  /** Who said the storno was made, and when; null while it waits. */
  readonly storno: { readonly who: Who; readonly via: string | null; readonly at: Date } | null
  /** Who saw a refund that did not go through ("Got it", #234), and when; null while unseen. */
  readonly seen: { readonly who: Who; readonly via: string | null; readonly at: Date } | null
}

/** One dispute of section 6. */
export interface NightDispute {
  readonly paymentId: string
  readonly paymentNumber: string
  readonly table: string
  readonly numbered: boolean
  /** The booking whose prepayment is disputed (no table then); null for a table's payment. */
  readonly booking: NightBooking | null
  /** The song request whose payment is disputed (no table then), #796; else null. */
  readonly song: PaymentSong | null
  readonly amountMinor: number | null
  readonly currency: string
  readonly state: string
  /** The payment's service day. */
  readonly serviceDate: string
  readonly openedAt: Date | null
  /** The provider's answer-by date, where it gave one. */
  readonly dueAt: Date | null
}

/** The day's payments for the end-of-night page. */
export interface NightPayments {
  readonly day: string
  readonly full: boolean
  /**
   * Set for a reader of the night summary alone (#1281): the single payments (`rows`,
   * `prepayments`, `songPayments`) are for `payments.see` or `records.money`.
   */
  readonly unlisted?: true
  readonly counts: {
    readonly all: number
    readonly captured: number
    readonly released: number
    readonly unconfirmed: number
  }
  /** What to fix, from the payments' states. */
  readonly fix: readonly NightPayFix[]
  /**
   * The payments nobody knows the end of (D213), from their state alone, with no alert to answer.
   * For those who see a card not charged after close (`payments.todo_see`); empty
   * for the rest.
   */
  readonly unknown: readonly NightUnknownPayment[]
  /** Paper receipts of the day never marked Brought (#200): table and payment number, no amount. */
  readonly notBrought: readonly ReceiptNotBrought[]
  /**
   * Refunds still waiting for a storno, from any day (#222; decision log 5.17), on today's page for
   * those who answer them: one line each, no amount.
   */
  readonly stornoFix: readonly {
    readonly refundId: string
    readonly paymentId: string
    readonly paymentNumber: string
    readonly table: string
    readonly numbered: boolean
    /** The party of a booking whose prepayment was refunded (#584); null for a table's payment. */
    readonly booking: string | null
    /** The service day the refund was seen on. */
    readonly serviceDate: string
    /** Nobody knows whether a receipt was printed (#1290): a storno only if one was. */
    readonly receiptUnknown: boolean
  }[]
  /**
   * The day's cards that were charged though their group payment ended, and whose refund did not go
   * through (#1290), for those who follow up on money, until one of them has seen it.
   */
  readonly cardRefunds: readonly NightCardRefund[]
  /** The ones that did not end charged first; every payment after "Show all" (`all`). */
  readonly rows: readonly NightPaymentRow[]
  /** The night's bookings' prepayments that were taken, by the booking's hour (#690). */
  readonly prepayments: readonly NightPrepayment[]
  /** The night's song requests' card payments that were taken, oldest first (#796). */
  readonly songPayments: readonly NightSongPayment[]
  readonly hasMore: boolean
  /** Only today: why card payments in the app are still stopped. */
  readonly paying: PayingProblem | null
  /** The flag at the top of the page, on any night: card payments are stopped now (#1290). */
  readonly cardsStopped: CardsStopped | null
  /** The venue's payment provider (its kind), for the words that name it; null with no account. */
  readonly providerKind: string | null
  readonly money: NightMoneySections | null
}

const PAGE = 100

const DAY_MS = 86_400_000

/** The question an unconfirmed payment asks, from why it is unconfirmed. */
export function questionOf(reason: string | null): PayQuestion {
  if (reason === 'lines_not_back') return 'lines_not_back'
  if (reason === 'enter_unknown' || reason === 'entered_check_failed') return 'till'
  return 'close'
}

const payTable = alias(venueTables, 'pay_table')

type PaymentSelect = {
  id: string
  serviceDate: string
  tableId: string
  tableName: string | null
  tableNumber: string | null
  bar: string | null
  payTableName: string | null
  payTableNumber: string | null
  kind: string
  state: string
  reason: string | null
  reference: string | null
  sharedMinor: number | null
  amountMinor: number | null
  tipMinor: number
  capturedMinor: number | null
  refundedMinor: number
  heldMinor: number
  dispute: string | null
  disputeOpenedAt: Date | null
  disputeDueAt: Date | null
  receiptNumber: string | null
  currency: string
  at: Date
  captureBefore: Date | null
}

const columns = {
  id: payments.id,
  serviceDate: payments.serviceDate,
  tableId: payments.tableId,
  tableName: venueTables.name,
  tableNumber: venueTables.number,
  bar: bars.name,
  payTableName: payTable.name,
  payTableNumber: payTable.number,
  kind: payments.kind,
  state: payments.state,
  reason: payments.reason,
  reference: sentOrders.reference,
  sharedMinor: payments.sharedMinor,
  amountMinor: payments.amountMinor,
  tipMinor: payments.tipMinor,
  capturedMinor: payments.capturedMinor,
  refundedMinor: payments.refundedMinor,
  heldMinor: refundsHeldSql,
  dispute: payments.dispute,
  disputeOpenedAt: payments.disputeOpenedAt,
  disputeDueAt: payments.disputeDueAt,
  receiptNumber: payments.receiptNumber,
  currency: payments.currency,
  at: payments.createdAt,
  captureBefore: payments.captureBefore,
}

function paymentQuery(tx: ReadTx) {
  return tx
    .select(columns)
    .from(payments)
    .innerJoin(venueTables, eq(venueTables.id, payments.tableId))
    .leftJoin(payTable, eq(payTable.id, payments.paymentTableId))
    .leftJoin(bars, eq(bars.id, payments.barId))
    .leftJoin(sentOrders, eq(sentOrders.id, payments.sentOrderId))
}

/** Who cancelled the payment, for a row or a step whose reason says that it was cancelled. */
function cancelledBy(
  payment: Pick<PaymentSelect, 'id' | 'sharedMinor'>,
  reason: string | null,
  cancels: Cancels,
): { readonly cancelledBy?: Cancel['cancelledBy'] } {
  if (reason !== CANCELLED) return {}
  const cancel = cancels.payment(payment.id, payment.sharedMinor !== null)
  return cancel === null ? {} : { cancelledBy: cancel.cancelledBy }
}

function rowOf(
  selected: Omit<PaymentSelect, 'tableId'> & { tableId: string | null },
  full: boolean,
  cancels: Cancels,
): NightPaymentRow {
  // Every query here joins the payment's table (`paymentQuery`), so a reservation's prepayment
  // (#582), which has none, is never one of the night's payments: it is the booking's own money.
  const row = foundByTable(selected)
  const label = (name: string | null, number: string | null) => name ?? number
  return {
    id: row.id,
    tableId: row.tableId,
    table: row.tableName ?? row.tableNumber ?? '',
    numbered: row.tableName === null && row.tableNumber !== null,
    bar: row.bar,
    payTable: label(row.payTableName, row.payTableNumber),
    kind: row.kind,
    state: row.state,
    reason: row.reason,
    ...cancelledBy(row, row.reason, cancels),
    reference: row.reference,
    amountMinor: full ? row.amountMinor : withoutTipMinor(row.amountMinor, row.tipMinor),
    tipMinor: full ? row.tipMinor : null,
    capturedMinor: full ? row.capturedMinor : withoutTipMinor(row.capturedMinor, row.tipMinor),
    refundedMinor: full ? refundMadeMinor(row) : 0,
    dispute: row.dispute,
    receiptNumber: row.receiptNumber,
    currency: row.currency,
    at: row.at,
    captureBefore: row.captureBefore,
  }
}

/** The day's charged cards whose refund did not go through, oldest first. */
async function readCardRefunds(
  tx: ReadTx,
  venueId: string,
  day: string,
  readsTips: boolean,
): Promise<readonly NightCardRefund[]> {
  const rows = await tx
    .select({
      refundId: paymentRefunds.id,
      paymentId: paymentRefunds.paymentId,
      name: venueTables.name,
      number: venueTables.number,
      amountMinor: paymentRefunds.amountMinor,
      capturedMinor: refundedOf.capturedMinor,
      tipMinor: refundedOf.tipMinor,
      currency: payments.currency,
      providerKind: payments.providerKind,
    })
    .from(paymentRefunds)
    .innerJoin(payments, eq(payments.id, paymentRefunds.paymentId))
    .innerJoin(paymentHolds, eq(paymentHolds.id, paymentRefunds.holdId))
    .innerJoin(venueTables, eq(venueTables.id, payments.tableId))
    .where(
      and(
        eq(paymentRefunds.venueId, venueId),
        eq(payments.venueId, venueId),
        eq(paymentRefunds.origin, 'share_ended'),
        eq(payments.serviceDate, day),
        failedRefundStanding,
        not(failedRefundSeen),
      ),
    )
    .orderBy(asc(paymentRefunds.failedAt), asc(paymentRefunds.id))
    .limit(PAYMENTS_MAX_ROWS)
  return rows.map(({ name, number, capturedMinor, tipMinor, ...refund }) => ({
    ...refund,
    amountMinor: readsTips
      ? refund.amountMinor
      : refundShownMinor(refund.amountMinor, capturedMinor ?? 0, tipMinor),
    paymentNumber: paymentNumberOf(refund.paymentId),
    table: name ?? number ?? '',
    numbered: name === null && number !== null,
  }))
}

/** Why an unconfirmed payment is listed: it waits for an answer, or (D221) for its full refund. */
const UNCONFIRMED_LISTED: readonly (string | null)[] = [...PAYMENT_UNCONFIRMED_REASONS, PAID_TWICE]

/** The problem a payment shows at the end of the night, or null when it is in order. */
export function problemOf(row: {
  readonly state: string
  readonly reason: string | null
  readonly receiptNumber: string | null
  readonly capturedMinor: number | null
  readonly refundedMinor: number
  readonly heldMinor: number
}): NightPayProblem | null {
  // Answered ("Receipt printed", "No receipt") it waits for the worker, no longer for a person.
  if (row.state === 'unconfirmed') {
    // Paid by card and not closed on the till (D202): it stays until a manager answers, or
    // refunds it in full (Martin 12-11) and the provider made the refund (#1398).
    if (refundMadeInFull(row)) return null
    // Answered "Paid twice" (D221), it stays for the refund alone.
    return UNCONFIRMED_LISTED.includes(row.reason) ? 'unconfirmed' : null
  }
  if (row.state === 'capture_failed') return 'capture_failed'
  if (row.state === 'stranded') return 'stranded'
  if (row.state === 'released' && row.reason === 'expired') return 'expired'
  if (row.state === 'captured' && row.receiptNumber === null) return 'no_receipt'
  return null
}

/** A person pressed Done on the payment's alert of that kind (a day's close clearing it is not). */
const doneByPerson = (kind: string) =>
  sql`exists (select 1 from ${alerts} a where a.subject_id = ${payments.id} and a.kind = ${kind}
    and a.done_at is not null and not jsonb_exists(a.details, 'clearedAt'))`

/** The payment was told to a person: its alert of that kind exists. */
const toldBy = (kind: string) =>
  sql`exists (select 1 from ${alerts} a where a.subject_id = ${payments.id} and a.kind = ${kind})`

/**
 * What the end of the night lists, from the payments' states and never from the alerts alone: a
 * cleared alert drops nothing (#162), but a row leaves once a person has dealt with it. A hold that
 * ran out is a problem only where it was told to someone (`payment_hold_expired`): an abandoned
 * checkout ends released/expired with no alert and nobody to fix it.
 */
export const FIX_CONDITION = or(
  and(
    eq(payments.state, 'unconfirmed'),
    inArray(payments.reason, [...PAYMENT_UNCONFIRMED_REASONS, PAID_TWICE]),
    // Paid by card, not closed on the till, then refunded in full by a manager (D202): dealt with.
    // One the provider still holds isn't made (#1398): `refundMadeInFull`.
    sql`not (coalesce(${payments.capturedMinor}, 0) > 0
      and ${payments.refundedMinor} - ${refundsHeldSql} >= ${payments.capturedMinor})`,
  ),
  and(eq(payments.state, 'capture_failed'), sql`not ${doneByPerson(PAYMENT_CAPTURE_FAILED_KIND)}`),
  and(eq(payments.state, 'stranded'), sql`not ${doneByPerson(PAYMENT_STRANDED_KIND)}`),
  and(
    eq(payments.state, 'released'),
    eq(payments.reason, 'expired'),
    toldBy(PAYMENT_HOLD_EXPIRED_KIND),
    sql`not ${doneByPerson(PAYMENT_HOLD_EXPIRED_KIND)}`,
  ),
  and(eq(payments.state, 'captured'), sql`${payments.receiptNumber} is null`),
)

/** The alert kind that asks for the answer of each problem. */
const ALERT_OF_PROBLEM: Readonly<Record<NightPayProblem, readonly string[]>> = {
  unconfirmed: [PAYMENT_UNCONFIRMED_KIND, PAYMENT_LINES_NOT_BACK_KIND],
  capture_failed: [PAYMENT_CAPTURE_FAILED_KIND],
  stranded: [PAYMENT_STRANDED_KIND],
  expired: [PAYMENT_HOLD_EXPIRED_KIND],
  no_receipt: [],
}

/** The answers a manager gave about a payment, as the Log keeps them. */
const ANSWER_CODES = PAYMENT_ANSWERS

export interface NightPaymentsInput extends ReadInput {
  readonly day?: string
  /** Every payment of the day, newest first, this many (pages of 100); omitted: the unusual ones. */
  readonly all?: number
}

/** The day's payments, what to fix and (for managers) the money sections. */
export async function readNightPayments(
  pool: DbPool,
  input: NightPaymentsInput,
): Promise<
  | { readonly ok: true; readonly access: NightAccess; readonly payments: NightPayments }
  | { readonly ok: false; readonly code: NightRefusal }
> {
  return withTenant(pool, input.tenantId, async (tx) => {
    const opened = await open(tx, input)
    if (!opened.ok) return opened
    const { reader } = opened
    const day = dayOf(input.day, reader.today)
    if (!readsNightOf(reader, day)) return { ok: false, code: 'permission_denied' } as const
    const full = reader.may('records.tips')
    const { venue } = reader
    const inDay = and(eq(payments.venueId, venue.id), eq(payments.serviceDate, day))
    // A card not charged after close and a hold that ran out are for `payments.todo_see`: the end of
    // the night follows Tonight's rows.
    const sees = reader.may('payments.todo_see')
    // Today's page also lists the earlier nights' payments still waiting for a person (#220): those
    // with an alert still open, as Tonight lists them. The day's close clears some alerts, and a
    // cleared one must not bring its payment back on every night after.
    const toFix = and(
      eq(payments.venueId, venue.id),
      day === reader.today
        ? or(
            eq(payments.serviceDate, day),
            // The payments of the open alerts, read first, as an array: an `exists` inside this
            // `or` makes Postgres test every payment of the venue (#1553).
            and(
              lt(payments.serviceDate, day),
              sql`${payments.id} = any(array(select a.subject_id from ${alerts} a
                where a.venue_id = ${venue.id} and a.done_at is null and a.kind in (${sql.join(
                  PAYMENT_ALERT_KINDS.map((kind) => sql`${kind}`),
                  sql`, `,
                )})))`,
            ),
          )
        : eq(payments.serviceDate, day),
      FIX_CONDITION,
      sees
        ? undefined
        : and(
            ne(payments.state, 'capture_failed'),
            or(ne(payments.state, 'released'), sql`${payments.reason} is distinct from 'expired'`),
          ),
    )

    const [counts] = await tx
      .select({
        all: sql<string>`count(*)`,
        captured: sql<string>`count(*) filter (where ${payments.state} = 'captured')`,
        released: sql<string>`count(*) filter (where ${payments.state} = 'released')`,
        unconfirmed: sql<string>`count(*) filter (where ${payments.state} = 'unconfirmed')`,
      })
      .from(payments)
      // A reservation's prepayment (#582) is the booking's money, not one of the night's payments.
      .where(and(inDay, isTablePaymentKind()))

    const fixRows = await paymentQuery(tx)
      .where(toFix)
      .orderBy(asc(payments.serviceDate), asc(payments.createdAt), asc(payments.id))
      .limit(PAYMENTS_MAX_ROWS)
    const fixIds = fixRows.map((row) => row.id)
    const openAlerts =
      fixIds.length === 0
        ? []
        : await tx
            .select({
              id: alerts.id,
              kind: alerts.kind,
              subjectId: alerts.subjectId,
              raisedAt: alerts.raisedAt,
              doneAt: alerts.doneAt,
              details: alerts.details,
            })
            .from(alerts)
            .where(
              and(
                eq(alerts.venueId, venue.id),
                inArray(alerts.subjectId, fixIds),
                inArray(alerts.kind, [...PAYMENT_ALERT_KINDS]),
              ),
            )
            .orderBy(desc(alerts.raisedAt))
    const limit =
      input.all === undefined ? null : Math.min(Math.max(input.all, 1), PAYMENTS_MAX_ROWS)
    const listed = await paymentQuery(tx)
      .where(limit === null ? and(inDay, ne(payments.state, 'captured')) : inDay)
      .orderBy(desc(payments.createdAt), desc(payments.id))
      .limit((limit ?? PAYMENTS_MAX_ROWS) + 1)
    const pageSize = limit ?? PAYMENTS_MAX_ROWS
    const shown = listed.slice(0, pageSize)
    const cancels = await cancelsOf(
      tx,
      venue.id,
      [...fixRows, ...shown].flatMap((row) => (row.reason === CANCELLED ? [row.id] : [])),
    )
    const fix = fixRows.flatMap((row): NightPayFix[] => {
      const problem = problemOf(row)
      if (problem === null) return []
      const earlier = row.serviceDate === day ? null : row.serviceDate
      // A charge with no receipt number is a line with no answer and no night's mark: tonight's only.
      if (earlier !== null && problem === 'no_receipt') return []
      if ((problem === 'capture_failed' || problem === 'expired') && !sees) return []
      const kinds = ALERT_OF_PROBLEM[problem]
      const alert = openAlerts.find(
        (candidate) =>
          candidate.subjectId === row.id &&
          candidate.doneAt === null &&
          kinds.includes(candidate.kind),
      )
      return [
        {
          payment: rowOf(row, full, cancels),
          problem,
          question:
            problem !== 'unconfirmed' || paidTwice(row)
              ? null
              : alert?.details.question === PAID_NOT_CLOSED
                ? PAID_NOT_CLOSED
                : questionOf(row.reason),
          earlier,
          chargeMinor: !full && sees ? row.amountMinor : null,
          ...(alert?.details.billClosed === false ? { billOpen: true } : {}),
          ...(alert?.details[OWN_TABLE_DETAIL] === true ? { ownTable: true } : {}),
          ...(paidTwice(row) ? { paidTwice: true } : {}),
          ...(problem === 'unconfirmed' && typeof alert?.details.toCollectMinor === 'number'
            ? { toCollectMinor: alert.details.toCollectMinor }
            : {}),
          alert:
            alert === undefined
              ? null
              : { id: alert.id, kind: alert.kind, raisedAt: alert.raisedAt },
        },
      ]
    })

    const cards = await stoppedCardsOf(
      tx,
      venue.id,
      shown.map((row) => row.id),
      full,
    )
    const rows = shown.map((row): NightPaymentRow => {
      const its = cards.get(row.id)
      return { ...rowOf(row, full, cancels), ...(its === undefined ? {} : { cards: its }) }
    })

    const single = reader.may('payments.see') || reader.may('records.money')
    const prepayments = single ? await readPrepayments(tx, venue.id, day) : []
    const songPayments = single ? await readSongPayments(tx, venue.id, day) : []
    const notBrought = (await receiptsNotBrought(tx, venue.id, day)).rows
    const unknown = sees ? await readUnknownPayments(tx, venue.id, day, reader.today) : []
    const stornoFix =
      sees && day === reader.today
        ? (await refundsToDo(tx, venue.id)).map((refund) => ({
            refundId: refund.refundId,
            paymentId: refund.paymentId,
            paymentNumber: refund.paymentNumber,
            table: refund.name ?? refund.number ?? '',
            numbered: refund.name === null && refund.number !== null,
            booking: refund.booking?.partyLabel ?? null,
            serviceDate: refund.serviceDate,
            receiptUnknown: refund.receiptUnknown,
          }))
        : []
    const cardRefunds = sees ? await readCardRefunds(tx, venue.id, day, full) : []
    const money = full ? await moneySections(tx, venue, day) : null
    const { providerKind } = await loadPayingConnection(tx, venue.id)
    const now = providerKind === null ? null : await readPayingNow(tx, venue.id)
    const paying = day === reader.today ? (now?.problem ?? null) : null

    return {
      ok: true,
      access: accessOf(reader),
      payments: {
        day,
        full,
        counts: {
          all: Number(counts?.all ?? 0),
          captured: Number(counts?.captured ?? 0),
          released: Number(counts?.released ?? 0),
          unconfirmed: Number(counts?.unconfirmed ?? 0),
        },
        fix,
        unknown,
        notBrought,
        stornoFix,
        cardRefunds,
        ...(single ? {} : { unlisted: true as const }),
        rows: single ? rows : [],
        prepayments,
        songPayments,
        hasMore: single && listed.length > pageSize,
        paying,
        cardsStopped: now?.cardsStopped ?? null,
        providerKind,
        money,
      },
    } as const
  })
}

/** The party of a booking, from the left-joined reservation and guest; null for a table's. */
const bookingColumns = {
  reservationId: payments.reservationId,
  partyLabel: sql<string | null>`coalesce(${reservations.partyLabel}, ${guests.name})`,
  startsAt: reservations.startsAt,
  partySize: reservations.partySize,
}

function bookingOf(row: {
  readonly reservationId: string | null
  readonly partyLabel: string | null
  readonly startsAt: Date | null
  readonly partySize: number | null
}): NightBooking | null {
  if (row.reservationId === null || row.startsAt === null) return null
  return {
    partyLabel: row.partyLabel ?? '',
    startsAt: row.startsAt,
    partySize: row.partySize,
  }
}

/**
 * The kinds the money sections read: a table's payment, a booking's prepayment (#690) and a song
 * request's payment (#796).
 */
const SHOWN_KINDS: string[] = [...TABLE_PAYMENT_KINDS, 'prepayment', 'song_request']

/** The night's bookings' prepayments that were taken: their booking's night, never a table. */
async function readPrepayments(
  tx: ReadTx,
  venueId: string,
  day: string,
): Promise<readonly NightPrepayment[]> {
  const rows = await tx
    .select({
      id: payments.id,
      amountMinor: payments.amountMinor,
      refundedMinor: payments.refundedMinor,
      heldMinor: refundsHeldSql,
      currency: payments.currency,
      dispute: payments.dispute,
      at: payments.createdAt,
      ...bookingColumns,
    })
    .from(payments)
    .innerJoin(reservations, eq(reservations.id, payments.reservationId))
    .leftJoin(guests, eq(guests.id, reservations.guestId))
    .where(
      and(
        eq(payments.venueId, venueId),
        eq(payments.serviceDate, day),
        eq(payments.kind, 'prepayment'),
        eq(payments.state, 'captured'),
      ),
    )
    .orderBy(asc(reservations.startsAt), asc(payments.id))
    .limit(PAYMENTS_MAX_ROWS)
  return rows.flatMap((row): NightPrepayment[] => {
    const booking = bookingOf(row)
    return booking === null
      ? []
      : [
          {
            id: row.id,
            paymentNumber: paymentNumberOf(row.id),
            booking,
            amountMinor: row.amountMinor,
            refundedMinor: refundMadeMinor(row),
            currency: row.currency,
            dispute: row.dispute,
            at: row.at,
          },
        ]
  })
}

/** The night's song requests' card payments that were taken: their request's night, never a table. */
async function readSongPayments(
  tx: ReadTx,
  venueId: string,
  day: string,
): Promise<readonly NightSongPayment[]> {
  const rows = await tx
    .select({
      id: payments.id,
      amountMinor: payments.amountMinor,
      refundedMinor: payments.refundedMinor,
      heldMinor: refundsHeldSql,
      currency: payments.currency,
      dispute: payments.dispute,
      at: payments.createdAt,
      ...songColumns,
    })
    .from(payments)
    .innerJoin(songRequests, eq(songRequests.id, payments.songRequestId))
    .leftJoin(songs, eq(songs.id, songRequests.songId))
    .where(
      and(
        eq(payments.venueId, venueId),
        eq(payments.serviceDate, day),
        eq(payments.kind, 'song_request'),
        eq(payments.state, 'captured'),
      ),
    )
    .orderBy(asc(payments.createdAt), asc(payments.id))
    .limit(PAYMENTS_MAX_ROWS)
  return rows.flatMap((row): NightSongPayment[] => {
    const song = songOf(row)
    return song === null
      ? []
      : [
          {
            id: row.id,
            paymentNumber: paymentNumberOf(row.id),
            song,
            amountMinor: row.amountMinor,
            refundedMinor: refundMadeMinor(row),
            currency: row.currency,
            dispute: row.dispute,
            at: row.at,
          },
        ]
  })
}

async function moneySections(
  tx: ReadTx,
  venue: { readonly id: string; readonly timezone: string; readonly dayEndsAt: string },
  day: string,
): Promise<NightMoneySections> {
  const venueId = venue.id
  const raised = await tx
    .select({
      id: alerts.id,
      kind: alerts.kind,
      subjectId: alerts.subjectId,
      raisedAt: alerts.raisedAt,
      doneAt: alerts.doneAt,
      doneBy: alerts.doneBy,
      via: alerts.via,
      details: alerts.details,
      tableName: venueTables.name,
      tableNumber: venueTables.number,
    })
    .from(alerts)
    .innerJoin(payments, eq(payments.id, alerts.subjectId))
    .innerJoin(venueTables, eq(venueTables.id, payments.tableId))
    .where(
      and(
        eq(alerts.venueId, venueId),
        eq(alerts.serviceDate, day),
        inArray(alerts.kind, [...PAYMENT_ALERT_KINDS]),
      ),
    )
    .orderBy(asc(alerts.raisedAt), asc(alerts.id))
  const paymentIds = [...new Set(raised.map((row) => row.subjectId))]
  const answers =
    paymentIds.length === 0
      ? []
      : await tx
          .select({
            paymentId: logEntries.paymentId,
            reason: logEntries.reason,
            details: logEntries.details,
            at: logEntries.at,
            actor: logEntries.actor,
            via: logEntries.via,
          })
          .from(logEntries)
          .where(
            and(
              eq(logEntries.venueId, venueId),
              eq(logEntries.kind, 'payment.answered'),
              inArray(logEntries.paymentId, paymentIds),
            ),
          )
          .orderBy(asc(logEntries.seq))
  const names = await whoOf(tx, [
    ...answers.map((answer) => answer.actor),
    ...raised.flatMap((row) => (row.doneBy === null ? [] : [row.doneBy])),
  ])
  // The first answer at or after the alert was raised: a pay-first sent order asks its question again
  // with a new alert, and the earlier answer belongs to the earlier one.
  const answered = (paymentId: string, answering: string, notBefore: Date) =>
    answers.find(
      (answer) =>
        answer.paymentId === paymentId &&
        answer.at.getTime() >= notBefore.getTime() &&
        (answer.details.answering ?? 'close') === answering &&
        (ANSWER_CODES as readonly (string | null)[]).includes(answer.reason),
    )
  const alertRows = raised.map((row): NightMoneyAlert => {
    const base = {
      alertId: row.id,
      kind: row.kind,
      paymentId: row.subjectId,
      table: row.tableName ?? row.tableNumber ?? '',
      numbered: row.tableName === null && row.tableNumber !== null,
      raisedAt: row.raisedAt,
      outcomeUnknown: row.details.outcome === 'unknown',
      ...(row.details.billClosed === false ? { billOpen: true as const } : {}),
      ...(row.kind === PAYMENT_UNCONFIRMED_KIND && somethingToCollect(row.details)
        ? { partPaid: true as const }
        : {}),
    }
    // One answered "Paid twice" stays open until the card is refunded, and its answer is shown.
    const { doneAt } = row
    if (doneAt === null && row.details[PAID_TWICE_DETAIL] !== true) {
      return { ...base, answer: null }
    }
    const question =
      row.kind === PAYMENT_UNCONFIRMED_KIND
        ? 'close'
        : row.kind === PAYMENT_LINES_NOT_BACK_KIND
          ? 'lines_not_back'
          : null
    if (question !== null) {
      const answer = answered(row.subjectId, question, row.raisedAt)
      if (answer !== undefined) {
        return {
          ...base,
          answer: {
            code: answer.reason as (typeof ANSWER_CODES)[number],
            who: names.get(answer.actor) ?? RESTRO,
            via: answer.via,
            at: answer.at,
          },
        }
      }
      // Closed without an answer: the hold ran out first (`payment.expired`).
      if (doneAt !== null) {
        return { ...base, answer: { code: 'expired', who: RESTRO, via: null, at: doneAt } }
      }
    }
    if (doneAt === null) return { ...base, answer: null }
    // A day-close clearing answers nothing: the alert stays "not answered yet".
    if (row.details.clearedAt !== undefined) return { ...base, answer: null }
    return {
      ...base,
      answer: {
        code: 'seen',
        who: row.doneBy === null ? RESTRO : (names.get(row.doneBy) ?? RESTRO),
        via: row.via,
        at: doneAt,
      },
    }
  })

  // Section 5: the refunds seen on the day, then every earlier one still waiting for a storno. One
  // that owes none (`noReceipt`) stays listed only until Restro has sent it.
  const refundRows = await tx
    .select({
      refundId: paymentRefunds.id,
      paymentId: paymentRefunds.paymentId,
      name: venueTables.name,
      number: venueTables.number,
      ...bookingColumns,
      ...songColumns,
      amountMinor: paymentRefunds.amountMinor,
      currency: payments.currency,
      receiptNumber: payments.receiptNumber,
      serviceDate: paymentRefunds.serviceDate,
      seenAt: paymentRefunds.seenAt,
      ...recordColumns,
      stornoAt: paymentRefunds.stornoAt,
      stornoBy: paymentRefunds.stornoBy,
      origin: paymentRefunds.origin,
      providerKind: payments.providerKind,
      waitsForAccess: refundWaitsForAccessSql,
      noReceipt: refundOwesNoStorno(tx),
      stornoVia: sql<string | null>`(select l.via from ${logEntries} l
        where l.venue_id = ${paymentRefunds.venueId} and l.payment_id = ${paymentRefunds.paymentId}
          and l.kind = 'payment.storno'
          and l.to_state = 'done' and l.details ->> 'refundId' = ${paymentRefunds.id}
        order by l.seq desc limit 1)`,
    })
    .from(paymentRefunds)
    .innerJoin(payments, eq(payments.id, paymentRefunds.paymentId))
    .leftJoin(venueTables, eq(venueTables.id, payments.tableId))
    .leftJoin(reservations, eq(reservations.id, payments.reservationId))
    .leftJoin(guests, eq(guests.id, reservations.guestId))
    .leftJoin(songRequests, eq(songRequests.id, payments.songRequestId))
    .leftJoin(songs, eq(songs.id, songRequests.songId))
    .where(
      and(
        eq(paymentRefunds.venueId, venue.id),
        or(
          and(
            isTablePaymentKind(),
            or(
              eq(paymentRefunds.serviceDate, day),
              and(
                lt(paymentRefunds.serviceDate, day),
                sql`${paymentRefunds.stornoAt} is null and ${paymentRefunds.failedAt} is null`,
                // One made outside Restro that the provider holds owes none yet (#1398).
                not(heldOutsideSql),
                // Of one whose end nobody knows (#1290): until a person answered, and then until its
                // storno, unless a person recorded that no receipt was printed.
                or(
                  and(isNull(paymentRefunds.providerRefundRef), isNull(paymentRefunds.answer)),
                  refundNotKnownSql,
                  not(refundOwesNoStorno(tx)),
                ),
                not(noReceiptSaidSql),
              ),
            ),
          ),
          // A prepayment's refund is of its booking's night only, whenever it was seen (#690); a
          // song payment's of its request's night (#796).
          and(
            inArray(payments.kind, ['prepayment', 'song_request']),
            eq(payments.serviceDate, day),
          ),
        ),
      ),
    )
    .orderBy(asc(paymentRefunds.serviceDate), asc(paymentRefunds.seenAt), asc(paymentRefunds.id))
    .limit(PAYMENTS_MAX_ROWS)
  // Who saw a refund that did not go through: the newest entry about it, if it says `seen` (#234);
  // a person's answer since makes it news again (#1290), as on Tonight.
  const failed = refundRows.filter((row) => row.failedAt !== null)
  const failedIds = failed.map((row) => row.refundId)
  const seenEntries =
    failedIds.length === 0
      ? []
      : await tx
          .select({
            details: logEntries.details,
            toState: logEntries.toState,
            actor: logEntries.actor,
            via: logEntries.via,
            at: logEntries.at,
          })
          .from(logEntries)
          .where(
            and(
              eq(logEntries.venueId, venue.id),
              // Every such entry names its payment, whose index serves the read.
              inArray(
                logEntries.paymentId,
                failed.map((row) => row.paymentId),
              ),
              inArray(logEntries.kind, [...FAILED_REFUND_SEEN_KINDS]),
              inArray(sql<string>`${logEntries.details} ->> 'refundId'`, failedIds),
            ),
          )
          .orderBy(asc(logEntries.seq))
  const seenOf = (refundId: string) => {
    const latest = seenEntries.filter((entry) => entry.details.refundId === refundId).at(-1)
    return latest?.toState === 'seen' ? latest : undefined
  }
  // Who asked for each refund Restro sent: its request in the Log, one read for the page (#1211).
  const lineRefunds = refundRows.filter((row) => row.origin === 'line')
  const askers = await refundAskers(
    tx,
    venue.id,
    lineRefunds.map((row) => ({ refundId: row.refundId, paymentId: row.paymentId })),
    lineRefunds.map((row) => row.serviceDate).reduce((a, b) => (a < b ? a : b), day),
  )
  const stornoNames = await whoOf(tx, [
    ...refundRows.flatMap((row) => (row.stornoBy === null ? [] : [row.stornoBy])),
    ...answerActors(refundRows),
    ...askers.values(),
    ...failedIds.flatMap((id) => seenOf(id)?.actor ?? []),
  ])
  // Section 6: the disputes opened on the day (a dispute read before its times were kept belongs
  // to its payment's day), and how many are open now.
  const nearDay = new Date(`${day}T12:00:00Z`).getTime()
  const disputed = await tx
    .select({
      id: payments.id,
      serviceDate: payments.serviceDate,
      tableName: venueTables.name,
      tableNumber: venueTables.number,
      amountMinor: payments.amountMinor,
      currency: payments.currency,
      dispute: payments.dispute,
      disputeOpenedAt: payments.disputeOpenedAt,
      disputeDueAt: payments.disputeDueAt,
      ...bookingColumns,
      ...songColumns,
    })
    .from(payments)
    .leftJoin(venueTables, eq(venueTables.id, payments.tableId))
    .leftJoin(reservations, eq(reservations.id, payments.reservationId))
    .leftJoin(guests, eq(guests.id, reservations.guestId))
    .leftJoin(songRequests, eq(songRequests.id, payments.songRequestId))
    .leftJoin(songs, eq(songs.id, songRequests.songId))
    .where(
      and(
        eq(payments.venueId, venue.id),
        inArray(payments.kind, SHOWN_KINDS),
        sql`${payments.dispute} is not null`,
        or(
          and(sql`${payments.disputeOpenedAt} is null`, eq(payments.serviceDate, day)),
          sql`${payments.disputeOpenedAt} between ${new Date(nearDay - 3 * DAY_MS)} and ${new Date(nearDay + 3 * DAY_MS)}`,
        ),
      ),
    )
    .orderBy(asc(payments.disputeOpenedAt), asc(payments.createdAt), asc(payments.id))
  const [open] = await tx
    .select({ n: sql<string>`count(*)` })
    .from(payments)
    .where(
      and(
        eq(payments.venueId, venue.id),
        eq(payments.dispute, 'open'),
        inArray(payments.kind, SHOWN_KINDS),
      ),
    )
  const [alarm] = await tx
    .select({ id: alerts.id })
    .from(alerts)
    .where(
      and(
        eq(alerts.venueId, venue.id),
        eq(alerts.kind, PAYMENT_REFUND_ALARM_KIND),
        eq(alerts.serviceDate, day),
      ),
    )
    .limit(1)
  return {
    alerts: alertRows,
    refundAlarm: alarm !== undefined,
    refunds: refundRows.map(
      (row): NightRefund => ({
        refundId: row.refundId,
        paymentId: row.paymentId,
        paymentNumber: paymentNumberOf(row.paymentId),
        table: row.name ?? row.number ?? '',
        numbered: row.name === null && row.number !== null,
        booking: bookingOf(row),
        song: songOf(row),
        amountMinor: row.amountMinor,
        currency: row.currency,
        receiptNumber: row.receiptNumber,
        serviceDate: row.serviceDate,
        // A prepayment's refund is listed on its booking's night only, never as an earlier one; a
        // song payment's on its request's night (#796).
        earlier:
          row.reservationId === null && row.songRequestId === null && row.serviceDate !== day,
        failed: row.failedAt !== null,
        held: refundHeld(row),
        providerKind: row.providerKind,
        ...refundRecordOf(row, stornoNames),
        requestedBy:
          row.origin === 'line'
            ? (stornoNames.get(askers.get(row.refundId) ?? UNKNOWN_ASKER) ?? RESTRO)
            : null,
        sending: ownRefund(row) && refundUnderWay(row),
        waitsForAccess: row.waitsForAccess,
        noReceipt: row.noReceipt,
        storno:
          row.stornoAt === null || row.stornoBy === null
            ? null
            : {
                who: stornoNames.get(row.stornoBy) ?? RESTRO,
                via: row.stornoVia,
                at: row.stornoAt,
              },
        seen: ((entry) =>
          entry === undefined
            ? null
            : { who: stornoNames.get(entry.actor) ?? RESTRO, via: entry.via, at: entry.at })(
          seenOf(row.refundId),
        ),
      }),
    ),
    disputes: {
      rows: disputed.flatMap((row): NightDispute[] => {
        const openedAt = row.disputeOpenedAt
        if (openedAt !== null && serviceDate(openedAt, venue.timezone, venue.dayEndsAt) !== day) {
          return []
        }
        return [
          {
            paymentId: row.id,
            paymentNumber: paymentNumberOf(row.id),
            table: row.tableName ?? row.tableNumber ?? '',
            numbered: row.tableName === null && row.tableNumber !== null,
            booking: bookingOf(row),
            song: songOf(row),
            amountMinor: row.amountMinor,
            currency: row.currency,
            state: row.dispute ?? '',
            serviceDate: row.serviceDate,
            openedAt,
            dueAt: row.disputeDueAt,
          },
        ]
      }),
      openCount: Number(open?.n ?? 0),
    },
  }
}

export { PAGE as PAYMENTS_PAGE_SIZE }

// ───────────────────────────── one payment's sheet ─────────────────────────────

/** One step of a payment in its sheet. */
export interface PaymentStep {
  readonly at: Date
  readonly kind: 'payment.state' | 'payment.answered'
  readonly toState: string | null
  readonly reason: string | null
  /** As the payment's row has it. */
  readonly cancelledBy?: Cancel['cancelledBy']
  readonly who: Who
  readonly via: string | null
}

/** Everything about one payment (the Log's and the end of the night's sheet). */
export interface PaymentDetail {
  readonly payment: NightPaymentRow
  /** The number the guest shows the waiter on the Paid screen (`paymentNumberOf`). */
  readonly number: string
  readonly lines: readonly PaymentLineDetail[]
  /**
   * Restro's own refunds are switched off at the venue (the tripwire, 148): the sheet offers no
   * "Not served" and says so.
   */
  readonly refundRouteOff: boolean
  readonly steps: readonly PaymentStep[]
  /** The provider's kind (`payments.provider_kind`), for the screen to name it. */
  readonly providerKind: string
  /** The refunds the venue made at the provider, oldest first; empty for a reader who sees no tips. */
  readonly refunds: readonly PaymentRefundLine[]
  /** Where a dispute stands, with its times; null for none. */
  readonly dispute: {
    readonly state: string
    readonly openedAt: Date | null
    readonly dueAt: Date | null
    readonly closedAt: Date | null
  } | null
  /**
   * The "Dispute evidence" of the payment: for `payments.dispute` only (it holds the provider's
   * payment id), else null. The text is `disputeEvidenceText` of it.
   */
  readonly evidence: DisputeEvidenceInput | null
}

/** One line of a payment in its sheet. */
export interface PaymentLineDetail {
  readonly name: string
  readonly quantity: string
  readonly amountMinor: number
  /** The line's place in the payment: what "Not served" names. */
  readonly position: number
  /** What the POS closed the line for, or null when the line was not paid (never refundable). */
  readonly closedMinor: number | null
  /**
   * Restro's own refund of the line, if one was asked (148): `sending` until the provider's list
   * shows it (D72), then `refunded`; `failed` when it did not go through, for every card or for
   * one card of a group payment whose tries ran out (#987 item 2); `unknown` while nobody knows how
   * it ended (#1290), and nothing offers to send it again. `amountMinor` is what goes back, or what
   * did not go through, or what nobody knows of; `refundedMinor` is what went back.
   */
  readonly refund: {
    readonly refundId: string
    readonly state: StaffLineRefundState
    readonly amountMinor: number
    readonly refundedMinor: number
    /** One card's or more is not sent: the provider refuses Restro's access (#1290). */
    readonly waitsForAccess: boolean
    /** Who asked for the refund that stands first, from its request in the Log (#1211). */
    readonly by: Who
    /** A person's answer about it (#1290), the newest of its cards'; null where none stands. */
    readonly answer: RefundRecord['answer']
  } | null
}

/** One refund of a payment in its sheet. */
export interface PaymentRefundLine extends RefundRecord {
  readonly refundId: string
  readonly amountMinor: number
  readonly seenAt: Date
  readonly failed: boolean
  /** The provider has the refund and hasn't made it yet (#1398). */
  readonly held: boolean
  /**
   * Restro sent it for a line staff marked "Not served" (148), or gave a card's whole capture back
   * when its group payment ended before the bill was paid (`share_ended`, D202, #1068); or the venue
   * made it at the provider.
   */
  readonly origin: 'provider' | 'line' | 'share_ended'
  /** No receipt covers the card's money, as `NightRefund.noReceipt` (#1290): no storno is owed. */
  readonly noReceipt: boolean
  /**
   * For a refund Restro sent for a line: who asked for it, from its request in the Log, as
   * `NightRefund.requestedBy` (#1211), and whether the provider's list shows it yet.
   */
  readonly requestedBy: Who | null
  readonly confirmed: boolean
  /** Not sent: the provider refuses Restro's access, and it goes once access is back (#1290). */
  readonly waitsForAccess: boolean
  readonly storno: { readonly who: Who; readonly via: string | null; readonly at: Date } | null
}

/**
 * One payment for its sheet; null `detail` when it is not this venue's. For `payments.see`; tips only
 * with `records.tips`, and the evidence for a dispute with `payments.dispute`.
 */
export async function readPaymentDetail(
  pool: DbPool,
  input: ReadInput & { readonly paymentId: string },
): Promise<
  | { readonly ok: true; readonly access: NightAccess; readonly detail: PaymentDetail | null }
  | { readonly ok: false; readonly code: NightRefusal }
> {
  return withTenant(pool, input.tenantId, async (tx) => {
    const opened = await open(tx, input)
    if (!opened.ok) return opened
    const { reader } = opened
    if (!reader.may('payments.see')) return { ok: false, code: 'permission_denied' } as const
    const full = reader.may('records.tips')
    const disputes = reader.may('payments.dispute')
    const [row] = await paymentQuery(tx).where(
      and(eq(payments.venueId, reader.venue.id), eq(payments.id, input.paymentId)),
    )
    if (row === undefined) return { ok: true, access: accessOf(reader), detail: null } as const
    const lineRows = await tx
      .select({
        name: paymentLines.displayName,
        quantity: paymentLines.quantity,
        amountMinor: paymentLines.posAmountMinor,
        position: paymentLines.position,
        closedMinor: paymentLines.closedMinor,
      })
      .from(paymentLines)
      .where(eq(paymentLines.paymentId, row.id))
      .orderBy(asc(paymentLines.position))
    // Restro's own refunds of the lines (148), read for whoever opens the sheet: they hold a line's
    // amount and no tip, and the one who taps "Not served" must see what became of it.
    // On a bill that used a party's prepayment (D181, #683), a line's part that went back to the
    // booking's prepayment is a row of the prepayment: read with the bill's own.
    const lineRefundRows = [
      ...(await tx
        .select({
          refundId: paymentRefunds.id,
          paymentId: paymentRefunds.paymentId,
          position: paymentRefunds.linePosition,
          holdId: paymentRefunds.holdId,
          amountMinor: paymentRefunds.amountMinor,
          ...refundAnswerColumns,
          waitsForAccess: refundWaitsForAccessSql,
          actor: paymentRefunds.actor,
          serviceDate: paymentRefunds.serviceDate,
        })
        .from(paymentRefunds)
        .innerJoin(payments, eq(payments.id, paymentRefunds.paymentId))
        .where(and(eq(paymentRefunds.paymentId, row.id), eq(paymentRefunds.origin, 'line')))
        .orderBy(asc(paymentRefunds.seenAt), asc(paymentRefunds.id))),
      ...(await advanceLineRefunds(tx, [row.id])),
    ]
    const [account] = await tx
      .select({ off: paymentAccounts.refundRouteOffAt })
      .from(paymentAccounts)
      .where(eq(paymentAccounts.venueId, reader.venue.id))
    const steps = await tx
      .select({
        at: logEntries.at,
        kind: logEntries.kind,
        toState: logEntries.toState,
        details: logEntries.details,
        reason: logEntries.reason,
        actor: logEntries.actor,
        via: logEntries.via,
      })
      .from(logEntries)
      .where(
        and(
          eq(logEntries.venueId, reader.venue.id),
          eq(logEntries.paymentId, row.id),
          inArray(logEntries.kind, ['payment.state', 'payment.answered']),
        ),
      )
      .orderBy(asc(logEntries.seq))
    const [extra] = await tx
      .select({
        providerPaymentRef: payments.providerPaymentRef,
        threeDsResult: payments.threeDsResult,
        authorisationCode: payments.authorisationCode,
        fiscalMemoryNumber: payments.fiscalMemoryNumber,
        disputeOpenedAt: payments.disputeOpenedAt,
        disputeClosedAt: payments.disputeClosedAt,
        disputeDueAt: payments.disputeDueAt,
        providerKind: payments.providerKind,
      })
      .from(payments)
      .where(eq(payments.id, row.id))
    const refundRows =
      full || disputes
        ? await tx
            .select({
              refundId: paymentRefunds.id,
              amountMinor: paymentRefunds.amountMinor,
              seenAt: paymentRefunds.seenAt,
              ...recordColumns,
              stornoAt: paymentRefunds.stornoAt,
              stornoBy: paymentRefunds.stornoBy,
              origin: paymentRefunds.origin,
              waitsForAccess: refundWaitsForAccessSql,
              noReceipt: refundOwesNoStorno(tx),
              serviceDate: paymentRefunds.serviceDate,
            })
            .from(paymentRefunds)
            .innerJoin(payments, eq(payments.id, paymentRefunds.paymentId))
            .where(eq(paymentRefunds.paymentId, row.id))
            .orderBy(asc(paymentRefunds.seenAt), asc(paymentRefunds.id))
        : []
    // Who asked for each refund shown: its request in the Log (#1211). A part that went back to
    // the booking's prepayment is a row of that payment, requested on this bill's own day.
    const lineRefunds = [
      ...lineRefundRows.map((refund) => ({
        refundId: refund.refundId,
        paymentId: refund.paymentId,
      })),
      ...refundRows.flatMap((refund) =>
        refund.origin === 'line' ? [{ refundId: refund.refundId, paymentId: row.id }] : [],
      ),
    ]
    const askers = await refundAskers(
      tx,
      reader.venue.id,
      lineRefunds,
      [...lineRefundRows, ...refundRows].reduce(
        (earliest, refund) =>
          'serviceDate' in refund && refund.serviceDate < earliest ? refund.serviceDate : earliest,
        row.serviceDate,
      ),
    )
    const names = await whoOf(tx, [
      ...askers.values(),
      ...steps.map((step) => step.actor),
      ...refundRows.flatMap((refund) => (refund.stornoBy === null ? [] : [refund.stornoBy])),
      ...answerActors(refundRows),
      ...answerActors(lineRefundRows),
    ])
    const stornoVias =
      refundRows.length === 0
        ? []
        : await tx
            .select({ details: logEntries.details, via: logEntries.via })
            .from(logEntries)
            .where(
              and(
                eq(logEntries.venueId, reader.venue.id),
                eq(logEntries.paymentId, row.id),
                eq(logEntries.kind, 'payment.storno'),
                eq(logEntries.toState, 'done'),
              ),
            )
            .orderBy(asc(logEntries.seq))
    const viaOf = (refundId: string) =>
      stornoVias.filter((entry) => entry.details.refundId === refundId).at(-1)?.via ?? null
    const cancels = await cancelsOf(
      tx,
      reader.venue.id,
      [row, ...steps].some((one) => one.reason === CANCELLED) ? [row.id] : [],
    )
    const moved = (await mayHaveMoved({ tx }, [row.id])).has(row.id)
    const stepViews = steps.map((step) => ({
      at: step.at,
      kind: step.kind as PaymentStep['kind'],
      toState: shownPaymentStep(step.toState, step.details, moved),
      reason: step.reason,
      ...cancelledBy(row, step.reason, cancels),
      who: names.get(step.actor) ?? RESTRO,
      via: step.via,
    }))
    const refunds = refundRows.map(
      (refund): PaymentRefundLine => ({
        refundId: refund.refundId,
        amountMinor: refund.amountMinor,
        seenAt: refund.seenAt,
        failed: refund.failedAt !== null,
        held: refundHeld(refund),
        ...refundRecordOf(refund, names),
        origin:
          refund.origin === 'line' || refund.origin === 'share_ended' ? refund.origin : 'provider',
        requestedBy:
          refund.origin === 'line'
            ? (names.get(askers.get(refund.refundId) ?? UNKNOWN_ASKER) ?? RESTRO)
            : null,
        confirmed:
          !refundHeld(refund) &&
          !refundNotKnown(refund) &&
          (!ownRefund(refund) || refund.confirmedAt !== null),
        waitsForAccess: refund.waitsForAccess,
        noReceipt: refund.noReceipt,
        storno:
          refund.stornoAt === null || refund.stornoBy === null
            ? null
            : {
                who: names.get(refund.stornoBy) ?? RESTRO,
                via: viaOf(refund.refundId),
                at: refund.stornoAt,
              },
      }),
    )
    // A group payment's line has one row per card (#546), a line that used the prepayment one per
    // payment (D181): its amount over all of them, and "refunded" once every one is confirmed.
    const lines: PaymentLineDetail[] = lineRows.map((line) => {
      const rows = lineRefundRows.filter((candidate) => candidate.position === line.position)
      const refund = lineRefundStanding(rows)
      return {
        ...line,
        refund:
          refund === null
            ? null
            : {
                refundId: refund.first.refundId,
                state: refund.state,
                amountMinor: refund.amountMinor,
                refundedMinor: refund.refundedMinor,
                waitsForAccess: rows.some((one) => one.waitsForAccess),
                by: names.get(askers.get(refund.first.refundId) ?? UNKNOWN_ASKER) ?? RESTRO,
                answer:
                  rows.map((one) => answerOf(one, names)).findLast((one) => one !== null) ?? null,
              },
      }
    })
    const payment = rowOf(row, full, cancels)
    const dispute =
      row.dispute === null
        ? null
        : {
            state: row.dispute,
            openedAt: extra?.disputeOpenedAt ?? null,
            dueAt: extra?.disputeDueAt ?? null,
            closedAt: extra?.disputeClosedAt ?? null,
          }
    const evidenceWho = (by: Who): EvidenceWho => by
    // The text that goes to the bank carries the true charge, tip included (#222), so it has a
    // permission of its own and reads the payment whole, whatever its reader sees on the sheet.
    const charged = rowOf(row, true, cancels)
    const evidence: DisputeEvidenceInput | null = disputes
      ? {
          paymentNumber: paymentNumberOf(row.id),
          serviceDate: row.serviceDate,
          timeZone: reader.venue.timezone,
          currency: row.currency as DisputeEvidenceInput['currency'],
          amountMinor: charged.amountMinor,
          tipMinor: charged.tipMinor ?? 0,
          capturedMinor: charged.capturedMinor,
          table: payment.table,
          tableNumbered: payment.numbered,
          payTable: payment.payTable,
          payTableNumbered: row.payTableName === null && row.payTableNumber !== null,
          bar: payment.bar,
          lines: lines.map((line) => ({
            name: line.name,
            quantity: line.quantity,
            amountMinor: line.amountMinor,
          })),
          steps: stepViews.map((step) => ({ ...step, who: evidenceWho(step.who) })),
          threeDs: extra?.threeDsResult ?? null,
          providerPaymentRef: extra?.providerPaymentRef ?? null,
          authorisationCode: extra?.authorisationCode ?? null,
          receiptNumber: row.receiptNumber,
          fiscalMemoryNumber: extra?.fiscalMemoryNumber ?? null,
          dispute:
            dispute === null
              ? null
              : {
                  state: dispute.state as 'open' | 'won' | 'lost',
                  openedAt: dispute.openedAt,
                  dueAt: dispute.dueAt,
                  closedAt: dispute.closedAt,
                },
          // One the provider still holds is no refund to tell the bank of (#1398).
          refunds: refunds
            .filter((refund) => !refund.held)
            .map((refund) => ({
              amountMinor: refund.amountMinor,
              seenAt: refund.seenAt,
              failed: refund.failed,
              noReceipt: refund.noReceipt,
              unknown: refund.unknown,
              recorded:
                refund.answer?.value === 'refunded'
                  ? { who: evidenceWho(refund.answer.who), at: refund.answer.at }
                  : null,
              receiptUnknown: refund.receiptUnknown,
              noReceiptSaid:
                refund.noReceiptSaid === null
                  ? null
                  : { who: evidenceWho(refund.noReceiptSaid.who), at: refund.noReceiptSaid.at },
              storno:
                refund.storno === null
                  ? null
                  : { who: evidenceWho(refund.storno.who), at: refund.storno.at },
            })),
        }
      : null
    return {
      ok: true,
      access: accessOf(reader),
      detail: {
        payment,
        number: paymentNumberOf(row.id),
        lines,
        refundRouteOff: account?.off != null,
        steps: stepViews,
        providerKind: extra?.providerKind ?? row.kind,
        refunds: full ? refunds : [],
        dispute,
        evidence,
      },
    } as const
  })
}

// ───────────────────────── the payment lines of the closing message ─────────────────────────

/**
 * What the group's closing message says of the day's card payments (#115): how many were taken and
 * the table and the trouble of each to fix. Counts and words only, never an amount. For the worker
 * (no actor). Null when the venue is gone.
 */
export async function readNightPaymentsReport(
  pool: DbPool,
  input: { readonly tenantId: string; readonly venueId: string; readonly day: string },
): Promise<{
  readonly taken: number
  readonly fix: readonly {
    readonly name: string | null
    readonly number: string | null
    readonly what: NightPayWhat
    /** The payment number, for the receipts not brought and a booking's prepayment. */
    readonly paymentNumber?: string
    /** A booking's prepayment (#584): no table, the line names the booking's prepayment. */
    readonly booking?: boolean
  }[]
}> {
  return withTenant(pool, input.tenantId, async (tx) => {
    const inDay = and(eq(payments.venueId, input.venueId), eq(payments.serviceDate, input.day))
    const [taken] = await tx
      .select({ n: sql<string>`count(*)` })
      .from(payments)
      .where(and(inDay, eq(payments.state, 'captured'), isTablePaymentKind()))
    const rows = await paymentQuery(tx)
      .where(and(inDay, FIX_CONDITION))
      .orderBy(asc(payments.createdAt), asc(payments.id))
      .limit(PAYMENTS_MAX_ROWS)
    const notBrought = (await receiptsNotBrought(tx, input.venueId, input.day)).rows
    const stornoNotDone = await refundsToDo(tx, input.venueId)
    return {
      taken: Number(taken?.n ?? 0),
      fix: [
        ...rows.flatMap((row) => {
          const problem = problemOf(row)
          if (problem === null) return []
          // The group may hold staff, who are not shown these rows: counts of the rest only.
          if (problem === 'capture_failed' || problem === 'expired') return []
          const what: NightPayWhat = paidTwice(row)
            ? 'paid_twice'
            : problem === 'unconfirmed' && questionOf(row.reason) === 'lines_not_back'
              ? 'lines_not_back'
              : problem
          // A payment with no receipt number carries its payment number, so a reader sees it is the
          // same payment as its "receipt not brought" line.
          return [
            {
              name: row.tableName,
              number: row.tableNumber,
              what,
              ...(what === 'no_receipt' ? { paymentNumber: paymentNumberOf(row.id) } : {}),
            },
          ]
        }),
        ...notBrought.map((row) => ({
          name: row.name,
          number: row.number,
          what: 'receipt_not_brought' as const,
          paymentNumber: row.paymentNumber,
        })),
        // A refund with no storno, from any day, without its amount (decision log 5.8, 5.17).
        // A booking's prepayment has no table (#584): its payment number finds it instead. A song
        // payment's refund is not one: it has no storno (#869).
        ...stornoNotDone.map((refund) => ({
          name: refund.name,
          number: refund.number,
          what: refund.receiptUnknown
            ? ('storno_if_receipt' as const)
            : ('storno_not_done' as const),
          ...(refund.booking !== null
            ? { booking: true, paymentNumber: refund.paymentNumber }
            : {}),
        })),
      ],
    }
  })
}
