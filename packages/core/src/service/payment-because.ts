// What a payment's own Log entry says of why it ended (#1290): the stored reason, and who did it where
// that is known. For an ending no linked entry explains (`stop-chain.ts`), and for the entry that says
// the payment is stuck. Read for a whole page at once, never per row.

import {
  logEntries,
  PAYMENT_FINAL_STATES,
  PAYMENT_HOLD_FINAL_STATES,
  pauses,
  paymentHolds,
  paymentRefunds,
  payments,
  type ReadTx,
} from '@restro/db'
import { and, asc, eq, inArray } from 'drizzle-orm'

import { CANCELLED, type Cancel, cancelsOf } from './cancelled-by'
import { chargedAfterLetGo } from './pay'
import { failedRefundStanding } from './payment-todos'
import { TEAM_TOLD_KIND } from './payment-trace'
import { cardRefundsHeldSql, refundMadeMinor } from './refund-result'
import { withoutTipMinor } from './staff-amount'
import { RESTRO, type Who, whoOf } from './staff-names'
import { PAUSED_BY } from './stop-cause'
import { PAYMENT_ENDING_KINDS } from './stop-chain'

/** Why a payment ended, as its entry keeps it: codes only, which the screens word. */
export interface PaymentBecause {
  readonly reason: string
  /** Whose pause it waited for; null where the entry doesn't say, which is never guessed. */
  readonly pausedBy: (typeof PAUSED_BY)[number] | null
  /** Who cancelled a table's payment, where the Log proves it; absent is unknown, never guessed. */
  readonly cancelledBy?: Cancel['cancelledBy']
  /** Who paused ordering, who recorded the cash, or who of the staff cancelled the payment. */
  readonly by: Who | null
}

/** The columns of an entry this reads. */
interface Entry {
  readonly seq: number
  readonly kind: string
  readonly toState: string | null
  readonly reason: string | null
  readonly reservationId: string | null
  readonly details: Readonly<Record<string, unknown>>
  /** The payment, whether it is a group payment, and its state now: null once it is not kept. */
  readonly paymentId?: string | null
  readonly shared?: boolean
  readonly paymentState?: string | null
}

const text = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null

/** The reason the entry stands for, or null: another kind of entry, or one that keeps none. */
function reasonOf({ kind, reason, details }: Entry): string | null {
  if (kind === TEAM_TOLD_KIND) return text(details.stateReason)
  if (!(PAYMENT_ENDING_KINDS as readonly string[]).includes(kind)) return null
  // A removal's own word, on an entry whose reason says where the items were left.
  if (details.cause === 'access_removed') return 'access_removed'
  // The till refused nothing: Restro stopped the close itself, and the entry keeps why.
  if (details.code === 'capture_stopped') return text(details.why) ?? reason
  return reason
}

const paidInCash = (entry: Entry): boolean =>
  entry.kind === 'reservation.prepayment' &&
  entry.reason === 'paid_cash' &&
  entry.reservationId !== null

/** An entry of a table's payment that was cancelled: a booking's own cancel says nothing of a guest. */
const cancelledPayment = (entry: Entry, reason: string): string | null =>
  reason === CANCELLED &&
  entry.reservationId === null &&
  (entry.kind === 'payment.state' || entry.kind === TEAM_TOLD_KIND)
    ? (entry.paymentId ?? null)
    : null

/** What each of these entries says of why its payment ended, by the entry's `seq`. */
export async function becauseOf(
  tx: ReadTx,
  venueId: string,
  page: readonly Entry[],
): Promise<ReadonlyMap<number, PaymentBecause>> {
  const found = page.flatMap((entry) => {
    const reason = reasonOf(entry)
    if (reason === null) return []
    const pausedBy = PAUSED_BY.find((by) => by === entry.details.pausedBy) ?? null
    return [{ entry, reason, pausedBy, pauseId: text(entry.details.pauseId) }]
  })
  const pauseIds = found.flatMap(({ pausedBy, pauseId }) =>
    pausedBy === 'ordering' && pauseId !== null ? [pauseId] : [],
  )
  const pausedBy =
    pauseIds.length === 0
      ? []
      : await tx
          .select({ id: pauses.id, actor: pauses.actor })
          .from(pauses)
          .where(and(eq(pauses.venueId, venueId), inArray(pauses.id, [...new Set(pauseIds)])))
  const booked = found.flatMap(({ entry }) =>
    paidInCash(entry) ? (entry.reservationId ?? []) : [],
  )
  const cash =
    booked.length === 0
      ? []
      : await tx
          .select({
            seq: logEntries.seq,
            reservationId: logEntries.reservationId,
            actor: logEntries.actor,
          })
          .from(logEntries)
          .where(
            and(
              eq(logEntries.venueId, venueId),
              inArray(logEntries.reservationId, [...new Set(booked)]),
              eq(logEntries.kind, 'reservation.prepayment'),
              eq(logEntries.toState, 'cash'),
            ),
          )
  const names = await whoOf(
    tx,
    [...pausedBy, ...cash].map((row) => row.actor),
  )
  const cancels = await cancelsOf(
    tx,
    venueId,
    found.flatMap(({ entry, reason }) => cancelledPayment(entry, reason) ?? []),
  )
  const pauseActor = new Map(pausedBy.map((row) => [row.id, row.actor]))
  /** The cash recorded last before the entry: an earlier one may have been taken back. */
  const cashActor = (entry: Entry) =>
    cash
      .filter((row) => row.reservationId === entry.reservationId && row.seq < entry.seq)
      .reduce<(typeof cash)[number] | null>(
        (last, row) => (last === null || row.seq > last.seq ? row : last),
        null,
      )?.actor
  return new Map(
    found.map(({ entry, reason, pausedBy: paused, pauseId }) => {
      const cancelledId = cancelledPayment(entry, reason)
      const kept = (entry.paymentState ?? null) !== null
      const cancel =
        cancelledId === null
          ? null
          : cancels.payment(cancelledId, kept ? (entry.shared ?? null) : null)
      if (cancel !== null) return [entry.seq, { reason, pausedBy: paused, ...cancel }]
      const actor = paidInCash(entry)
        ? cashActor(entry)
        : paused === 'ordering'
          ? pauseActor.get(pauseId ?? '')
          : undefined
      const by = actor === undefined ? null : (names.get(actor) ?? RESTRO)
      return [entry.seq, { reason, pausedBy: paused, by }]
    }),
  )
}

/** One guest's card of a group payment, on the line that says how the payment ended (#1290). */
export interface LogCard {
  /** With its tip only for a reader who sees tips. */
  readonly amountMinor: number
  readonly state: string
  /** It was charged, and giving the money back did not go through. */
  readonly refundFailed: boolean
  /** Why it ended, where that is not the payment's own reason. */
  readonly reason: string | null
  /** Who cancelled it, and the person of the staff, as `PaymentBecause` has them. */
  readonly cancelledBy?: Cancel['cancelledBy']
  readonly by?: Who | null
  /** The provider the payment is at (its kind). */
  readonly providerKind: string | null
}

/**
 * The cards of these entries' group payments that stopped, by the entry's `seq`: only on the entry
 * that says the state the payment stands in now, as the cards are read as they are now. A card
 * charged as it should be is not one: only one charged after it was let go, or whose money did not go
 * back.
 */
export async function cardsStopped(
  tx: ReadTx,
  venueId: string,
  page: readonly (Entry & {
    readonly fromState: string | null
    readonly paymentId: string | null
    readonly paymentState: string | null
    readonly shared: boolean
  })[],
  withTips: boolean,
  becauses: ReadonlyMap<number, PaymentBecause>,
): Promise<ReadonlyMap<number, readonly LogCard[]>> {
  const ends = page.flatMap((entry) =>
    entry.kind === 'payment.state' &&
    entry.shared &&
    entry.paymentId !== null &&
    entry.toState !== null &&
    entry.toState !== entry.fromState &&
    entry.toState === entry.paymentState &&
    (PAYMENT_FINAL_STATES as readonly string[]).includes(entry.toState)
      ? [{ seq: entry.seq, paymentId: entry.paymentId }]
      : [],
  )
  const cards = await stoppedCardsOf(
    tx,
    venueId,
    ends.map((end) => end.paymentId),
    withTips,
  )
  return new Map(
    ends.flatMap(({ seq, paymentId }) => {
      const own = becauses.get(seq)
      const its = cards.get(paymentId) ?? []
      if (its.length === 0) return []
      return [
        [
          seq,
          its.map((card): LogCard => {
            if (card.reason !== own?.reason || card.cancelledBy !== own?.cancelledBy) return card
            const { cancelledBy: _, by: __, ...rest } = card
            return { ...rest, reason: null }
          }),
        ],
      ]
    }),
  )
}

/** The cards of these group payments that stopped, in the order they joined, for all at once. */
export async function stoppedCardsOf(
  tx: ReadTx,
  venueId: string,
  paymentIds: readonly string[],
  withTips: boolean,
): Promise<ReadonlyMap<string, readonly LogCard[]>> {
  const found = new Map<string, LogCard[]>()
  if (paymentIds.length === 0) return found
  const rows = await tx
    .select({
      paymentId: paymentHolds.paymentId,
      state: paymentHolds.state,
      reason: paymentHolds.reason,
      amountMinor: paymentHolds.amountMinor,
      tipMinor: paymentHolds.tipMinor,
      capturedMinor: paymentHolds.capturedMinor,
      refundedMinor: paymentHolds.refundedMinor,
      heldMinor: cardRefundsHeldSql,
      id: paymentHolds.id,
      providerKind: payments.providerKind,
    })
    .from(paymentHolds)
    .innerJoin(payments, eq(payments.id, paymentHolds.paymentId))
    .where(
      and(
        eq(paymentHolds.venueId, venueId),
        inArray(paymentHolds.paymentId, [...new Set(paymentIds)]),
        inArray(paymentHolds.state, [...PAYMENT_HOLD_FINAL_STATES]),
      ),
    )
    .orderBy(asc(paymentHolds.createdAt), asc(paymentHolds.id))
  const failed = await tx
    .select({ holdId: paymentRefunds.holdId })
    .from(paymentRefunds)
    .where(
      and(
        eq(paymentRefunds.venueId, venueId),
        inArray(paymentRefunds.paymentId, [...new Set(paymentIds)]),
        eq(paymentRefunds.origin, 'share_ended'),
        failedRefundStanding,
      ),
    )
  const cancels = await cancelsOf(
    tx,
    venueId,
    rows.flatMap((row) => (row.reason === CANCELLED ? [row.paymentId] : [])),
  )
  const notBack = new Set(failed.map((refund) => refund.holdId))
  for (const row of rows) {
    const refundFailed = notBack.has(row.id)
    const chargedLate = chargedAfterLetGo(row) && refundMadeMinor(row) === 0
    if (row.state === 'captured' && !refundFailed && !chargedLate) continue
    const charged =
      row.state === 'captured' ? (row.capturedMinor ?? row.amountMinor) : row.amountMinor
    const card = {
      amountMinor: withTips ? charged : (withoutTipMinor(charged, row.tipMinor) ?? 0),
      state: row.state,
      refundFailed,
      reason: row.reason,
      ...(row.reason === CANCELLED ? cancels.card(row.paymentId, row.id) : null),
      providerKind: row.providerKind,
    }
    const its = found.get(row.paymentId)
    if (its === undefined) found.set(row.paymentId, [card])
    else its.push(card)
  }
  return found
}
