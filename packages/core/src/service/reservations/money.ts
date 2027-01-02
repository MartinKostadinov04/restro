// The money on a reservation (#584; spec #322 stories 21–23 and 25; D136): one record a manager
// reads on the sheet's Money line. Its fields are the reservation's `prepay_` columns (migration
// 0066): the amount (integer minor units, rule 8), how it came (`prepay_method`: cash, card, bank
// transfer or online) and whether it was given back (`prepay_return`). Every write here is a service
// write (rule 1) and leaves a `reservation.money` Log entry.
//
// - **By hand:** "Record money…" (`reservation.record_money`), the pay rule's own key
//   (`booking_money.record`, Manager-class, which a venue may give a hostess): an amount and how it
//   came, and later whether it was given back. Money that came online is the provider's to state:
//   its amount and method are not typed over (`money_online`), only what became of it. On a closed
//   booking whose prepayment is still pending (#669), the money recorded ends the pending
//   prepayment, as "Paid in cash" does while the party is still to come (#583).
// - **Online:** the booking's prepayment marks it by itself when it is taken (`recordCaptured` in
//   `prepayment.ts`), and a refund the venue made in its provider's dashboard marks it given back
//   (`recordPrepaymentRefund`, from `payment.observe`). Nothing is emailed: the venue refunded, and
//   the provider tells the guest.
// - **Cancel and delete ask** (`moneyQuestion`, `answerMoney`): a booking with money on it and no
//   answer yet is refused `money_unanswered` until the caller says whether the money is kept by the
//   club, to be given back, or given back. The answer is written by the same command, in its own Log
//   entry and in the cancel's or delete's. Money counts from the moment Confirm made a held
//   prepayment due to be taken (`taking`), before its capture lands: the capture is taken whatever
//   the booking becomes, so a cancel in between is asked too. The one exception is a payment that
//   ended because Restro lost access to the payment account (D213): `readMoney`. A guest calling
//   off from their own link is not asked: the money stays as it stands, and staff answer it later
//   with "Record money…".
// - **Unanswered money surfaces** (`moneyToAnswer`): a cancelled or deleted booking with money and no
//   answer is a row of Tonight's "Needs you", read from the booking itself (no table of its own): a
//   guest's own cancel, and a capture that landed after a cancel, end there.
// - **What the provider gave back stands:** online money whose refunds reach what was taken reads
//   given back, and no hand changes that (`money_refunded`); a part refund shows on the line.
// - **A no-show and the night's end never touch it** (story 23): neither writes a `prepay_` column.
// - **A card dispute shows on it** (#656): where the guest's bank disputes the online money, the
//   line reads the dispute as `payment.observe` recorded it on the payment (open with the provider's
//   answer-by date, won or lost). It changes nothing of the record: the venue answers the dispute in
//   its provider's dashboard, and what became of the money stays staff's to say.
//
// The record is never deleted (CLAUDE.md's never-list): an answer replaces the one before, and the
// Log keeps every one.

import {
  guests,
  PAYMENT_DISPUTE_STATES,
  paymentRefunds,
  payments,
  type ReadTx,
  reservations,
} from '@restro/db'
import { and, asc, eq, isNotNull, isNull, ne, or, type SQL, sql } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import { z } from 'zod'

import { idSchema } from '../../ids'
import { addMinor, subtractMinor } from '../../money'
import type { ServiceTx } from '../definition'
import { refundMadeMinor, refundsHeldSql, refundsNotKnownSql } from '../refund-result'
import { accepted, refused, type ServiceResult } from '../results'
import { PREPAYMENT_MAX_MINOR } from './online-settings'
import { prepaymentCaptureDue, prepaymentNotTaken } from './prepayment'
import {
  accessLostEnding,
  type PrepaymentLife,
  prepaymentLife,
  prepaymentUnresolved,
  prepaymentWanted,
  recordMoneyOffered,
} from './prepayment-life'
import { lockReservation, type Reservation, refuse } from './rows'

/** How money recorded by hand came: the closed list less `online`, which only the provider marks. */
export const MONEY_METHODS_BY_HAND = ['cash', 'card', 'bank_transfer'] as const

/** What happens to the money at a cancel or a delete (story 22). */
export const MONEY_ANSWERS = ['kept', 'to_give_back', 'given_back'] as const

/** One answer to the money question. */
export type MoneyAnswer = (typeof MONEY_ANSWERS)[number]

/** The answer a cancel or a delete carries; left out where the booking has no money. */
export const MoneyAnswerSchema = z.enum(MONEY_ANSWERS)

/** `reservation.record_money`'s input: an amount and how it came, or what became of it, or both. */
export const RecordMoneySchema = z
  .strictObject({
    type: z.literal('reservation.record_money'),
    reservationId: idSchema('rv'),
    /** The amount, minor units of the venue's currency (rule 8). */
    amountMinor: z.int().min(1).max(PREPAYMENT_MAX_MINOR).optional(),
    method: z.enum(MONEY_METHODS_BY_HAND).optional(),
    /** Whether it was given back; `none` takes an answer back. */
    returned: z.enum(['none', ...MONEY_ANSWERS]).optional(),
  })
  .refine(
    (value) =>
      (value.amountMinor === undefined) === (value.method === undefined) &&
      (value.amountMinor !== undefined || value.returned !== undefined),
  )
export type RecordMoneyCommand = z.output<typeof RecordMoneySchema>

/** `reservation.deducted_at_pos`'s input: the seated party whose prepayment the waiter deducted. */
export const DeductedAtPosSchema = z.strictObject({
  type: z.literal('reservation.deducted_at_pos'),
  reservationId: idSchema('rv'),
})
export type DeductedAtPosCommand = z.output<typeof DeductedAtPosSchema>

/** The record's fields as a reservation row holds them. */
type MoneyFields = Pick<
  Reservation,
  | 'id'
  | 'guestId'
  | 'prepayMinor'
  | 'prepayCurrency'
  | 'prepayMethod'
  | 'prepayReturn'
  | 'prepayState'
  | 'prepayPaymentId'
>

/** The sheet's Money line (#584), and what a cancel or a delete asks about. */
export interface ReservationMoneyRead {
  /** What was taken or paid, minor units (rule 8). */
  readonly amountMinor: number
  readonly currency: string
  readonly method: 'cash' | 'card' | 'bank_transfer' | 'online'
  readonly returned: 'none' | MoneyAnswer
  /**
   * What is refunded of online money so far, made or still held by the provider: it is out of what
   * can be spent, so this is what money is decided by; 0 otherwise.
   */
  readonly refundedMinor: number
  /**
   * What of `refundedMinor` the provider still holds (#1398): the guest doesn't have it back yet. Only
   * for what people are told; 0 otherwise.
   */
  readonly refundHeldMinor: number
  /** What of `refundHeldMinor` nobody knows the end of (#1412): nobody says it is being given back. */
  readonly refundNotKnownMinor: number
  /**
   * Confirm made the held prepayment due to be taken and its capture has not landed yet: it is the
   * club's money already (D136: once due, it is taken whatever the booking becomes).
   */
  readonly taking: boolean
  /** A card dispute on online money (#656), as the provider last read it; null where none. */
  readonly dispute: ReservationMoneyDispute | null
}

/** A card dispute on a booking's prepayment (#656): where it stands, and by when to answer it. */
export interface ReservationMoneyDispute {
  readonly state: (typeof PAYMENT_DISPUTE_STATES)[number]
  /** The provider's answer-by date; null where it gave none. */
  readonly dueAt: Date | null
  /** The provider the venue answers it in (its kind, never an id of it). */
  readonly providerKind: string
}

/**
 * The money on a reservation, or null where there is none: money recorded by hand or taken online,
 * and a held prepayment Confirm made due to be taken. A prepayment only asked, held and not due, or
 * whose capture the provider refused, is no money the club has.
 *
 * Neither is one that ended because Restro lost access to the venue's payment account (D213), due or
 * not: `not_charged` was never taken, and of `outcome_unknown` nobody knows that the club has it, so
 * Restro neither credits it nor asks about it. A person who finds the money records it with "Record
 * money…", and from then on it counts: the recorded method is read first. One closed as unresolved is
 * read the same way (D214).
 *
 * Plain reads: the caller holds the reservation's lock where it writes after, and the payment row is
 * only read.
 */
export async function readMoney(
  tx: Pick<ReadTx, 'select'>,
  row: Omit<MoneyFields, 'guestId'>,
): Promise<ReservationMoneyRead | null> {
  if (row.prepayMinor === null || row.prepayCurrency === null) return null
  const payment =
    row.prepayPaymentId === null
      ? undefined
      : (
          await tx
            .select({
              state: payments.state,
              reason: payments.reason,
              refundedMinor: payments.refundedMinor,
              heldMinor: refundsHeldSql,
              notKnownMinor: refundsNotKnownSql,
              dispute: payments.dispute,
              disputeDueAt: payments.disputeDueAt,
              providerKind: payments.providerKind,
            })
            .from(payments)
            .where(and(eq(payments.id, row.prepayPaymentId), eq(payments.kind, 'prepayment')))
        )[0]
  const base = {
    amountMinor: row.prepayMinor,
    currency: row.prepayCurrency,
    returned: row.prepayReturn as ReservationMoneyRead['returned'],
  }
  if (row.prepayMethod !== null) {
    const online = row.prepayMethod === 'online'
    // A person's "It was refunded" counts as made (#1412), and no reading wrote it on the record.
    const allMade =
      online && payment !== undefined && refundMadeMinor(payment) >= Math.max(row.prepayMinor, 1)
    return {
      ...base,
      ...(allMade ? { returned: 'given_back' as const } : {}),
      method: row.prepayMethod as ReservationMoneyRead['method'],
      refundedMinor: online ? (payment?.refundedMinor ?? 0) : 0,
      refundHeldMinor: online ? (payment?.heldMinor ?? 0) : 0,
      refundNotKnownMinor: online ? (payment?.notKnownMinor ?? 0) : 0,
      taking: false,
      dispute: online && payment !== undefined ? disputeOf(payment) : null,
    }
  }
  if (
    row.prepayState !== 'held' ||
    row.prepayPaymentId === null ||
    payment === undefined ||
    prepaymentNotTaken(payment) ||
    accessLostEnding(payment.state) !== null ||
    prepaymentUnresolved(payment) ||
    !(await prepaymentCaptureDue(tx, row.id, row.prepayPaymentId))
  ) {
    return null
  }
  return {
    ...base,
    method: 'online',
    refundedMinor: 0,
    refundHeldMinor: 0,
    refundNotKnownMinor: 0,
    taking: true,
    dispute: null,
  }
}

/** The dispute a prepayment's row records, or null where the guest's bank opened none. */
function disputeOf(payment: {
  readonly dispute: string | null
  readonly disputeDueAt: Date | null
  readonly providerKind: string
}): ReservationMoneyDispute | null {
  const state = PAYMENT_DISPUTE_STATES.find((one) => one === payment.dispute)
  return state === undefined
    ? null
    : { state, dueAt: payment.disputeDueAt, providerKind: payment.providerKind }
}

/** What of the money can still be spent: the amount less what is refunded, made or held (#1398). */
export function moneyHeldMinor(
  money: Pick<ReservationMoneyRead, 'amountMinor' | 'refundedMinor'>,
): number {
  return Math.max(0, money.amountMinor - money.refundedMinor)
}

// The prepaid party's credit (D180; the reserve is `prepaid-credit.ts`).

/** Nothing deducted: a reservation no payment took its prepayment off a bill for. */
export const NOTHING_DEDUCTED_MINOR = 0

/**
 * Whether a payment still holds the advance it claimed (D181, #682), as SQL over `payments` or an
 * alias of it. A released or stranded payment ended without a close, so no discount reached the POS
 * and it lets the advance go; a `not_charged` one lets it go once its items were proven back on the
 * guests' table (`lines_back_at`, D213). Every other payment keeps it: one on the way to the close, a
 * closed or captured one, `unconfirmed` (D127 3.10: the close may have landed) and
 * `outcome_unknown` (its card may have been charged). The partial unique index
 * `payments_advance_reservation_unique` states the same rule.
 */
export function advanceHeld(bill: {
  readonly state: AnyPgColumn
  readonly linesBackAt: AnyPgColumn
}): SQL {
  return sql`(${bill.state} not in ('released', 'stranded') and not (${bill.state} = 'not_charged' and ${bill.linesBackAt} is not null))`
}

/**
 * What was taken off a bill of a party's prepayment through the app, minor units (D181, #682): the
 * advance of the payment that claimed it, while that payment holds it (claimed with the lines, or
 * closed: {@link advanceHeld}). A released or stranded payment never closed and lowers nothing.
 * "Deducted in the POS"
 * on Tonight only writes the Log (D180) and lifts nothing, so it is not read here.
 *
 * Less what Restro gave back to the prepayment for that bill's not-served lines (#683), once a
 * reading of the provider's found it, made or still held (#1398): that money is in the prepayment's
 * refunded amount from the same reading, so it leaves what was deducted exactly when it enters what
 * was refunded, and the credit (`prepaidCreditMinor`: held less deducted) never subtracts it twice. A
 * part still being sent is in neither. Never below nothing.
 */
export async function deductedMinorOf(
  tx: Pick<ReadTx, 'select'>,
  reservationId: string,
): Promise<number> {
  const rows = await tx
    .select({ advanceMinor: payments.advanceMinor })
    .from(payments)
    .where(and(eq(payments.advanceReservationId, reservationId), advanceHeld(payments)))
  const advanceMinor = rows.reduce(
    (sum, row) => addMinor(sum, row.advanceMinor),
    NOTHING_DEDUCTED_MINOR,
  )
  if (advanceMinor === NOTHING_DEDUCTED_MINOR) return NOTHING_DEDUCTED_MINOR
  const [back] = await tx
    .select({ total: sql<string>`coalesce(sum(${paymentRefunds.amountMinor}), 0)` })
    .from(paymentRefunds)
    .innerJoin(payments, eq(payments.id, paymentRefunds.paymentId))
    .where(
      and(
        eq(payments.kind, 'prepayment'),
        eq(payments.reservationId, reservationId),
        eq(paymentRefunds.origin, 'line'),
        or(isNotNull(paymentRefunds.confirmedAt), isNotNull(paymentRefunds.pendingAt)),
        isNull(paymentRefunds.failedAt),
      ),
    )
  const givenBackMinor = Number(back?.total ?? 0)
  return givenBackMinor >= advanceMinor
    ? NOTHING_DEDUCTED_MINOR
    : subtractMinor(advanceMinor, givenBackMinor)
}

/**
 * A party's credit from its money record: what the club holds (the amount less the provider's
 * refunds) less what was deducted. Zero where there is no money or it was given back. Never
 * negative. Pure.
 */
export function prepaidCreditMinor(
  money: Pick<ReservationMoneyRead, 'amountMinor' | 'refundedMinor' | 'returned'> | null,
  deductedMinor: number = NOTHING_DEDUCTED_MINOR,
): number {
  if (money === null || money.returned === 'given_back') return 0
  const held = moneyHeldMinor(money)
  return deductedMinor >= held ? 0 : subtractMinor(held, deductedMinor)
}

/**
 * The refusal a cancel or a delete gives when the booking has money nobody answered for and the
 * caller sent no answer (`money_unanswered`, naming the amount still held so the dialog can ask
 * about it), or null to go on. Nothing is asked about money that is all on its way back, held by the
 * provider: none of it can be kept (#1398). `money` is the booking's, from {@link readMoney}.
 */
export function moneyQuestion(
  reservation: Pick<MoneyFields, 'id'>,
  money: ReservationMoneyRead | null,
  answer: MoneyAnswer | undefined,
): ServiceResult | null {
  if (answer !== undefined || money === null || money.returned !== 'none') return null
  if (moneyHeldMinor(money) === 0) return null
  return refused(null, 'money_unanswered', {
    reservationId: reservation.id,
    amountMinor: moneyHeldMinor(money),
    currency: money.currency,
  })
}

/** Logs one change of the money record. */
async function logMoney(
  stx: ServiceTx,
  reservation: Pick<MoneyFields, 'id' | 'guestId'>,
  toState: string,
  details: Readonly<Record<string, string | number | boolean | null>>,
  reason?: string,
): Promise<void> {
  await stx.log({
    kind: 'reservation.money',
    reservationId: reservation.id,
    ...(reservation.guestId === null ? {} : { guestId: reservation.guestId }),
    toState,
    ...(reason === undefined ? {} : { reason }),
    details: { ...details },
  })
}

/**
 * Writes a cancel's or a delete's answer to the money question, after its own write (story 22):
 * where the booking has money and the answer changes what was said. Answers the answer written, for
 * the command's own Log entry, or null where nothing was.
 */
export async function answerMoney(
  stx: ServiceTx,
  reservation: MoneyFields,
  money: ReservationMoneyRead | null,
  answer: MoneyAnswer | undefined,
  at: 'cancel' | 'delete',
): Promise<MoneyAnswer | null> {
  if (answer === undefined || money === null) return null
  if (reservation.prepayReturn === answer) return answer
  // counts-unaffected: only `prepay_return` moves, which no night's counts read (D144).
  await stx.tx
    .update(reservations)
    .set({ prepayReturn: answer, ...stx.provenance, updatedAt: sql`now()` })
    .where(eq(reservations.id, reservation.id))
  await logMoney(
    stx,
    reservation,
    answer,
    {
      amountMinor: reservation.prepayMinor,
      currency: reservation.prepayCurrency,
      method: money.method,
      fromReturned: reservation.prepayReturn,
    },
    at,
  )
  return answer
}

/**
 * Where the booking's prepayment stands now, as #583's prepayment life reads it (one definition):
 * the reservation's `prepay_` columns, its payment's state, reason and capture deadline, and the
 * database's clock. A plain read of the payment under the reservation's lock; `unsettled` says its
 * payment is not final yet (the worker may still move it).
 */
async function prepaymentLifeNow(
  stx: ServiceTx,
  reservation: {
    readonly prepayState: string
    readonly prepayMethod: string | null
    readonly prepayPaymentId: string | null
  },
): Promise<{ readonly life: PrepaymentLife; readonly unsettled: boolean }> {
  const [payment] =
    reservation.prepayPaymentId === null
      ? []
      : await stx.tx
          .select({
            state: payments.state,
            reason: payments.reason,
            captureBefore: payments.captureBefore,
            settledAt: payments.settledAt,
          })
          .from(payments)
          .where(and(eq(payments.id, reservation.prepayPaymentId), eq(payments.kind, 'prepayment')))
  const life = prepaymentLife(
    {
      prepayState: reservation.prepayState,
      prepayMethod: reservation.prepayMethod,
      payment: payment ?? null,
    },
    await stx.dbNow(),
  )
  return { life, unsettled: payment !== undefined && payment.settledAt === null }
}

/**
 * "Record money…" (`reservation.record_money`): fills the record in by hand, or says what became of
 * the money. An amount comes with how it came. Refused `kind_not_allowed` on a block,
 * `prepayment_pending` while the prepayment is pending (asked, or its hold lapsed) and the party is
 * still to come (cash is then recorded through "Paid in cash", #583), `prepayment_open` while the
 * guest's card holds it or its hold is still being checked (its amount is the provider's to settle),
 * `prepayment_busy` on a closed booking whose pending prepayment the worker has not let go yet (a
 * card form still open, a release under way), `money_online` for an amount or method typed
 * over money that came online, `money_missing` for an answer about money nobody recorded, and
 * `money_refunded` for an answer other than given back on online money the provider gave back
 * whole. On a booking taken out of the book only the answer may change (a sum to be given back is
 * still given back later): an amount typed there is refused `reservation_missing`.
 *
 * On a closed booking (an end status) whose prepayment is still pending, the money recorded ends it
 * (#669): `prepay_state` goes back to none, as "Paid in cash" leaves it, so the booking no longer
 * reads "Prepayment pending" or "Card hold ended" and leaves the prepayment filter.
 *
 * The night is not opened: the money outlives its night (a sum given back a week later is written
 * then). Its counts are touched, since a pending prepayment ending moves what a closed night's
 * totals count (#669).
 */
export async function recordMoney(
  stx: ServiceTx,
  command: RecordMoneyCommand,
): Promise<ServiceResult> {
  const reservation = await lockReservation(stx, command.reservationId)
  const typed = command.amountMinor !== undefined && command.method !== undefined
  if (reservation === null) return refuse('reservation_missing')
  if (reservation.deletedAt !== null && typed) return refuse('reservation_missing')
  if (reservation.kind === 'block') return refuse('kind_not_allowed')
  const { life, unsettled } = await prepaymentLifeNow(stx, reservation)
  // Money asked and not in goes through "Paid in cash" (#583) while the party is still to come; on
  // a closed booking, where that is no longer offered, it is recorded here (#669).
  if (!recordMoneyOffered(life, reservation.status)) {
    return refuse(life === 'held' || life === 'checking' ? 'prepayment_open' : 'prepayment_pending')
  }
  // Recording it ends the pending prepayment. Never beside a payment the worker may still move:
  // money on the record lets a hold go (`paidAnotherWay`), and the next tap finds it settled.
  const ending = prepaymentWanted(life)
  if (ending && unsettled) return refuse('prepayment_busy')
  if (typed && reservation.prepayMethod === 'online') return refuse('money_online')
  if (!typed && reservation.prepayMethod === null) return refuse('money_missing')
  // What the provider gave back whole is its to state (story 25): no hand reads it otherwise.
  if (reservation.prepayMethod === 'online') {
    const money = await readMoney(stx.tx, reservation)
    if (
      money !== null &&
      money.refundedMinor > 0 &&
      moneyHeldMinor(money) === 0 &&
      (command.returned ?? reservation.prepayReturn) !== 'given_back'
    ) {
      return refuse('money_refunded')
    }
  }

  const amountMinor = typed ? (command.amountMinor ?? null) : reservation.prepayMinor
  const currency = typed ? stx.venue.currency : reservation.prepayCurrency
  const method = typed ? (command.method ?? null) : reservation.prepayMethod
  const returned = command.returned ?? reservation.prepayReturn
  const details = {
    reservationId: reservation.id,
    amountMinor,
    currency,
    method,
    returned,
  }
  if (
    amountMinor === reservation.prepayMinor &&
    currency === reservation.prepayCurrency &&
    method === reservation.prepayMethod &&
    returned === reservation.prepayReturn
  ) {
    return accepted(null, { details: { ...details, changed: false } })
  }
  // The amount and how it came are what the night's money totals count (#360): the night is named.
  await stx.tx
    .update(reservations)
    .set({
      prepayMinor: amountMinor,
      prepayCurrency: currency,
      prepayMethod: method,
      prepayReturn: returned,
      // The pending prepayment ends, as "Paid in cash" ends it: nothing waits for the guest's card.
      ...(ending ? { prepayState: 'none' } : {}),
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(reservations.id, reservation.id))
  stx.touchNight(reservation.serviceDate)
  const recorded =
    amountMinor !== reservation.prepayMinor ||
    currency !== reservation.prepayCurrency ||
    method !== reservation.prepayMethod
  await logMoney(stx, reservation, recorded ? 'recorded' : returned, {
    amountMinor,
    currency,
    method,
    returned,
    fromMinor: reservation.prepayMinor,
    fromMethod: reservation.prepayMethod,
    fromReturned: reservation.prepayReturn,
    ...(ending ? { endedPrepayState: reservation.prepayState } : {}),
  })
  return accepted(null, { details: { ...details, changed: true } })
}

/**
 * "Deducted in the POS" on Tonight (`reservation.deducted_at_pos`, D180): the waiter says the
 * party's prepayment was taken off its bill in the POS. It only writes a `reservation.money` Log
 * entry (`deducted_at_pos`), naming the staff member through the command's actor, with the credit
 * it was said of. It lifts nothing: the reserve that keeps the credit covered ends only when the
 * party's bill is gone or its sitting ends, and what was deducted is D181's to store. Refused
 * `reservation_missing` for a line not in this venue's book, `kind_not_allowed` on a block,
 * `party_not_seated` where the party is not seated, and `money_missing` where it holds no credit.
 */
export async function deductedAtPos(
  stx: ServiceTx,
  command: DeductedAtPosCommand,
): Promise<ServiceResult> {
  const reservation = await lockReservation(stx, command.reservationId)
  if (reservation === null || reservation.deletedAt !== null) return refuse('reservation_missing')
  if (reservation.kind === 'block') return refuse('kind_not_allowed')
  if (reservation.status !== 'seated') return refuse('party_not_seated')
  const money = await readMoney(stx.tx, reservation)
  const creditMinor = prepaidCreditMinor(money, await deductedMinorOf(stx.tx, reservation.id))
  if (money === null || creditMinor === 0) return refuse('money_missing')
  await logMoney(stx, reservation, 'deducted_at_pos', {
    amountMinor: creditMinor,
    currency: money.currency,
    method: money.method,
  })
  return accepted(null, {
    details: { reservationId: reservation.id, amountMinor: creditMinor, currency: money.currency },
  })
}

/**
 * A refund of a booking's prepayment the venue made in its provider's dashboard, read back by
 * `payment.observe` (story 25): the money record reads given back once the refunds reach what was
 * taken, and the Log says what was refunded either way. Called under the prepayment's lock, which
 * ranks before the reservation's. Emails nothing: the provider tells the guest. Both amounts are of
 * refunds that were made: one the provider still holds gave nothing back yet (#1398). Where one it
 * held fails, nothing that was made changed; the Log then says so only of a record that reads given
 * back, which a refund read as made before it was held left behind (`failedFromMinor`).
 *
 * Restro's own refund of a not-served line's part on a bill that took this prepayment off (D181,
 * #683; `line_refund`) is read the same way: what went back to the guest is the record's refunded
 * amount, and lines that give back the whole of it read given back, because all of it was. It
 * stays a line's refund (D136's whole-payment refund stays in the dashboard): the Log's reason says
 * which. What it gave back also leaves what was deducted (`deductedMinorOf`), so the credit never
 * counts it twice.
 */
export async function recordPrepaymentRefund(
  stx: ServiceTx,
  payment: {
    readonly id: string
    readonly reservationId: string
    readonly capturedMinor: number
    readonly currency: string
  },
  refunds: {
    /** What was made, after this reading and before it. */
    readonly madeMinor: number
    readonly beforeMinor: number
    /** What was asked for or made before a refund failed in this reading; null where none did. */
    readonly failedFromMinor: number | null
  },
  reason: 'provider_refund' | 'line_refund' = 'provider_refund',
): Promise<void> {
  const { madeMinor: refundedMinor, failedFromMinor } = refunds
  const onlyHeldFailed = refundedMinor === refunds.beforeMinor
  if (onlyHeldFailed && failedFromMinor === null) return
  const reservation = await lockReservation(stx, payment.reservationId)
  if (reservation === null) return
  const whole = refundedMinor > 0 && refundedMinor >= payment.capturedMinor
  const ours = reservation.prepayPaymentId === payment.id && reservation.prepayMethod === 'online'
  if (onlyHeldFailed && !(ours && reservation.prepayReturn === 'given_back')) return
  const beforeMinor = onlyHeldFailed ? (failedFromMinor ?? refundedMinor) : refunds.beforeMinor
  const marks = whole && ours && reservation.prepayReturn !== 'given_back'
  if (marks) {
    // counts-unaffected: only `prepay_return` moves, which no night's counts read (D144).
    await stx.tx
      .update(reservations)
      .set({ prepayReturn: 'given_back', ...stx.provenance, updatedAt: sql`now()` })
      .where(eq(reservations.id, reservation.id))
  }
  // The Log says what happened: the record marked given back, part of it given back, or a refund
  // the provider took back (the total went down), never "part of it given back" for a failed one.
  await logMoney(
    stx,
    reservation,
    marks
      ? 'given_back'
      : refundedMinor < beforeMinor
        ? 'refund_undone'
        : whole
          ? 'refunded_all'
          : 'refunded',
    {
      paymentId: payment.id,
      amountMinor: payment.capturedMinor,
      refundedMinor,
      fromRefundedMinor: beforeMinor,
      currency: payment.currency,
      fromReturned: reservation.prepayReturn,
    },
    reason,
  )
}

/** A cancelled or deleted booking with money nobody answered for: a row of "Needs you" (#584). */
export interface MoneyToAnswer {
  readonly reservationId: string
  /** The party as the night lists it: its label, else the guest's name; null for none. */
  readonly partyLabel: string | null
  readonly serviceDate: string
  /** Still with the club: what was taken or paid, less what the provider gave back. */
  readonly amountMinor: number
  readonly currency: string
  readonly method: ReservationMoneyRead['method']
  /** Taken out of the book rather than cancelled. */
  readonly deleted: boolean
  /** When the booking was last written (its cancel, its delete, or a capture after): the row's age. */
  readonly at: Date
}

/** The most rows one read returns: a venue's unanswered money is far below it. */
const MAX_TO_ANSWER = 500

/**
 * The cancelled or deleted bookings of a venue with money on them and no answer yet, oldest first,
 * whatever their night: the money outlives it until a person says what became of it. Money that is
 * all refunded and held by the provider asks nothing (`moneyQuestion`). Read from the bookings
 * themselves, no table of its own; checks no right (the caller decides who reads it).
 */
export async function moneyToAnswer(
  tx: Pick<ReadTx, 'select'>,
  venueId: string,
): Promise<readonly MoneyToAnswer[]> {
  const rows = await tx
    .select({
      reservationId: reservations.id,
      partyLabel: sql<string | null>`coalesce(${reservations.partyLabel}, ${guests.name})`,
      serviceDate: reservations.serviceDate,
      amountMinor: reservations.prepayMinor,
      currency: reservations.prepayCurrency,
      method: reservations.prepayMethod,
      refundedMinor: payments.refundedMinor,
      deletedAt: reservations.deletedAt,
      at: reservations.updatedAt,
    })
    .from(reservations)
    .leftJoin(guests, eq(guests.id, reservations.guestId))
    .leftJoin(
      payments,
      and(
        eq(payments.id, reservations.prepayPaymentId),
        eq(payments.kind, 'prepayment'),
        eq(reservations.prepayMethod, 'online'),
      ),
    )
    .where(
      and(
        eq(reservations.venueId, venueId),
        ne(reservations.kind, 'block'),
        isNotNull(reservations.prepayMethod),
        eq(reservations.prepayReturn, 'none'),
        or(isNotNull(reservations.deletedAt), eq(reservations.status, 'cancelled')),
        sql`coalesce(${payments.refundedMinor}, 0) < ${reservations.prepayMinor}`,
      ),
    )
    .orderBy(asc(reservations.updatedAt), asc(reservations.id))
    .limit(MAX_TO_ANSWER)
  return rows.flatMap((row) =>
    row.amountMinor === null || row.currency === null || row.method === null
      ? []
      : [
          {
            reservationId: row.reservationId,
            partyLabel: row.partyLabel,
            serviceDate: row.serviceDate,
            amountMinor: moneyHeldMinor({
              amountMinor: row.amountMinor,
              refundedMinor: row.refundedMinor ?? 0,
            }),
            currency: row.currency,
            method: row.method as ReservationMoneyRead['method'],
            deleted: row.deletedAt !== null,
            at: row.at,
          },
        ],
  )
}
