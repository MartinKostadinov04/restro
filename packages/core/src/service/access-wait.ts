// What waits because the provider refuses Restro's access (#1290): a capture, a release or a refund
// that is asked again later, and whom Restro tells about it. The payment's own steps (`payment_steps`,
// append-only) are the record: a wait starts at the first refusal of access since the step last got
// another answer, so a wait that ended and starts again counts anew, and neither an idle payment nor
// the latest try moves its start.
//
// Restro's team is told once per payment, after `ACCESS_WAIT_ALERT_MS` (`payment_access_waiting`).
// It only tells: it pauses no paying, never feeds the breaker and writes nothing about the venue's
// connection.
//
// A refund's calls are steps too (`REFUND_LINE_STEP`), written only where a call left the refund as
// it was: refused for access (nothing was made, so the next call takes a new key), or no answer (the
// same key asks again, and the provider makes the refund once).

import { alerts, paymentAccounts, paymentHolds, paymentRefunds, paymentSteps } from '@restro/db'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'

import { isAccountRefusal } from '../account-refusals'
import { RefusalRequestIdSchema } from '../connectors/payment/schemas'
import { idSchema, newId } from '../ids'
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
import { accepted } from './results'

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
 * answer; null while it does not wait. An `attempting` row, a call with no answer and a read that
 * shows nothing moved (`not_landed`) are no answer to the question, so they end no wait.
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

/** When a call that keeps getting no answer first got none; null once the provider answered. */
export function unansweredSince(steps: readonly WaitStep[]): Date | null {
  let since: Date | null = null
  for (const step of steps) {
    if (step.outcome === 'unknown') since ??= step.at
    else if (step.outcome !== 'attempting') since = null
  }
  return since
}

/** True once a wait that began then is old enough to tell somebody. */
async function overdue(stx: ServiceTx, since: Date | null): Promise<boolean> {
  if (since === null) return false
  return (await stx.dbNow()).getTime() - since.getTime() >= ACCESS_WAIT_ALERT_MS
}

/**
 * Tells Restro's team about a payment once: no amount, no guest, no item. The caller locked the
 * alert's place (`lockRefundRoute`), and an alert of the kind already raised, done or not, is enough.
 */
async function tellTeam(
  stx: ServiceTx,
  locked: RefundLocked,
  kind: typeof PAYMENT_ACCESS_WAITING_KIND | typeof PAYMENT_STUCK_KIND,
  details: Record<string, string>,
): Promise<boolean> {
  if (locked.alerts.has(kind)) return false
  const { payment } = locked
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
    details: { alertId: id },
  })
  return true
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
 * after 30 minutes Restro's team is told, once. The worker may say so on every run.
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
      if (!(await overdue(stx, accessWaitSince(await steps())))) {
        return accepted(null, { details: { changed: false } })
      }
      const locked = await lockRefundRoute(stx, command.paymentId, [PAYMENT_ACCESS_WAITING_KIND])
      if (refusedLock(locked)) return locked
      const changed =
        (await overdue(stx, accessWaitSince(await steps()))) &&
        (await tellTeam(
          stx,
          locked,
          PAYMENT_ACCESS_WAITING_KIND,
          accessDetails(locked.payment, command.step, command.requestId),
        ))
      return accepted(null, { details: { changed } })
    },
  })
}

/**
 * The step that records a card's charge core refused to write down (`payment.charge_refused`). Its
 * key is the card's id and it names no card, so no reader of a card's steps takes it for a call.
 */
const CHARGE_REFUSED_STEP = 'chargeRefused'

/**
 * `payment.charge_refused` (the worker): the provider says one card of a group payment was charged,
 * and core refused to record it (`payment_mismatch`: more than the card's part). No later run can end
 * that by itself. The first time is recorded, and after 30 minutes Restro's team is told, once, that
 * the payment is not moving on. The worker may say so on every run.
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
      const changed =
        (await overdue(stx, first.at)) &&
        (await tellTeam(stx, locked, PAYMENT_STUCK_KIND, { state: locked.payment.state }))
      return accepted(null, { details: { changed } })
    },
  })
}

/** This file's commands, for the registry. */
export const ACCESS_WAIT_COMMANDS = {
  'payment.access_waiting': paymentAccessWaiting(),
  'payment.charge_refused': paymentChargeRefused(),
} as const

// ---------------------------------------------------------------------------------------------
// A refund's calls

/**
 * The step of a refund's call that changed nothing (`payment.refund_sent`): it names the refund by
 * its key and no card, so no reader of a card's steps takes it for one of the hold's.
 */
export const REFUND_LINE_STEP = 'refundLine'

/**
 * The key of a refund's next call. A call refused for access made nothing, and a provider may answer
 * that key with the refusal for ever, so each such refusal moves on to a new one; a call with no
 * answer keeps its key, so the provider makes the refund once.
 */
export function refundKey(refundId: string, accessRefusals: number): string {
  return accessRefusals === 0 ? refundId : `${refundId}:${accessRefusals + 1}`
}

/**
 * The steps of one refund's calls, by the key each carries. For a select that joins, so that
 * drizzle names the refund's table before its columns.
 */
const callsOfRefund = sql`s.payment_id = ${paymentRefunds.paymentId}
  and s.step = ${REFUND_LINE_STEP}
  and split_part(s.idempotency_key, ':', 1) = ${paymentRefunds.id}`

/** How many of a refund's calls were refused for access (`refundKey`), read with its row. */
export const refundAccessRefusalsSql = sql<number>`(select count(*)::int from ${paymentSteps} s
  where ${callsOfRefund} and s.outcome = 'refused')`

/**
 * True where the refund waits because access is refused: its last call was refused for access. Read
 * with its row, and only for one that is not sent and did not fail.
 */
export const refundWaitsForAccessSql = sql<boolean>`(${paymentRefunds.providerRefundRef} is null
  and ${paymentRefunds.failedAt} is null
  and coalesce((select s.outcome = 'refused' from ${paymentSteps} s
    where ${callsOfRefund} order by s.seq desc limit 1), false))`

/** True where a call of the refund got no answer: it may have been made at the provider. */
export const refundUnansweredSql = sql<boolean>`exists (select 1 from ${paymentSteps} s
  where ${callsOfRefund} and s.outcome = 'unknown')`

/** What a call left as it was. */
export type RefundWait =
  | { readonly kind: 'refused'; readonly code: string; readonly requestId: string | null }
  | { readonly kind: 'unanswered' }
  /** No call was made: whether an earlier one landed can't be read while access is refused. */
  | { readonly kind: 'unread' }

/**
 * A refund that stays to be sent: its call is recorded (a repeat of the same answer under the same key
 * is not), and Restro's team is told once per payment after 30 minutes: of the access that is
 * refused, or, where the provider gives no answer, that the payment is not moving on.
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
    .where(
      and(
        eq(paymentSteps.paymentId, payment.id),
        eq(paymentSteps.step, REFUND_LINE_STEP),
        sql`split_part(${paymentSteps.idempotencyKey}, ':', 1) = ${refundId}`,
      ),
    )
    .orderBy(paymentSteps.seq)
  if (wait.kind !== 'unread') {
    const outcome = wait.kind === 'refused' ? 'refused' : 'unknown'
    const last = steps.at(-1)
    if (last?.key !== key || last.outcome !== outcome) {
      const answer = wait.kind === 'refused' ? wait.code : null
      await stx.tx.insert(paymentSteps).values({
        tenantId: stx.tenantId,
        venueId: stx.venueId,
        paymentId: payment.id,
        holdId: null,
        step: REFUND_LINE_STEP,
        outcome,
        answer,
        idempotencyKey: key,
        lines: null,
        ...stx.provenance,
      })
      steps.push({ outcome, answer, at: await stx.dbNow(), key })
    }
  }
  if (wait.kind === 'unanswered') {
    if (await overdue(stx, unansweredSince(steps))) {
      await tellTeam(stx, locked, PAYMENT_STUCK_KIND, { state: payment.state })
    }
  } else if (await overdue(stx, accessWaitSince(steps))) {
    const requestId = wait.kind === 'refused' ? wait.requestId : null
    await tellTeam(
      stx,
      locked,
      PAYMENT_ACCESS_WAITING_KIND,
      accessDetails(payment, 'refund', requestId),
    )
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
