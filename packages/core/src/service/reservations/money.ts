// The money on a reservation (#584; spec #322 stories 21–23 and 25; D136): one record a manager
// reads on the sheet's Money line. Its fields are the reservation's `prepay_` columns (migration
// 0066): the amount (integer minor units, rule 8), how it came (`prepay_method`: cash, card, bank
// transfer or online) and whether it was given back (`prepay_return`). Every write here is a service
// write (rule 1) and leaves a `reservation.money` Log entry.
//
// - **By hand:** "Record money…" (`reservation.record_money`), the pay rule's own key
//   (`reservations.pay_rule`, Manager-class, which a venue may give a hostess): an amount and how it
//   came, and later whether it was given back. Money that came online is the provider's to state:
//   its amount and method are not typed over (`money_online`), only what became of it.
// - **Online:** the booking's prepayment marks it by itself when it is taken (`recordCaptured` in
//   `prepayment.ts`), and a refund the venue made in its provider's dashboard marks it given back
//   (`recordPrepaymentRefund`, from `payment.observe`). Nothing is emailed: the venue refunded, and
//   the provider tells the guest.
// - **Cancel and delete ask** (`moneyQuestion`, `answerMoney`): a booking with money on it and no
//   answer yet is refused `money_unanswered` until the caller says whether the money is kept by the
//   club, to be given back, or given back. The answer is written by the same command, in its own Log
//   entry and in the cancel's or delete's. A guest calling off from his own link is not asked: the
//   money stays as it stands, and staff answer it later with "Record money…".
// - **A no-show and the night's end never touch it** (story 23): neither writes a `prepay_` column.
//
// The record is never deleted (CLAUDE.md's never-list): an answer replaces the one before, and the
// Log keeps every one.

import { reservations } from '@restro/db'
import { eq, sql } from 'drizzle-orm'
import { z } from 'zod'

import { idSchema } from '../../ids'
import type { ServiceTx } from '../definition'
import { accepted, refused, type ServiceResult } from '../results'
import { PREPAYMENT_MAX_MINOR } from './online-settings'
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

/** The record's fields as a reservation row holds them. */
type MoneyFields = Pick<
  Reservation,
  'id' | 'guestId' | 'prepayMinor' | 'prepayCurrency' | 'prepayMethod' | 'prepayReturn'
>

/**
 * True where the reservation has money on it whose fate nobody has said yet: a cancel or a delete
 * then asks. An amount with no method is a prepayment only asked or held, not money the club has.
 */
export function moneyOwedAnswer(reservation: Pick<MoneyFields, 'prepayMethod' | 'prepayReturn'>) {
  return reservation.prepayMethod !== null && reservation.prepayReturn === 'none'
}

/**
 * The refusal a cancel or a delete gives when the booking has money and the caller sent no answer
 * (`money_unanswered`, naming the amount so the dialog can ask about it), or null to go on.
 */
export function moneyQuestion(
  reservation: MoneyFields,
  answer: MoneyAnswer | undefined,
): ServiceResult | null {
  if (answer !== undefined || !moneyOwedAnswer(reservation)) return null
  return refused(null, 'money_unanswered', {
    reservationId: reservation.id,
    amountMinor: reservation.prepayMinor,
    currency: reservation.prepayCurrency,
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
  answer: MoneyAnswer | undefined,
  at: 'cancel' | 'delete',
): Promise<MoneyAnswer | null> {
  if (answer === undefined || reservation.prepayMethod === null) return null
  if (reservation.prepayReturn === answer) return answer
  // counts-unaffected: only the money record's own columns move, which no night counts (D144).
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
      method: reservation.prepayMethod,
      fromReturned: reservation.prepayReturn,
    },
    at,
  )
  return answer
}

/**
 * "Record money…" (`reservation.record_money`): fills the record in by hand, or says what became of
 * the money. An amount comes with how it came. Refused `kind_not_allowed` on a block,
 * `prepayment_open` while an online prepayment is asked or held (its amount is the provider's to
 * settle), `money_online` for an amount or method typed over money that came online, and
 * `money_missing` for an answer about money nobody recorded.
 *
 * The night is not opened: the money outlives its night (a sum given back a week later is written
 * then), and no column a night counts moves.
 */
export async function recordMoney(
  stx: ServiceTx,
  command: RecordMoneyCommand,
): Promise<ServiceResult> {
  const reservation = await lockReservation(stx, command.reservationId)
  if (reservation === null || reservation.deletedAt !== null) return refuse('reservation_missing')
  if (reservation.kind === 'block') return refuse('kind_not_allowed')
  if (reservation.prepayState === 'asked' || reservation.prepayState === 'held') {
    return refuse('prepayment_open')
  }
  const typed = command.amountMinor !== undefined && command.method !== undefined
  if (typed && reservation.prepayMethod === 'online') return refuse('money_online')
  if (!typed && reservation.prepayMethod === null) return refuse('money_missing')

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
  // counts-unaffected: only the money record's own columns move, which no night counts (D144).
  await stx.tx
    .update(reservations)
    .set({
      prepayMinor: amountMinor,
      prepayCurrency: currency,
      prepayMethod: method,
      prepayReturn: returned,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(reservations.id, reservation.id))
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
  })
  return accepted(null, { details: { ...details, changed: true } })
}

/**
 * A refund of a booking's prepayment the venue made in its provider's dashboard, read back by
 * `payment.observe` (story 25): the money record reads given back once the refunds reach what was
 * taken, and the Log says what was refunded either way. Called under the prepayment's lock, which
 * ranks before the reservation's. Emails nothing: the provider tells the guest.
 */
export async function recordPrepaymentRefund(
  stx: ServiceTx,
  payment: {
    readonly id: string
    readonly reservationId: string
    readonly capturedMinor: number
    readonly currency: string
  },
  refundedMinor: number,
  beforeMinor: number,
): Promise<void> {
  if (refundedMinor === beforeMinor) return
  const reservation = await lockReservation(stx, payment.reservationId)
  if (reservation === null) return
  const whole = refundedMinor > 0 && refundedMinor >= payment.capturedMinor
  const ours = reservation.prepayPaymentId === payment.id && reservation.prepayMethod === 'online'
  if (whole && ours && reservation.prepayReturn !== 'given_back') {
    // counts-unaffected: only the money record's own columns move, which no night counts (D144).
    await stx.tx
      .update(reservations)
      .set({ prepayReturn: 'given_back', ...stx.provenance, updatedAt: sql`now()` })
      .where(eq(reservations.id, reservation.id))
  }
  await logMoney(
    stx,
    reservation,
    whole ? 'given_back' : 'refunded',
    {
      paymentId: payment.id,
      amountMinor: payment.capturedMinor,
      refundedMinor,
      fromRefundedMinor: beforeMinor,
      currency: payment.currency,
      fromReturned: reservation.prepayReturn,
    },
    'provider_refund',
  )
}

/** The sheet's Money line (#584), from the reservation's money record. */
export interface ReservationMoneyRead {
  readonly amountMinor: number
  readonly currency: string
  readonly method: 'cash' | 'card' | 'bank_transfer' | 'online'
  readonly returned: 'none' | MoneyAnswer
}

/** The money record of a row, or null where no money is on it (a prepayment only asked or held). */
export function moneyOfRow(
  row: Pick<MoneyFields, 'prepayMinor' | 'prepayCurrency' | 'prepayMethod' | 'prepayReturn'>,
): ReservationMoneyRead | null {
  if (row.prepayMethod === null || row.prepayMinor === null || row.prepayCurrency === null) {
    return null
  }
  return {
    amountMinor: row.prepayMinor,
    currency: row.prepayCurrency,
    method: row.prepayMethod as ReservationMoneyRead['method'],
    returned: row.prepayReturn as ReservationMoneyRead['returned'],
  }
}
