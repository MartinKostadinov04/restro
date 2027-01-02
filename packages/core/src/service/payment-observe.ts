// What a provider's notice tells about a payment, recorded (#108, #261; D127 4.4, D125 3.5): the
// refunds the venue made in its own dashboard and where a dispute stands. Restro never refunds; the
// worker reads the payment back from the provider after a notice and passes the reading here.
//
// The values are as read back, never added up from notices: a notice that comes twice, late or out
// of order reads the payment as it stands now, so recording it again changes nothing. The refund
// total is the sum of the refunds that did not fail, so it follows the list. A reading with no list
// (`refunds: null`, a dispute's notice) leaves the refunds as they are.
// The payment must be the one the provider names, captured on Restro's side for the amount the
// provider says; anything else is refused and changes nothing.
//
// The worker also reads the night's captured payments back once per service day (#503,
// `nightlyRefundReads`), so a lost notice cannot hide a refund: the same reading, marked `check:
// 'nightly'` so the owners' push says the nightly check found it.
//
// A group payment has no provider payment of its own: each guest's card is one (`payment_holds`).
// A reading of one card (#546) is matched to that card, its refunds to that card's rows, and its
// refunded total kept on the card; the payment's total is the sum over its cards. A hold has no
// dispute columns yet, so a reading that shows a dispute on one card is refused as before and the
// worker's warning stays.
//
// A booking's prepayment (#584) has no table: its refunds are kept the same way, by id, with the
// storno to-do and the alert, and its reservation's money record reads given back once they reach
// what was taken (`recordPrepaymentRefund`). Nothing is emailed: the venue refunded, and the provider
// tells the guest. Its dispute (#656) is kept as a table payment's is, on the payment's own columns:
// when it opened and closed, the answer-by date, the retention, the Log entry and the venue group's
// alert, raised once when it opens. The alert and the entry name its reservation, never a table.
//
// A song request's payment (#796, D163) has no table either: a guest's card captured when the
// DJ marked the song played. Its refunds and its dispute are kept the same way as a prepayment's,
// with the same alerts, which name the song request; there is no reservation to give anything back
// to. Before #796 its reading was refused `payment_missing` and the notice was dropped.

import { alerts, PAYMENT_DISPUTE_STATES, paymentHolds, payments } from '@restro/db'
import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'

import { idSchema, newId } from '../ids'
import { addMinor } from '../money'
import { closeAlertRows, openAlertsOf, reopenAlertRows } from './alert-rows'
import {
  alertPermission,
  PAYMENT_DISPUTED_KIND,
  PAYMENT_REFUND_HELD_KIND,
  PAYMENT_REFUNDED_KIND,
  PAYMENT_UNCONFIRMED_KIND,
  PREPAYMENT_DISPUTED_WHILE_DEDUCTED_KIND,
  PREPAYMENT_REFUNDED_WHILE_DEDUCTED_KIND,
  REFUND_ALERT_KINDS,
} from './alert-rules'
import { defineCommand, type ServiceTx } from './definition'
import { logLateAnswer } from './late-answer'
import { PAID_TWICE_DETAIL, paidTwiceEnded } from './paid-twice'
import { type Locked, refusedLock } from './pay-route'
import { prepaymentOf, songPaymentOf, tablePaymentOf, tablePaymentOnly } from './payment-kind'
import {
  lockRefundRoute,
  mayBeStray,
  REFUND_LIST_CAP,
  type ReconciledRefunds,
  type RefundLocked,
  reconcileRefunds,
  refundFailedForGood,
  refundPlaceOf,
  refundsCoverCharge,
  refundTotalMinor,
} from './payment-refunds'
import { tripStrayRefund } from './refund-line'
import { noReceiptFor } from './refund-receipt'
import { refundMadeMinor, refundsHeldOf } from './refund-result'
import { recordPrepaymentRefund } from './reservations/money'
import { alertWhileDeducted } from './reservations/prepayment-deduction'
import { accepted, refused } from './results'

// The service path imports nothing under connectors/ (no-outbound.test.ts), so the reading's shape
// is restated here in the database's words: an amount is integer minor units (rule 8), and a
// provider's id has the database's ref pattern.
const MinorSchema = z.int().nonnegative()

/** What a reading with no refund list changes of the refunds: nothing. */
const NO_REFUNDS = {
  added: 0,
  failed: 0,
  named: 0,
  unmatched: 0,
  confirmed: 0,
  held: 0,
  released: 0,
  madeOutside: 0,
  outsideSince: null,
  stray: 0,
  strayRows: [],
} as const

/** True where a reading changed no refund's row: what it found is on record already. */
function nothingMoved(refunds: ReconciledRefunds): boolean {
  const { added, failed, named, confirmed, held, released, stray } = refunds
  return added + failed + named + confirmed + held + released + stray === 0
}

/** How long a payment is kept after its dispute closed (M6, D122 §8). */
export const DISPUTE_RETENTION_MONTHS = 6

/** When a payment whose dispute closed at `closedAt` may be erased at the earliest. */
export function disputeRetainUntil(closedAt: Date): Date {
  const until = new Date(closedAt.getTime())
  until.setUTCMonth(until.getUTCMonth() + DISPUTE_RETENTION_MONTHS)
  return until
}

/** The worker's step: the provider's reading of one payment, after a notice. */
export function paymentObserve() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('payment.observe'),
      paymentId: idSchema('py'),
      providerKind: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
      /** *Backend*: the provider's id of the payment, as read back. */
      providerPaymentRef: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,254}$/),
      capturedMinor: MinorSchema,
      /** Every refund of the payment as the provider lists it, oldest first; null: not read. */
      refunds: z
        .array(
          z.strictObject({
            /** *Backend*: the provider's id of the refund. */
            ref: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,254}$/),
            amountMinor: z.int().positive(),
            failed: z.boolean(),
            /** The provider holds it: asked for, not made yet (#1398). */
            pending: z.boolean(),
            /** Our refund row stamped on a refund Restro made (`refundLine`); none on the venue's own. */
            restroRefundId: idSchema('rf').optional(),
          }),
        )
        .max(REFUND_LIST_CAP)
        .nullable(),
      dispute: z.enum(PAYMENT_DISPUTE_STATES).nullable(),
      /** The provider's answer-by date of the dispute (ISO), where it gives one. */
      disputeDueAt: z.iso.datetime().nullable().default(null),
      /** `nightly`: the worker's backup read of the night's payments (#503), not a notice's. */
      check: z.literal('nightly').optional(),
    }),
    origins: ['worker'],
    idempotency: 'by_state',
    async handle(stx, command) {
      const route = await lockRefundRoute(
        stx,
        command.paymentId,
        [
          PAYMENT_REFUNDED_KIND,
          PAYMENT_REFUND_HELD_KIND,
          ...REFUND_ALERT_KINDS,
          PAYMENT_DISPUTED_KIND,
          PAYMENT_UNCONFIRMED_KIND,
        ],
        [],
        await mayBeStray(stx, command.paymentId, command.refunds),
      )
      if (refusedLock(route)) return route
      // A payment with no table: a booking's prepayment or a song request's payment (#796).
      if (tablePaymentOf(route.payment) === null) return observeOffTable(stx, route, command)
      const locked: Locked = {
        ...route,
        leases: new Map(),
        payment: tablePaymentOnly(route.payment),
      }
      const { payment } = locked
      if (payment.sharedMinor !== null) return observeCard(stx, locked, command)
      if (
        payment.providerKind !== command.providerKind ||
        payment.providerPaymentRef !== command.providerPaymentRef
      ) {
        return refused(null, 'payment_mismatch', { reason: 'another_provider_payment' })
      }
      if (payment.capturedMinor === null) return notCaptured(stx, payment.id, null, command)
      const refundedMinor =
        command.refunds === null ? payment.refundedMinor : refundTotalMinor(command.refunds)
      if (
        payment.capturedMinor !== command.capturedMinor ||
        refundedMinor > payment.capturedMinor
      ) {
        return refused(null, 'payment_mismatch', { reason: 'captured_amount' })
      }
      const dueAt = command.disputeDueAt === null ? null : new Date(command.disputeDueAt)
      const sameDue =
        (payment.disputeDueAt?.getTime() ?? null) === (dueAt?.getTime() ?? null) ||
        command.dispute === null
      // Always by id, never only when the total moved: a failed refund and a new one of the same
      // amount leave the total as it was.
      const refunds =
        command.refunds === null
          ? NO_REFUNDS
          : await reconcileRefunds(
              stx,
              locked,
              command.refunds,
              refundedMinor,
              undefined,
              command.check,
            )
      if (
        payment.refundedMinor === refundedMinor &&
        payment.dispute === command.dispute &&
        sameDue &&
        nothingMoved(refunds)
      ) {
        return accepted(null, {
          details: {
            changed: false,
            refundsUnmatched: refunds.unmatched,
            storedMinor: payment.refundedMinor,
          },
        })
      }

      const dispute = await observeDispute(stx, locked, command.dispute, dueAt)
      // A refund that carries our stamp and no row of ours was made with Restro's refund key without
      // Restro's code: the route is switched off and the owners are told (the tripwire, 148).
      if (refunds.stray > 0) await tripStrayRefund(stx, payment, refunds.strayRows)

      await stx.tx
        .update(payments)
        .set({
          refundedMinor,
          dispute: command.dispute,
          ...dispute,
          ...stx.provenance,
          updatedAt: sql`now()`,
        })
        .where(eq(payments.id, payment.id))
      await followPaidTwice(stx, payment, refundedMinor)
      return accepted(null, {
        details: {
          changed: true,
          refundedMinor,
          dispute: command.dispute,
          refundsAdded: refunds.added,
          refundsFailed: refunds.failed,
          refundsUnmatched: refunds.unmatched,
          refundsConfirmed: refunds.confirmed,
          refundsStray: refunds.stray,
          storedMinor: payment.refundedMinor,
        },
      })
    },
  })
}

/**
 * The row of a payment answered "Paid twice" follows its refunded total (D221). Once all of it is
 * asked for or made, the row leaves Tonight, so nobody refunds it a second time. Where a refund then
 * did not go through and less than all of it is left (#1398), the same row comes back as it was, and
 * told to nobody again. `payment` is as stored before this reading, so the same reading written
 * twice brings it back once. Only the full refund ever closes this row: it has no Done button, and
 * the end of the day leaves it.
 */
async function followPaidTwice(
  stx: ServiceTx,
  payment: Locked['payment'],
  refundedMinor: number,
): Promise<void> {
  if (paidTwiceEnded({ ...payment, refundedMinor })) {
    await closeAlertRows(stx, await openAlertsOf(stx, payment.id, PAYMENT_UNCONFIRMED_KIND))
  } else if (paidTwiceEnded(payment)) {
    await reopenAlertRows(stx, payment.id, PAYMENT_UNCONFIRMED_KIND, PAID_TWICE_DETAIL)
  }
}

/**
 * Refused: Restro has no record of the money, so the notice waits. Where the payment had already
 * ended, the provider's word that it was charged is kept in the Log all the same (#1290), and staff
 * are told of it unless the same reading shows all of it given back (#1529), and of a refund of it that
 * failed (#1412).
 * `holdId`: the card of a group payment it is about; null for any other payment.
 */
function notCaptured(
  stx: ServiceTx,
  id: string,
  holdId: string | null,
  command: Pick<ObserveCommand, 'capturedMinor' | 'refunds'>,
) {
  if (command.capturedMinor > 0) {
    const { refunds, capturedMinor } = command
    const shown =
      refunds === null
        ? null
        : {
            givenBack: refundsCoverCharge(refunds, capturedMinor),
            failed: refunds.filter((refund) => refund.failed).length,
            stillOwed: refundFailedForGood(refunds, capturedMinor),
          }
    stx.keepOnRefusal(() => logLateAnswer(stx, id, holdId, 'charged', shown))
  }
  return refused(null, 'payment_not_captured')
}

/** What `observeCard` reads of `payment.observe`'s reading. */
interface ObserveCommand {
  readonly providerKind: string
  readonly providerPaymentRef: string
  readonly capturedMinor: number
  readonly refunds: Parameters<typeof reconcileRefunds>[2] | null
  readonly dispute: (typeof PAYMENT_DISPUTE_STATES)[number] | null
  /** The provider's answer-by date of the dispute (ISO); only a prepayment's reading keeps it. */
  readonly disputeDueAt: string | null
  readonly check?: 'nightly' | undefined
}

/**
 * The provider's reading of one card of a group payment (#546): the card must be one of this
 * payment's, captured for the amount the provider says. Its refunds are matched to its own rows
 * (Restro's refund of a line to that card, or the venue's own in its dashboard), its total kept on
 * the card, and the payment's total is the sum over the cards it took (none, where the share ended with
 * refunds). While the payment has no captured amount yet, its total waits: the refund is on record on
 * the card, and the write that records what the bill took brings the total up with it (`move`,
 * #1290). A dispute on one card is refused: a hold has nowhere to keep one yet.
 */
async function observeCard(stx: ServiceTx, locked: Locked, command: ObserveCommand) {
  const { payment } = locked
  // The holds are written only under the payment's lock, which `lockRoute` holds.
  const holds = await stx.tx
    .select()
    .from(paymentHolds)
    .where(eq(paymentHolds.paymentId, payment.id))
  const hold = holds.find(
    (row) =>
      row.providerKind === command.providerKind &&
      row.providerPaymentRef === command.providerPaymentRef,
  )
  if (hold === undefined || payment.providerKind !== command.providerKind) {
    return refused(null, 'payment_mismatch', { reason: 'another_provider_payment' })
  }
  if (command.dispute !== null) {
    return refused(null, 'payment_mismatch', { reason: 'card_dispute' })
  }
  if (hold.capturedMinor === null) return notCaptured(stx, payment.id, hold.id, command)
  const refundedMinor =
    command.refunds === null ? hold.refundedMinor : refundTotalMinor(command.refunds)
  if (hold.capturedMinor !== command.capturedMinor || refundedMinor > hold.capturedMinor) {
    return refused(null, 'payment_mismatch', { reason: 'captured_amount' })
  }
  const refunds =
    command.refunds === null
      ? NO_REFUNDS
      : await reconcileRefunds(
          stx,
          locked,
          command.refunds,
          refundedMinor,
          { holdId: hold.id, refundedMinor: hold.refundedMinor },
          command.check,
        )
  if (hold.refundedMinor === refundedMinor && nothingMoved(refunds)) {
    return accepted(null, {
      details: {
        changed: false,
        refundsUnmatched: refunds.unmatched,
        storedMinor: hold.refundedMinor,
      },
    })
  }
  if (refunds.stray > 0) await tripStrayRefund(stx, payment, refunds.strayRows)
  await stx.tx
    .update(paymentHolds)
    .set({ refundedMinor, ...stx.provenance, updatedAt: sql`now()` })
    .where(and(eq(paymentHolds.id, hold.id), eq(paymentHolds.paymentId, payment.id)))
  // A card whose money no receipt covers is no part of what the payment took, nor is its refund:
  // what went back is kept on the card alone (#1290). So is every refund until the payment has a
  // captured amount: `move` brings the total up with it.
  if (payment.capturedMinor !== null) {
    const paymentRefundedMinor = holds
      .filter((row) => !noReceiptFor(payment, row))
      .reduce(
        (total, row) => addMinor(total, row.id === hold.id ? refundedMinor : row.refundedMinor),
        0,
      )
    await stx.tx
      .update(payments)
      .set({ refundedMinor: paymentRefundedMinor, ...stx.provenance, updatedAt: sql`now()` })
      .where(eq(payments.id, payment.id))
    await followPaidTwice(stx, payment, paymentRefundedMinor)
  }
  return accepted(null, {
    details: {
      changed: true,
      refundedMinor,
      dispute: null,
      refundsAdded: refunds.added,
      refundsFailed: refunds.failed,
      refundsUnmatched: refunds.unmatched,
      refundsConfirmed: refunds.confirmed,
      refundsStray: refunds.stray,
      storedMinor: hold.refundedMinor,
    },
  })
}

/**
 * The provider's reading of a payment with no table: a booking's prepayment (#584) or a song
 * request's payment (#796). Its refunds are kept by id like any payment's, with the alert, and its
 * refunded total. A prepayment's reservation money record follows too (`recordPrepaymentRefund`).
 * Its dispute is kept as a table payment's is (#656, `observeDispute`). Any other kind with no table
 * is refused `payment_missing`, which the worker keeps waiting and logs as an error.
 */
async function observeOffTable(stx: ServiceTx, locked: RefundLocked, command: ObserveCommand) {
  const { payment } = locked
  const prepayment = prepaymentOf(payment)
  if (prepayment === null && songPaymentOf(payment) === null) {
    return refused(null, 'payment_missing')
  }
  if (
    payment.providerKind !== command.providerKind ||
    payment.providerPaymentRef !== command.providerPaymentRef
  ) {
    return refused(null, 'payment_mismatch', { reason: 'another_provider_payment' })
  }
  if (payment.capturedMinor === null) return notCaptured(stx, payment.id, null, command)
  const refundedMinor =
    command.refunds === null ? payment.refundedMinor : refundTotalMinor(command.refunds)
  if (payment.capturedMinor !== command.capturedMinor || refundedMinor > payment.capturedMinor) {
    return refused(null, 'payment_mismatch', { reason: 'captured_amount' })
  }
  const dueAt = command.disputeDueAt === null ? null : new Date(command.disputeDueAt)
  const sameDue =
    (payment.disputeDueAt?.getTime() ?? null) === (dueAt?.getTime() ?? null) ||
    command.dispute === null
  const madeBefore = refundMadeMinor({
    refundedMinor: payment.refundedMinor,
    heldMinor: prepayment === null ? 0 : await refundsHeldOf(stx.tx, payment.id),
  })
  const refunds =
    command.refunds === null
      ? NO_REFUNDS
      : await reconcileRefunds(
          stx,
          locked,
          command.refunds,
          refundedMinor,
          undefined,
          command.check,
        )
  if (
    payment.refundedMinor === refundedMinor &&
    payment.dispute === command.dispute &&
    sameDue &&
    nothingMoved(refunds)
  ) {
    return accepted(null, {
      details: {
        changed: false,
        refundsUnmatched: refunds.unmatched,
        storedMinor: payment.refundedMinor,
      },
    })
  }
  const dispute = await observeDispute(stx, locked, command.dispute, dueAt)
  if (refunds.stray > 0) await tripStrayRefund(stx, payment, refunds.strayRows)
  await stx.tx
    .update(payments)
    .set({
      refundedMinor,
      dispute: command.dispute,
      ...dispute,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(payments.id, payment.id))
  if (prepayment !== null) {
    const heldAfter = await refundsHeldOf(stx.tx, payment.id)
    await recordPrepaymentRefund(
      stx,
      {
        id: payment.id,
        reservationId: prepayment.reservationId,
        capturedMinor: payment.capturedMinor,
        currency: payment.currency,
      },
      {
        // What was made, before and after this reading: a refund the provider holds is in neither
        // (#1398), and one it was found to hold after it read as made is not undone.
        madeMinor: refundMadeMinor({ refundedMinor, heldMinor: heldAfter }),
        beforeMinor:
          refunds.failed === 0 && refunds.held > 0
            ? Math.min(madeBefore, refundMadeMinor({ refundedMinor, heldMinor: heldAfter }))
            : madeBefore,
        // One that failed out of being held: the booking may read given back from before.
        failedFromMinor:
          refunds.failed > 0 && refundedMinor < payment.refundedMinor
            ? payment.refundedMinor
            : null,
      },
      // Restro's own refund of a not-served line's part (D181, #683): its row, named by its stamp.
      refunds.madeOutside === 0 && refunds.confirmed > 0 ? 'line_refund' : 'provider_refund',
    )
    // A refund made outside Restro while a card payment takes this prepayment off a bill (D181): the
    // owners are told. Restro's own refund of a line's part on that very bill (#683) has its row and
    // is no news; one with Restro's stamp and no row of ours is new here, and stops the route above.
    // One the provider holds (#1398) is told once it is made, and only of a payment that took the
    // credit off before the refund was found: a later one counted that money as gone.
    if (refunds.madeOutside > 0) {
      await alertWhileDeducted(
        stx,
        prepayment.reservationId,
        PREPAYMENT_REFUNDED_WHILE_DEDUCTED_KIND,
        refunds.outsideSince,
      )
    }
  }
  return accepted(null, {
    details: {
      changed: true,
      refundedMinor,
      dispute: command.dispute,
      refundsAdded: refunds.added,
      refundsFailed: refunds.failed,
      refundsUnmatched: refunds.unmatched,
      refundsConfirmed: refunds.confirmed,
      refundsStray: refunds.stray,
      storedMinor: payment.refundedMinor,
    },
  })
}

/**
 * What a dispute reading changes on the payment (decision log 5.9–5.11): when it opened, when it
 * closed, the answer-by date, and the retention. The to-do is read from the payment's state; the
 * alert for the venue's group is raised once when a dispute opens and closes when it ends. A
 * booking's prepayment (#656) has no table: its alert and Log entry name its reservation instead,
 * and a song request's payment (#796) its request.
 */
async function observeDispute(
  stx: ServiceTx,
  locked: RefundLocked,
  next: (typeof PAYMENT_DISPUTE_STATES)[number] | null,
  dueAt: Date | null,
): Promise<Partial<typeof payments.$inferInsert>> {
  const { payment } = locked
  const prev = payment.dispute
  if (next === null) {
    if (prev === null) return {}
    // The provider no longer calls it a dispute (an inquiry closed without a chargeback).
    await closeAlertRows(stx, await openAlertsOf(stx, payment.id, PAYMENT_DISPUTED_KIND))
    await logDispute(stx, locked, 'none')
    return { disputeOpenedAt: null, disputeClosedAt: null, disputeDueAt: null }
  }
  const now = await stx.dbNow()
  if (next === 'open') {
    if (prev === 'open') return { disputeDueAt: dueAt }
    await stx.tx.insert(alerts).values({
      id: newId('al'),
      tenantId: stx.tenantId,
      venueId: stx.venueId,
      serviceDate: stx.serviceDate,
      kind: PAYMENT_DISPUTED_KIND,
      audience: 'venue',
      subjectId: payment.id,
      permission: alertPermission(PAYMENT_DISPUTED_KIND, 'venue'),
      details: {
        paymentId: payment.id,
        tableId: payment.tableId,
        ...(payment.reservationId === null ? {} : { reservationId: payment.reservationId }),
        ...(payment.songRequestId === null ? {} : { songRequestId: payment.songRequestId }),
        paymentDate: payment.serviceDate,
        providerKind: payment.providerKind,
      },
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    await logDispute(stx, locked, 'open')
    // A booking's prepayment whose credit a card payment holds to take off a bill (D181): the
    // owners are told once, as for a refund.
    if (payment.kind === 'prepayment' && payment.reservationId !== null) {
      await alertWhileDeducted(stx, payment.reservationId, PREPAYMENT_DISPUTED_WHILE_DEDUCTED_KIND)
    }
    return { disputeOpenedAt: now, disputeClosedAt: null, disputeDueAt: dueAt }
  }
  // `won` or `lost`: the to-do leaves, and the payment is kept six months from now (M6).
  if (prev === next) return {}
  await closeAlertRows(stx, await openAlertsOf(stx, payment.id, PAYMENT_DISPUTED_KIND))
  await logDispute(stx, locked, next)
  const keep = disputeRetainUntil(now)
  return {
    disputeOpenedAt: payment.disputeOpenedAt ?? now,
    disputeClosedAt: now,
    disputeDueAt: dueAt ?? payment.disputeDueAt,
    retainUntil:
      payment.retainUntil === null || payment.retainUntil.getTime() < keep.getTime()
        ? keep
        : payment.retainUntil,
  }
}

async function logDispute(stx: ServiceTx, locked: RefundLocked, state: string): Promise<void> {
  const { payment } = locked
  await stx.log({
    kind: 'payment.dispute',
    paymentId: payment.id,
    ...refundPlaceOf(payment),
    toState: state,
    details: { providerKind: payment.providerKind },
  })
}
