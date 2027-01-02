// A booking's prepayment (#582; spec #322, Implementation Decisions 4; D136): held on the guest's
// card at booking, taken at Confirm, let go at Decline. It is a payment record of its own kind
// (`payments.kind = 'prepayment'`) that carries its reservation and no table, no sitting and no POS
// step, so none of the bill's commands (`pay.ts`, `pay-route.ts`) ever moves it: those find their
// payment through a table and refuse a prepayment as missing (`payment-kind.ts`).
//
// Its life, every move a service write here (rule 1):
// - **asked**: the booking page's request makes the payment `priced` for the venue's amount, and the
//   reservation reads "Prepayment pending" (`prepay_state = 'asked'`, `askPrepayment`);
// - the worker makes the provider's hold (`createHold`) → `awaiting_guest` with the card form
//   (`prepayment.hold_created`); the guest completes it → `held` (`prepayment.check`), and the
//   reservation reads held;
// - the reservation's answer decides the next step (`prepaymentNextStep`): Confirm, or a booking that
//   confirmed itself (#580), has it taken (`capture`, then `prepayment.captured`); Decline, a cancel,
//   a delete or the night's end lets it go (`release`, then `prepayment.settle`); a request nobody
//   answered yet waits, and never cancels itself (D136 2.27). The answer owes the worker its step
//   (`owePrepaymentStep`); the recovery tick is the backstop.
// - **Keep or release is decided by the commands' order** (D136): the first command that finds the
//   booking confirmed with the card held records that it is to be taken (`markCaptureDue`, a Log
//   entry), and nothing the booking becomes after it, a cancel or a delete included, lets it go by
//   itself. A booking cancelled before that is let go.
// - **Never paid twice** (#1290): where an earlier prepayment of the booking had ended and was
//   charged after all, a newer one is let go unless its capture had begun (`chargedBeforeThis`). The
//   booking itself is not changed by that.
// - A reading that says the money was taken is recorded while the prepayment has not ended
//   (`recordCaptured`), whoever took it: a capture of ours whose answer was lost, or the venue in its
//   provider's dashboard. One that comes after the ending changes nothing here (D214, Known limit).
// - A capture the provider refuses while the hold still stands lets the hold go, and the prepayment
//   ends `capture_failed`, "not taken" (`NOT_TAKEN`).
//
// Money is integer minor units of the venue's currency (rule 8). The guest is told by email when it
// is taken and when his card is no longer held; neither email is a receipt (D175).

import {
  alerts,
  logEntries,
  paymentAccounts,
  paymentSteps,
  payments,
  type ReadTx,
  reservationSettings,
  reservations,
} from '@restro/db'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import { captureUnanswered } from '../../capture-answers'
import { idSchema, newId } from '../../ids'
import type { GuestEmailKind } from '../../jobs'
import { ACCESS_REMOVED_REASON, accountRemoved, raiseOutcomeUnknown } from '../account-removed'
import {
  alertPermission,
  cardFormOverdue,
  PAYMENT_CAPTURE_FAILED_KIND,
  PAYMENT_OUTCOME_UNKNOWN_KIND,
  PAYMENT_STUCK_KIND,
} from '../alert-rules'
import type { ServiceTx } from '../definition'
import type { PrepaymentEndReason } from '../end-reasons'
import { tellPaidBeside } from '../late-answer'
import { bookingLateCharges, lateChargeOf } from '../late-charge'
import { recordRetainUntil } from '../log'
import { lastCallOf, logNotEnded, logTeamTold, type NotEndedCode } from '../payment-trace'
import { toldStuck } from '../refund-steps'
import { accepted, refused, type ServiceResult } from '../results'
import { causeOfEnding, removalOf } from '../stop-cause'
import { guestEmailOwed } from './guest-email'
import { type OnlineSettings, PREPAYMENT_MAX_MINOR, readOnlineSettings } from './online-settings'
import { accessLostEnding, CLOSED_UNRESOLVED, prepaymentUnresolved } from './prepayment-life'
import { RECEIPT_EMAIL_DETAIL } from './prepayment-receipt'
import { lockReservation, lockSettings, type Reservation, refuse } from './rows'

/** How long the guest has at the card form after the booking (the table's session, D127). */
export const PREPAYMENT_FORM_MS = 10 * 60_000

/** What the worker does next with a held prepayment, from its reservation alone. */
export type PrepaymentStep = 'capture' | 'release' | 'wait'

/** The statuses a booking reaches only after it was confirmed: its prepayment is taken. */
const CONFIRMED_STATUSES: readonly string[] = [
  'reserved',
  'waiting',
  'seated',
  'finished',
  'no_show',
  'not_seated',
]

/**
 * The step a held prepayment takes for its reservation (D136): taken once the booking is confirmed
 * (or confirmed itself), let go once it is declined, cancelled or taken out of the book, and kept
 * while the request waits for an answer. A reservation gone or of an unknown status lets it go:
 * money is never taken for a booking Restro cannot show. Once a command recorded that it is to be
 * taken (`captureDue`, `markCaptureDue`), what happens to the booking after changes nothing, with
 * two exceptions, so the guest is never charged twice: money already on the reservation's record by
 * another way (`prepay_method` other than `online`: cash, a card at the venue, a transfer,
 * #583/#584) lets the hold go, and so does an earlier prepayment of the booking that had ended and
 * was charged after all (`chargedBefore`, `chargedBeforeThis`).
 */
export function prepaymentNextStep(
  reservation: {
    readonly status: string
    readonly deletedAt: Date | null
    readonly prepayMethod?: string | null
  } | null,
  captureDue = false,
  chargedBefore = false,
): PrepaymentStep {
  if (paidAnotherWay(reservation?.prepayMethod ?? null)) return 'release'
  if (chargedBefore) return 'release'
  if (captureDue) return 'capture'
  if (reservation === null || reservation.deletedAt !== null) return 'release'
  if (reservation.status === 'requested') return 'wait'
  return CONFIRMED_STATUSES.includes(reservation.status) ? 'capture' : 'release'
}

/**
 * True when the reservation's money is on its record by a way other than our own card hold
 * (`prepay_method`, 0066: `cash`, `card`, `bank_transfer`; `online` is the hold's own capture).
 */
export function paidAnotherWay(prepayMethod: string | null): boolean {
  return prepayMethod !== null && prepayMethod !== 'online'
}

/** The payment states a prepayment is in before it is final. */
const OPEN_STATES = ['priced', 'awaiting_guest', 'held', 'cancelling'] as const

/** The states a hold of ours may still stand in, so a capture of it can be found. */
const CAPTURABLE_STATES: readonly string[] = ['awaiting_guest', 'held', 'cancelling']

/**
 * The start of a `cancelling` prepayment's reason when its capture was refused: once the hold is
 * let go it ends `capture_failed`, with the provider's code as its reason.
 */
const NOT_TAKEN = 'not_taken_'

/** True where the prepayment's capture was refused: it was not taken, and will not be. */
export function prepaymentNotTaken(payment: {
  readonly state: string
  readonly reason: string | null
}): boolean {
  if (payment.state === 'capture_failed') return true
  return payment.state === 'cancelling' && (payment.reason ?? '').startsWith(NOT_TAKEN)
}

/**
 * Why staff can no longer change or close a prepayment whose account Restro lost access to (D213),
 * or null for any other. Neither ending was taken or let go, so neither is `prepayment_settled`.
 */
function lostAccessRefusal(payment: {
  readonly state: string
}): 'prepayment_unknown' | 'prepayment_not_charged' | null {
  const ending = accessLostEnding(payment.state)
  if (ending === null) return null
  return ending === 'outcome_unknown' ? 'prepayment_unknown' : 'prepayment_not_charged'
}

/** True where a command recorded that this prepayment is to be taken (`markCaptureDue`). */
export async function prepaymentCaptureDue(
  tx: Pick<ReadTx, 'select'>,
  reservationId: string,
  paymentId: string,
): Promise<boolean> {
  const [row] = await tx
    .select({ seq: logEntries.seq })
    .from(logEntries)
    .where(
      and(
        eq(logEntries.reservationId, reservationId),
        eq(logEntries.paymentId, paymentId),
        eq(logEntries.kind, 'reservation.prepayment'),
        eq(logEntries.toState, 'due'),
      ),
    )
    .limit(1)
  return row !== undefined
}

/** Why a prepayment is let go that an earlier one of its booking was charged for after all. */
export const CHARGED_BEFORE_REASON: PrepaymentEndReason = 'charged_before'

/**
 * True when another prepayment of the booking had ended and was charged after all, and that charge
 * stands (#1290): this one is let go instead of taken. Never once its own capture has begun and has
 * no definite no: the money may be taken already, and only the provider's answer ends it then.
 */
export async function chargedBeforeThis(
  tx: Pick<ReadTx, 'select'>,
  venueId: string,
  reservationId: string,
  paymentId: string,
): Promise<boolean> {
  const late = (await bookingLateCharges(tx, venueId, [reservationId])).get(reservationId)
  if (late === undefined || !late.standing.some((id) => id !== paymentId)) return false
  const captures = await tx
    .select({ outcome: paymentSteps.outcome, answer: paymentSteps.answer })
    .from(paymentSteps)
    .where(and(eq(paymentSteps.paymentId, paymentId), eq(paymentSteps.step, 'capture')))
  return !captureUnanswered(captures)
}

/** The venue's account, when it can take a prepayment now: connected and not paused. */
export async function prepaymentAccountOf(
  tx: Pick<ServiceTx['tx'], 'select'>,
  venueId: string,
): Promise<{ readonly providerKind: string } | null> {
  const [account] = await tx
    .select({
      state: paymentAccounts.state,
      providerKind: paymentAccounts.providerKind,
      accountRef: paymentAccounts.accountRef,
      pausedAt: paymentAccounts.payingPausedAt,
    })
    .from(paymentAccounts)
    .where(eq(paymentAccounts.venueId, venueId))
  if (account === undefined || account.state !== 'connected' || account.accountRef === null) {
    return null
  }
  return account.pausedAt === null ? { providerKind: account.providerKind } : null
}

/** Logs one move of a booking's prepayment, on the reservation and the payment. */
export async function logPrepayment(
  stx: ServiceTx,
  reservation: Pick<Reservation, 'id' | 'guestId'>,
  paymentId: string,
  toState: string,
  details: Readonly<Record<string, string | number | boolean | null>>,
  reason?: string,
): Promise<void> {
  const cause = await causeOfEnding(stx, {
    paymentId,
    from: null,
    to: toState,
    reason: reason ?? null,
  })
  await stx.log({
    kind: 'reservation.prepayment',
    reservationId: reservation.id,
    paymentId,
    ...(reservation.guestId === null ? {} : { guestId: reservation.guestId }),
    toState,
    ...(reason === undefined ? {} : { reason }),
    ...cause,
    details: { ...details },
  })
}

/** Owes the guest one of the prepayment's emails, right after the Log entry that recorded it. */
async function owePrepaymentEmail(
  stx: ServiceTx,
  reservation: Pick<Reservation, 'id' | 'kind' | 'guestId'>,
  kind: Extract<GuestEmailKind, 'prepayment_taken' | 'prepayment_released'>,
): Promise<void> {
  const owed = await guestEmailOwed(stx, reservation, kind)
  if (typeof owed.guestEmailEntry !== 'number') return
  stx.oweGuestEmail({ reservationId: reservation.id, kind, entry: owed.guestEmailEntry })
}

// ---------------------------------------------------------------------------------------------
// At booking

/** What a booking made now would be asked to prepay, through which account, under which handle. */
export interface PrepaymentToAsk {
  readonly amountMinor: number
  readonly providerKind: string
  readonly handleHash: string
}

/**
 * The prepayment a booking made now would be asked for (D136), or null where none is: the switch is
 * off, no amount is set, the caller passed no handle (the platform's gate is closed,
 * `prepaymentsAllowed`), or the venue's account cannot take a payment now. The booking then goes on
 * without one, as a booking by phone does. The booking page's file publishes its prepayment under
 * the same conditions (`prepaymentOfFile`), which is what makes the amount it shows comparable.
 */
export async function prepaymentToAsk(
  stx: ServiceTx,
  handleHash: string | null,
  online: OnlineSettings,
): Promise<PrepaymentToAsk | null> {
  if (handleHash === null || !online.prepayment || online.prepaymentMinor === null) return null
  const account = await prepaymentAccountOf(stx.tx, stx.venueId)
  if (account === null) return null
  return { amountMinor: online.prepaymentMinor, providerKind: account.providerKind, handleHash }
}

/**
 * Asks the booking just written for its prepayment (`prepaymentToAsk`): a `priced` prepayment for
 * that amount, and the reservation reads "Prepayment pending".
 */
export async function askPrepayment(
  stx: ServiceTx,
  booking: {
    readonly reservationId: string
    readonly serviceDate: string
    readonly guestId: string
    /** The page's id for the request: only it gets a new handle (`repeatPrepayment`). */
    readonly actionId: string
    /**
     * The guest ticked "Email me the receipt" where the venue can send one (`prepaymentReceiptWanted`,
     * #585). Kept as a boolean in the `asked` entry only: the address is never on the payment row.
     */
    readonly receiptWanted?: boolean
  },
  toAsk: PrepaymentToAsk,
): Promise<string> {
  const paymentId = newId('py')
  const { amountMinor } = toAsk
  const currency = stx.venue.currency
  // An action id names one payment of the business: a page that books a second night keeps its id.
  const [used] = await stx.tx
    .select({ id: payments.id })
    .from(payments)
    .where(eq(payments.actionId, booking.actionId))
  await stx.tx.insert(payments).values({
    id: paymentId,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    tableId: null,
    sittingId: null,
    reservationId: booking.reservationId,
    // The night the booking is for: its money belongs with it, and never holds another night's
    // close (`service-day-close.ts` leaves prepayments out).
    serviceDate: booking.serviceDate,
    kind: 'prepayment',
    state: 'priced',
    handleHash: toAsk.handleHash,
    actionId: used === undefined ? booking.actionId : null,
    amountMinor,
    currency,
    providerKind: toAsk.providerKind,
    ...stx.provenance,
  })
  await stx.tx
    .update(reservations)
    .set({
      prepayMinor: amountMinor,
      prepayCurrency: currency,
      prepayState: 'asked',
      prepayPaymentId: paymentId,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(reservations.id, booking.reservationId))
  // The prepayment is counted by its night (#360, D144).
  stx.touchNight(booking.serviceDate)
  await logPrepayment(
    stx,
    { id: booking.reservationId, guestId: booking.guestId },
    paymentId,
    'asked',
    { amountMinor, currency, [RECEIPT_EMAIL_DETAIL]: booking.receiptWanted === true },
  )
  stx.owePaymentStep(paymentId)
  return paymentId
}

/**
 * What a request that names a booking already asked for does with its prepayment. Only the page
 * that made the request, known by its action id, gets a new card-form handle (`replaced`, while the
 * form still stands; `own` once past it). Anybody else who sends the same name, number, night and
 * pick is `other`, and the caller refuses him: the handle opens the guest's card form, and
 * replacing it would lock the guest out of his own. `none`: the booking has no prepayment.
 */
export async function repeatPrepayment(
  stx: ServiceTx,
  reservationId: string,
  request: { readonly actionId: string; readonly handleHash: string | null },
): Promise<
  | { readonly kind: 'none' | 'other' | 'own' }
  | { readonly kind: 'replaced'; readonly paymentId: string }
> {
  const [row] = await stx.tx
    .select({ id: payments.id, actionId: payments.actionId })
    .from(reservations)
    .innerJoin(
      payments,
      and(
        eq(payments.tenantId, reservations.tenantId),
        eq(payments.id, reservations.prepayPaymentId),
        eq(payments.kind, 'prepayment'),
      ),
    )
    .where(and(eq(reservations.id, reservationId), eq(reservations.venueId, stx.venueId)))
  if (row === undefined) return { kind: 'none' }
  if (row.actionId !== request.actionId) return { kind: 'other' }
  if (request.handleHash === null) return { kind: 'own' }
  const [moved] = await stx.tx
    .update(payments)
    .set({ handleHash: request.handleHash, ...stx.provenance, updatedAt: sql`now()` })
    .where(
      and(
        eq(payments.id, row.id),
        eq(payments.kind, 'prepayment'),
        inArray(payments.state, ['priced', 'awaiting_guest']),
      ),
    )
    .returning({ id: payments.id })
  return moved === undefined ? { kind: 'own' } : { kind: 'replaced', paymentId: moved.id }
}

/**
 * Records that a held prepayment is to be taken, once: called by the command that finds the booking
 * confirmed with the card held, which is Confirm, or the check that finds the card held on a booking
 * already confirmed. Both hold the reservation's row lock, so a cancel comes either before it (the
 * hold is let go) or after it (the money is kept, D136), whenever the worker runs. The record is a
 * Log entry, kept as long as a payment's.
 */
async function markCaptureDue(
  stx: ServiceTx,
  reservation: Pick<Reservation, 'id' | 'guestId'>,
  paymentId: string,
): Promise<void> {
  if (await prepaymentCaptureDue(stx.tx, reservation.id, paymentId)) return
  await logPrepayment(stx, reservation, paymentId, 'due', {})
}

/**
 * Confirm's part (D136): a held prepayment is to be taken from this moment, and the worker is owed
 * its step. Called with the reservation as it was locked.
 */
export async function confirmPrepayment(
  stx: ServiceTx,
  reservation: Pick<Reservation, 'id' | 'guestId' | 'prepayPaymentId' | 'prepayState'>,
): Promise<void> {
  const paymentId = reservation.prepayPaymentId
  if (paymentId !== null && reservation.prepayState === 'held') {
    // A plain read: the reservation's lock is held already, and a payment ranks before it.
    const [payment] = await stx.tx
      .select({ state: payments.state })
      .from(payments)
      .where(and(eq(payments.id, paymentId), eq(payments.kind, 'prepayment')))
    if (payment?.state === 'held') await markCaptureDue(stx, reservation, paymentId)
  }
  owePrepaymentStep(stx, reservation)
}

/**
 * Owes the reservation's prepayment its next worker step (`stx.owePaymentStep`), when it has one
 * still open: call it from every answer that can decide it (Confirm, Decline, a cancel, a delete,
 * the night's end). The worker reads the reservation again, so owing it never decides anything.
 */
export function owePrepaymentStep(
  stx: ServiceTx,
  reservation: Pick<Reservation, 'prepayPaymentId' | 'prepayState'>,
): void {
  if (reservation.prepayPaymentId === null) return
  if (reservation.prepayState !== 'asked' && reservation.prepayState !== 'held') return
  stx.owePaymentStep(reservation.prepayPaymentId)
}

// ---------------------------------------------------------------------------------------------
// The settings (Settings › Reservations › Online booking › Prepayment)

/** The language of one wording, and its text (empty clears it). */
const WordingInput = z.strictObject({
  language: z.string().regex(/^[a-z]{2}$/),
  text: z.string().max(2000),
})

/** `reservation_online_prepayment.set`'s input. */
export const OnlinePrepaymentSchema = z
  .strictObject({
    type: z.literal('reservation_online_prepayment.set'),
    prepayment: z.boolean().optional(),
    prepaymentMinor: z.int().min(1).max(PREPAYMENT_MAX_MINOR).optional(),
    prepaymentWording: WordingInput.optional(),
    refundWording: WordingInput.optional(),
    /**
     * The smallest amount the venue's provider takes in the venue's currency, read by the caller
     * from the provider's capabilities (`minimumMinor`): core reaches no provider.
     */
    providerMinimumMinor: z.int().min(1).max(PREPAYMENT_MAX_MINOR),
  })
  .refine(
    (value) =>
      value.prepayment !== undefined ||
      value.prepaymentMinor !== undefined ||
      value.prepaymentWording !== undefined ||
      value.refundWording !== undefined,
  )
export type OnlinePrepaymentCommand = z.output<typeof OnlinePrepaymentSchema>

/**
 * Saves the venue's prepayment settings: the switch and the amount (one reversible write), and the
 * club's prepayment and refund wording, one language at a time. Switching it on needs the venue's
 * account (`paying_not_set_up`) and an amount; an amount below the provider's smallest is refused
 * `below_minimum`, naming that smallest.
 */
export async function setOnlinePrepayment(
  stx: ServiceTx,
  command: OnlinePrepaymentCommand,
): Promise<ServiceResult> {
  // Locked: `online` is written back whole, so two changes at once must queue (C7).
  const existing = await lockSettings(stx)
  if (existing === null) return refuse('settings_missing')
  const online = readOnlineSettings(existing.online)
  const prepayment = command.prepayment ?? online.prepayment
  const prepaymentMinor = command.prepaymentMinor ?? online.prepaymentMinor
  if (
    command.prepaymentMinor !== undefined &&
    command.prepaymentMinor < command.providerMinimumMinor
  ) {
    return refused(null, 'below_minimum', { minimumMinor: command.providerMinimumMinor })
  }
  if (prepayment && !online.prepayment) {
    if (prepaymentMinor === null) return refuse('amount_missing')
    if (prepaymentMinor < command.providerMinimumMinor) {
      return refused(null, 'below_minimum', { minimumMinor: command.providerMinimumMinor })
    }
    if ((await prepaymentAccountOf(stx.tx, stx.venueId)) === null) {
      return refuse('paying_not_set_up')
    }
  }
  const worded = (
    current: Readonly<Record<string, string>>,
    input: z.output<typeof WordingInput> | undefined,
  ): Record<string, string> => {
    if (input === undefined) return { ...current }
    const next = { ...current }
    if (input.text.trim() === '') delete next[input.language]
    else next[input.language] = input.text
    return next
  }
  const next: OnlineSettings = {
    ...online,
    prepayment,
    prepaymentMinor,
    prepaymentWording: worded(online.prepaymentWording, command.prepaymentWording),
    refundWording: worded(online.refundWording, command.refundWording),
  }
  const details = {
    prepayment,
    prepaymentMinor,
    currency: stx.venue.currency,
  }
  const changes: string[] = []
  if (next.prepayment !== online.prepayment) {
    changes.push(next.prepayment ? 'prepayment_on' : 'prepayment_off')
  }
  if (next.prepaymentMinor !== online.prepaymentMinor) changes.push('prepayment_amount')
  if (JSON.stringify(next.prepaymentWording) !== JSON.stringify(online.prepaymentWording)) {
    changes.push('prepayment_wording')
  }
  if (JSON.stringify(next.refundWording) !== JSON.stringify(online.refundWording)) {
    changes.push('refund_wording')
  }
  if (changes.length === 0) return accepted(null, { details: { ...details, changed: false } })
  await stx.tx
    .update(reservationSettings)
    .set({ online: next, ...stx.provenance, updatedAt: sql`now()` })
    .where(eq(reservationSettings.venueId, stx.venueId))
  for (const toState of changes) {
    await stx.log({ kind: 'reservation_settings.changed', toState, details })
  }
  return accepted(null, { details: { ...details, changed: true } })
}

// ---------------------------------------------------------------------------------------------
// On the reservation's sheet

/** `reservation.prepayment_amount`'s input: the amount Confirm takes, at most what is held. */
export const PrepaymentAmountSchema = z.strictObject({
  type: z.literal('reservation.prepayment_amount'),
  reservationId: idSchema('rv'),
  amountMinor: z.int().min(1).max(PREPAYMENT_MAX_MINOR),
  /** The provider's smallest amount in the venue's currency, read by the caller. */
  providerMinimumMinor: z.int().min(1).max(PREPAYMENT_MAX_MINOR),
})
export type PrepaymentAmountCommand = z.output<typeof PrepaymentAmountSchema>

/**
 * Changes the amount a booking's prepayment takes at Confirm, while it is held or still asked and
 * the request waits for its answer: a hold is never raised, so the amount is at most what was asked
 * (`above_held`), and at least the provider's smallest (`below_minimum`). Once taken or let go it no
 * longer changes (`prepayment_settled`), nor once Restro lost access to the account it was asked at
 * (`lostAccessRefusal`), whatever the reservation still reads: only a booking asked again after
 * `not_charged` is pending like any other. Nor where a prepayment of it that had ended was charged
 * after all (`prepayment_charged_late`, #1290). Nor once the request is answered (`prepayment_answered`):
 * Confirm asks for that amount, and a capture once sent keeps it.
 */
export async function setPrepaymentAmount(
  stx: ServiceTx,
  command: PrepaymentAmountCommand,
): Promise<ServiceResult> {
  // The payment ranks before the reservation (`lock-order.ts`): its id is read first, then both
  // are locked in that order.
  const [found] = await stx.tx
    .select({ paymentId: reservations.prepayPaymentId })
    .from(reservations)
    .where(and(eq(reservations.id, command.reservationId), eq(reservations.venueId, stx.venueId)))
  if (found === undefined) return refuse('reservation_missing')
  if (found.paymentId === null) return refuse('prepayment_missing')
  const payment = await lockPrepayment(stx, found.paymentId)
  const reservation = await lockReservation(stx, command.reservationId)
  if (payment === null || reservation === null) return refuse('prepayment_missing')
  if (
    reservation.prepayMethod === null &&
    (await lateChargeOf(stx, reservation.id, payment.id)) === 'standing'
  ) {
    return refuse('prepayment_charged_late')
  }
  const lost = lostAccessRefusal(payment)
  if (lost === 'prepayment_unknown' || prepaymentUnresolved(payment)) {
    return refuse('prepayment_unknown')
  }
  if (lost !== null && reservation.prepayState !== 'asked') return refuse(lost)
  if (reservation.prepayState !== 'asked' && reservation.prepayState !== 'held') {
    return refuse('prepayment_settled')
  }
  if (reservation.status !== 'requested') return refuse('prepayment_answered')
  if (command.amountMinor < command.providerMinimumMinor) {
    return refused(null, 'below_minimum', { minimumMinor: command.providerMinimumMinor })
  }
  const asked = payment.amountMinor ?? 0
  if (command.amountMinor > asked) return refused(null, 'above_held', { heldMinor: asked })
  const details = {
    reservationId: reservation.id,
    amountMinor: command.amountMinor,
    currency: payment.currency,
  }
  if (reservation.prepayMinor === command.amountMinor) {
    return accepted(null, { details: { ...details, changed: false } })
  }
  await stx.tx
    .update(reservations)
    .set({ prepayMinor: command.amountMinor, ...stx.provenance, updatedAt: sql`now()` })
    .where(eq(reservations.id, reservation.id))
  // The prepayment is counted by its night (#360, D144).
  stx.touchNight(reservation.serviceDate)
  await logPrepayment(stx, reservation, payment.id, 'amount', {
    amountMinor: command.amountMinor,
    fromMinor: reservation.prepayMinor,
    currency: payment.currency,
  })
  return accepted(null, { details: { ...details, changed: true } })
}

// ---------------------------------------------------------------------------------------------
// The worker's steps

/** A prepayment row, locked. */
export type PrepaymentRow = typeof payments.$inferSelect & { readonly reservationId: string }

/** Locks a prepayment of this venue (`payment` rank), or null when there is none by that id. */
export async function lockPrepayment(
  stx: ServiceTx,
  paymentId: string,
): Promise<PrepaymentRow | null> {
  stx.rows.claim('payment', [paymentId])
  const [row] = await stx.tx
    .select()
    .from(payments)
    .where(
      and(
        eq(payments.id, paymentId),
        eq(payments.venueId, stx.venueId),
        eq(payments.kind, 'prepayment'),
      ),
    )
    .for('update')
  if (row === undefined || row.reservationId === null) return null
  return { ...row, reservationId: row.reservationId }
}

/** The alerts about one prepayment a command may raise, by kind: the open one, else the last. */
type PrepaymentAlerts = ReadonlyMap<string, { readonly id: string; readonly doneAt: Date | null }>

/**
 * Locks the alerts of these kinds about the prepayment (`alert` rank, before the payment), as the
 * bill's route does (`lockRoute`): two commands at once never raise the same alert twice.
 */
async function lockPrepaymentAlerts(
  stx: ServiceTx,
  paymentId: string,
  kinds: readonly string[],
): Promise<PrepaymentAlerts> {
  const found = new Map<string, { readonly id: string; readonly doneAt: Date | null }>()
  if (kinds.length === 0) return found
  stx.rows.claim(
    'alert',
    kinds.map((kind) => `${kind}:${paymentId}`),
  )
  const rows = await stx.tx
    .select({ id: alerts.id, kind: alerts.kind, doneAt: alerts.doneAt })
    .from(alerts)
    .where(
      and(
        eq(alerts.venueId, stx.venueId),
        inArray(alerts.kind, [...kinds]),
        eq(alerts.subjectId, paymentId),
      ),
    )
    .orderBy(alerts.kind)
    .for('update')
  for (const row of rows) {
    if (!found.has(row.kind) || row.doneAt === null) found.set(row.kind, row)
  }
  return found
}

/**
 * The prepayment and its reservation, locked in that order (after the alerts of `alertKinds` it may
 * raise); a refusal when either is missing.
 */
async function lockBoth(
  stx: ServiceTx,
  paymentId: string,
  alertKinds: readonly string[] = [],
): Promise<
  | {
      readonly payment: PrepaymentRow
      readonly reservation: Reservation
      readonly captureDue: boolean
      readonly chargedBefore: boolean
      readonly alerts: PrepaymentAlerts
    }
  | { readonly refusal: ServiceResult }
> {
  const raised = await lockPrepaymentAlerts(stx, paymentId, alertKinds)
  const payment = await lockPrepayment(stx, paymentId)
  if (payment === null) return { refusal: refused(null, 'payment_missing') }
  const reservation = await lockReservation(stx, payment.reservationId)
  if (reservation === null) return { refusal: refused(null, 'payment_missing') }
  const captureDue = await prepaymentCaptureDue(stx.tx, reservation.id, payment.id)
  const chargedBefore = await chargedBeforeThis(stx.tx, stx.venueId, reservation.id, payment.id)
  return { payment, reservation, captureDue, chargedBefore, alerts: raised }
}

/** The alert kinds a command that may let a prepayment go claims: the failed capture's. */
const LET_GO_ALERTS = [PAYMENT_CAPTURE_FAILED_KIND] as const

/** The kinds an ending at a removed account claims: not taken, or nobody knows (D213, D214). */
const ACCOUNT_GONE_ALERTS = [PAYMENT_CAPTURE_FAILED_KIND, PAYMENT_OUTCOME_UNKNOWN_KIND] as const

/**
 * Tells the venue a booking's prepayment could not be taken (#657), once per prepayment: the same
 * alert as a closed bill's failed capture (`payment_capture_failed`, the owners' money), naming
 * the booking instead of a table. What staff need: the amount and the booking, never the guest's
 * data. A capture tried again that then lands never reaches here, so it raises nothing.
 */
async function raiseNotTaken(
  stx: ServiceTx,
  payment: PrepaymentRow,
  reservation: Reservation,
  raised: PrepaymentAlerts,
): Promise<void> {
  if (raised.has(PAYMENT_CAPTURE_FAILED_KIND)) return
  const id = newId('al')
  await stx.tx.insert(alerts).values({
    id,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    serviceDate: stx.serviceDate,
    kind: PAYMENT_CAPTURE_FAILED_KIND,
    audience: 'venue',
    subjectId: payment.id,
    permission: alertPermission(PAYMENT_CAPTURE_FAILED_KIND, 'venue'),
    details: {
      paymentId: payment.id,
      reservationId: reservation.id,
      tableId: null,
      amountMinor: prepaymentCaptureMinor(payment, reservation),
      currency: payment.currency,
    },
    ...stx.provenance,
    updatedAt: sql`now()`,
  })
  await stx.log({
    kind: 'alert.raised',
    reservationId: reservation.id,
    paymentId: payment.id,
    reason: PAYMENT_CAPTURE_FAILED_KIND,
    details: { alertId: id },
  })
}

/** An accepted worker answer naming the payment, where it stands, and the next step. */
function at(
  payment: { readonly id: string },
  state: string,
  changed: boolean,
  reservation?: Pick<Reservation, 'status' | 'deletedAt' | 'prepayMethod'>,
  captureDue = false,
  chargedBefore = false,
): ServiceResult {
  return accepted(null, {
    details: {
      paymentId: payment.id,
      state,
      changed,
      ...(reservation === undefined
        ? {}
        : { next: prepaymentNextStep(reservation, captureDue, chargedBefore) }),
    },
  })
}

/** Settles a prepayment: final, its form gone, kept as long as any payment record (D127). */
async function settle(
  stx: ServiceTx,
  payment: PrepaymentRow,
  state:
    | 'captured'
    | 'released'
    | 'capture_failed'
    | 'unconfirmed'
    | 'not_charged'
    | 'outcome_unknown',
  set: Partial<typeof payments.$inferInsert> = {},
): Promise<void> {
  await stx.tx
    .update(payments)
    .set({
      state,
      formValues: null,
      settledAt: sql`now()`,
      retainUntil: recordRetainUntil(await stx.dbNow()),
      ...set,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(payments.id, payment.id))
}

/** Moves the reservation's prepayment state, where it is still this prepayment's. */
async function markReservation(
  stx: ServiceTx,
  reservation: Reservation,
  payment: PrepaymentRow,
  prepayState: 'held' | 'taken' | 'released',
): Promise<boolean> {
  if (reservation.prepayPaymentId !== payment.id || reservation.prepayState === prepayState) {
    return false
  }
  await stx.tx
    .update(reservations)
    .set({ prepayState, ...stx.provenance, updatedAt: sql`now()` })
    .where(eq(reservations.id, reservation.id))
  // The prepayment is counted by its night (#360, D144).
  stx.touchNight(reservation.serviceDate)
  return true
}

/**
 * Lets the prepayment go once nothing is held at the provider: `released`, or `capture_failed`
 * where its capture was refused (`NOT_TAKEN`), and the reservation with it where its card was held
 * (the guest is told his card is no longer held). A card never held leaves the booking's "Prepayment
 * pending" as it was: it never cancels itself (D136 2.27). Answers the state it settled in. A capture that failed tells
 * the venue (`raiseNotTaken`): the caller locked that alert first (`LET_GO_ALERTS`).
 */
async function letGo(
  stx: ServiceTx,
  payment: PrepaymentRow,
  reservation: Reservation,
  why: string,
  raised: PrepaymentAlerts,
): Promise<'released' | 'capture_failed'> {
  const notTaken = why.startsWith(NOT_TAKEN)
  const state = notTaken ? 'capture_failed' : 'released'
  const reason = notTaken ? why.slice(NOT_TAKEN.length) : why
  await settle(stx, payment, state, { reason })
  // Not taken, and it will not be: the venue and the team learn of it without opening the booking.
  if (notTaken) await raiseNotTaken(stx, payment, reservation, raised)
  if (reservation.prepayState !== 'held' || reservation.prepayPaymentId !== payment.id) {
    await logPrepayment(stx, reservation, payment.id, 'not_held', {}, reason)
    return state
  }
  await markReservation(stx, reservation, payment, 'released')
  await logPrepayment(
    stx,
    reservation,
    payment.id,
    'released',
    {
      amountMinor: payment.amountMinor,
      currency: payment.currency,
    },
    reason,
  )
  // Its email says that nothing was taken: untrue while an earlier card of the booking is charged.
  const late = await bookingLateCharges(stx.tx, stx.venueId, [reservation.id])
  if ((late.get(reservation.id)?.standing.length ?? 0) === 0) {
    await owePrepaymentEmail(stx, reservation, 'prepayment_released')
  }
  return state
}

/**
 * The money was taken, as the provider reads it, whoever took it: our capture, its answer lost or
 * not, or the venue in its provider's dashboard. Recorded wherever our hold may still have stood,
 * whatever the booking became since: the reservation reads taken and the guest is told. A prepayment
 * that has ended stays as it ended: an answer to our capture that comes later is kept in the
 * payment's steps, and the Log says it in its own entry (`logLateAnswer`).
 */
async function recordCaptured(
  stx: ServiceTx,
  payment: PrepaymentRow,
  reservation: Reservation,
  captured: number | null,
): Promise<ServiceResult> {
  if (!CAPTURABLE_STATES.includes(payment.state)) {
    return at(payment, payment.state, false, reservation)
  }
  if (
    captured === null ||
    captured <= 0 ||
    payment.amountMinor === null ||
    captured > payment.amountMinor
  ) {
    return refused(null, 'payment_mismatch', { reason: 'captured_amount' })
  }
  await settle(stx, payment, 'captured', { capturedMinor: captured, reason: null })
  await markReservation(stx, reservation, payment, 'taken')
  // The money on the booking is what was taken, and it came online (#584): the record the sheet's
  // Money line reads, and what a cancel or delete asks about. The night's money totals count it
  // (#360): the night is named.
  await stx.tx
    .update(reservations)
    .set({
      prepayMinor: captured,
      prepayMethod: 'online',
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(reservations.id, reservation.id))
  stx.touchNight(reservation.serviceDate)
  // The receipt step is owed (#585); the guest's tick for it by email is in the `asked` entry.
  await logPrepayment(stx, reservation, payment.id, 'taken', {
    amountMinor: captured,
    currency: payment.currency,
  })
  await owePrepaymentEmail(stx, reservation, 'prepayment_taken')
  // Its capture had begun before an earlier prepayment turned out charged: staff are told of both.
  await tellPaidBeside(stx, reservation)
  stx.owePaymentStep(payment.id)
  return at(payment, 'captured', true, reservation)
}

const paymentId = idSchema('py')
/** A short code (a reason, a step's answer): the database's name pattern. */
const CodeSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)
/** *Backend*: a provider's id, in the database's pattern. */
const ProviderRefTextSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,254}$/)
/** A whole amount in minor units (rule 8). */
const MinorSchema = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER)
/** The card form's values: opaque, held only while the guest is at the form (`pay.ts`). */
const FormValuesSchema = z
  .record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/), z.string().min(1).max(2000))
  .refine((values) => Object.keys(values).length <= 16)

/** The provider's reading of a prepayment (`ProviderPayment`, restated as `payment.check` does). */
const ReadingSchema = z.strictObject({
  ref: ProviderRefTextSchema,
  status: z.enum(['awaiting_guest', 'held', 'captured', 'released', 'failed']),
  needsGuestAction: z.boolean(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  amountMinor: MinorSchema,
  heldMinor: MinorSchema,
  capturedMinor: MinorSchema,
  captureBefore: z.iso.datetime({ offset: true }).nullable(),
  threeDs: CodeSchema.nullable(),
  authorisationCode: z.string().min(1).max(64).nullable(),
})

/** `prepayment.hold_created`: the provider's hold is made, the card form waits for the guest. */
export const PrepaymentHoldCreatedSchema = z.strictObject({
  type: z.literal('prepayment.hold_created'),
  paymentId,
  providerPaymentRef: ProviderRefTextSchema,
  formValues: FormValuesSchema,
})

export async function prepaymentHoldCreated(
  stx: ServiceTx,
  command: z.output<typeof PrepaymentHoldCreatedSchema>,
): Promise<ServiceResult> {
  const locked = await lockBoth(stx, command.paymentId)
  if ('refusal' in locked) return locked.refusal
  const { payment, reservation } = locked
  if (
    payment.providerPaymentRef !== null &&
    payment.providerPaymentRef !== command.providerPaymentRef
  ) {
    return refused(null, 'payment_mismatch', { reason: 'another_provider_payment' })
  }
  if (payment.state === 'priced') {
    const now = (await stx.dbNow()).getTime()
    await stx.tx
      .update(payments)
      .set({
        state: 'awaiting_guest',
        providerPaymentRef: command.providerPaymentRef,
        formValues: command.formValues,
        confirmBy: new Date(now + PREPAYMENT_FORM_MS),
        sessionEndsAt: new Date(now + PREPAYMENT_FORM_MS),
        ...stx.provenance,
        updatedAt: sql`now()`,
      })
      .where(eq(payments.id, payment.id))
    return at(payment, 'awaiting_guest', true, reservation)
  }
  if (payment.state === 'cancelling' && payment.providerPaymentRef === null) {
    await stx.tx
      .update(payments)
      .set({
        providerPaymentRef: command.providerPaymentRef,
        ...stx.provenance,
        updatedAt: sql`now()`,
      })
      .where(eq(payments.id, payment.id))
    return at(payment, 'cancelling', true, reservation)
  }
  return at(payment, payment.state, false, reservation)
}

/**
 * `prepayment.check`: the provider's reading. Money read as taken is recorded (`recordCaptured`).
 * At the card form: a hold for exactly the amount → `held` (and the reservation reads held; a
 * booking already confirmed is to be taken); a payment the provider cancelled → `released`; past
 * the form's time, or one an earlier prepayment was charged for after all (`chargedBeforeThis`) →
 * `cancelling`. Held: a hold the provider no longer holds (it ran out at its capture deadline) →
 * `released`, `expired`, or `capture_failed` where it was to be taken. Anything else changes nothing.
 */
export const PrepaymentCheckSchema = z.strictObject({
  type: z.literal('prepayment.check'),
  paymentId,
  reading: ReadingSchema,
})

export async function prepaymentCheck(
  stx: ServiceTx,
  command: z.output<typeof PrepaymentCheckSchema>,
): Promise<ServiceResult> {
  const locked = await lockBoth(stx, command.paymentId, LET_GO_ALERTS)
  if ('refusal' in locked) return locked.refusal
  const { payment, reservation, captureDue, chargedBefore, alerts: raised } = locked
  const read = command.reading
  if (payment.providerPaymentRef !== read.ref) {
    return refused(null, 'payment_mismatch', { reason: 'another_provider_payment' })
  }
  if (read.status === 'captured') {
    return recordCaptured(stx, payment, reservation, read.capturedMinor)
  }
  if (payment.state === 'held') {
    if (read.status === 'released' || read.status === 'failed') {
      // One that was to be let go is not missed by anybody when it runs out.
      const missed = captureDue && !chargedBefore
      if (missed) {
        await logPrepayment(stx, reservation, payment.id, 'not_taken', {}, 'hold_expired')
      }
      const why = missed ? `${NOT_TAKEN}hold_expired` : 'expired'
      const state = await letGo(stx, payment, reservation, why, raised)
      return at(payment, state, true, reservation)
    }
    return at(payment, 'held', false, reservation, captureDue, chargedBefore)
  }
  if (payment.state !== 'awaiting_guest') return at(payment, payment.state, false, reservation)
  if (
    read.status === 'held' &&
    read.heldMinor === payment.amountMinor &&
    read.amountMinor === payment.amountMinor &&
    read.currency === payment.currency
  ) {
    await stx.tx
      .update(payments)
      .set({
        state: 'held',
        formValues: null,
        captureBefore: read.captureBefore === null ? null : new Date(read.captureBefore),
        threeDsResult: read.threeDs,
        authorisationCode: read.authorisationCode,
        ...stx.provenance,
        updatedAt: sql`now()`,
      })
      .where(eq(payments.id, payment.id))
    await markReservation(stx, reservation, payment, 'held')
    await logPrepayment(stx, reservation, payment.id, 'held', {
      amountMinor: payment.amountMinor,
      currency: payment.currency,
    })
    // A booking confirmed before its card was held (it confirmed itself, or Confirm came first).
    // The booking is read as it stands now, under its lock (#661): a cancel that came after
    // Confirm but before this first reading of the hold finds the booking cancelled, so the hold is
    // let go and nothing is taken, although Confirm came first: no `due` entry exists yet to keep
    // it (`markCaptureDue`). The window lasts from the guest's card form to the next check,
    // normally seconds, and errs in the guest's favour: no money is taken for a cancelled booking.
    const confirmed = prepaymentNextStep(reservation, false, chargedBefore) === 'capture'
    if (confirmed) await markCaptureDue(stx, reservation, payment.id)
    return at(payment, 'held', true, reservation, confirmed, chargedBefore)
  }
  if (read.status === 'released') {
    await letGo(stx, payment, reservation, 'expired', raised)
    return at(payment, 'released', true, reservation)
  }
  const now = (await stx.dbNow()).getTime()
  const expired = payment.sessionEndsAt !== null && now >= payment.sessionEndsAt.getTime()
  if (expired || chargedBefore) {
    await stx.tx
      .update(payments)
      .set({
        state: 'cancelling',
        reason: chargedBefore ? CHARGED_BEFORE_REASON : 'expired',
        formValues: null,
        ...stx.provenance,
        updatedAt: sql`now()`,
      })
      .where(eq(payments.id, payment.id))
    return at(payment, 'cancelling', true, reservation)
  }
  return at(payment, 'awaiting_guest', false, reservation)
}

/** `prepayment.cancel`: the reservation's answer lets the prepayment go; the worker releases it. */
export const PrepaymentCancelSchema = z.strictObject({
  type: z.literal('prepayment.cancel'),
  paymentId,
  reason: CodeSchema,
})

export async function prepaymentCancel(
  stx: ServiceTx,
  command: z.output<typeof PrepaymentCancelSchema>,
): Promise<ServiceResult> {
  const locked = await lockBoth(stx, command.paymentId)
  if ('refusal' in locked) return locked.refusal
  const { payment, reservation, captureDue, chargedBefore } = locked
  if (!(['priced', 'awaiting_guest', 'held'] as readonly string[]).includes(payment.state)) {
    return at(payment, payment.state, false, reservation)
  }
  // Never let go on a guess: the reservation decides, read here under its lock.
  const next = prepaymentNextStep(reservation, captureDue, chargedBefore)
  if (next !== 'release' && payment.state === 'held') return refused(null, 'prepayment_kept')
  await stx.tx
    .update(payments)
    .set({
      state: 'cancelling',
      reason: command.reason,
      formValues: null,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(payments.id, payment.id))
  return at(payment, 'cancelling', true, reservation)
}

/** `prepayment.hold_unknown`: the hold's call may have landed; it is found and released. */
export const PrepaymentHoldUnknownSchema = z.strictObject({
  type: z.literal('prepayment.hold_unknown'),
  paymentId,
})

export async function prepaymentHoldUnknown(
  stx: ServiceTx,
  command: z.output<typeof PrepaymentHoldUnknownSchema>,
): Promise<ServiceResult> {
  const locked = await lockBoth(stx, command.paymentId)
  if ('refusal' in locked) return locked.refusal
  const { payment, reservation } = locked
  if (payment.state !== 'priced') return at(payment, payment.state, false, reservation)
  await stx.tx
    .update(payments)
    .set({ state: 'cancelling', reason: 'hold_refused', ...stx.provenance, updatedAt: sql`now()` })
    .where(eq(payments.id, payment.id))
  return at(payment, 'cancelling', true, reservation)
}

/** `prepayment.settle`: nothing is held at the provider (any more): the prepayment is let go. */
export const PrepaymentSettleSchema = z.strictObject({
  type: z.literal('prepayment.settle'),
  paymentId,
  from: z.enum(['priced', 'cancelling']),
  reason: CodeSchema,
})

export async function prepaymentSettle(
  stx: ServiceTx,
  command: z.output<typeof PrepaymentSettleSchema>,
): Promise<ServiceResult> {
  const locked = await lockBoth(stx, command.paymentId, LET_GO_ALERTS)
  if ('refusal' in locked) return locked.refusal
  const { payment, reservation, alerts: raised } = locked
  if (payment.state !== command.from) return at(payment, payment.state, false, reservation)
  const state = await letGo(stx, payment, reservation, payment.reason ?? command.reason, raised)
  return at(payment, state, true, reservation)
}

/**
 * `prepayment.account_gone` (D213): the venue removed Restro from the account this prepayment was
 * asked at, so nothing can be asked there any more. It ends `not_charged`, or at once
 * `outcome_unknown` where a capture has no definite answer: nobody can say whether it was taken, and
 * Restro can ask nothing more there (D214). An answer already on its way changes nothing after this
 * ending (`recordCaptured`). The booking never reads let go, Restro's team is told once, and what a
 * person found is recorded with "Record money…". Until the removal is recorded an unanswered capture
 * stays open (`capture_unanswered`), up to the 7-day rule (`closePrepaymentUnresolved`). Where it is
 * not ended the command is accepted, changes nothing on the payment, answers why (`notEnded`) and
 * keeps it on the payment (`logNotEnded`). The guest
 * gets no email: nobody can see that the card was let go. A capture the provider had refused still
 * tells the venue.
 */
export const PrepaymentAccountGoneSchema = z.strictObject({
  type: z.literal('prepayment.account_gone'),
  paymentId,
})

export async function prepaymentAccountGone(
  stx: ServiceTx,
  command: z.output<typeof PrepaymentAccountGoneSchema>,
): Promise<ServiceResult> {
  const locked = await lockBoth(stx, command.paymentId, ACCOUNT_GONE_ALERTS)
  if ('refusal' in locked) return locked.refusal
  const { payment, reservation, alerts: raised } = locked
  if (payment.settledAt !== null) return at(payment, payment.state, false, reservation)
  const notEnded = async (code: NotEndedCode) => {
    await logNotEnded(
      stx,
      { ...payment, reservationId: reservation.id },
      code,
      await removalOf(stx, payment),
    )
    const same = at(payment, payment.state, false, reservation)
    return { ...same, details: { ...same.details, notEnded: code } }
  }
  if (payment.providerAccountRef === null) return notEnded('account_unrecorded')
  const captures = await stx.tx
    .select({ outcome: paymentSteps.outcome, answer: paymentSteps.answer })
    .from(paymentSteps)
    .where(and(eq(paymentSteps.paymentId, payment.id), eq(paymentSteps.step, 'capture')))
  const unanswered = captureUnanswered(captures)
  const account = { providerKind: payment.providerKind, accountRef: payment.providerAccountRef }
  if (!(await accountRemoved(stx, account))) {
    return notEnded(unanswered ? 'capture_unanswered' : 'account_not_removed')
  }
  const ending = unanswered ? 'outcome_unknown' : 'not_charged'
  await settle(stx, payment, ending, { reason: ACCESS_REMOVED_REASON })
  if (unanswered) {
    // Neither "not taken" nor let go: nobody knows, so `prepay_state` stays as it was.
    if (!raised.has(PAYMENT_OUTCOME_UNKNOWN_KIND)) {
      await raiseOutcomeUnknown(stx, {
        id: payment.id,
        tableId: null,
        sittingId: null,
        reservationId: reservation.id,
      })
    }
  } else {
    if (prepaymentNotTaken(payment)) await raiseNotTaken(stx, payment, reservation, raised)
    // A card never held leaves "Prepayment pending", as `letGo` does: link and cash stay offered.
    if (reservation.prepayState === 'held') {
      await markReservation(stx, reservation, payment, 'released')
    }
  }
  stx.touchNight(reservation.serviceDate)
  await logPrepayment(
    stx,
    reservation,
    payment.id,
    ending,
    { amountMinor: payment.amountMinor, currency: payment.currency, fromState: payment.state },
    ACCESS_REMOVED_REASON,
  )
  return at(payment, ending, true, reservation)
}

/**
 * `prepayment.captured`: the capture's outcome, as read back from the provider. Taken: recorded
 * wherever our hold may still have stood (`recordCaptured`), and the guest is told (never a
 * receipt, D175). Refused, and read back as not taken: the sheet says so at once. A hold that still
 * stands (`holdStands`) is let go first (`cancelling`), and the prepayment ends `capture_failed`.
 */
export const PrepaymentCapturedSchema = z.strictObject({
  type: z.literal('prepayment.captured'),
  paymentId,
  outcome: z.enum(['captured', 'refused']),
  capturedMinor: MinorSchema.nullable(),
  code: CodeSchema.nullable(),
  holdStands: z.boolean().optional(),
})

export async function prepaymentCaptured(
  stx: ServiceTx,
  command: z.output<typeof PrepaymentCapturedSchema>,
): Promise<ServiceResult> {
  const locked = await lockBoth(stx, command.paymentId, LET_GO_ALERTS)
  if ('refusal' in locked) return locked.refusal
  const { payment, reservation, alerts: raised } = locked
  if (command.outcome === 'captured') {
    return recordCaptured(stx, payment, reservation, command.capturedMinor)
  }
  if (payment.state !== 'held') return at(payment, payment.state, false, reservation)
  const code = command.code ?? 'capture_refused'
  await logPrepayment(stx, reservation, payment.id, 'not_taken', {}, code)
  const why = `${NOT_TAKEN}${code}`.slice(0, 64)
  if (command.holdStands === true) {
    await stx.tx
      .update(payments)
      .set({
        state: 'cancelling',
        reason: why,
        formValues: null,
        ...stx.provenance,
        updatedAt: sql`now()`,
      })
      .where(eq(payments.id, payment.id))
    return at(payment, 'cancelling', true, reservation)
  }
  const state = await letGo(stx, payment, reservation, why, raised)
  return at(payment, state, true, reservation)
}

/** The amount Confirm takes: the sheet's amount, never above what the card holds. */
export function prepaymentCaptureMinor(
  payment: { readonly amountMinor: number | null },
  reservation: { readonly prepayMinor: number | null },
): number | null {
  if (payment.amountMinor === null) return null
  if (reservation.prepayMinor === null) return payment.amountMinor
  return Math.min(payment.amountMinor, reservation.prepayMinor)
}

/** The prepayment states that are not final (the recovery's and the sheet's question). */
export const PREPAYMENT_OPEN_STATES: readonly string[] = OPEN_STATES

/**
 * `prepayment.stuck` (#661): the recovery tried a prepayment again and it still has not moved past
 * its bound, as `payment.stuck` is for a table's payment (whose route refuses a prepayment): a
 * cancel whose hold is still not let go, or a hold whose capture is overdue (it was to be taken, or
 * its deadline passed, and it is still held). Restro's team is told once, naming the booking; the
 * prepayment itself is not changed (the recovery keeps trying it). With `unreadForm` (#1294) the
 * check could not read its card form, or record what it read, and that alone is judged, as for a
 * table's payment.
 */
export const PrepaymentStuckSchema = z.strictObject({
  type: z.literal('prepayment.stuck'),
  paymentId,
  unreadForm: z.literal(true).optional(),
})

export async function prepaymentStuck(
  stx: ServiceTx,
  command: z.output<typeof PrepaymentStuckSchema>,
): Promise<ServiceResult> {
  const locked = await lockBoth(stx, command.paymentId, [PAYMENT_STUCK_KIND])
  if ('refusal' in locked) return locked.refusal
  const { payment, reservation, captureDue } = locked
  const now = await stx.dbNow()
  const captureOverdue =
    payment.state === 'held' &&
    (captureDue ||
      (payment.captureBefore !== null && now.getTime() >= payment.captureBefore.getTime()))
  const stuck = command.unreadForm
    ? cardFormOverdue(payment, now)
    : payment.state === 'cancelling' || captureOverdue
  // A refund's own alert says nothing about the prepayment.
  if (!stuck || (await toldStuck(stx, payment.id))) {
    return at(payment, payment.state, false, reservation)
  }
  const id = newId('al')
  await stx.tx.insert(alerts).values({
    id,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    serviceDate: stx.serviceDate,
    kind: PAYMENT_STUCK_KIND,
    audience: 'restro',
    subjectId: payment.id,
    permission: null,
    // Codes only, as the table payment's: never an amount or the guest's data.
    details: {
      paymentId: payment.id,
      reservationId: reservation.id,
      tableId: null,
      state: payment.state,
      ...(await lastCallOf(stx, payment.id)),
    },
    ...stx.provenance,
    updatedAt: sql`now()`,
  })
  await stx.log({
    kind: 'alert.raised',
    reservationId: reservation.id,
    paymentId: payment.id,
    reason: PAYMENT_STUCK_KIND,
    details: { alertId: id },
  })
  await logTeamTold(stx, { ...payment, reservationId: reservation.id }, 'not_moving')
  return at(payment, payment.state, true, reservation)
}

// ---------------------------------------------------------------------------------------------
// Close as unresolved (#661, Martin 11-30)

/** How long after its capture deadline an unsettled prepayment may be closed as unresolved. */
export const PREPAYMENT_UNRESOLVED_AFTER_MS = 7 * 24 * 60 * 60_000

/**
 * From when an unsettled prepayment may be closed as unresolved: 7 days after its capture deadline
 * (the provider's own, `captureBefore`). One whose card was never held has none: the end of its
 * card form (`sessionEndsAt`) stands in, else the moment it was asked for.
 */
export function prepaymentUnresolvedFrom(payment: {
  readonly captureBefore: Date | null
  readonly sessionEndsAt: Date | null
  readonly createdAt: Date
}): Date {
  const deadline = payment.captureBefore ?? payment.sessionEndsAt ?? payment.createdAt
  return new Date(deadline.getTime() + PREPAYMENT_UNRESOLVED_AFTER_MS)
}

/** `reservation.prepayment_close_unresolved`'s input. */
export const PrepaymentCloseUnresolvedSchema = z.strictObject({
  type: z.literal('reservation.prepayment_close_unresolved'),
  reservationId: idSchema('rv'),
})

/**
 * "Close as unresolved" (#661): a person with the permission to close it
 * (`booking_money.close`) ends a prepayment that never settled, 7 days past its capture
 * deadline, in Restro only. Nothing is sent to the provider: that person checks the payment in the
 * provider's dashboard (the sheet and its confirmation say so). The prepayment settles
 * `unconfirmed`, reason `closed_unresolved`, so it no longer holds the venue's archive or delete
 * (`openCardPayment`) nor the provider's disconnect (`payment_in_flight`), and the recovery
 * leaves it alone. Nobody knows whether it was taken, so the booking never reads let go: its
 * `prepay_state` stays as it was, the guest gets no email, and the money is asked for again neither
 * by link nor in cash (`prepaymentLife` reads `unknown`, D214).
 * Logged under that person's name. Before the 7 days it refuses `prepayment_not_overdue`; once
 * settled, `prepayment_settled`, or how Restro lost access to it (`lostAccessRefusal`); where the
 * booking points to another payment once both are locked, `prepayment_busy`.
 */
export async function closePrepaymentUnresolved(
  stx: ServiceTx,
  command: z.output<typeof PrepaymentCloseUnresolvedSchema>,
): Promise<ServiceResult> {
  // The payment ranks before the reservation (`lock-order.ts`): its id is read first.
  const [found] = await stx.tx
    .select({ paymentId: reservations.prepayPaymentId })
    .from(reservations)
    .where(and(eq(reservations.id, command.reservationId), eq(reservations.venueId, stx.venueId)))
  if (found === undefined) return refuse('reservation_missing')
  if (found.paymentId === null) return refuse('prepayment_missing')
  const payment = await lockPrepayment(stx, found.paymentId)
  const reservation = await lockReservation(stx, command.reservationId)
  if (payment === null || reservation === null) return refuse('prepayment_missing')
  // The booking moved to another payment (or none) between the read and the locks: as the pending
  // prepayment's moves refuse it (`prepayment-pending.ts`), nothing is closed on a stale read.
  if (reservation.prepayPaymentId !== payment.id) return refuse('prepayment_busy')
  const lost = lostAccessRefusal(payment)
  if (lost !== null) return refuse(lost)
  if (payment.settledAt !== null) return refuse('prepayment_settled')
  const from = prepaymentUnresolvedFrom(payment)
  if ((await stx.dbNow()).getTime() < from.getTime()) {
    return refused(null, 'prepayment_not_overdue', { closableAt: from.toISOString() })
  }
  await settle(stx, payment, 'unconfirmed', { reason: CLOSED_UNRESOLVED })
  // The prepayment is counted by its night (#360, D144).
  stx.touchNight(reservation.serviceDate)
  await logPrepayment(
    stx,
    reservation,
    payment.id,
    'unresolved',
    { amountMinor: payment.amountMinor, currency: payment.currency, fromState: payment.state },
    CLOSED_UNRESOLVED,
  )
  return accepted(null, {
    details: {
      reservationId: reservation.id,
      paymentId: payment.id,
      state: 'unconfirmed',
      changed: true,
    },
  })
}
