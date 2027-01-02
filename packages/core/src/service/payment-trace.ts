/**
 * What a payment keeps of its own story besides its states (#1290, 7A): why Restro could not end it by
 * itself after a removal, that Restro's team was told, with the last call and its answer, and what a
 * reading of the POS said of the items it left on its payment table. Three kinds of Log entry, kept
 * as long as the payment's own. None moves the payment or its money, and all carry codes only: never
 * a reference of the provider's, an amount, or the provider's name for a call.
 */
import { logEntries, paymentSteps, payments } from '@restro/db'
import { and, desc, eq, notInArray, sql } from 'drizzle-orm'

import { CAPTURE_STOPPED_STEP } from './capture-state'
import type { ServiceTx } from './definition'
import { CLOSE_EMPTY_BILL_STEP, CLOSE_PAYMENT_BILL_STEP } from './emptied-bill'
import { REFUND_NOT_LISTED_STEP } from './refund-steps'
import { WHOLE_BILL_STEP } from './whole-bill'

export const NOT_ENDED_KIND = 'payment.not_ended'
export const TEAM_TOLD_KIND = 'payment.team_told'
export const LINES_CHECKED_KIND = 'payment.lines_checked'

/** Why Restro could not end a payment by itself after its account was removed: the entry's reason. */
export const NOT_ENDED_CODES = [
  /** No account is recorded on it, so nobody can say that the removed one is its own. */
  'account_unrecorded',
  /** Its money is taken: it is finished as any paid one, never ended. */
  'payment_captured',
  /** The account it was asked at is not removed. */
  'account_not_removed',
  /** Its bill was closed, or may have been. */
  'close_attempted',
  /** Its items are on their way to a payment table. */
  'lines_moving',
  /** A booking's: the ask for its money had no answer, and nothing says its account is removed. */
  'capture_unanswered',
  /** A song's: its card is only charged once the song is played, and it was not. */
  'request_not_played',
] as const
export type NotEndedCode = (typeof NOT_ENDED_CODES)[number]

/** What Restro's team was told: the entry's reason. Each has its own sentence. */
export const TEAM_TOLD_REASONS = [
  /** The payment is not moving on. */
  'not_moving',
  /** A card was charged, and Restro could not record it. */
  'charge_not_recorded',
] as const
export type TeamToldReason = (typeof TEAM_TOLD_REASONS)[number]

/** What exactly the team was told, where the reason alone does not say it: `details.code`. */
export const TEAM_TOLD_CODES = [
  /** A song's hold that is not let go. */
  'not_released',
  /** A song's money that is not taken. */
  'not_taken',
  /** A call that waited for access to the venue's account. */
  'access_waiting',
  /** A charge Restro refused to record: it does not match the payment. */
  'payment_mismatch',
  /** A song's card charged when it was not due. */
  'capture_not_due',
  /** A song's card charged for more than was due. */
  'captured_above_due',
] as const
export type TeamToldCode = (typeof TEAM_TOLD_CODES)[number]

/** What an entry needs of a payment's row. */
type TracedPayment = Pick<
  typeof payments.$inferSelect,
  | 'id'
  | 'state'
  | 'reason'
  | 'providerKind'
  | 'tableId'
  | 'sittingId'
  | 'reservationId'
  | 'songRequestId'
>

/** Where the payment belongs, as its entries name it. */
const placeOf = (payment: TracedPayment) => ({
  paymentId: payment.id,
  ...(payment.tableId === null ? {} : { tableId: payment.tableId }),
  ...(payment.sittingId === null ? {} : { sittingId: payment.sittingId }),
  ...(payment.reservationId === null ? {} : { reservationId: payment.reservationId }),
  ...(payment.songRequestId === null ? {} : { songRequestId: payment.songRequestId }),
})

/**
 * Keeps why the payment could not be ended, once per payment, code and removal (`causeSeq`): another
 * look at it writes nothing. The caller holds the payment's lock, so two looks at once write one.
 */
export async function logNotEnded(
  stx: ServiceTx,
  payment: TracedPayment,
  code: NotEndedCode,
  causeSeq: number | null,
): Promise<void> {
  const [said] = await stx.tx
    .select({ seq: logEntries.seq })
    .from(logEntries)
    .where(
      and(
        eq(logEntries.venueId, stx.venueId),
        eq(logEntries.paymentId, payment.id),
        eq(logEntries.kind, NOT_ENDED_KIND),
        eq(logEntries.reason, code),
        sql`${logEntries.causeSeq} is not distinct from ${causeSeq}::bigint`,
      ),
    )
    .limit(1)
  if (said !== undefined) return
  await stx.log({
    kind: NOT_ENDED_KIND,
    ...placeOf(payment),
    reason: code,
    ...(causeSeq === null ? {} : { causeSeq }),
    details: { providerKind: payment.providerKind },
  })
}

/**
 * What a reading said of the items a stopped payment left on its payment table: the entry's reason.
 * `back` frees them; the others prove nothing.
 */
export type LinesReading =
  /** Every one is on the guests' tables again. */
  | 'back'
  /** The POS did not show all it has on one of the tables. */
  | 'incomplete'
  /** They are missing, only partly there, or still on the payment table. */
  | 'not_found'
  /** Nothing usable was kept of what was left, so no reading can prove them back. */
  | 'not_recorded'

/**
 * Keeps what a reading said of the items the payment left, the first time and again only when it
 * changes: the tables are read every few minutes. The caller holds the payment's lock.
 */
export async function logLinesChecked(
  stx: ServiceTx,
  payment: TracedPayment,
  reading: LinesReading,
): Promise<void> {
  const [last] = await stx.tx
    .select({ reason: logEntries.reason })
    .from(logEntries)
    .where(
      and(
        eq(logEntries.venueId, stx.venueId),
        eq(logEntries.paymentId, payment.id),
        eq(logEntries.kind, LINES_CHECKED_KIND),
      ),
    )
    .orderBy(desc(logEntries.seq))
    .limit(1)
  if (last?.reason === reading) return
  await stx.log({ kind: LINES_CHECKED_KIND, ...placeOf(payment), reason: reading })
}

/** Restro's own records among a payment's steps: no call was made for them. */
export const CHARGE_REFUSED_STEP = 'chargeRefused'
const OWN_RECORDS = [
  CAPTURE_STOPPED_STEP,
  CHARGE_REFUSED_STEP,
  'linesLeft',
  // The bill's own closing after the payment is over (#1465) says nothing of the payment.
  CLOSE_EMPTY_BILL_STEP,
  CLOSE_PAYMENT_BILL_STEP,
  // Which table the payment closes the bill on (D221).
  WHOLE_BILL_STEP,
  // The provider's list no longer holds a refund it held (#1398).
  REFUND_NOT_LISTED_STEP,
]

/** The last call made for a payment and its answer, as codes. */
export interface LastCall {
  readonly lastCall: string
  readonly lastAnswer: string
}

/**
 * The last call made for the payment, or nothing where none was. The answer is the code kept with a
 * refusal or an unknown result; else the outcome itself. What another outcome keeps is not always a
 * code (a bill's own reference at the POS), so it is never passed on.
 */
export async function lastCallOf(
  stx: ServiceTx,
  paymentId: string,
): Promise<LastCall | Record<string, never>> {
  const [step] = await stx.tx
    .select({
      step: paymentSteps.step,
      outcome: paymentSteps.outcome,
      answer: paymentSteps.answer,
    })
    .from(paymentSteps)
    .where(and(eq(paymentSteps.paymentId, paymentId), notInArray(paymentSteps.step, OWN_RECORDS)))
    .orderBy(desc(paymentSteps.seq))
    .limit(1)
  if (step === undefined) return {}
  const { outcome, answer } = step
  const coded = (outcome === 'refused' || outcome === 'unknown') && answer !== null
  return {
    lastCall: step.step,
    lastAnswer: coded && /^[a-z][a-z0-9_]{0,63}$/.test(answer) ? answer : outcome,
  }
}

/**
 * Keeps on the payment that Restro's team was told of it: the state it stands in, why it stands there,
 * and the last call. Written with the alert, in the same transaction, once per raising. Never for a
 * refund: its payment is finished.
 */
export async function logTeamTold(
  stx: ServiceTx,
  payment: TracedPayment,
  reason: TeamToldReason,
  code?: TeamToldCode,
): Promise<void> {
  await stx.log({
    kind: TEAM_TOLD_KIND,
    ...placeOf(payment),
    toState: payment.state,
    reason,
    details: {
      providerKind: payment.providerKind,
      ...(code === undefined ? {} : { code }),
      ...(payment.reason === null ? {} : { stateReason: payment.reason }),
      ...(await lastCallOf(stx, payment.id)),
    },
  })
}

/**
 * Keeps that a card was charged and Restro could not record it, once per payment and code, whether or
 * not an earlier alert keeps the team from being told again: money was taken, and "not moving on"
 * would hide that. It locks the payment itself: a song's is kept after its command was refused, when
 * the command's own locks are gone (`stx.keepOnRefusal`).
 */
export async function logChargeNotRecorded(
  stx: ServiceTx,
  paymentId: string,
  code: TeamToldCode,
): Promise<void> {
  const [payment] = await stx.tx
    .select()
    .from(payments)
    .where(and(eq(payments.id, paymentId), eq(payments.venueId, stx.venueId)))
    .for('update')
  if (payment === undefined) return
  const [said] = await stx.tx
    .select({ seq: logEntries.seq })
    .from(logEntries)
    .where(
      and(
        eq(logEntries.venueId, stx.venueId),
        eq(logEntries.paymentId, paymentId),
        eq(logEntries.kind, TEAM_TOLD_KIND),
        eq(logEntries.reason, 'charge_not_recorded'),
        sql`${logEntries.details} ->> 'code' = ${code}`,
      ),
    )
    .limit(1)
  if (said === undefined) await logTeamTold(stx, payment, 'charge_not_recorded', code)
}
