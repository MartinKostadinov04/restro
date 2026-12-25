// The refund job (the 11-18 refund decision, 148; D110 and D125): the only place in Restro that
// calls the payment provider's refund step, `refundLine`, and only for a refund row a person's
// "Not served" tap wrote first through `applyService` (`payment.refund_line`).
//
//   payment-refund-tick  every minute: for each refund of ours that is not final,
//     1. not yet asked of the provider: check Restro's own bounds once more (`refundBoundsProblem`:
//        a payment Restro captured, at most what the POS closed the line for, once per line), call
//        `refundLine` with the refund row's id as the idempotency key, and record the answer
//        (`payment.refund_sent`): the provider's id of the refund, or "did not go through". A
//        timeout is `unknown`: the next run asks again with the same key, so a retry can never pay
//        twice. A refusal of Restro's access is no failure either (#1290): the next run asks under a
//        new key, until access is back or the venue's removal of Restro is recorded. That call made
//        nothing, but an earlier one may have, even one Restro has no record of, so the provider's
//        refunds are always read before a new key is used;
//     2. asked: read the payment and its refunds back from the provider and record them
//        (`payment.observe`), which is the only thing that makes the refund "refunded" (D72: no
//        local success).
//
// It never blocks a refund staff confirmed. The nightly alarm (`refund-tripwire.ts`) blocks
// nothing at all. What stops new taps is the route being switched off, and only a stray refund (one
// made with Restro's key that has no row of ours) does that; a row already written is sent even
// then. Nothing here logs an amount, a provider id or a key.
//
// One run at a time per worker (`retryLimit: 0`, ticks do not overlap for long): two runs asking
// for one row use the same key, and the provider refunds once.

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
    | { readonly outcome: 'unanswered' | 'unread' },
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
    listed: refunds.value.some((refund) => refund.restroRefundId === row.refundId),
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
  for (const row of await pendingRefunds(env.pool)) {
    const provider = deps.providers.get(row.providerKind)
    if (provider === undefined) {
      waiting += 1
      continue
    }
    try {
      let current = row
      if (row.providerRefundRef === null) {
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
        if (row.readFirst) {
          // An earlier call may have made it: a new key would make it a second time.
          const read = await readBack(env, provider, row)
          if (read === null) {
            if (await recordNotSent(env, row, { outcome: 'unread' })) failed += 1
            else waiting += 1
            continue
          }
          if (read.listed) {
            if (read.recorded) readBackCount += 1
            else waiting += 1
            continue
          }
        }
        const answer = await provider.refundLine({
          accountRef: providerRef(row.accountRef),
          paymentRef: providerRef(row.providerPaymentRef),
          paymentId: PaymentIdSchema.parse(row.paymentId),
          refundId: idSchema('rf').parse(row.refundId),
          amountMinor: row.amountMinor,
          idempotencyKey: row.idempotencyKey,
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
            const read = await readBack(env, provider, row)
            if (read === null) {
              // What is left is not known yet: the same key asks again, and the wait's clock runs.
              await recordNotSent(env, row, { outcome: 'unanswered' })
              waiting += 1
              continue
            }
            if (read.listed) {
              if (read.recorded) readBackCount += 1
              else waiting += 1
              continue
            }
          }
          const { code, trace } = answer.refusal
          const requestId = trace?.requestId ?? null
          if (await recordNotSent(env, row, { outcome: 'failed', code, requestId })) failed += 1
          else waiting += 1
          continue
        }
        const { result } = await applyService(
          env.pool,
          {
            type: 'payment.refund_sent',
            refundId: row.refundId,
            outcome: 'sent',
            providerRefundRef: answer.result.ref.provider,
          },
          as(row, env),
        )
        if (result.status !== 'accepted') {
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
