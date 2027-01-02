// What a person records about a refund that Restro can't settle by itself (#1290, D214).
//
// `payment.refund_answer`: nobody knows whether the refund went through (`unknown_at`). Restro was
// removed from the payment account before it could know, or the provider's list doesn't hold a refund
// it held, one made outside Restro too (#1412). A person looks in the account at the provider and
// records "It was refunded" or "It wasn't refunded". The answer is never the provider's confirmation:
// `confirmed_at` stays empty, and the provider's own word, if it comes, wins over it. "It wasn't
// refunded" marks the row failed, which leads into everything a failed refund does today, except that
// nothing sends it again by itself. A refund the provider had is counted in
// `refunded_minor` until then; this answer takes it off, so the money can be given back again.
//
// `payment.no_receipt`: money went back before anybody knew whether a receipt was printed
// (`receiptNotKnown`), and a person records that none was: no storno is needed. It counts only while no
// receipt is known, so a receipt that turns up brings the ordinary storno line back by itself.
//
// Both are recorded with who and when, a second person is told what the first recorded, and each is
// taken back with the token its answer gave (as the storno is, `payment-refunds.ts`). Every step is
// its own Log entry. Locks: the refund's payment and its refund alerts (`lockRefundRoute`), then the row.

import { logEntries, paymentHolds, paymentRefunds } from '@restro/db'
import { and, eq, isNull, ne, type SQL, sql } from 'drizzle-orm'
import { z } from 'zod'

import { idSchema } from '../ids'
import { addMinor } from '../money'
import { closeAlertRows, openAlertsOf } from './alert-rows'
import { PAYMENT_REFUNDED_KIND, PAYMENT_UNCONFIRMED_KIND } from './alert-rules'
import { defineCommand, type ServiceTx } from './definition'
import { refusedLock } from './pay-route'
import {
  askedAgain,
  cardOf,
  countRefund,
  lockRefundRoute,
  noReceiptOf,
  type RefundLocked,
  type RefundRow,
  refundPlaceOf,
} from './payment-refunds'
import { ownRefund } from './refund-origins'
import { receiptNotKnown } from './refund-receipt'
import {
  REFUND_ANSWERS,
  type RefundAnswer,
  refundHeld,
  refundNotKnown,
  standingAnswer,
} from './refund-result'
import { accepted, refused, type ServiceResult } from './results'
import { changedSince, tokenEntry, UndoTokenSchema } from './undo'

const refundId = idSchema('rf')

const ANSWERED = 'payment.refund_answered'
const NO_RECEIPT = 'payment.no_receipt'

/** The refund with its payment, both locked; a refusal where there is none. */
async function lockRefund(
  stx: ServiceTx,
  id: string,
): Promise<ServiceResult | (RefundLocked & { readonly refund: RefundRow })> {
  const [found] = await stx.tx
    .select({ paymentId: paymentRefunds.paymentId })
    .from(paymentRefunds)
    .where(and(eq(paymentRefunds.id, id), eq(paymentRefunds.venueId, stx.venueId)))
  if (found === undefined) return refused(null, 'refund_missing')
  const locked = await lockRefundRoute(stx, found.paymentId, [
    PAYMENT_REFUNDED_KIND,
    PAYMENT_UNCONFIRMED_KIND,
  ])
  if (refusedLock(locked)) return locked
  const [refund] = await stx.tx
    .select()
    .from(paymentRefunds)
    .where(eq(paymentRefunds.id, id))
    .for('update')
  return refund === undefined ? refused(null, 'refund_missing') : { ...locked, refund }
}

const isRefused = (
  got: ServiceResult | (RefundLocked & { readonly refund: RefundRow }),
): got is ServiceResult => !('refund' in got)

/** The Log entries of one step of one refund, for its Undo. */
const stepsOf = (kind: string, id: string): SQL =>
  sql`${logEntries.kind} = ${kind} and ${logEntries.details} ->> 'refundId' = ${id}`

/**
 * True where the token is the Log entry this very answer wrote: any other recent entry's number would
 * otherwise let one answer wipe another's.
 */
async function givenFor(
  stx: ServiceTx,
  token: z.infer<typeof UndoTokenSchema>,
  kind: string,
  id: string,
): Promise<boolean> {
  const given = await tokenEntry(stx, token)
  return (
    given !== null &&
    given.kind === kind &&
    given.toState !== 'open' &&
    given.details.refundId === id
  )
}

async function logStep(
  stx: ServiceTx,
  { payment, refund }: RefundLocked & { readonly refund: RefundRow },
  kind: typeof ANSWERED | typeof NO_RECEIPT,
  toState: string,
): Promise<void> {
  await stx.log({
    kind,
    paymentId: payment.id,
    ...refundPlaceOf(payment),
    toState,
    details: {
      refundId: refund.id,
      // Only a line that says the amount carries it: those who read no tips see it without theirs.
      ...(kind === ANSWERED ? { amountMinor: refund.amountMinor } : {}),
      ...cardOf(refund),
    },
  })
}

/**
 * Whether what is left of the refund's card, after every refund made or asked for, still holds its
 * amount. Always so for one the provider never had: its amount was in no total.
 */
async function roomFor(
  stx: ServiceTx,
  payment: RefundLocked['payment'],
  refund: RefundRow,
): Promise<boolean> {
  if (refund.pendingAt === null) return true
  const [hold] =
    refund.holdId === null
      ? []
      : await stx.tx.select().from(paymentHolds).where(eq(paymentHolds.id, refund.holdId))
  const { capturedMinor, refundedMinor } = hold ?? payment
  const unsent = await stx.tx
    .select({ amountMinor: paymentRefunds.amountMinor })
    .from(paymentRefunds)
    .where(
      and(
        eq(paymentRefunds.paymentId, payment.id),
        refund.holdId === null ? undefined : eq(paymentRefunds.holdId, refund.holdId),
        ne(paymentRefunds.origin, 'provider'),
        isNull(paymentRefunds.failedAt),
        isNull(paymentRefunds.confirmedAt),
        isNull(paymentRefunds.pendingAt),
      ),
    )
  const taken = unsent.reduce((total, one) => addMinor(total, one.amountMinor), refundedMinor)
  return addMinor(taken, refund.amountMinor) <= (capturedMinor ?? 0)
}

/**
 * `payment.refund_answer`: a person found out how a refund ended that nobody knew the end of. The same
 * answer again changes nothing; a different one is refused `refund_answered` with the first person's.
 * Refused `refund_settled` once the provider itself said how it ended, and `refund_not_asked` for a
 * refund whose end Restro still finds out by itself.
 */
function paymentRefundAnswer() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('payment.refund_answer'),
      refundId,
      answer: z.enum(REFUND_ANSWERS),
    }),
    origins: ['staff'],
    asks: 'payments.answer',
    idempotency: 'by_nature',
    undoable: { kinds: [ANSWERED] },
    async handle(stx, command) {
      const got = await lockRefund(stx, command.refundId)
      if (isRefused(got)) return got
      const { payment, refund } = got
      const standing: RefundAnswer | null = standingAnswer(refund)
      if (standing !== null) {
        return standing === command.answer
          ? accepted(null, { details: { refundId: refund.id, answer: standing, changed: false } })
          : refused(null, 'refund_answered', { answer: standing })
      }
      if (!refundNotKnown(refund)) {
        return refused(null, refund.unknownAt === null ? 'refund_not_asked' : 'refund_settled')
      }
      const now = await stx.dbNow()
      await stx.tx
        .update(paymentRefunds)
        .set({
          answer: command.answer,
          answeredAt: now,
          answeredBy: stx.provenance.actor,
          ...(command.answer === 'not_refunded' ? { failedAt: now } : {}),
          ...stx.provenance,
          updatedAt: sql`now()`,
        })
        .where(eq(paymentRefunds.id, refund.id))
      if (command.answer === 'not_refunded' && refund.pendingAt !== null) {
        await countRefund(stx, payment, refund, 'take')
      }
      await logStep(stx, got, ANSWERED, command.answer)
      return accepted(null, {
        details: { refundId: refund.id, answer: command.answer, changed: true },
      })
    },
  })
}

/**
 * `payment.refund_answer_undo`: nobody knows again. Refused `undo_expired` after 30 seconds, and
 * `undo_stale` where the refund was answered again, the provider's own word came, or the money was
 * given back again since: a refund that stands beside it would then be a second one. For a refund the
 * provider had, that is so where less than its amount is left of the card.
 */
function paymentRefundAnswerUndo() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('payment.refund_answer_undo'),
      refundId,
      undo: UndoTokenSchema,
    }),
    origins: ['staff'],
    asks: 'payments.answer',
    idempotency: 'by_nature',
    undoStale: (stx, command, entry) =>
      changedSince(stx, entry, stepsOf(ANSWERED, command.refundId)),
    async handle(stx, command) {
      if (!(await givenFor(stx, command.undo, ANSWERED, command.refundId))) {
        return refused(null, 'invalid_command')
      }
      const got = await lockRefund(stx, command.refundId)
      if (isRefused(got)) return got
      const { payment, refund } = got
      if (
        standingAnswer(refund) === null ||
        (refund.providerRefundRef !== null && refund.pendingAt === null) ||
        (refund.failedAt !== null &&
          ((await askedAgain(stx, payment, refund)) !== null ||
            !(await roomFor(stx, payment, refund))))
      ) {
        return refused(null, 'undo_stale')
      }
      await stx.tx
        .update(paymentRefunds)
        .set({
          answer: null,
          answeredAt: null,
          answeredBy: null,
          failedAt: null,
          ...stx.provenance,
          updatedAt: sql`now()`,
        })
        .where(eq(paymentRefunds.id, refund.id))
      if (refund.failedAt !== null && refund.pendingAt !== null) {
        await countRefund(stx, payment, refund, 'add')
      }
      await logStep(stx, got, ANSWERED, 'open')
      return accepted(null, { details: { refundId: refund.id, changed: true } })
    },
  })
}

/**
 * `payment.no_receipt`: no receipt was printed for the payment, so its refund needs no storno. Only
 * while nobody knows of one (`receiptNotKnown`), else `receipt_known`; `storno_answered` where the
 * storno was recorded first; `refund_held` for one made outside Restro that the provider still holds,
 * as for its storno (`markStorno`).
 */
function paymentNoReceipt() {
  return defineCommand({
    schema: z.strictObject({ type: z.literal('payment.no_receipt'), refundId }),
    origins: ['staff'],
    asks: 'payments.answer',
    idempotency: 'by_nature',
    undoable: { kinds: [NO_RECEIPT] },
    async handle(stx, command) {
      const got = await lockRefund(stx, command.refundId)
      if (isRefused(got)) return got
      const { payment, refund } = got
      if (refund.failedAt !== null) return refused(null, 'refund_failed')
      if (!ownRefund(refund) && refundHeld(refund)) return refused(null, 'refund_held')
      // Nobody asks about a receipt before anyone knows that money went back, nor where none is due.
      if (refundNotKnown(refund) || (await noReceiptOf(stx, payment, refund.holdId))) {
        return refused(null, 'invalid_command')
      }
      if (refund.stornoAt !== null) return refused(null, 'storno_answered')
      if (!receiptNotKnown(payment)) return refused(null, 'receipt_known')
      if (refund.noReceiptAt !== null) {
        return accepted(null, { details: { refundId: refund.id, changed: false } })
      }
      await stx.tx
        .update(paymentRefunds)
        .set({
          noReceiptAt: await stx.dbNow(),
          noReceiptBy: stx.provenance.actor,
          ...stx.provenance,
          updatedAt: sql`now()`,
        })
        .where(eq(paymentRefunds.id, refund.id))
      await closeAlertRows(
        stx,
        await openAlertsOf(stx, payment.id, PAYMENT_REFUNDED_KIND, refund.id),
      )
      await logStep(stx, got, NO_RECEIPT, 'done')
      return accepted(null, { details: { refundId: refund.id, changed: true } })
    },
  })
}

/** `payment.no_receipt_undo`: whether a receipt was printed is asked again. */
function paymentNoReceiptUndo() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('payment.no_receipt_undo'),
      refundId,
      undo: UndoTokenSchema,
    }),
    origins: ['staff'],
    asks: 'payments.answer',
    idempotency: 'by_nature',
    undoStale: (stx, command, entry) =>
      changedSince(stx, entry, stepsOf(NO_RECEIPT, command.refundId)),
    async handle(stx, command) {
      if (!(await givenFor(stx, command.undo, NO_RECEIPT, command.refundId))) {
        return refused(null, 'invalid_command')
      }
      const got = await lockRefund(stx, command.refundId)
      if (isRefused(got)) return got
      if (got.refund.noReceiptAt === null) return refused(null, 'undo_stale')
      await stx.tx
        .update(paymentRefunds)
        .set({ noReceiptAt: null, noReceiptBy: null, ...stx.provenance, updatedAt: sql`now()` })
        .where(eq(paymentRefunds.id, got.refund.id))
      await logStep(stx, got, NO_RECEIPT, 'open')
      return accepted(null, { details: { refundId: got.refund.id, changed: true } })
    },
  })
}

/** The commands of this file (`commands.ts`, `command-modules.ts`). */
export const REFUND_ANSWER_COMMANDS = {
  'payment.refund_answer': paymentRefundAnswer(),
  'payment.refund_answer_undo': paymentRefundAnswerUndo(),
  'payment.no_receipt': paymentNoReceipt(),
  'payment.no_receipt_undo': paymentNoReceiptUndo(),
} as const
