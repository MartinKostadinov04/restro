// The nightly backup read of refunds (#503; core's `refund-nightly.ts` says when and what).
//
//   payment-refund-nightly  every hour: for each venue whose service day ended two hours ago, read
//     back every payment the night captured (each card of a group payment on its own), and for 60
//     days every one with a refund nobody knows the end of (#1412), with the seam's two reads,
//     `readPayment` and `readRefunds`, and record the reading through
//     `payment.observe` (`check: 'nightly'`), as a notice's reading is recorded. A refund no notice
//     told Restro of then reaches the owners; nothing here moves money and no new provider call is
//     made.
//
// An incomplete reading concludes nothing (rule 6): it is logged and the payment is left as it is;
// the notices remain the way refunds arrive, and this read is only their backup. Nothing here logs
// an amount, a provider id or a key.
//
// One run at a time per worker (`retryLimit: 0`): a reading recorded after a newer one changes the
// rows only by the provider's ids, and the next notice or read puts the total right.

import { JOB_NAMES, type PaymentProvider, providerRef } from '@restro/core'
import { applyService, type NightlyRefundRead, nightlyRefundReads } from '@restro/core/service'
import type { DbPool } from '@restro/db'

import { describeError } from '../errors'
import type { Logger } from '../logger'
import { defineJob, type JobDefinition } from './types'

export interface NightlyRefundDeps {
  readonly providers: ReadonlyMap<string, Pick<PaymentProvider, 'readPayment' | 'readRefunds'>>
}

/** What one run did, for the log. */
export interface NightlyRefundResult {
  /** Readings recorded, changed or not. */
  readonly read: number
  /** Readings that changed something (a refund found, confirmed or marked failed). */
  readonly changed: number
  /** Readings that could not be made or recorded: incomplete, refused or failed. */
  readonly unread: number
}

interface Env {
  readonly pool: DbPool
  readonly log: Logger
  readonly jobId: string
  readonly now: () => Date
}

/** Reads one provider payment and its refunds back and records them; `unread` when it could not. */
async function readOne(
  env: Env,
  provider: Pick<PaymentProvider, 'readPayment' | 'readRefunds'>,
  row: NightlyRefundRead,
): Promise<'changed' | 'unchanged' | 'unread'> {
  const about = { paymentId: row.paymentId, holdId: row.holdId, serviceDate: row.serviceDate }
  const account = providerRef(row.accountRef)
  const paymentRef = providerRef(row.providerPaymentRef)
  const payment = await provider.readPayment(account, paymentRef)
  if (!payment.complete) {
    env.log.warn({ ...about, reason: payment.reason }, 'the nightly read could not read a payment')
    return 'unread'
  }
  const refunds = await provider.readRefunds(account, paymentRef)
  if (!refunds.complete) {
    env.log.warn(
      { ...about, reason: refunds.reason },
      "the nightly read could not read a payment's refunds",
    )
    return 'unread'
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
        pending: refund.pending,
        ...(refund.restroRefundId === undefined ? {} : { restroRefundId: refund.restroRefundId }),
      })),
      // A card of a group payment has nowhere to keep a dispute (`payment.observe` refuses one): its
      // refunds are what this read is for, and a dispute still arrives by its notice.
      dispute: row.holdId === null ? payment.value.dispute : null,
      disputeDueAt: row.holdId === null ? payment.value.disputeDueAt : null,
      check: 'nightly',
    },
    {
      tenantId: row.tenantId,
      venueId: row.venueId,
      origin: 'worker',
      actor: { kind: 'system' },
      jobId: env.jobId,
      via: 'worker',
    },
  )
  if (result.status !== 'accepted') {
    env.log.warn({ ...about, code: result.code }, "the nightly read's reading was refused")
    return 'unread'
  }
  if (typeof result.details.refundsUnmatched === 'number' && result.details.refundsUnmatched > 0) {
    env.log.warn(about, "a refund row doesn't match the provider's list; it was left as it is")
  }
  return result.details.changed === true ? 'changed' : 'unchanged'
}

/** One run over every venue whose night is due now. Never throws for what a provider causes. */
export async function runNightlyRefundRead(
  env: Env,
  deps: NightlyRefundDeps,
): Promise<NightlyRefundResult> {
  let read = 0
  let changed = 0
  let unread = 0
  for (const row of await nightlyRefundReads(env.pool, env.now())) {
    const provider = deps.providers.get(row.providerKind)
    if (provider === undefined) {
      unread += 1
      continue
    }
    try {
      const outcome = await readOne(env, provider, row)
      if (outcome === 'unread') unread += 1
      else {
        read += 1
        if (outcome === 'changed') changed += 1
      }
    } catch (error) {
      env.log.warn(
        { paymentId: row.paymentId, holdId: row.holdId, err: describeError(error) },
        'the nightly read of a payment failed',
      )
      unread += 1
    }
  }
  return { read, changed, unread }
}

/** `payment-refund-nightly`: the backup read of each venue's night, hourly. */
export function createNightlyRefundJob(deps: NightlyRefundDeps): JobDefinition {
  return defineJob({
    name: JOB_NAMES.paymentRefundNightly,
    // At minute 0: each venue is due on exactly one tick, the one inside its two-to-three-hour window.
    schedule: { cron: '0 * * * *', tz: 'Europe/Sofia' },
    options: {
      queue: {
        retryLimit: 0,
        expireInSeconds: 50 * 60,
        retentionSeconds: 60 * 60,
        deleteAfterSeconds: 24 * 60 * 60,
      },
    },
    async handler(jobs, context) {
      const jobId = `payment-refund-nightly-${jobs[0]?.id ?? context.workerId}`
      const result = await runNightlyRefundRead(
        { pool: context.pool, log: context.log, jobId, now: () => new Date() },
        deps,
      )
      if (result.read + result.unread > 0)
        context.log.info({ ...result }, JOB_NAMES.paymentRefundNightly)
    },
  })
}
