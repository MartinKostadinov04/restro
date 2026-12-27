// What waits because the provider refuses Restro's access (#1290): a capture, a release or a refund
// that is asked again later, and whom Restro tells about it. The payment's own steps (`payment_steps`,
// append-only) are the record: a wait starts at the first refusal of access since the step last got
// another answer, so a wait that ended and starts again counts anew, and neither an idle payment nor
// the latest try moves its start.
//
// Restro's team is told after `ACCESS_WAIT_ALERT_MS` (`payment_access_waiting`): once while that alert
// is open, and again only of a wait that began after it was raised. A refund's wait and one of the
// payment itself (its capture, its release) are told apart, and neither silences the other. It only tells: it pauses no paying, never feeds the breaker and writes nothing about the venue's
// connection.
//
// A refund's calls are steps too (`REFUND_LINE_STEP`): `attempting` before the first, then each call
// that left the refund as it was: refused for access (the next call takes a new key), or nothing
// settled (the next one keeps it). Either way the provider's refunds are read before the next call,
// and it is made only where they do not hold this one.

import { alerts, paymentAccounts, paymentHolds, paymentRefunds, paymentSteps } from '@restro/db'
import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'

import { isAccountRefusal } from '../account-refusals'
import { idSchema, newId } from '../ids'
import { RefusalRequestIdSchema } from '../provider-request-id'
import { accountRemoved } from './account-removed'
import { PAYMENT_ACCESS_WAITING_KIND, PAYMENT_STUCK_KIND } from './alert-rules'
import { defineCommand, type ServiceTx } from './definition'
import { refusedLock } from './pay-route'
import {
  lockRefundRoute,
  type RefundLocked,
  type RefundPayment,
  refundPlaceOf,
} from './payment-refunds'
import { CHARGE_REFUSED_STEP, lastCallOf, logChargeNotRecorded, logTeamTold } from './payment-trace'
import {
  REFUND_LINE_STEP,
  refundKey,
  refundSentAtSql,
  refundUnreadUntoldSql,
  STUCK_REFUND_STEP,
  toldOfWait,
  UNREAD_REFUND_STEP,
} from './refund-steps'
import { accepted, refused } from './results'

/** How long something waits for access, or for an answer, before Restro's team is told. */
export const ACCESS_WAIT_ALERT_MS = 30 * 60_000

/** One step's answer, as the start of a wait is read from it. */
export interface WaitStep {
  readonly outcome: string
  readonly answer: string | null
  readonly at: Date
}

/**
 * When the present wait for access began: the first refusal of access since the step last got another
 * answer; null while it does not wait. An `attempting` row, an `unknown` step and a read that shows
 * nothing moved (`not_landed`) end no wait. An `unknown` step says that what happened is not known: a
 * call got no answer; the provider called a refund more than is left while its refunds could not be
 * read; or no call was made, because whether an earlier one made the refund could not be read or
 * recorded.
 */
export function accessWaitSince(steps: readonly WaitStep[]): Date | null {
  let since: Date | null = null
  for (const step of steps) {
    if (step.outcome === 'refused' && isAccountRefusal(step.answer)) since ??= step.at
    else if (step.outcome === 'done') since = null
    else if (step.outcome === 'refused' && step.answer !== 'not_landed') since = null
  }
  return since
}

/** Since when it is not known what the provider did; null once it answered. */
export function unansweredSince(steps: readonly WaitStep[]): Date | null {
  let since: Date | null = null
  for (const step of steps) {
    if (step.outcome === 'unknown') since ??= step.at
    else if (step.outcome !== 'attempting') since = null
  }
  return since
}

/** When the wait began, once it is old enough to tell somebody; else null. */
async function overdue(stx: ServiceTx, since: Date | null): Promise<Date | null> {
  if (since === null) return null
  return (await stx.dbNow()).getTime() - since.getTime() >= ACCESS_WAIT_ALERT_MS ? since : null
}

/**
 * Tells Restro's team about a wait of a payment that began at `since`, unless it was told of it
 * already (`toldOfWait`): no amount, no guest, no item. The caller locked the alert's place
 * (`lockRefundRoute`).
 */
async function tellTeam(
  stx: ServiceTx,
  locked: RefundLocked,
  kind: typeof PAYMENT_ACCESS_WAITING_KIND | typeof PAYMENT_STUCK_KIND,
  details: Record<string, string>,
  since: Date,
): Promise<boolean> {
  const { payment } = locked
  const about = details.step === STUCK_REFUND_STEP ? 'refund' : 'payment'
  if (await toldOfWait(stx, payment.id, kind, about, since)) return false
  await raiseForTeam(stx, payment, kind, details)
  return true
}

/**
 * Raises the alert and writes its line in the Log, under the payment. `said`: what the line keeps of
 * the details, so that it says the same as the alert.
 */
async function raiseForTeam(
  stx: ServiceTx,
  payment: RefundPayment,
  kind: typeof PAYMENT_ACCESS_WAITING_KIND | typeof PAYMENT_STUCK_KIND,
  details: Record<string, string>,
  said: Record<string, string> = {},
): Promise<void> {
  const { sittingId, ...place } = refundPlaceOf(payment)
  const id = newId('al')
  await stx.tx.insert(alerts).values({
    id,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    serviceDate: stx.serviceDate,
    kind,
    audience: 'restro',
    subjectId: payment.id,
    permission: null,
    details: { paymentId: payment.id, ...place, ...details },
    ...stx.provenance,
    updatedAt: sql`now()`,
  })
  await stx.log({
    kind: 'alert.raised',
    paymentId: payment.id,
    ...place,
    ...(sittingId === undefined ? {} : { sittingId }),
    reason: kind,
    details: { alertId: id, ...said },
  })
}

/** The words of `payment_access_waiting`: the step, whose provider, and its request where known. */
function accessDetails(
  payment: RefundPayment,
  step: 'capture' | 'release' | 'refund',
  requestId: string | null,
): Record<string, string> {
  return {
    providerKind: payment.providerKind,
    step,
    ...(requestId === null ? {} : { requestId }),
  }
}

/**
 * `payment.access_waiting` (the worker): a capture or a release of the payment, or of one card of a
 * group payment, was refused for access and is asked again later. The payment's steps say since when;
 * after 30 minutes Restro's team is told, once per wait. The worker may say so on every run.
 */
export function paymentAccessWaiting() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('payment.access_waiting'),
      paymentId: idSchema('py'),
      holdId: idSchema('ph').nullable().default(null),
      step: z.enum(['capture', 'release']),
      /** The provider's name for the call it refused last, for its support; null where unknown. */
      requestId: RefusalRequestIdSchema.nullable().default(null),
    }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    async handle(stx, command) {
      const steps = () =>
        stx.tx
          .select({
            outcome: paymentSteps.outcome,
            answer: paymentSteps.answer,
            at: paymentSteps.at,
          })
          .from(paymentSteps)
          .where(
            and(
              eq(paymentSteps.paymentId, command.paymentId),
              eq(paymentSteps.step, command.step),
              command.holdId === null
                ? isNull(paymentSteps.holdId)
                : eq(paymentSteps.holdId, command.holdId),
            ),
          )
          .orderBy(paymentSteps.seq)
      // Most calls come before the 30 minutes: they take no lock.
      if ((await overdue(stx, accessWaitSince(await steps()))) === null) {
        return accepted(null, { details: { changed: false } })
      }
      const locked = await lockRefundRoute(stx, command.paymentId, [PAYMENT_ACCESS_WAITING_KIND])
      if (refusedLock(locked)) return locked
      const since = await overdue(stx, accessWaitSince(await steps()))
      const changed =
        since !== null &&
        (await tellTeam(
          stx,
          locked,
          PAYMENT_ACCESS_WAITING_KIND,
          accessDetails(locked.payment, command.step, command.requestId),
          since,
        ))
      if (changed) await logTeamTold(stx, locked.payment, 'not_moving', 'access_waiting')
      return accepted(null, { details: { changed } })
    },
  })
}

/**
 * `payment.charge_refused` (the worker): the provider says one card of a group payment was charged,
 * and core refused to record it (`payment_mismatch`: more than the card's part). No later run can end
 * that by itself. The first time is recorded, and after 30 minutes Restro's team is told, once, that
 * the payment is not moving on (an earlier alert that was done before the first time is not that). The worker may say so on every run.
 */
export function paymentChargeRefused() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('payment.charge_refused'),
      paymentId: idSchema('py'),
      holdId: idSchema('ph'),
    }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    async handle(stx, command) {
      const locked = await lockRefundRoute(stx, command.paymentId, [PAYMENT_STUCK_KIND])
      if (refusedLock(locked)) return locked
      const [first] = await stx.tx
        .select({ at: paymentSteps.at })
        .from(paymentSteps)
        .where(
          and(
            eq(paymentSteps.paymentId, command.paymentId),
            eq(paymentSteps.step, CHARGE_REFUSED_STEP),
            eq(paymentSteps.idempotencyKey, command.holdId),
          ),
        )
        .orderBy(paymentSteps.seq)
        .limit(1)
      if (first === undefined) {
        await stx.tx.insert(paymentSteps).values({
          tenantId: stx.tenantId,
          venueId: stx.venueId,
          paymentId: command.paymentId,
          holdId: null,
          step: CHARGE_REFUSED_STEP,
          outcome: 'refused',
          answer: 'payment_mismatch',
          idempotencyKey: command.holdId,
          lines: null,
          ...stx.provenance,
        })
        return accepted(null, { details: { changed: true } })
      }
      const since = await overdue(stx, first.at)
      if (since === null) return accepted(null, { details: { changed: false } })
      // Kept on the payment even where an earlier alert still stands, which said only that the
      // payment is not moving on: this one is about money that was taken.
      await logChargeNotRecorded(stx, command.paymentId, 'payment_mismatch')
      const { state } = locked.payment
      const details = { state, ...(await lastCallOf(stx, command.paymentId)) }
      const changed = await tellTeam(stx, locked, PAYMENT_STUCK_KIND, details, since)
      return accepted(null, { details: { changed } })
    },
  })
}

/**
 * `payment.refund_unread` (the worker): a refund was sent, and a day later Restro has not read it back
 * from the provider. Restro's team is told, once per refund for good, and the payment's Log says so.
 * It only tells: the refund goes on being read, and no state and no amount changes.
 */
export function paymentRefundUnread() {
  return defineCommand({
    schema: z.strictObject({ type: z.literal('payment.refund_unread'), refundId: idSchema('rf') }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    async handle(stx, command) {
      const own = and(
        eq(paymentRefunds.id, command.refundId),
        eq(paymentRefunds.venueId, stx.venueId),
      )
      const [found] = await stx.tx
        .select({ paymentId: paymentRefunds.paymentId })
        .from(paymentRefunds)
        .where(own)
      if (found === undefined) return refused(null, 'refund_missing')
      const locked = await lockRefundRoute(stx, found.paymentId, [PAYMENT_STUCK_KIND])
      if (refusedLock(locked)) return locked
      const [row] = await stx.tx
        .select({
          due: refundUnreadUntoldSql,
          sentAt: refundSentAtSql.mapWith(paymentRefunds.seenAt),
        })
        .from(paymentRefunds)
        .where(own)
      if (row?.due !== true) return accepted(null, { details: { changed: false } })
      const { payment } = locked
      const said = { step: UNREAD_REFUND_STEP, providerKind: payment.providerKind }
      await raiseForTeam(
        stx,
        payment,
        PAYMENT_STUCK_KIND,
        { ...said, refundId: command.refundId, sentAt: row.sentAt.toISOString() },
        said,
      )
      return accepted(null, { details: { changed: true } })
    },
  })
}

/** This file's commands, for the registry. */
export const ACCESS_WAIT_COMMANDS = {
  'payment.access_waiting': paymentAccessWaiting(),
  'payment.charge_refused': paymentChargeRefused(),
  'payment.refund_unread': paymentRefundUnread(),
} as const

// ---------------------------------------------------------------------------------------------
// A refund's calls

/** What left the refund to be sent. */
export type RefundWait =
  | { readonly kind: 'refused'; readonly code: string; readonly requestId: string | null }
  /** No final answer; or too little is left at the provider, and its refunds can't be read. */
  | { readonly kind: 'unanswered'; readonly requestId: string | null }
  /** The provider's refunds hold this one, and Restro could not record it. */
  | { readonly kind: 'listed' }
  /** No call was made: whether an earlier one made the refund can't be read. */
  | { readonly kind: 'unread' }

/** One step of a refund's calls. */
async function refundStep(
  stx: ServiceTx,
  paymentId: string,
  key: string,
  step: {
    readonly outcome: 'attempting' | 'refused' | 'unknown'
    readonly answer: string | null
    /** The provider's own id of the call, where it gave one (*Backend*, #1290). */
    readonly requestId?: string | null
  },
): Promise<void> {
  await stx.tx.insert(paymentSteps).values({
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    paymentId,
    holdId: null,
    step: REFUND_LINE_STEP,
    outcome: step.outcome,
    answer: step.answer,
    requestId: step.requestId ?? null,
    idempotencyKey: key,
    lines: null,
    ...stx.provenance,
  })
}

/** The steps of one refund, in order. */
const stepsOfRefund = (paymentId: string, refundId: string) =>
  and(
    eq(paymentSteps.paymentId, paymentId),
    eq(paymentSteps.step, REFUND_LINE_STEP),
    sql`split_part(${paymentSteps.idempotencyKey}, ':', 1) = ${refundId}`,
  )

/**
 * Keeps the open alert about this refund on what the refund waits for now: the provider's answer, or
 * Restro's own record of a refund the provider holds. The alert's words follow it (`alertText`). An
 * alert that is done, or about another refund of the payment, stays as it is.
 */
async function sayWaitsFor(
  stx: ServiceTx,
  payment: RefundLocked['payment'],
  refundId: string,
  waitsFor: 'answer' | 'record',
): Promise<void> {
  await stx.tx
    .update(alerts)
    .set({
      details: sql`${alerts.details} || ${JSON.stringify({ waitsFor })}::jsonb`,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(alerts.venueId, payment.venueId),
        eq(alerts.kind, PAYMENT_STUCK_KIND),
        eq(alerts.subjectId, payment.id),
        isNull(alerts.doneAt),
        sql`${alerts.details} ->> 'step' = ${STUCK_REFUND_STEP}`,
        sql`${alerts.details} ->> 'refundId' = ${refundId}`,
        sql`${alerts.details} ->> 'waitsFor' is distinct from ${waitsFor}`,
      ),
    )
}

/**
 * True where a call of the refund may have reached the provider and nothing says how it ended: its last
 * recorded step is a call begun (`attempting`) or one with no answer (`unknown`). A call refused
 * settles it: the worker reads the provider's refunds before every call that follows another, so a
 * refusal is only ever recorded after a successful read that did not hold the refund.
 */
export async function refundResultOpen(
  stx: ServiceTx,
  paymentId: string,
  refundId: string,
): Promise<boolean> {
  const [last] = await stx.tx
    .select({ outcome: paymentSteps.outcome })
    .from(paymentSteps)
    .where(stepsOfRefund(paymentId, refundId))
    .orderBy(desc(paymentSteps.seq))
    .limit(1)
  return last?.outcome === 'attempting' || last?.outcome === 'unknown'
}

/**
 * A refund's call is about to be made. The first is recorded (`changed`: it was not yet), and so is
 * each one after a refusal: a worker that dies in that call must not leave the refusal as the last
 * word (`refundResultOpen`). `nextKey` is the key a call takes now. Another worker may have called
 * since the caller read its list: the caller sends nothing where `nextKey` is not its own key, or
 * where it took this for the first call and it is not. The caller locked the refund's row.
 */
export async function refundAttempted(
  stx: ServiceTx,
  paymentId: string,
  refundId: string,
  key: string = refundId,
): Promise<{ readonly changed: boolean; readonly nextKey: string }> {
  const earlier = await stx.tx
    .select({ outcome: paymentSteps.outcome })
    .from(paymentSteps)
    .where(stepsOfRefund(paymentId, refundId))
    .orderBy(paymentSteps.seq)
  const changed = earlier.length === 0
  if (changed || earlier.at(-1)?.outcome === 'refused') {
    await refundStep(stx, paymentId, key, { outcome: 'attempting', answer: null })
  }
  const refusals = earlier.filter((step) => step.outcome === 'refused').length
  return { changed, nextKey: refundKey(refundId, refusals) }
}

/**
 * A refund that stays to be sent: its call is recorded (a repeat of the same answer under the same key
 * is not), and Restro's team is told after 30 minutes: of the access that is refused, or, where
 * nothing is settled, that there is no final answer. One alert covers all the payment's refunds that
 * wait while it is open; a wait that began after it was raised is told again (`toldOfWait`). A refund whose earlier calls
 * can't be read goes on waiting for what it waited for: access where that was refused last, else an
 * answer.
 */
export async function refundWaits(
  stx: ServiceTx,
  locked: RefundLocked,
  refundId: string,
  key: string,
  wait: RefundWait,
): Promise<void> {
  const { payment } = locked
  const steps = await stx.tx
    .select({
      outcome: paymentSteps.outcome,
      answer: paymentSteps.answer,
      at: paymentSteps.at,
      key: paymentSteps.idempotencyKey,
    })
    .from(paymentSteps)
    .where(stepsOfRefund(payment.id, refundId))
    .orderBy(paymentSteps.seq)
  const last = steps.at(-1)
  const forAccess =
    wait.kind === 'refused' ||
    (wait.kind === 'unread' && last?.outcome === 'refused' && isAccountRefusal(last.answer))
  if (wait.kind !== 'unread' || !forAccess) {
    const outcome = wait.kind === 'refused' ? 'refused' : 'unknown'
    if (last?.key !== key || last.outcome !== outcome) {
      const answer = wait.kind === 'refused' ? wait.code : null
      const requestId = 'requestId' in wait ? wait.requestId : null
      await refundStep(stx, payment.id, key, { outcome, answer, requestId })
      steps.push({ outcome, answer, at: await stx.dbNow(), key })
    }
  }
  if (!forAccess) {
    const waitsFor = wait.kind === 'listed' ? 'record' : 'answer'
    await sayWaitsFor(stx, payment, refundId, waitsFor)
    const since = await overdue(stx, unansweredSince(steps))
    if (since !== null) {
      const { state, providerKind } = payment
      const details = { state, step: STUCK_REFUND_STEP, providerKind, refundId, waitsFor }
      await tellTeam(stx, locked, PAYMENT_STUCK_KIND, details, since)
    }
  } else {
    const since = await overdue(stx, accessWaitSince(steps))
    if (since !== null) {
      const requestId = wait.kind === 'refused' ? wait.requestId : null
      const details = accessDetails(payment, 'refund', requestId)
      await tellTeam(stx, locked, PAYMENT_ACCESS_WAITING_KIND, details, since)
    }
  }
}

/** True where the venue removed Restro at the account the refund's card was charged at (D213). */
export async function refundAccountRemoved(
  stx: ServiceTx,
  payment: RefundPayment,
  holdId: string | null,
): Promise<boolean> {
  const { providerKind } = payment
  const [hold] =
    holdId === null
      ? []
      : await stx.tx
          .select({ accountRef: paymentHolds.providerAccountRef })
          .from(paymentHolds)
          .where(eq(paymentHolds.id, holdId))
  const known = hold?.accountRef ?? payment.providerAccountRef
  if (known !== null) return accountRemoved(stx, { providerKind, accountRef: known })
  // A payment from before its own account was recorded: the venue's account now, as its calls use.
  const [account] = await stx.tx
    .select({ accountRef: paymentAccounts.accountRef })
    .from(paymentAccounts)
    .where(
      and(eq(paymentAccounts.venueId, stx.venueId), eq(paymentAccounts.providerKind, providerKind)),
    )
  const accountRef = account?.accountRef ?? null
  return accountRef !== null && accountRemoved(stx, { providerKind, accountRef })
}
