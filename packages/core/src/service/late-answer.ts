/**
 * The provider's answer that comes after a payment has ended (#1290, D213). The payment stays as it
 * ended; the Log says what the provider answered, once however often it is read again: once per
 * payment and answer, and for each card of a group payment found charged. Money taken is the last
 * word: nothing says "not charged" after it.
 */
import {
  alerts,
  logEntries,
  PAYMENT_HOLD_FINAL_STATES,
  paymentHolds,
  payments,
  type ReadTx,
  reservations,
} from '@restro/db'
import {
  and,
  type Column,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  or,
  type SQL,
  sql,
} from 'drizzle-orm'
import { closeAlertRows, openAlertsOf } from './alert-rows'
import { PAYMENT_CHECK_FAILED_KIND } from './alert-rules'
import { billClosedUntaken, captureAnswers, isFinalPaymentState } from './capture-state'
import type { LateCase } from './check-failed'
import type { ServiceTx } from './definition'
import {
  bookingLateCharges,
  LATE_ANSWER_KIND,
  LATE_CHARGE_RETURNED_KIND,
  LATE_HOLD_DETAIL,
  LATE_PAID_ALREADY_DETAIL,
  standingCharges,
} from './late-charge'
import { type AlertMore, insertPaymentAlert } from './payment-alert'
import { lockReservation, type Reservation } from './reservations/rows'

/** A payment by its ids, or `payments` itself in a query that reads it. */
interface PaymentRef {
  readonly venueId: string | Column
  readonly id: string | Column
}

/** The Log entries that say a card of the payment was charged after it had ended. */
export function lateChargesOf(payment: PaymentRef): SQL | undefined {
  return and(
    eq(logEntries.venueId, payment.venueId),
    eq(logEntries.paymentId, payment.id),
    eq(logEntries.kind, LATE_ANSWER_KIND),
    eq(logEntries.toState, 'charged'),
  )
}

/**
 * Of these payments, those that ended not charged and whose provider said later that a card was
 * charged (#1529): what the `payment_check_failed` alert then says, who may clear it and when it is
 * raised once more all ask here. A booking's prepayment counts however it ended, and has words of
 * its own (`bookingCases`).
 */
export async function chargedAfterNotCharged(
  tx: Pick<ReadTx, 'select'>,
  venueId: string,
  ids: readonly string[],
): Promise<ReadonlyMap<string, LateCharge>> {
  if (ids.length === 0) return new Map()
  const rows = await tx
    .select({
      id: payments.id,
      kind: payments.kind,
      reservationId: payments.reservationId,
      providerKind: payments.providerKind,
      sharedMinor: payments.sharedMinor,
    })
    .from(payments)
    .where(
      and(
        eq(payments.venueId, venueId),
        inArray(payments.id, [...ids]),
        or(eq(payments.state, 'not_charged'), eq(payments.kind, 'prepayment')),
        exists(tx.select({ seq: logEntries.seq }).from(logEntries).where(lateChargesOf(payments))),
      ),
    )
  const caseOf = await bookingCases(
    tx,
    venueId,
    rows.flatMap((row) =>
      row.kind === 'prepayment' && row.reservationId !== null ? [row.reservationId] : [],
    ),
  )
  return new Map(
    rows.map(({ id, kind, reservationId, providerKind, sharedMinor }) => {
      const table = sharedMinor === null ? 'late' : 'late_shared'
      return [id, { providerKind, late: kind === 'prepayment' ? caseOf(reservationId) : table }]
    }),
  )
}

/**
 * The words for a booking's prepayment charged late: whether the booking is gone, and whether its
 * prepayment is paid twice. Nothing is read where no such payment is asked about.
 */
async function bookingCases(
  tx: Pick<ReadTx, 'select'>,
  venueId: string,
  ids: readonly string[],
): Promise<(reservationId: string | null) => LateCase> {
  if (ids.length === 0) return () => 'booking'
  const late = await bookingLateCharges(tx, venueId, ids)
  const deleted = new Set(
    (
      await tx
        .select({ id: reservations.id })
        .from(reservations)
        .where(
          and(
            eq(reservations.venueId, venueId),
            inArray(reservations.id, [...ids]),
            isNotNull(reservations.deletedAt),
          ),
        )
    ).map(({ id }) => id),
  )
  return (id) => {
    if (id === null || deleted.has(id)) return 'booking_deleted'
    return late.get(id)?.twice === true ? 'booking_twice' : 'booking'
  }
}

/** A charge the provider told of after the payment had ended: whose it is, and how staff read it. */
export interface LateCharge {
  readonly providerKind: string
  readonly late: LateCase
}

export interface LateAnswer {
  readonly answer: string | null
  /** The card of a group payment it is about, where it was charged. */
  readonly holdId: string | null
}

/** The rows by the payment they are of. */
export function byPayment<Row extends { readonly paymentId: string | null }>(
  rows: readonly Row[],
): ReadonlyMap<string | null, readonly Row[]> {
  const grouped = new Map<string | null, Row[]>()
  for (const row of rows) {
    const its = grouped.get(row.paymentId)
    if (its === undefined) grouped.set(row.paymentId, [row])
    else its.push(row)
  }
  return grouped
}

/** What the provider answered of these payments after they had ended (`logLateAnswer`). */
export async function lateAnswersOf(
  tx: Pick<ReadTx, 'select'>,
  venueId: string,
  ids: readonly string[],
): Promise<ReadonlyMap<string | null, readonly LateAnswer[]>> {
  if (ids.length === 0) return new Map()
  const rows = await tx
    .select({
      paymentId: logEntries.paymentId,
      answer: logEntries.toState,
      holdId: sql<string | null>`${logEntries.details} ->> ${LATE_HOLD_DETAIL}`,
    })
    .from(logEntries)
    .where(
      and(
        eq(logEntries.venueId, venueId),
        inArray(logEntries.paymentId, [...ids]),
        eq(logEntries.kind, LATE_ANSWER_KIND),
      ),
    )
  return byPayment(rows)
}

/** One step's outcome as `payment.step` records it, once its row is written. */
interface StepOutcome {
  readonly step: string
  /** The card of a group payment the step is for; null otherwise. */
  readonly holdId: string | null
  readonly outcome: string
  readonly answer: string | null
}

/** What a recorded step says about the guest's money, or null where it says nothing for certain. */
function moneyOf(step: StepOutcome): 'charged' | 'not_charged' | null {
  if (step.step !== 'capture' && step.step !== 'release') return null
  if (step.answer === 'already_captured') return 'charged'
  if (step.step === 'capture' && step.answer === 'landed') return 'charged'
  if (step.outcome === 'done') return step.step === 'capture' ? 'charged' : 'not_charged'
  if (step.step === 'capture') {
    const noMoney = step.outcome === 'refused' || step.answer === 'gone'
    return noMoney ? 'not_charged' : null
  }
  return step.outcome === 'unknown' && step.answer === 'landed' ? 'not_charged' : null
}

/** After a step is recorded: whether it answered a payment that had already ended. */
export async function logLateStep(stx: ServiceTx, id: string, step: StepOutcome): Promise<void> {
  const money = moneyOf(step)
  if (money !== null) await logLateAnswer(stx, id, step.holdId, money)
}

/**
 * Keeps the provider's answer in the Log where the payment had ended with that money not recorded:
 * a group payment's by card (`holdId`), as another card of it may have been charged before. "Not
 * charged" is of the whole payment: news only where it was not known, and only once every card of it
 * is answered and none was charged. One card's payment whose bill was closed first
 * (`billClosedUntaken`) still waits for its money: that charge is no late answer, and
 * `payment.captured` records it. A charge staff were told would not come is told them too
 * (`tellLateCharge`). A booking's row is locked after its payment, as the capture of another
 * prepayment locks it before it starts (`lateChargeStops`): so either that capture finds this
 * charge in the Log, or it had begun before.
 *
 * `givenBackMinor`: the provider has refunded the whole charge (`refundsCoverCharge`), this much, so
 * nobody is told, and an alert that says so is closed (`endLateCharge`); null where a reading of the
 * refunds says that it has not, and nothing where the answer says nothing of refunds.
 */
export async function logLateAnswer(
  stx: ServiceTx,
  id: string,
  holdId: string | null,
  answer: 'charged' | 'not_charged',
  givenBackMinor?: number | null,
): Promise<void> {
  const givenBack = typeof givenBackMinor === 'number'
  // An alert is locked before its payment, as Done does it (`alertDone`).
  if (givenBack) await lockStoppedAlerts(stx, id)
  // Locked, so two readings at once write one entry.
  const [payment] = await stx.tx
    .select()
    .from(payments)
    .where(and(eq(payments.id, id), eq(payments.venueId, stx.venueId)))
    .for('update')
  if (payment === undefined || !isFinalPaymentState(payment.state)) return
  if (answer === 'charged') {
    const recorded =
      holdId === null
        ? payment.capturedMinor !== null || billClosedUntaken(payment)
        : await cardRecorded(stx, id, holdId)
    if (recorded) return
  } else {
    if (payment.state !== 'outcome_unknown') return
    if ((await captureAnswers(stx, payment)).unanswered.size > 0) return
    if (await cardTaken(stx, id)) return
  }
  const said = (await lateAnswersOf(stx.tx, stx.venueId, [id])).get(id) ?? []
  const already = said.some((entry) =>
    answer === 'charged'
      ? entry.answer === 'charged' && entry.holdId === holdId
      : entry.answer !== null,
  )
  const booking =
    answer === 'charged' && payment.kind === 'prepayment' && payment.reservationId !== null
      ? await lockReservation(stx, payment.reservationId)
      : null
  if (!already) await writeLateAnswer(stx, payment, holdId, answer, paidAnother(booking, payment))
  if (answer !== 'charged') return
  if (givenBackMinor !== undefined) await writeGivenBack(stx, payment, holdId, givenBackMinor)
  // The worker lets a newer card hold of the booking go, or finds that it may be taken again.
  if (booking !== null && booking.prepayPaymentId !== null && booking.prepayPaymentId !== id) {
    stx.owePaymentStep(booking.prepayPaymentId)
  }
  if (givenBack) await endLateCharge(stx, payment)
  else if (!already) await tellLateCharge(stx, payment, booking)
}

/**
 * Whether the booking's prepayment was already paid by hand, beside this charge. What staff recorded
 * while the end of this very payment was not known is most likely its own money, found at the
 * provider: only cash cannot be.
 */
function paidAnother(booking: Reservation | null, payment: typeof payments.$inferSelect): boolean {
  const method = booking?.prepayMethod ?? null
  if (method === null || method === 'online') return false
  const ofItsOwn = booking?.prepayPaymentId === payment.id && payment.state !== 'not_charged'
  return !ofItsOwn || method === 'cash'
}

/** The late charges of one payment that still stand (`standingCharges`). */
async function standingOf(stx: ServiceTx, id: string): Promise<ReadonlySet<string | null>> {
  return standingCharges(
    await stx.tx
      .select({
        kind: logEntries.kind,
        toState: logEntries.toState,
        holdId: sql<string | null>`${logEntries.details} ->> ${LATE_HOLD_DETAIL}`,
      })
      .from(logEntries)
      .where(
        and(
          eq(logEntries.venueId, stx.venueId),
          eq(logEntries.paymentId, id),
          inArray(logEntries.kind, [LATE_ANSWER_KIND, LATE_CHARGE_RETURNED_KIND]),
        ),
      )
      .orderBy(logEntries.seq),
  )
}

/** Keeps in the Log that a late charge was given back in full, or that it no longer is. */
async function writeGivenBack(
  stx: ServiceTx,
  payment: typeof payments.$inferSelect,
  holdId: string | null,
  givenBackMinor: number | null,
): Promise<void> {
  const stands = (await standingOf(stx, payment.id)).has(holdId)
  if (stands === (givenBackMinor === null)) return
  await stx.log({
    kind: LATE_CHARGE_RETURNED_KIND,
    paymentId: payment.id,
    ...(payment.reservationId === null ? {} : { reservationId: payment.reservationId }),
    toState: stands ? 'returned' : 'charged',
    details: {
      ...(holdId === null ? {} : { [LATE_HOLD_DETAIL]: holdId }),
      ...(givenBackMinor === null
        ? {}
        : { refundedMinor: givenBackMinor, currency: payment.currency }),
    },
  })
}

/** The Log's entry of a late answer. */
async function writeLateAnswer(
  stx: ServiceTx,
  payment: typeof payments.$inferSelect,
  holdId: string | null,
  answer: 'charged' | 'not_charged',
  paidAlready: boolean,
): Promise<void> {
  await stx.log({
    kind: LATE_ANSWER_KIND,
    paymentId: payment.id,
    ...(payment.tableId === null ? {} : { tableId: payment.tableId }),
    ...(payment.sittingId === null ? {} : { sittingId: payment.sittingId }),
    ...(payment.reservationId === null ? {} : { reservationId: payment.reservationId }),
    ...(payment.songRequestId === null ? {} : { songRequestId: payment.songRequestId }),
    toState: answer,
    details: {
      providerKind: payment.providerKind,
      ...(answer === 'charged' && holdId !== null ? { [LATE_HOLD_DETAIL]: holdId } : {}),
      ...(paidAlready ? { [LATE_PAID_ALREADY_DETAIL]: true } : {}),
    },
  })
}

/** Locks the open alerts `endLateCharge` may close. */
async function lockStoppedAlerts(stx: ServiceTx, paymentId: string): Promise<void> {
  await stx.tx
    .select({ id: alerts.id })
    .from(alerts)
    .where(
      and(
        eq(alerts.venueId, stx.venueId),
        eq(alerts.kind, PAYMENT_CHECK_FAILED_KIND),
        eq(alerts.subjectId, paymentId),
        isNull(alerts.doneAt),
      ),
    )
    .orderBy(alerts.id)
    .for('update')
}

/**
 * The provider gave the whole late charge back, so nobody has to follow it up: Restro closes the open
 * alert that says so (#1529), once every card of a shared payment charged late is given back. No
 * permission is asked, as no person does it. A refund that fails afterwards raises nothing: the charge
 * is in the Log already.
 */
async function endLateCharge(stx: ServiceTx, payment: typeof payments.$inferSelect): Promise<void> {
  if (!(await chargedAfterNotCharged(stx.tx, stx.venueId, [payment.id])).has(payment.id)) return
  if ((await standingOf(stx, payment.id)).size > 0) return
  await closeAlertRows(stx, await openAlertsOf(stx, payment.id, PAYMENT_CHECK_FAILED_KIND))
}

/**
 * The alert of a payment stopped before its close says by itself that the card was charged, as long as
 * it is open. Where staff are done with it, it is raised once more, with the Log's entry and so once
 * per charge (#1529). A payment that never had one gets none here, but for a booking's prepayment:
 * its end raised no such alert. The alerts are read without a lock: Done waits for the payment, which
 * the caller holds (`alertDone`).
 */
async function tellLateCharge(
  stx: ServiceTx,
  payment: typeof payments.$inferSelect,
  booking: Reservation | null,
): Promise<void> {
  if (!(await chargedAfterNotCharged(stx.tx, stx.venueId, [payment.id])).has(payment.id)) return
  if (booking !== null) return raiseBookingCharge(stx, payment, booking)
  const told = await stx.tx
    .select({ doneAt: alerts.doneAt })
    .from(alerts)
    .where(
      and(
        eq(alerts.venueId, stx.venueId),
        eq(alerts.kind, PAYMENT_CHECK_FAILED_KIND),
        eq(alerts.subjectId, payment.id),
      ),
    )
  if (told.length === 0 || told.some((alert) => alert.doneAt === null)) return
  await insertPaymentAlert(stx, payment, PAYMENT_CHECK_FAILED_KIND)
}

/** The alert of a booking's prepayment charged after its end: it names the booking's night. */
async function raiseBookingCharge(
  stx: ServiceTx,
  payment: typeof payments.$inferSelect,
  booking: Pick<Reservation, 'id' | 'serviceDate'>,
): Promise<void> {
  const more: AlertMore = {
    reservationId: booking.id,
    paymentDate: booking.serviceDate,
    providerKind: payment.providerKind,
  }
  await insertPaymentAlert(stx, payment, PAYMENT_CHECK_FAILED_KIND, more)
}

/**
 * The booking's prepayment was taken beside a late charge that stands, so it is paid twice. An open
 * alert of that charge says so by itself; where staff are done with it, it is raised once more.
 */
export async function tellPaidBeside(
  stx: ServiceTx,
  booking: Pick<Reservation, 'id' | 'serviceDate'>,
): Promise<void> {
  const late = (await bookingLateCharges(stx.tx, stx.venueId, [booking.id])).get(booking.id)
  if (late === undefined || late.standing.length === 0) return
  const open = await stx.tx
    .select({ id: alerts.id })
    .from(alerts)
    .where(
      and(
        eq(alerts.venueId, stx.venueId),
        eq(alerts.kind, PAYMENT_CHECK_FAILED_KIND),
        inArray(alerts.subjectId, [...late.standing]),
        isNull(alerts.doneAt),
      ),
    )
    .limit(1)
  if (open.length > 0) return
  const [first] = await stx.tx
    .select()
    .from(payments)
    .where(and(eq(payments.venueId, stx.venueId), inArray(payments.id, [...late.standing])))
    .orderBy(payments.id)
    .limit(1)
  if (first !== undefined) await raiseBookingCharge(stx, first, booking)
}

/**
 * Whether the money of a card has its own record: taken, or its hold is still being let go, and
 * what comes of that is written where it is let go (`recordLateCharge`).
 */
async function cardRecorded(stx: ServiceTx, id: string, holdId: string): Promise<boolean> {
  const [hold] = await stx.tx
    .select({ state: paymentHolds.state, capturedMinor: paymentHolds.capturedMinor })
    .from(paymentHolds)
    .where(and(eq(paymentHolds.paymentId, id), eq(paymentHolds.id, holdId)))
  return (
    hold === undefined ||
    hold.capturedMinor !== null ||
    !(PAYMENT_HOLD_FINAL_STATES as readonly string[]).includes(hold.state)
  )
}

/** Whether the provider said, after the payment had ended, that a card of it was charged. */
export async function chargedLate(stx: ServiceTx, id: string): Promise<boolean> {
  const [charged] = await stx.tx
    .select({ seq: logEntries.seq })
    .from(logEntries)
    .where(lateChargesOf({ venueId: stx.venueId, id }))
    .limit(1)
  return charged !== undefined
}

/** Whether a card of a group payment is known to have been charged. */
async function cardTaken(stx: ServiceTx, id: string): Promise<boolean> {
  const [taken] = await stx.tx
    .select({ id: paymentHolds.id })
    .from(paymentHolds)
    .where(and(eq(paymentHolds.paymentId, id), gt(paymentHolds.capturedMinor, 0)))
    .limit(1)
  return taken !== undefined
}
