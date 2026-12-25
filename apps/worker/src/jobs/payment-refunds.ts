// The refund job (the 11-18 refund decision, 148; D110 and D125): the only place in Restro that
// calls the payment provider's refund step, `refundLine`, and only for a refund row a person's
// "Not served" tap wrote first through `applyService` (`payment.refund_line`).
//
//   payment-refund-tick  every minute: for each refund of ours that is not final,
//     1. the provider has not named it yet: where a call was begun before (#1290), or it was asked
//        over an hour ago, read the provider's refunds first. One that is there is recorded and
//        nothing is sent; where they can't be read nothing is sent either. Then check Restro's own
//        bounds once more (`refundBoundsProblem`: a payment Restro captured, at most what the POS
//        closed the line for, once per line), say that a call is about to be made (which records
//        the first, and tells whether another worker has called since this run took its list: then
//        none is made), call `refundLine` with the refund row's id as the idempotency key, and
//        record the answer (`payment.refund_sent`): the provider's id of the refund, or "did not go
//        through". A timeout is `unknown`: the next run asks again with the same key. The key alone
//        is not enough, because a provider may forget it after a day; the list alone is not either,
//        because a refund just made may not be on it yet. A refusal of Restro's access is no
//        failure either: the next run asks under a new key, until access is back or the venue's
//        removal of Restro is recorded. Restro's team hears of a refund key that is refused
//        (`../payments/refund-key.ts`);
//     2. named: read the payment and its refunds back from the provider and record them
//        (`payment.observe`), which is the only thing that makes the refund "refunded" (D72: no
//        local success).
//
// It never blocks a refund staff confirmed. The nightly alarm (`refund-tripwire.ts`) blocks
// nothing at all. What stops new taps is the route being switched off, and only a stray refund (one
// made with Restro's key that has no row of ours) does that; a row already written is sent even
// then. Nothing here logs an amount, a provider id or a key.
//
// One run at a time per worker (`retryLimit: 0`, ticks do not overlap for long): two runs asking
// for one row at the same moment use the same key, and the provider refunds once; one that asks later
// is told of the other's call before it makes its own (`mayCall`).

import {
  idSchema,
  JOB_NAMES,
  PaymentIdSchema,
  type PaymentProvider,
  providerRef,
} from '@restro/core'
import {
  applyService,
  type PendingRefund,
  pendingRefunds,
  refundBoundsProblem,
  wholeCardRefundProblem,
} from '@restro/core/service'
import type { DbPool } from '@restro/db'

import { describeError } from '../errors'
import type { Logger } from '../logger'
import { RefundKeyAnswers, settleRefundKeys } from '../payments/refund-key'
import { refusalFields } from '../payments/refusal-log'
import { defineJob, type JobDefinition } from './types'

export interface PaymentRefundDeps {
  readonly providers: ReadonlyMap<string, PaymentProvider>
}

/** What one run did, for the log. */
export interface RefundRunResult {
  readonly sent: number
  readonly failed: number
  readonly readBack: number
  readonly waiting: number
}

interface Env {
  readonly pool: DbPool
  readonly log: Logger
  readonly jobId: string
}

const as = (row: PendingRefund, env: Env) => ({
  tenantId: row.tenantId,
  venueId: row.venueId,
  origin: 'worker' as const,
  actor: { kind: 'system' as const },
  jobId: env.jobId,
  via: 'worker' as const,
})

/**
 * Records a refund the provider did not make (`failed`: the code is a word, never the provider's
 * message), or one that stays to be sent. True where it is now recorded as not gone through.
 */
async function recordNotSent(
  env: Env,
  row: PendingRefund,
  answer:
    | { readonly outcome: 'failed'; readonly code: string; readonly requestId?: string | null }
    | { readonly outcome: 'unanswered' | 'listed' | 'unread' },
): Promise<boolean> {
  const { result } = await applyService(
    env.pool,
    {
      type: 'payment.refund_sent',
      refundId: row.refundId,
      idempotencyKey: row.idempotencyKey,
      ...answer,
    },
    as(row, env),
  )
  return result.status === 'accepted' && result.details?.waiting !== true
}

/** Records the provider's id of a refund it made. */
async function recordSent(
  env: Env,
  row: PendingRefund,
  providerRefundRef: string,
): Promise<boolean> {
  const { result } = await applyService(
    env.pool,
    { type: 'payment.refund_sent', refundId: row.refundId, outcome: 'sent', providerRefundRef },
    as(row, env),
  )
  return result.status === 'accepted'
}

/**
 * Says that a call of the refund is about to be made, and whether it may be. Not without that record;
 * not under a key another worker has moved on from; and not where this run took its call for the first
 * and it no longer is: that needs a read, which the next run makes.
 */
async function mayCall(env: Env, row: PendingRefund): Promise<boolean> {
  const { result } = await applyService(
    env.pool,
    {
      type: 'payment.refund_sent',
      refundId: row.refundId,
      idempotencyKey: row.idempotencyKey,
      outcome: 'attempting',
    },
    as(row, env),
  )
  return (
    result.status === 'accepted' &&
    result.details?.nextKey === row.idempotencyKey &&
    (row.readFirst || result.details.changed === true)
  )
}

/**
 * Reads the payment and its refunds back and records them: the refund is "refunded" only from here.
 * `listed` says whether the provider's list holds this refund, made by a call whose answer was lost.
 */
async function readBack(
  env: Env,
  provider: PaymentProvider,
  row: PendingRefund,
): Promise<{ readonly recorded: boolean; readonly listed: boolean } | null> {
  const account = providerRef(row.accountRef)
  const paymentRef = providerRef(row.providerPaymentRef)
  const payment = await provider.readPayment(account, paymentRef)
  if (!payment.complete) {
    env.log.warn({ refundId: row.refundId }, 'a refund could not be read back: payment unread')
    return null
  }
  const refunds = await provider.readRefunds(account, paymentRef)
  if (!refunds.complete) {
    env.log.warn({ refundId: row.refundId }, 'a refund could not be read back: refunds unread')
    return null
  }
  const made = refunds.value.find((refund) => refund.restroRefundId === row.refundId)
  if (row.origin === 'share_ended' && row.providerRefundRef === null && made?.failed === false) {
    // A whole card's refund can't be confirmed yet (#1290: `payment_refunds_line` keeps
    // `confirmed_at` for a line's), so the reading below is not recorded for it. Its name is, as the
    // lost answer would have done.
    return { recorded: await recordSent(env, row, made.ref.provider), listed: true }
  }
  const { result } = await applyService(
    env.pool,
    {
      type: 'payment.observe',
      paymentId: row.paymentId,
      providerKind: row.providerKind,
      providerPaymentRef: row.providerPaymentRef,
      capturedMinor: payment.value.capturedMinor,
      refunds: refunds.value.map((refund) => ({
        ref: refund.ref.provider,
        amountMinor: refund.amountMinor,
        failed: refund.failed,
        ...(refund.restroRefundId === undefined ? {} : { restroRefundId: refund.restroRefundId }),
      })),
      dispute: payment.value.dispute,
      disputeDueAt: payment.value.disputeDueAt,
    },
    as(row, env),
  )
  return {
    recorded: result.status === 'accepted',
    listed: made !== undefined,
  }
}

/**
 * `readBack` for a refund the provider has not named: one that throws says as little as one the
 * provider answered in part, and the wait's clock runs for both.
 */
async function lookFor(
  env: Env,
  provider: PaymentProvider,
  row: PendingRefund,
): Promise<Awaited<ReturnType<typeof readBack>>> {
  try {
    return await readBack(env, provider, row)
  } catch (error) {
    env.log.warn(
      { refundId: row.refundId, err: describeError(error) },
      'a refund could not be read back',
    )
    return null
  }
}

/** One run over every refund of ours that is not final. Never throws for what a provider causes. */
export async function runPaymentRefunds(
  env: Env,
  deps: PaymentRefundDeps,
): Promise<RefundRunResult> {
  let sent = 0
  let failed = 0
  let readBackCount = 0
  let waiting = 0
  const keyAnswers = new RefundKeyAnswers()
  for (const row of await pendingRefunds(env.pool)) {
    const provider = deps.providers.get(row.providerKind)
    if (provider === undefined) {
      waiting += 1
      continue
    }
    try {
      let current = row
      if (row.providerRefundRef === null) {
        // Before the bounds too: a refund that may have been made is not failed unread.
        if (row.readFirst) {
          const read = await lookFor(env, provider, row)
          if (read === null) {
            if (await recordNotSent(env, row, { outcome: 'unread' })) failed += 1
            else waiting += 1
            continue
          }
          if (read.listed) {
            if (read.recorded) readBackCount += 1
            else {
              await recordNotSent(env, row, { outcome: 'listed' })
              waiting += 1
            }
            continue
          }
        }
        // Restro's own bounds, once more, in one place. The row's own amount is in the unsent total.
        const card = {
          state: row.state,
          providerPaymentRef: row.providerPaymentRef,
          capturedMinor: row.capturedMinor,
          refundedMinor: row.refundedMinor,
          serviceDate: row.serviceDate,
        }
        const unsentMinor = Math.max(0, row.unsentMinor - row.amountMinor)
        const problem =
          row.origin === 'share_ended'
            ? // A card's whole capture given back before any close (D202, #1068): no line.
              wholeCardRefundProblem({
                card,
                amountMinor: row.amountMinor,
                unsentMinor,
                serviceDate: row.refundServiceDate,
              })
            : refundBoundsProblem({
                payment: card,
                line: { closedMinor: row.closedMinor, closedQuantity: row.closedQuantity },
                amountMinor: row.amountMinor,
                unsentMinor,
                // The day the staff tapped: a refund confirmed is never held back by the clock.
                serviceDate: row.refundServiceDate,
              })
        if (problem !== null) {
          env.log.warn({ refundId: row.refundId, problem }, 'a refund is outside its bounds')
          if (await recordNotSent(env, row, { outcome: 'failed', code: problem })) failed += 1
          continue
        }
        if (!provider.capabilities.lineRefund) {
          env.log.warn(
            { refundId: row.refundId, code: 'not_supported' },
            'the provider offers no line refund here',
          )
          if (await recordNotSent(env, row, { outcome: 'failed', code: 'not_supported' })) {
            failed += 1
          }
          continue
        }
        if (!(await mayCall(env, row))) {
          waiting += 1
          continue
        }
        const answer = await provider
          .refundLine({
            accountRef: providerRef(row.accountRef),
            paymentRef: providerRef(row.providerPaymentRef),
            paymentId: PaymentIdSchema.parse(row.paymentId),
            refundId: idSchema('rf').parse(row.refundId),
            amountMinor: row.amountMinor,
            idempotencyKey: row.idempotencyKey,
          })
          .catch((error: unknown) => {
            // A call that threw may have landed, as one that got no answer.
            env.log.warn(
              { refundId: row.refundId, err: describeError(error) },
              'the refund call threw',
            )
            return { kind: 'unknown' as const }
          })
        if (answer.kind === 'unknown') {
          // No answer is not "no": the same key asks again next run, and the provider refunds once.
          env.log.warn(
            { refundId: row.refundId },
            'a refund got no final answer; asked again next run',
          )
          await recordNotSent(env, row, { outcome: 'unanswered' })
          waiting += 1
          continue
        }
        if (answer.kind === 'refused') {
          env.log.warn(
            { refundId: row.refundId, ...refusalFields(answer.refusal) },
            'the provider refused a refund',
          )
          if (answer.refusal.code === 'amount_above_remaining') {
            // Something went back that Restro did not know of: read it first, so that the next try
            // asks for what is left. The list may also show this very refund.
            const read = await lookFor(env, provider, row)
            if (read?.listed && read.recorded) {
              readBackCount += 1
              continue
            }
            if (read === null || read.listed) {
              // What is left is not known yet (`unanswered`), or the refund is there and could not be
              // recorded (`listed`): the key stays, and the wait's clock runs.
              await recordNotSent(env, row, { outcome: read === null ? 'unanswered' : 'listed' })
              waiting += 1
              continue
            }
          }
          const { code, trace } = answer.refusal
          if (code === 'access_lost') keyAnswers.refusedOne(row)
          const requestId = trace?.requestId ?? null
          if (await recordNotSent(env, row, { outcome: 'failed', code, requestId })) failed += 1
          else waiting += 1
          continue
        }
        keyAnswers.tookOne(row)
        if (!(await recordSent(env, row, answer.result.ref.provider))) {
          waiting += 1
          continue
        }
        sent += 1
        current = { ...row, providerRefundRef: answer.result.ref.provider }
      }
      if ((await readBack(env, provider, current))?.recorded === true) readBackCount += 1
      else waiting += 1
    } catch (error) {
      env.log.warn({ refundId: row.refundId, err: describeError(error) }, 'a refund step failed')
      waiting += 1
    }
  }
  try {
    await settleRefundKeys(env, deps.providers, keyAnswers)
  } catch (error) {
    env.log.error({ err: describeError(error) }, 'the refund key’s alert could not be settled')
  }
  return { sent, failed, readBack: readBackCount, waiting }
}

/** `payment-refund-tick`: sends and reads back Restro's own refunds, every minute. */
export function createPaymentRefundJob(deps: PaymentRefundDeps): JobDefinition {
  return defineJob({
    name: JOB_NAMES.paymentRefundTick,
    schedule: { cron: '* * * * *', tz: 'Europe/Sofia' },
    options: {
      queue: {
        retryLimit: 0,
        expireInSeconds: 120,
        retentionSeconds: 10 * 60,
        deleteAfterSeconds: 60 * 60,
      },
    },
    async handler(jobs, context) {
      const jobId = `payment-refund-${jobs[0]?.id ?? context.workerId}`
      const result = await runPaymentRefunds({ pool: context.pool, log: context.log, jobId }, deps)
      context.log.debug({ ...result }, JOB_NAMES.paymentRefundTick)
    },
  })
}
