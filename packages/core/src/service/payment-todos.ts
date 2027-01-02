// The rows behind the storno and dispute to-dos (#222; decision log 5.3, 5.7, 5.11, 5.17): the
// refunds still waiting for a storno, the disputes still open, and the refunds that did not go
// through and still ask for a person (`refundsFailed`). Plain reads on a transaction the caller opened (Tonight's
// read, the end of the night's, the payment's sheet); they check no right. They read the payment
// records by their state, never the alerts (a cleared alert hides no money work, #162). Our ids
// and public fields only (rule 3).
//
// A refund of a booking's prepayment (#584) is listed too: it has no table, so its row names the
// booking (its reservation and party name) instead, and no word of it assumes a table. So is a
// prepayment's open dispute (#656). A song payment's open dispute (#796) is listed the same way,
// naming the song request (`PaymentSong`): a song payment has no table and no booking. A song
// payment's refund makes no storno to-do (#869): it has no POS bill and no receipt to storno
// (Martin 12-04: song requests are handled through the provider, our dashboard and the DJ pool).
//
// A line refunded on a group payment (#546) is one refund row per card; it is still one storno at
// the till, so it is one to-do (#1068): the line's cards listed with what each gets back, a card
// whose refund did not go through kept in the list, and one "Storno done" answers every row of it.

import {
  guests,
  logEntries,
  paymentHolds,
  paymentRefunds,
  payments,
  type ReadTx,
  reservations,
  songRequests,
  songs,
  venueTables,
} from '@restro/db'
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  not,
  or,
  type SQL,
  sql,
} from 'drizzle-orm'
import { type AnyPgColumn, alias } from 'drizzle-orm/pg-core'

import { addMinor } from '../money'
import { paymentNumberOf } from './payment-number'
import { type PaymentSong, songColumns, songOf } from './payment-song'
import { receiptNotKnownSql, refundOwesNoStorno } from './refund-receipt'
import {
  heldOutsideSql,
  refundNotKnownSql,
  refundSaidNotMadeSql,
  standingAnswer,
} from './refund-result'
import { REFUND_CARD_TRIES } from './share-refund-state'
import { withoutTipMinor } from './staff-amount'
import { RESTRO, type Who, whoOf } from './staff-names'

/**
 * A refund's amount for a reader who sees no tips: at most the payment less its tip, so a refund
 * of the whole payment never gives the tip away (#220).
 */
export function refundShownMinor(
  refundMinor: number,
  capturedMinor: number,
  tipMinor: number,
): number {
  const billMinor = withoutTipMinor(capturedMinor, tipMinor) ?? 0
  return Math.min(refundMinor, billMinor)
}

/** The most rows one read returns: a night's refunds are far below it. */
export const MAX_TODOS = 2000

/** One card of a group payment's refunded line, in its to-do (#1068). */
export interface RefundToDoCard {
  /** The card's place among the payment's cards, from 1, in the order they were taken. */
  readonly card: number
  /** What the line gives back to this card. */
  readonly amountMinor: number
  /** The card's refund did not go through (it is tried again, or its tries ran out). */
  readonly failed: boolean
  /** Nobody knows whether the card's refund went through (#1290): its own question asks. */
  readonly unknown: boolean
}

/** One refund still waiting for a storno, as the row needs it (decision log 5.6). */
export interface RefundToDo {
  /**
   * The refund the storno answers. For a group payment's line, the first of its cards' rows: one
   * "Storno done" with it answers every card of that line (`payment.storno_done`, #1068).
   */
  readonly refundId: string
  readonly paymentId: string
  readonly paymentNumber: string
  /** The payment's table; null for a booking's prepayment, which has none (#584). */
  readonly tableId: string | null
  readonly name: string | null
  readonly number: string | null
  /** The booking a prepayment's refund is of (#584); null for a table's payment. */
  readonly booking: RefundBooking | null
  /**
   * The refund's amount as the reader may see it: for one who sees no tips, at most the payment
   * less its tip (#220). The true amount is `chargeMinor`.
   */
  readonly amountMinor: number
  /** The refund's true amount: only the manager's PIN sheet shows it (Martin 10-29). */
  readonly chargeMinor: number
  /** What the payment was captured for and its tip, to take the tip off a reader's amount. */
  readonly capturedMinor: number
  readonly tipMinor: number
  readonly currency: string
  /** The payment's service day: the "night of" the storno asks for. */
  readonly serviceDate: string
  /** What the storno at the till asks for: the receipt's number, its time and the fiscal memory. */
  readonly receiptNumber: string | null
  readonly receiptAt: Date | null
  readonly fiscalMemoryNumber: string | null
  readonly seenAt: Date
  /**
   * A group payment's line (#1068): each of its cards and what it gets back, a card whose refund
   * did not go through included. Empty for a payment with one card. Only that payment's cards: a
   * line is refunded only to the cards that paid the bill it was on.
   */
  readonly cards: readonly RefundToDoCard[]
  /**
   * Nobody knows yet whether a receipt was printed for the payment (`receiptNotKnown`, #1290): the
   * storno is asked for only if one was, and staff may record that none was.
   */
  readonly receiptUnknown: boolean
}

/** A refund nobody knows the end of (#1290, D214): staff look at the provider and record it. */
export interface RefundNotKnown {
  readonly refundId: string
  readonly paymentId: string
  readonly paymentNumber: string
  /** As {@link RefundToDo.tableId}: null for a booking's prepayment. */
  readonly tableId: string | null
  readonly name: string | null
  readonly number: string | null
  readonly booking: RefundBooking | null
  /** As the reader may see it, like {@link RefundToDo.amountMinor}. */
  readonly amountMinor: number
  readonly chargeMinor: number
  readonly capturedMinor: number
  readonly tipMinor: number
  readonly currency: string
  readonly serviceDate: string
  readonly seenAt: Date
  /** The provider the card was charged at, for the screen to name it. */
  readonly providerKind: string
}

/** The booking a prepayment's refund is of: its id and the party's name, as the night lists it. */
export interface RefundBooking {
  readonly reservationId: string
  readonly partyLabel: string
}

/**
 * A refund that did not go through and still asks for a person. After its storno was made
 * (`stornoMade`): check with the accountant. Or (`wholeCard`, D202, #1068) a card's whole capture
 * that could not be given back after its group payment ended before the bill was paid, its tries run
 * out: the venue refunds that guest itself. Or neither: a person recorded that it wasn't refunded
 * (#1290), or the provider listed it and then said it failed (#1412), and the guest still has to get
 * the money back. Or its money went back by another refund, and both have a storno (`twoStornos`).
 */
export interface RefundFailed {
  readonly refundId: string
  /** Whether its storno was made before it failed. */
  readonly stornoMade: boolean
  /**
   * The money went back once, by another refund, and both have a storno: that refund's amount, as the
   * reader may see it (#1412). Null where this one's storno is the only one.
   */
  readonly twoStornosMinor: number | null
  /** The guest still has to get the money back, and nobody recorded an answer (`refundStillOwed`). */
  readonly stillOwed: boolean
  /** A card's whole refund (`share_ended`) whose tries ran out; no storno was ever owed. */
  readonly wholeCard: boolean
  readonly paymentId: string
  /** As {@link RefundToDo.tableId}: null for a booking's prepayment. */
  readonly tableId: string | null
  readonly name: string | null
  readonly number: string | null
  readonly booking: RefundBooking | null
  /** As the reader may see it, like {@link RefundToDo.amountMinor}. */
  readonly amountMinor: number
  readonly chargeMinor: number
  readonly capturedMinor: number
  readonly tipMinor: number
  readonly currency: string
  readonly failedAt: Date
  /** The payment's own night, as {@link RefundNotKnown.serviceDate}. */
  readonly serviceDate: string
  readonly paymentNumber: string
  /** The provider the card was charged at, whatever the venue is connected to now. */
  readonly providerKind: string
  /**
   * The person who recorded that it wasn't refunded (#1290); null where the provider said so, and
   * where another refund gave the money back (#1412).
   */
  readonly recorded: { readonly who: Who; readonly at: Date } | null
}

/** One dispute still open. */
export interface DisputeToDo {
  readonly paymentId: string
  readonly paymentNumber: string
  /** The payment's table; null for a booking's prepayment, which has none (#656). */
  readonly tableId: string | null
  readonly name: string | null
  readonly number: string | null
  /** The booking a prepayment's dispute is of (#656); null for a table's payment. */
  readonly booking: RefundBooking | null
  /** The song request a song payment's dispute is of (#796); null for any other payment. */
  readonly song: PaymentSong | null
  /** The payment's amount (without the tip where the reader sees none). */
  readonly amountMinor: number | null
  readonly tipMinor: number
  readonly currency: string
  /** The payment's service day. */
  readonly serviceDate: string
  readonly openedAt: Date | null
  /** The provider's answer-by date; null where it gave none. */
  readonly dueAt: Date | null
}

/** The time the POS closed a payment's bill: the receipt's time, else the capture's. */
async function receiptTimes(
  tx: ReadTx,
  venueId: string,
  paymentIds: readonly string[],
): Promise<ReadonlyMap<string, Date>> {
  if (paymentIds.length === 0) return new Map()
  const closed = await tx
    .select({ paymentId: logEntries.paymentId, at: logEntries.at })
    .from(logEntries)
    .where(
      and(
        eq(logEntries.venueId, venueId),
        eq(logEntries.kind, 'payment.state'),
        eq(logEntries.toState, 'closed'),
        inArray(logEntries.paymentId, [...paymentIds]),
      ),
    )
    .orderBy(asc(logEntries.seq))
  const times = new Map<string, Date>()
  for (const row of closed) if (row.paymentId !== null) times.set(row.paymentId, row.at)
  return times
}

/**
 * The refunds still waiting for a storno, oldest first, whatever their day: a refund of an earlier
 * night stays until a person answers (decision log 5.3). A refund nobody knows the end of is not one
 * (#1290): its own question comes first (`refundsNotKnown`). Nor is one a person recorded no receipt
 * for, while nobody knows of a receipt; it comes back with the receipt. Nor one made outside Restro
 * that the provider still holds: it comes once the refund is made (#1398).
 */
export async function refundsToDo(tx: ReadTx, venueId: string): Promise<readonly RefundToDo[]> {
  const rows = await tx
    .select({
      refundId: paymentRefunds.id,
      paymentId: paymentRefunds.paymentId,
      origin: paymentRefunds.origin,
      holdId: paymentRefunds.holdId,
      linePosition: paymentRefunds.linePosition,
      failed: sql<boolean>`${paymentRefunds.failedAt} is not null`,
      unknown: refundNotKnownSql,
      receiptUnknown: receiptNotKnownSql,
      tableId: payments.tableId,
      name: venueTables.name,
      number: venueTables.number,
      amountMinor: paymentRefunds.amountMinor,
      capturedMinor: payments.capturedMinor,
      tipMinor: payments.tipMinor,
      currency: payments.currency,
      serviceDate: payments.serviceDate,
      receiptNumber: payments.receiptNumber,
      fiscalMemoryNumber: payments.fiscalMemoryNumber,
      settledAt: payments.settledAt,
      seenAt: paymentRefunds.seenAt,
      reservationId: payments.reservationId,
      partyLabel: sql<string | null>`coalesce(${reservations.partyLabel}, ${guests.name})`,
    })
    .from(paymentRefunds)
    .innerJoin(payments, eq(payments.id, paymentRefunds.paymentId))
    .leftJoin(venueTables, eq(venueTables.id, payments.tableId))
    .leftJoin(reservations, eq(reservations.id, payments.reservationId))
    .leftJoin(guests, eq(guests.id, reservations.guestId))
    .where(
      and(
        eq(paymentRefunds.venueId, venueId),
        isNull(paymentRefunds.stornoAt),
        // A refund that did not go through moved no money: no storno. A card's of a group line
        // stays listed in its line's to-do (#1068), while another card's is waiting.
        or(
          isNull(paymentRefunds.failedAt),
          and(eq(paymentRefunds.origin, 'line'), isNotNull(paymentRefunds.holdId)),
        ),
        // Made outside Restro and still held by the provider: no storno until it is made (#1398).
        not(heldOutsideSql),
        // A song request's payment has no receipt to storno (#869).
        isNull(payments.songRequestId),
        // No receipt covers the card's money, whoever gave it back (D202, #1068, #1290), or its
        // storno is made already (#1412): there is none to make.
        not(refundOwesNoStorno(tx)),
        not(noReceiptSaidSql),
      ),
    )
    .orderBy(asc(paymentRefunds.seenAt), asc(paymentRefunds.id))
    .limit(MAX_TODOS)
  const times = await receiptTimes(tx, venueId, [...new Set(rows.map((row) => row.paymentId))])
  // A group payment's line: its cards' rows together, one to-do (#1068).
  const lineOf = (row: (typeof rows)[number]) =>
    row.origin === 'line' && row.holdId !== null && row.linePosition !== null
      ? `${row.paymentId}:${row.linePosition}`
      : row.refundId
  const groups = new Map<string, (typeof rows)[number][]>()
  for (const row of rows) {
    const key = lineOf(row)
    groups.set(key, [...(groups.get(key) ?? []), row])
  }
  const cardOrder = await cardsInOrder(tx, [
    ...new Set(rows.flatMap((row) => (row.holdId === null ? [] : [row.paymentId]))),
  ])
  const todos: RefundToDo[] = []
  for (const group of groups.values()) {
    // A group line's rows share one moment: the first card's answers for the line.
    const place = (row: (typeof rows)[number]) =>
      row.holdId === null ? 0 : (cardOrder.get(row.holdId) ?? 0)
    const live = group
      .filter((row) => !row.failed && !row.unknown)
      .sort((a, b) => place(a) - place(b))
    const [lead] = live
    // Every card's refund failed, or nobody knows of one: there is no storno to ask for.
    if (lead === undefined) continue
    const { settledAt, capturedMinor, reservationId, partyLabel } = lead
    const amountMinor = live.reduce((sum, row) => addMinor(sum, row.amountMinor), 0)
    todos.push({
      refundId: lead.refundId,
      paymentId: lead.paymentId,
      tableId: lead.tableId,
      name: lead.name,
      number: lead.number,
      amountMinor,
      chargeMinor: amountMinor,
      tipMinor: lead.tipMinor,
      currency: lead.currency,
      serviceDate: lead.serviceDate,
      receiptNumber: lead.receiptNumber,
      fiscalMemoryNumber: lead.fiscalMemoryNumber,
      seenAt: lead.seenAt,
      booking: bookingOf(reservationId, partyLabel),
      capturedMinor: capturedMinor ?? 0,
      paymentNumber: paymentNumberOf(lead.paymentId),
      receiptAt: times.get(lead.paymentId) ?? settledAt,
      cards: lineCards(group, cardOrder),
      receiptUnknown: lead.receiptUnknown,
    })
  }
  return todos.sort(
    (a, b) => a.seenAt.getTime() - b.seenAt.getTime() || a.refundId.localeCompare(b.refundId),
  )
}

/**
 * True where a person recorded that no receipt was printed (#1290) and nobody knows of one since. For
 * a select that joins each refund's payment.
 */
export const noReceiptSaidSql = sql<boolean>`(${paymentRefunds.noReceiptAt} is not null
  and ${receiptNotKnownSql})`

/**
 * The refunds nobody knows the end of (#1290, D214), oldest first, whatever their day: each stays
 * until a person answers it or the provider's word comes.
 */
export async function refundsNotKnown(
  tx: ReadTx,
  venueId: string,
): Promise<readonly RefundNotKnown[]> {
  const rows = await tx
    .select({
      refundId: paymentRefunds.id,
      paymentId: paymentRefunds.paymentId,
      tableId: payments.tableId,
      name: venueTables.name,
      number: venueTables.number,
      amountMinor: paymentRefunds.amountMinor,
      capturedMinor: refundedOf.capturedMinor,
      tipMinor: refundedOf.tipMinor,
      currency: payments.currency,
      serviceDate: payments.serviceDate,
      seenAt: paymentRefunds.seenAt,
      providerKind: payments.providerKind,
      reservationId: payments.reservationId,
      partyLabel: sql<string | null>`coalesce(${reservations.partyLabel}, ${guests.name})`,
    })
    .from(paymentRefunds)
    .innerJoin(payments, eq(payments.id, paymentRefunds.paymentId))
    .leftJoin(paymentHolds, eq(paymentHolds.id, paymentRefunds.holdId))
    .leftJoin(venueTables, eq(venueTables.id, payments.tableId))
    .leftJoin(reservations, eq(reservations.id, payments.reservationId))
    .leftJoin(guests, eq(guests.id, reservations.guestId))
    .where(and(eq(paymentRefunds.venueId, venueId), refundNotKnownSql))
    .orderBy(asc(paymentRefunds.seenAt), asc(paymentRefunds.id))
    .limit(MAX_TODOS)
  return rows.map(({ reservationId, partyLabel, ...row }) => ({
    ...row,
    booking: bookingOf(reservationId, partyLabel),
    chargeMinor: row.amountMinor,
    capturedMinor: row.capturedMinor ?? 0,
    paymentNumber: paymentNumberOf(row.paymentId),
  }))
}

/** Each card's place among its payment's cards, from 1, in the order they were taken. */
async function cardsInOrder(
  tx: ReadTx,
  paymentIds: readonly string[],
): Promise<ReadonlyMap<string, number>> {
  if (paymentIds.length === 0) return new Map()
  const holds = await tx
    .select({ id: paymentHolds.id, paymentId: paymentHolds.paymentId })
    .from(paymentHolds)
    .where(inArray(paymentHolds.paymentId, [...paymentIds]))
    .orderBy(asc(paymentHolds.paymentId), asc(paymentHolds.createdAt), asc(paymentHolds.id))
  const order = new Map<string, number>()
  const counted = new Map<string, number>()
  for (const hold of holds) {
    const place = (counted.get(hold.paymentId) ?? 0) + 1
    counted.set(hold.paymentId, place)
    order.set(hold.id, place)
  }
  return order
}

/**
 * A group line's cards, in their order (#1068): what each gets back, or, where its refund failed
 * and no other of its rows is waiting, what failed; what nobody knows of comes before that. Empty for a payment with one card.
 */
function lineCards(
  group: readonly {
    readonly holdId: string | null
    readonly amountMinor: number
    readonly failed: boolean
    readonly unknown: boolean
  }[],
  order: ReadonlyMap<string, number>,
): readonly RefundToDoCard[] {
  const cards = new Map<string, { live: number; unknown: number | null; failed: number | null }>()
  for (const row of group) {
    if (row.holdId === null) continue
    const card = cards.get(row.holdId) ?? { live: 0, unknown: null, failed: null }
    if (row.unknown) card.unknown = row.amountMinor
    else if (row.failed) card.failed = row.amountMinor
    else card.live = addMinor(card.live, row.amountMinor)
    cards.set(row.holdId, card)
  }
  return [...cards.entries()]
    .map(([holdId, card]) => ({
      card: order.get(holdId) ?? 0,
      amountMinor: card.live > 0 ? card.live : (card.unknown ?? card.failed ?? 0),
      failed: card.live === 0 && card.unknown === null,
      unknown: card.live === 0 && card.unknown !== null,
    }))
    .sort((a, b) => a.card - b.card)
}

/**
 * The Log entries that say whether a refund that did not go through was seen: "Got it" and its Undo,
 * and a person's answer (#1290). A "Got it" is about the answer it stood under: one given or taken
 * back since is news nobody has seen.
 */
export const FAILED_REFUND_SEEN_KINDS = [
  'payment.refund_failed_seen',
  'payment.refund_answered',
] as const

/**
 * Whether a refund that did not go through was seen ("Got it", #234): the newest of its Log entries
 * of `FAILED_REFUND_SEEN_KINDS` says `seen` (an Undo writes `open`). The Log is the whole record.
 */
export const failedRefundSeen = sql<boolean>`coalesce((select l.to_state from ${logEntries} l
  where l.payment_id = ${paymentRefunds.paymentId} and l.venue_id = ${paymentRefunds.venueId}
    and ${inArray(sql`l.kind`, [...FAILED_REFUND_SEEN_KINDS])}
    and l.details ->> 'refundId' = ${paymentRefunds.id}
  order by l.seq desc limit 1), '') = 'seen'`

/**
 * A card's whole refund (`share_ended`, D202, #1068) that is its card's last try and failed: no
 * try of that card is waiting or went through, and its tries ran out (`REFUND_CARD_TRIES`), or a
 * person recorded that it wasn't refunded: nothing sends such a one again (#1290).
 */
const wholeCardRanOut = sql`(${paymentRefunds.origin} = 'share_ended'
  and ${paymentRefunds.failedAt} is not null
  and not exists (select 1 from ${paymentRefunds} r
    where r.payment_id = ${paymentRefunds.paymentId} and r.hold_id = ${paymentRefunds.holdId}
      and r.origin = 'share_ended'
      and (r.failed_at is null or (r.seen_at, r.id) > (${paymentRefunds.seenAt}, ${paymentRefunds.id})))
  and (${paymentRefunds.unknownAt} is not null
    or (select count(*) from ${paymentRefunds} r
      where r.payment_id = ${paymentRefunds.paymentId} and r.hold_id = ${paymentRefunds.holdId}
        and r.origin = 'share_ended') >= ${REFUND_CARD_TRIES}))`

/**
 * A card's whole refund whose money is back all the same: the venue gave all the card was charged
 * back itself, on the provider's own page, so nothing is left for a person to do. A part of it
 * leaves the rest to give back. The same rule as `cardRefundFailed`, which tells the guest.
 */
const cardGivenBack = sql`(${paymentRefunds.origin} = 'share_ended'
  and exists (select 1 from ${paymentHolds} h
    where h.id = ${paymentRefunds.holdId}
      and h.refunded_minor >= coalesce(h.captured_minor, h.amount_minor)))`

/** Another refund, read beside the one a query is about: its table is `r` in the SQL. */
const otherRefund = alias(paymentRefunds, 'r')

/**
 * A refund that failed after its storno was made, that a person recorded as not made (#1290), or that
 * the provider listed and then said failed (#1412): it has the provider's id, where one the provider
 * declined at once has none. A card's whole refund is told by `wholeCardRanOut` instead.
 */
const failedWithRow = (
  refund: Record<
    'origin' | 'answer' | 'failedAt' | 'confirmedAt' | 'stornoAt' | 'providerRefundRef',
    AnyPgColumn
  >,
): SQL<boolean> => sql<boolean>`(${refund.failedAt} is not null
  and (${refund.stornoAt} is not null or ${refundSaidNotMadeSql(refund)}
    or (${refund.origin} <> 'share_ended' and ${refund.providerRefundRef} is not null)))`

/** `r` is another refund of the same money: of the same payment, line and card. */
const sameMoney = sql`r.payment_id = "payment_refunds"."payment_id"
  and r.line_position is not distinct from "payment_refunds"."line_position"
  and r.hold_id is not distinct from "payment_refunds"."hold_id"
  and r.id <> "payment_refunds"."id"`

/** `r` is newer than the refund a query is about. */
const newer = sql`(r.seen_at, r.id) > ("payment_refunds"."seen_at", "payment_refunds"."id")`

/**
 * What the refund gave back that made this one's storno one too many (#1412): this one failed after
 * its storno, and another of the same money was made, or recorded as made by a person, and has its
 * storno too. Null where there is none, and for all but the newest failed one that has a storno.
 */
const twoStornosMinorSql = sql<number | null>`(select r.amount_minor from ${paymentRefunds} r
  where "payment_refunds"."origin" = 'line' and "payment_refunds"."failed_at" is not null
    and "payment_refunds"."storno_at" is not null
    and ${sameMoney} and r.origin = 'line' and r.failed_at is null and r.storno_at is not null
    and (r.pending_at is null and (r.confirmed_at is not null or r.answer = 'refunded')
      or r.answer = 'refunded' and r.unknown_at >= r.pending_at)
    and not exists (select 1 from ${paymentRefunds} s
      where s.payment_id = r.payment_id
        and s.line_position is not distinct from r.line_position
        and s.hold_id is not distinct from r.hold_id
        and s.failed_at is not null and s.storno_at is not null
        and (s.seen_at, s.id) > ("payment_refunds"."seen_at", "payment_refunds"."id"))
  limit 1)`.mapWith(Number)

/**
 * A refund that did not go through and has its row on Tonight, which "Got it" answers: the list and
 * the command both read this. A card's whole refund is `wholeCardRanOut`. Any other is one
 * `failedWithRow` takes, and its row stands until another refund of the same payment, line and card
 * speaks for the money: one that is under way, made or not known, or a newer one that failed with a
 * row of its own. A newer one that failed without a row, as when the provider declines it, changes
 * nothing. So a line and card have one row at most, the newest that has one. Once the money went back
 * there is none, but for the one that says that two stornos were made for it (`twoStornosMinorSql`).
 * A refund made in the provider's dashboard is of no line, so no other refund speaks for it
 * (#1290). No row stands for a card whose money the venue gave back in full (`cardGivenBack`).
 */
export const failedRefundStanding = sql<boolean>`(not ${cardGivenBack}
  and (${wholeCardRanOut} or ${twoStornosMinorSql} is not null or (${failedWithRow(paymentRefunds)}
  and (${paymentRefunds.origin} = 'provider' or not exists (select 1 from ${paymentRefunds} r
    where ${sameMoney}
      and (r.failed_at is null or (${newer} and ${failedWithRow(otherRefund)})))))))`

/**
 * Whether the guest still has to get a failed refund's money back, as the provider's own word left it
 * (#1412): the provider listed the refund and then said it failed, no storno was made for it, no
 * person's "It wasn't refunded" says it already, and no other refund of the same money is made, under
 * way or not known. The people who answer for the money are told, and Tonight says so under the
 * payment, where nobody recorded an answer. A refund of no line may
 * be of the same money as any newer one of its payment and card that gives back at least as much, and
 * a line's refund as such a one made in the provider's dashboard: nothing is claimed then.
 */
export const refundStillOwed = sql<boolean>`(${failedRefundStanding}
  and "payment_refunds"."provider_refund_ref" is not null
  and "payment_refunds"."storno_at" is null and not ${refundSaidNotMadeSql()}
  and not exists (select 1 from ${paymentRefunds} r
    where r.payment_id = "payment_refunds"."payment_id"
      and r.hold_id is not distinct from "payment_refunds"."hold_id"
      and (r.line_position is null or "payment_refunds"."line_position" is null)
      and r.failed_at is null and ${newer}
      and r.amount_minor >= "payment_refunds"."amount_minor"))`

/**
 * What the refund's charge took, and the tip in it: a card's whole refund is of that card alone, as
 * its payment ended and may have taken nothing. A query that reads these joins `payment_holds` by
 * the refund's `hold_id`.
 */
export const refundedOf = {
  capturedMinor: sql<number | null>`case when ${paymentRefunds.origin} = 'share_ended'
    then coalesce(${paymentHolds.capturedMinor}, ${paymentHolds.amountMinor})
    else ${payments.capturedMinor} end`.mapWith(payments.capturedMinor),
  tipMinor: sql<number>`case when ${paymentRefunds.origin} = 'share_ended'
    then ${paymentHolds.tipMinor} else ${payments.tipMinor} end`.mapWith(payments.tipMinor),
}

/**
 * The refunds that did not go through and still ask for a person, failed after `failedFrom` whatever
 * their night (`failedRefundStanding`). One whose storno was made: the venue checks with its
 * accountant (decision log 5.7). One a person recorded as not made, with no storno (#1290), or that
 * the provider listed and then said failed (#1412). And a card's whole refund of a group payment that
 * ended before its close whose tries ran out (`share_ended`, D202, #1068): its last try, once, so a
 * guest's charged card never goes unnoticed; no storno was owed for it. One the provider declined at
 * once, with no storno made, is not listed. One a manager has seen ("Got it") is left out; the one
 * that was not leaves after `failedFrom`.
 */
export async function refundsFailed(
  tx: ReadTx,
  venueId: string,
  failedFrom: Date,
): Promise<readonly RefundFailed[]> {
  const rows = await tx
    .select({
      refundId: paymentRefunds.id,
      paymentId: paymentRefunds.paymentId,
      wholeCard: sql<boolean>`${paymentRefunds.origin} = 'share_ended'`,
      stornoMade: sql<boolean>`${paymentRefunds.stornoAt} is not null`,
      twoStornosMinor: twoStornosMinorSql,
      stillOwed: sql<boolean>`(${refundStillOwed} and ${paymentRefunds.answer} is null)`,
      tableId: payments.tableId,
      name: venueTables.name,
      number: venueTables.number,
      amountMinor: paymentRefunds.amountMinor,
      capturedMinor: refundedOf.capturedMinor,
      tipMinor: refundedOf.tipMinor,
      currency: payments.currency,
      failedAt: paymentRefunds.failedAt,
      pendingAt: paymentRefunds.pendingAt,
      confirmedAt: paymentRefunds.confirmedAt,
      unknownAt: paymentRefunds.unknownAt,
      answer: paymentRefunds.answer,
      answeredAt: paymentRefunds.answeredAt,
      answeredBy: paymentRefunds.answeredBy,
      serviceDate: payments.serviceDate,
      providerKind: payments.providerKind,
      reservationId: payments.reservationId,
      partyLabel: sql<string | null>`coalesce(${reservations.partyLabel}, ${guests.name})`,
    })
    .from(paymentRefunds)
    .innerJoin(payments, eq(payments.id, paymentRefunds.paymentId))
    .leftJoin(paymentHolds, eq(paymentHolds.id, paymentRefunds.holdId))
    .leftJoin(venueTables, eq(venueTables.id, payments.tableId))
    .leftJoin(reservations, eq(reservations.id, payments.reservationId))
    .leftJoin(guests, eq(guests.id, reservations.guestId))
    .where(
      and(
        eq(paymentRefunds.venueId, venueId),
        failedRefundStanding,
        gt(paymentRefunds.failedAt, failedFrom),
        // A song request's payment has no storno to have made (#869).
        isNull(payments.songRequestId),
        sql`not (${failedRefundSeen})`,
      ),
    )
    .orderBy(asc(paymentRefunds.failedAt), asc(paymentRefunds.id))
    .limit(MAX_TODOS)
  const names = await whoOf(
    tx,
    rows.flatMap((row) => (row.answeredBy === null ? [] : [row.answeredBy])),
  )
  return rows.flatMap((row) =>
    row.failedAt === null
      ? []
      : [
          {
            refundId: row.refundId,
            paymentId: row.paymentId,
            wholeCard: row.wholeCard,
            stornoMade: row.stornoMade,
            twoStornosMinor: row.twoStornosMinor,
            stillOwed: row.stillOwed,
            tableId: row.tableId,
            name: row.name,
            number: row.number,
            booking: bookingOf(row.reservationId, row.partyLabel),
            amountMinor: row.amountMinor,
            chargeMinor: row.amountMinor,
            capturedMinor: row.capturedMinor ?? 0,
            tipMinor: row.tipMinor,
            currency: row.currency,
            failedAt: row.failedAt,
            serviceDate: row.serviceDate,
            paymentNumber: paymentNumberOf(row.paymentId),
            providerKind: row.providerKind,
            recorded:
              row.twoStornosMinor !== null ||
              standingAnswer(row) === null ||
              row.answeredBy === null ||
              row.answeredAt === null
                ? null
                : { who: names.get(row.answeredBy) ?? RESTRO, at: row.answeredAt },
          },
        ],
  )
}

/** A prepayment's booking, from its left-joined columns; null for a table's payment. */
function bookingOf(reservationId: string | null, partyLabel: string | null): RefundBooking | null {
  return reservationId === null ? null : { reservationId, partyLabel: partyLabel ?? '' }
}

/** The disputes still open at the venue, the earliest answer-by date first. */
export async function disputesToDo(tx: ReadTx, venueId: string): Promise<readonly DisputeToDo[]> {
  const rows = await tx
    .select({
      paymentId: payments.id,
      tableId: payments.tableId,
      name: venueTables.name,
      number: venueTables.number,
      amountMinor: payments.amountMinor,
      tipMinor: payments.tipMinor,
      currency: payments.currency,
      serviceDate: payments.serviceDate,
      openedAt: payments.disputeOpenedAt,
      dueAt: payments.disputeDueAt,
      reservationId: payments.reservationId,
      partyLabel: sql<string | null>`coalesce(${reservations.partyLabel}, ${guests.name})`,
      ...songColumns,
    })
    .from(payments)
    .leftJoin(venueTables, eq(venueTables.id, payments.tableId))
    .leftJoin(reservations, eq(reservations.id, payments.reservationId))
    .leftJoin(guests, eq(guests.id, reservations.guestId))
    .leftJoin(songRequests, eq(songRequests.id, payments.songRequestId))
    .leftJoin(songs, eq(songs.id, songRequests.songId))
    .where(and(eq(payments.venueId, venueId), eq(payments.dispute, 'open')))
    .orderBy(asc(payments.disputeDueAt), desc(payments.disputeOpenedAt), asc(payments.id))
    .limit(MAX_TODOS)
  // A table's payment names its table; a booking's prepayment (#656) its booking, a song payment
  // (#796) its song request instead.
  return rows.map(
    ({ reservationId, partyLabel, songRequestId, songKind, songTitle, songArtist, ...row }) => ({
      ...row,
      booking: bookingOf(reservationId, partyLabel),
      song: songOf({ songRequestId, songKind, songTitle, songArtist }),
      paymentNumber: paymentNumberOf(row.paymentId),
    }),
  )
}
