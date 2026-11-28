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
//
// Money is integer minor units of the venue's currency (rule 8). The guest is told by email when it
// is taken and when his card is no longer held; neither email is a receipt (D175).

import { paymentAccounts, payments, reservationSettings, reservations } from '@restro/db'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import { idSchema, newId } from '../../ids'
import type { GuestEmailKind } from '../../jobs'
import type { ServiceTx } from '../definition'
import { recordRetainUntil } from '../log'
import { accepted, refused, type ServiceResult } from '../results'
import { guestEmailOwed } from './guest-email'
import { type OnlineSettings, PREPAYMENT_MAX_MINOR, readOnlineSettings } from './online-settings'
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
 * money is never taken for a booking Restro cannot show.
 */
export function prepaymentNextStep(
  reservation: { readonly status: string; readonly deletedAt: Date | null } | null,
): PrepaymentStep {
  if (reservation === null || reservation.deletedAt !== null) return 'release'
  if (reservation.status === 'requested') return 'wait'
  return CONFIRMED_STATUSES.includes(reservation.status) ? 'capture' : 'release'
}

/** The payment states a prepayment is in before it is final. */
const OPEN_STATES = ['priced', 'awaiting_guest', 'held', 'cancelling'] as const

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
async function logPrepayment(
  stx: ServiceTx,
  reservation: Pick<Reservation, 'id' | 'guestId'>,
  paymentId: string,
  toState: string,
  details: Readonly<Record<string, string | number | boolean | null>>,
  reason?: string,
): Promise<void> {
  await stx.log({
    kind: 'reservation.prepayment',
    reservationId: reservation.id,
    paymentId,
    ...(reservation.guestId === null ? {} : { guestId: reservation.guestId }),
    toState,
    ...(reason === undefined ? {} : { reason }),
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

/**
 * Asks the booking just written for its prepayment, where the venue asks for one (D136): a
 * `priced` prepayment for the venue's amount, and the reservation reads "Prepayment pending". Null
 * (nothing asked) when the switch is off, no amount is set, the caller passed no handle (the
 * platform's gate is closed, `prepaymentsAllowed`), or the venue's account cannot take a payment
 * now: the booking goes on without one, as a booking by phone does.
 */
export async function askPrepayment(
  stx: ServiceTx,
  booking: {
    readonly reservationId: string
    readonly serviceDate: string
    readonly guestId: string
    readonly handleHash: string | null
  },
  online: OnlineSettings,
): Promise<string | null> {
  if (booking.handleHash === null || !online.prepayment || online.prepaymentMinor === null) {
    return null
  }
  const account = await prepaymentAccountOf(stx.tx, stx.venueId)
  if (account === null) return null
  const paymentId = newId('py')
  const amountMinor = online.prepaymentMinor
  const currency = stx.venue.currency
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
    handleHash: booking.handleHash,
    actionId: null,
    amountMinor,
    currency,
    providerKind: account.providerKind,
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
  await logPrepayment(
    stx,
    { id: booking.reservationId, guestId: booking.guestId },
    paymentId,
    'asked',
    { amountMinor, currency },
  )
  stx.owePaymentStep(paymentId)
  return paymentId
}

/**
 * The prepayment of a repeated request (the guest tapped again, or lost the first answer): the
 * handle the page holds now is the new one, so the hash is replaced while the card form still
 * stands; null when the booking has none, or it is past the card form.
 */
export async function repeatPrepayment(
  stx: ServiceTx,
  reservationId: string,
  handleHash: string | null,
): Promise<string | null> {
  if (handleHash === null) return null
  const [row] = await stx.tx
    .select({ id: reservations.prepayPaymentId })
    .from(reservations)
    .where(and(eq(reservations.id, reservationId), eq(reservations.venueId, stx.venueId)))
  if (row?.id == null) return null
  const moved = await stx.tx
    .update(payments)
    .set({ handleHash, ...stx.provenance, updatedAt: sql`now()` })
    .where(
      and(
        eq(payments.id, row.id),
        eq(payments.kind, 'prepayment'),
        inArray(payments.state, ['priced', 'awaiting_guest']),
      ),
    )
    .returning({ id: payments.id })
  return moved[0]?.id ?? null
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
 * Changes the amount a booking's prepayment takes at Confirm, while it is held or still asked: a
 * hold is never raised, so the amount is at most what was asked (`above_held`), and at least the
 * provider's smallest (`below_minimum`). Once taken or let go it no longer changes
 * (`prepayment_settled`).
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
  if (reservation.prepayState !== 'asked' && reservation.prepayState !== 'held') {
    return refuse('prepayment_settled')
  }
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
type PrepaymentRow = typeof payments.$inferSelect & { readonly reservationId: string }

/** Locks a prepayment of this venue (`payment` rank), or null when there is none by that id. */
async function lockPrepayment(stx: ServiceTx, paymentId: string): Promise<PrepaymentRow | null> {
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

/** The prepayment and its reservation, locked in that order; a refusal when either is missing. */
async function lockBoth(
  stx: ServiceTx,
  paymentId: string,
): Promise<
  | { readonly payment: PrepaymentRow; readonly reservation: Reservation }
  | { readonly refusal: ServiceResult }
> {
  const payment = await lockPrepayment(stx, paymentId)
  if (payment === null) return { refusal: refused(null, 'payment_missing') }
  const reservation = await lockReservation(stx, payment.reservationId)
  if (reservation === null) return { refusal: refused(null, 'payment_missing') }
  return { payment, reservation }
}

/** An accepted worker answer naming the payment, where it stands, and the next step. */
function at(
  payment: { readonly id: string },
  state: string,
  changed: boolean,
  reservation?: Pick<Reservation, 'status' | 'deletedAt'>,
): ServiceResult {
  return accepted(null, {
    details: {
      paymentId: payment.id,
      state,
      changed,
      ...(reservation === undefined ? {} : { next: prepaymentNextStep(reservation) }),
    },
  })
}

/** Settles a prepayment: final, its form gone, kept as long as any payment record (D127). */
async function settle(
  stx: ServiceTx,
  payment: PrepaymentRow,
  state: 'captured' | 'released' | 'capture_failed',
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
  return true
}

/**
 * Lets the prepayment go: `released`, and the reservation with it where its card was held (the
 * guest is told his card is no longer held). A card never held leaves the booking's "Prepayment
 * pending" as it was: it never cancels itself (D136 2.27).
 */
async function letGo(
  stx: ServiceTx,
  payment: PrepaymentRow,
  reservation: Reservation,
  reason: string,
): Promise<void> {
  await settle(stx, payment, 'released', { reason })
  if (reservation.prepayState !== 'held' || reservation.prepayPaymentId !== payment.id) {
    await logPrepayment(stx, reservation, payment.id, 'not_held', {}, reason)
    return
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
  await owePrepaymentEmail(stx, reservation, 'prepayment_released')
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
 * `prepayment.check`: the provider's reading. At the card form: a hold for exactly the amount →
 * `held` (and the reservation reads held); a payment the provider cancelled → `released`; past the
 * form's time → `cancelling`. Held: a hold the provider no longer holds (it ran out at its capture
 * deadline) → `released`, `expired`. Anything else changes nothing.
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
  const locked = await lockBoth(stx, command.paymentId)
  if ('refusal' in locked) return locked.refusal
  const { payment, reservation } = locked
  const read = command.reading
  if (payment.providerPaymentRef !== read.ref) {
    return refused(null, 'payment_mismatch', { reason: 'another_provider_payment' })
  }
  if (payment.state === 'held') {
    if (read.status === 'released' || read.status === 'failed') {
      await letGo(stx, payment, reservation, 'expired')
      return at(payment, 'released', true, reservation)
    }
    return at(payment, 'held', false, reservation)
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
    return at(payment, 'held', true, reservation)
  }
  if (read.status === 'released') {
    await letGo(stx, payment, reservation, 'expired')
    return at(payment, 'released', true, reservation)
  }
  const now = (await stx.dbNow()).getTime()
  if (payment.sessionEndsAt !== null && now >= payment.sessionEndsAt.getTime()) {
    await stx.tx
      .update(payments)
      .set({
        state: 'cancelling',
        reason: 'expired',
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
  const { payment, reservation } = locked
  if (!(['priced', 'awaiting_guest', 'held'] as readonly string[]).includes(payment.state)) {
    return at(payment, payment.state, false, reservation)
  }
  // Never let go on a guess: the reservation decides, read here under its lock.
  if (prepaymentNextStep(reservation) !== 'release' && payment.state === 'held') {
    return refused(null, 'prepayment_kept')
  }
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
  const locked = await lockBoth(stx, command.paymentId)
  if ('refusal' in locked) return locked.refusal
  const { payment, reservation } = locked
  if (payment.state !== command.from) return at(payment, payment.state, false, reservation)
  await letGo(stx, payment, reservation, payment.reason ?? command.reason)
  return at(payment, 'released', true, reservation)
}

/**
 * `prepayment.captured`: the capture's outcome. Taken: the reservation reads taken and the guest
 * is told (never a receipt, D175). Refused: `capture_failed`, and the sheet says it was not taken.
 */
export const PrepaymentCapturedSchema = z.strictObject({
  type: z.literal('prepayment.captured'),
  paymentId,
  outcome: z.enum(['captured', 'refused']),
  capturedMinor: MinorSchema.nullable(),
  code: CodeSchema.nullable(),
})

export async function prepaymentCaptured(
  stx: ServiceTx,
  command: z.output<typeof PrepaymentCapturedSchema>,
): Promise<ServiceResult> {
  const locked = await lockBoth(stx, command.paymentId)
  if ('refusal' in locked) return locked.refusal
  const { payment, reservation } = locked
  if (payment.state !== 'held') return at(payment, payment.state, false, reservation)
  if (command.outcome === 'captured') {
    const captured = command.capturedMinor
    if (captured === null || payment.amountMinor === null || captured > payment.amountMinor) {
      return refused(null, 'payment_mismatch', { reason: 'captured_amount' })
    }
    await settle(stx, payment, 'captured', { capturedMinor: captured })
    await markReservation(stx, reservation, payment, 'taken')
    await stx.tx
      .update(reservations)
      .set({ prepayMinor: captured, ...stx.provenance, updatedAt: sql`now()` })
      .where(eq(reservations.id, reservation.id))
    await logPrepayment(stx, reservation, payment.id, 'taken', {
      amountMinor: captured,
      currency: payment.currency,
    })
    await owePrepaymentEmail(stx, reservation, 'prepayment_taken')
    return at(payment, 'captured', true, reservation)
  }
  await settle(stx, payment, 'capture_failed', { reason: command.code ?? 'capture_refused' })
  await logPrepayment(
    stx,
    reservation,
    payment.id,
    'not_taken',
    {},
    command.code ?? 'capture_refused',
  )
  return at(payment, 'capture_failed', true, reservation)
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
