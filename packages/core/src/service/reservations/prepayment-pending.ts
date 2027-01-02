// A booking's prepayment while it waits for the guest's money (#583; spec #322, Implementation
// Decisions 4; D136): the payment link, cash at the venue, the guest's pay step on his own link,
// and the 48-hour warning before a hold runs out. Every move is a service write here (rule 1); where
// a booking stands is `prepayment-life.ts`'s one reading.
//
// - `reservation.send_payment_link` (staff, `booking_money.link`): the booking reads
//   "Prepayment pending" (a phone booking only from now on), the address staff typed is kept on his
//   record where it had none (never over one), and the guest is emailed his own link
//   (`prepayment_link`), queued in the same transaction. Sent again, it is another email: each
//   send is its own Log entry.
// - Staff's moves are refused `prepayment_checking` once a hold's deadline has passed and the payment
//   has not ended (D214): the money may have been taken, or may still be. They, and the guest's pay
//   step, are refused `prepayment_charged_late` where a payment that had ended was charged after all
//   (#1290): the guest has paid.
// - Every move waits (`prepayment_busy`) while the booking's prepayment is with the provider and not
//   at its card form (a release under way), and when another command gave the booking a new
//   prepayment while this one waited for its lock.
// - `reservation.guest_pay` (guest, by the link's token hash): the pay step of the guest's own link,
//   behind Turnstile in its caller. A booking still pending gets a prepayment the worker makes a
//   hold for, exactly as the booking page's (`askPrepayment`); a card form still open is handed to
//   this page instead (its handle replaced).
// - `reservation.paid_in_cash` (staff, `booking_money.cash`): the money record says cash, for
//   the amount asked (integer minor units, rule 8), the Log names who; an online prepayment still at
//   its card form is let go (the worker releases it), and the booking no longer reads pending. Once
//   the booking is closed, "Record money…" ends a pending prepayment instead (#669, `money.ts`).
// - `prepayment.warn` (worker): the to-do 48 hours before a hold's own deadline, once per hold.
//
// No table, no bill and no POS is touched by any of them (rule 7): the prepayment is the booking's.

import { guests, logEntries, payments, reservations } from '@restro/db'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'

import { idSchema, newId } from '../../ids'
import { guestLinkExpired, guestLinkHashesEqual } from '../booking-link'
import type { ServiceTx } from '../definition'
import { lateChargeOf } from '../late-charge'
import { accepted, refused, type ServiceResult } from '../results'
import { guestEmailOwed } from './guest-email'
import { readOnlineSettings } from './online-settings'
import {
  lockPrepayment,
  logPrepayment,
  type PrepaymentRow,
  prepaymentAccountOf,
} from './prepayment'
import {
  type PrepaymentLife,
  paidInCashOffered,
  paymentLinkOffered,
  prepaymentLife,
  prepaymentWarnDue,
} from './prepayment-life'
import { prepaymentReceiptWanted, RECEIPT_EMAIL_DETAIL } from './prepayment-receipt'
import { lockGuest, lockReservation, type Reservation, readSettings, refuse } from './rows'

/** A token hash (sha256, hex): what a guest's link is known by, never the token. */
const TokenHashSchema = z.string().regex(/^[0-9a-f]{64}$/)
const reservationId = idSchema('rv')

/** The payment states a prepayment's card form is still open in: handed on, never made twice. */
const AT_FORM: readonly string[] = ['priced', 'awaiting_guest']

/**
 * The reservation's prepayment and the reservation, locked in the lock order (payment first).
 * `busy` when another command gave the booking another prepayment between the unlocked read of its
 * id and the reservation's lock (a guest's pay step on a second tab, or against "Paid in cash"):
 * deciding on the payment locked would leave the new one an orphan, or record cash beside a card
 * about to be charged. The caller refuses `prepayment_busy`; the next tap reads the new one.
 */
async function lockPending(
  stx: ServiceTx,
  id: string,
): Promise<
  { readonly reservation: Reservation; readonly payment: PrepaymentRow | null } | 'busy' | null
> {
  const [found] = await stx.tx
    .select({ paymentId: reservations.prepayPaymentId })
    .from(reservations)
    .where(and(eq(reservations.id, id), eq(reservations.venueId, stx.venueId)))
  if (found === undefined) return null
  const payment = found.paymentId === null ? null : await lockPrepayment(stx, found.paymentId)
  const reservation = await lockReservation(stx, id)
  if (reservation === null) return null
  if (reservation.prepayPaymentId !== found.paymentId) return 'busy'
  return { reservation, payment }
}

/**
 * True while the booking's prepayment is in the provider's hands and not at its card form: a hold,
 * or a release under way. Staff moves wait for it to settle, so cash is never recorded beside a card
 * the worker may still charge.
 */
function paymentBusy(payment: PrepaymentRow | null): boolean {
  return payment !== null && payment.settledAt === null && !AT_FORM.includes(payment.state)
}

/** Where the locked booking's prepayment stands now (the database's clock). */
async function lifeOf(
  stx: ServiceTx,
  reservation: Reservation,
  payment: PrepaymentRow | null,
): Promise<PrepaymentLife> {
  return prepaymentLife(
    {
      prepayState: reservation.prepayState,
      prepayMethod: reservation.prepayMethod,
      payment,
      lateCharge: await lateChargeOf(stx, reservation.id, payment?.id ?? null),
    },
    await stx.dbNow(),
  )
}

/** The refusal for a booking whose prepayment cannot take this move, by why. */
function refusalOf(life: PrepaymentLife, status: string): ServiceResult {
  if (life === 'held') return refuse('prepayment_held')
  if (life === 'checking') return refuse('prepayment_checking')
  if (life === 'taken') return refuse('prepayment_settled')
  if (life === 'unknown') return refuse('prepayment_unknown')
  if (life === 'charged_late') return refuse('prepayment_charged_late')
  if (status !== 'requested' && status !== 'reserved') return refuse('reservation_closed')
  return refuse('prepayment_not_asked')
}

/** One Log entry of the pending prepayment, on the reservation and its payment where it has one. */
async function logPending(
  stx: ServiceTx,
  reservation: Pick<Reservation, 'id' | 'guestId'>,
  paymentId: string | null,
  toState: 'link_sent' | 'cash',
  details: Readonly<Record<string, string | number | boolean | null>>,
): Promise<void> {
  if (paymentId !== null) {
    await logPrepayment(stx, reservation, paymentId, toState, details)
    return
  }
  await stx.log({
    kind: 'reservation.prepayment',
    reservationId: reservation.id,
    ...(reservation.guestId === null ? {} : { guestId: reservation.guestId }),
    toState,
    details: { ...details },
  })
}

// ---------------------------------------------------------------------------------------------
// Send payment link

/** `reservation.send_payment_link`'s input. */
export const SendPaymentLinkSchema = z.strictObject({
  type: z.literal('reservation.send_payment_link'),
  reservationId,
  /**
   * The hash of the booking's link token, worked out by the caller with the guest-link key (the
   * token itself never enters a command). Kept on the booking, so a phone booking gets its link.
   */
  tokenHash: TokenHashSchema,
  /**
   * The guest's address, where staff typed one: needed, and kept on his record, only where it has
   * none. An address already on the record is the one the link goes to; a typed one is ignored.
   */
  email: z.email().max(200).nullable().optional(),
})
export type SendPaymentLinkCommand = z.output<typeof SendPaymentLinkSchema>

/**
 * Sends the guest the link to pay the booking's prepayment: a booking still ahead (asked for or
 * confirmed) whose card is not held and whose money is not on the record. Needs a guest record
 * (`guest_missing`: the address lives there) with an address, or one typed now (`email_missing`),
 * the venue's prepayment switched on with its amount (`prepayment_off`) and its account able to
 * take it (`paying_not_set_up`). The amount is the one already asked, else the venue's.
 */
export async function sendPaymentLink(
  stx: ServiceTx,
  command: SendPaymentLinkCommand,
): Promise<ServiceResult> {
  const locked = await lockPending(stx, command.reservationId)
  if (locked === null) return refuse('reservation_missing')
  if (locked === 'busy') return refuse('prepayment_busy')
  const { reservation, payment } = locked
  if (reservation.kind !== 'booking' || reservation.deletedAt !== null) {
    return refuse('reservation_missing')
  }
  const life = await lifeOf(stx, reservation, payment)
  if (!paymentLinkOffered(life, reservation.status)) return refusalOf(life, reservation.status)
  // A release under way: the booking is asked again once it has settled.
  if (paymentBusy(payment)) return refuse('prepayment_busy')
  if (reservation.guestId === null) return refuse('guest_missing')
  const online = readOnlineSettings((await readSettings(stx))?.online)
  if (!online.prepayment || online.prepaymentMinor === null) return refuse('prepayment_off')
  if ((await prepaymentAccountOf(stx.tx, stx.venueId)) === null) {
    return refuse('paying_not_set_up')
  }
  const guest = await lockGuest(stx, reservation.guestId)
  if (guest === null) return refuse('guest_missing')
  // The address on the guest's record wins: a typed one only fills a record that has none, so a
  // payment link never rewrites how the guest is reached.
  const onRecord = guest.email?.trim() ?? ''
  const typed = onRecord === '' ? (command.email?.trim() ?? '') : ''
  if (onRecord === '' && typed === '') return refuse('email_missing')
  if (typed !== '') {
    await stx.tx
      .update(guests)
      .set({ email: typed, ...stx.provenance, updatedAt: sql`now()` })
      .where(eq(guests.id, guest.id))
    // The record changed; the entry says so and never what it holds (D140).
    await stx.log({
      kind: 'guest.changed',
      guestId: guest.id,
      toState: guest.archivedAt === null ? 'listed' : 'archived',
      reason: 'changed',
      details: { regular: guest.isRegular },
    })
  }
  const amountMinor = reservation.prepayMinor ?? online.prepaymentMinor
  const currency = reservation.prepayCurrency ?? stx.venue.currency
  await stx.tx
    .update(reservations)
    .set({
      prepayState: 'asked',
      prepayMinor: amountMinor,
      prepayCurrency: currency,
      guestTokenHash: command.tokenHash,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(reservations.id, reservation.id))
  // The prepayment is counted by its night (#360, D144).
  stx.touchNight(reservation.serviceDate)
  await logPending(stx, reservation, payment?.id ?? null, 'link_sent', {
    amountMinor,
    currency,
    again: life !== 'none',
  })
  // The link's email rides in the answer, as a staff command's guest email does: the write path
  // queues it in the command's own transaction (#592).
  const owed = await guestEmailOwed(stx, reservation, 'prepayment_link')
  return accepted(null, {
    details: {
      reservationId: reservation.id,
      amountMinor,
      currency,
      emailed: typeof owed.guestEmailEntry === 'number',
      ...owed,
    },
  })
}

// ---------------------------------------------------------------------------------------------
// The guest's pay step

/** `reservation.guest_pay`'s input. */
export const GuestPaySchema = z.strictObject({
  type: z.literal('reservation.guest_pay'),
  /** The page's own id for this tap. */
  actionId: z.uuid(),
  tokenHash: TokenHashSchema,
  /** The hash of this page's new payment handle: its card form's key (D127 2.2). */
  handleHash: TokenHashSchema,
  /**
   * The guest ticked "Email me the receipt" on the pay step (#668): kept only where the venue can
   * send a prepayment's receipt (`prepaymentReceiptWanted`), as a boolean in the `asked` entry.
   */
  receiptByEmail: z.boolean().optional(),
})
export type GuestPayCommand = z.output<typeof GuestPaySchema>

/**
 * The pay step of the guest's own link: the booking whose link hashes to `tokenHash` (found as
 * the link's Cancel finds it, `link_unknown` alike for every miss) gets a prepayment for the amount
 * asked, which the worker makes a hold for; a card form already open is this page's now. Only a
 * booking that reads "Prepayment pending" (`prepayment_not_asked` otherwise; a held card or money
 * on the record is `prepayment_settled`, one nobody knows the outcome of `prepayment_unknown`,
 * D213, one charged after it had ended `prepayment_charged_late`, #1290), with the venue's account
 * able to take it (`paying_not_set_up`). Answers the prepayment's id.
 */
export async function payReservationByGuest(
  stx: ServiceTx,
  command: GuestPayCommand,
): Promise<ServiceResult> {
  const [found] = await stx.tx
    .select({
      id: reservations.id,
      serviceDate: reservations.serviceDate,
      guestTokenHash: reservations.guestTokenHash,
    })
    .from(reservations)
    .where(
      and(
        eq(reservations.venueId, stx.venueId),
        eq(reservations.guestTokenHash, command.tokenHash),
        eq(reservations.kind, 'booking'),
        isNull(reservations.deletedAt),
      ),
    )
    .limit(1)
  if (
    found === undefined ||
    !guestLinkHashesEqual(found.guestTokenHash, command.tokenHash) ||
    guestLinkExpired(found.serviceDate, stx.serviceDate)
  ) {
    return refused(command.actionId, 'link_unknown')
  }
  const locked = await lockPending(stx, found.id)
  if (locked === null) return refused(command.actionId, 'link_unknown')
  if (locked === 'busy') return refused(command.actionId, 'prepayment_busy')
  const { reservation, payment } = locked
  const life = await lifeOf(stx, reservation, payment)
  if (life === 'held' || life === 'taken') return refused(command.actionId, 'prepayment_settled')
  if (life === 'unknown') return refused(command.actionId, 'prepayment_unknown')
  if (life === 'charged_late') return refused(command.actionId, 'prepayment_charged_late')
  if (life !== 'pending' || !paymentLinkOffered(life, reservation.status)) {
    return refused(command.actionId, 'prepayment_not_asked')
  }
  if (reservation.prepayMinor === null || reservation.prepayCurrency === null) {
    return refused(command.actionId, 'prepayment_not_asked')
  }
  // The card form still open: this page's from now on, never a second hold beside it.
  if (payment !== null && AT_FORM.includes(payment.state)) {
    await stx.tx
      .update(payments)
      .set({ handleHash: command.handleHash, ...stx.provenance, updatedAt: sql`now()` })
      .where(eq(payments.id, payment.id))
    stx.owePaymentStep(payment.id)
    return accepted(command.actionId, {
      details: { reservationId: reservation.id, prepaymentId: payment.id, replaced: true },
    })
  }
  // A release still under way: the next tap finds it settled.
  if (payment !== null && payment.settledAt === null) {
    return refused(command.actionId, 'prepayment_busy')
  }
  const account = await prepaymentAccountOf(stx.tx, stx.venueId)
  if (account === null) return refused(command.actionId, 'paying_not_set_up')
  // An action id names one payment of the business: a second tap of the same page keeps its own.
  const [used] = await stx.tx
    .select({ id: payments.id })
    .from(payments)
    .where(eq(payments.actionId, command.actionId))
  const paymentId = newId('py')
  const amountMinor = reservation.prepayMinor
  await stx.tx.insert(payments).values({
    id: paymentId,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    tableId: null,
    sittingId: null,
    reservationId: reservation.id,
    // The night the booking is for, as the booking page's prepayment (`askPrepayment`).
    serviceDate: reservation.serviceDate,
    kind: 'prepayment',
    state: 'priced',
    handleHash: command.handleHash,
    actionId: used === undefined ? command.actionId : null,
    amountMinor,
    currency: reservation.prepayCurrency,
    providerKind: account.providerKind,
    ...stx.provenance,
  })
  // counts-unaffected: only the prepayment's own columns move, which no night counts (D144).
  await stx.tx
    .update(reservations)
    .set({ prepayPaymentId: paymentId, ...stx.provenance, updatedAt: sql`now()` })
    .where(eq(reservations.id, reservation.id))
  // The guest's wish for the receipt by email, as the booking page's (#585, #668): a yes/no in
  // this entry only; the address is read from his record when the receipt is issued.
  await logPrepayment(stx, reservation, paymentId, 'asked', {
    amountMinor,
    currency: reservation.prepayCurrency,
    [RECEIPT_EMAIL_DETAIL]: await prepaymentReceiptWanted(stx, command.receiptByEmail === true),
  })
  stx.owePaymentStep(paymentId)
  return accepted(command.actionId, {
    details: { reservationId: reservation.id, prepaymentId: paymentId, replaced: false },
  })
}

// ---------------------------------------------------------------------------------------------
// Paid in cash

/** `reservation.paid_in_cash`'s input: the amount the confirmation named. */
export const PaidInCashSchema = z.strictObject({
  type: z.literal('reservation.paid_in_cash'),
  reservationId,
  /** What the guest paid, minor units of the venue's currency (rule 8): the amount asked. */
  amountMinor: z.int().min(1).max(Number.MAX_SAFE_INTEGER),
})
export type PaidInCashCommand = z.output<typeof PaidInCashSchema>

/**
 * Records that the guest paid the prepayment in cash: the money record's method and amount
 * (D136, #584), the Log entry naming who (the command's actor). Only where money was asked for and
 * is not in (`paidInCashOffered`); the amount must be the one the sheet showed
 * (`prepayment_amount_changed` names today's). A card form still open is let go: the worker
 * releases it, so the guest is never charged twice. Nothing touches a table's bill.
 */
export async function paidInCash(
  stx: ServiceTx,
  command: PaidInCashCommand,
): Promise<ServiceResult> {
  const locked = await lockPending(stx, command.reservationId)
  if (locked === null) return refuse('reservation_missing')
  if (locked === 'busy') return refuse('prepayment_busy')
  const { reservation, payment } = locked
  if (reservation.kind !== 'booking' || reservation.deletedAt !== null) {
    return refuse('reservation_missing')
  }
  const life = await lifeOf(stx, reservation, payment)
  if (!paidInCashOffered(life, reservation.status)) {
    return life === 'held' ||
      life === 'checking' ||
      life === 'taken' ||
      life === 'unknown' ||
      life === 'charged_late'
      ? refusalOf(life, reservation.status)
      : ['requested', 'reserved', 'waiting', 'seated'].includes(reservation.status)
        ? refuse('prepayment_not_asked')
        : refuse('reservation_closed')
  }
  if (reservation.prepayMinor === null || reservation.prepayCurrency === null) {
    return refuse('prepayment_not_asked')
  }
  if (reservation.prepayMinor !== command.amountMinor) {
    return refused(null, 'prepayment_amount_changed', { amountMinor: reservation.prepayMinor })
  }
  // A release under way: cash now would stand beside a card the worker may still charge.
  if (paymentBusy(payment)) return refuse('prepayment_busy')
  if (payment !== null && AT_FORM.includes(payment.state)) {
    await stx.tx
      .update(payments)
      .set({
        state: 'cancelling',
        reason: 'paid_cash',
        formValues: null,
        ...stx.provenance,
        updatedAt: sql`now()`,
      })
      .where(and(eq(payments.id, payment.id), inArray(payments.state, [...AT_FORM])))
    stx.owePaymentStep(payment.id)
  }
  await stx.tx
    .update(reservations)
    .set({
      prepayMethod: 'cash',
      // The online prepayment is no longer asked for: nothing waits for the guest's card.
      prepayState: 'none',
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(reservations.id, reservation.id))
  // The money on the record is counted by its night (#360, D144).
  stx.touchNight(reservation.serviceDate)
  await logPending(stx, reservation, payment?.id ?? null, 'cash', {
    amountMinor: command.amountMinor,
    currency: reservation.prepayCurrency,
  })
  return accepted(null, {
    details: {
      reservationId: reservation.id,
      amountMinor: command.amountMinor,
      currency: reservation.prepayCurrency,
    },
  })
}

// ---------------------------------------------------------------------------------------------
// The 48-hour warning

/** `prepayment.warn`: the worker's warning for one held prepayment. */
export const PrepaymentWarnSchema = z.strictObject({
  type: z.literal('prepayment.warn'),
  paymentId: idSchema('py'),
})

/**
 * Raises the 48-hour warning for a held prepayment whose request still waits for its answer, once
 * per hold: the warning is a Log entry (`reservation.prepayment` → `warned`, on the payment), and a
 * second run finds it and writes nothing. Tonight's "Needs you" reads it while the card is still
 * held and nobody has answered (`readTonight`). Not due yet, or no longer due, changes nothing.
 */
export async function warnPrepayment(
  stx: ServiceTx,
  command: z.output<typeof PrepaymentWarnSchema>,
): Promise<ServiceResult> {
  const payment = await lockPrepayment(stx, command.paymentId)
  if (payment === null) return refused(null, 'payment_missing')
  const reservation = await lockReservation(stx, payment.reservationId)
  if (reservation === null) return refused(null, 'payment_missing')
  const [warned] = await stx.tx
    .select({ seq: logEntries.seq })
    .from(logEntries)
    .where(
      and(
        eq(logEntries.reservationId, reservation.id),
        eq(logEntries.paymentId, payment.id),
        eq(logEntries.kind, 'reservation.prepayment'),
        eq(logEntries.toState, 'warned'),
      ),
    )
    .limit(1)
  const due =
    reservation.prepayPaymentId === payment.id &&
    reservation.deletedAt === null &&
    prepaymentWarnDue(
      {
        prepayState: reservation.prepayState,
        prepayMethod: reservation.prepayMethod,
        payment,
        lateCharge: await lateChargeOf(stx, reservation.id, payment.id),
        status: reservation.status,
        warned: warned !== undefined,
      },
      await stx.dbNow(),
    )
  const details = { paymentId: payment.id, reservationId: reservation.id }
  if (!due || payment.captureBefore === null) {
    return accepted(null, { details: { ...details, changed: false } })
  }
  await logPrepayment(stx, reservation, payment.id, 'warned', {
    captureBefore: payment.captureBefore.toISOString(),
    amountMinor: payment.amountMinor,
    currency: payment.currency,
  })
  return accepted(null, { details: { ...details, changed: true } })
}
