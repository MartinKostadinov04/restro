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
//   One the provider holds (#1398), ours or made outside Restro, is read again once an hour at most,
//   after these (`held-refunds.ts`).
//
// It never blocks a refund staff confirmed. The nightly alarm (`refund-tripwire.ts`) blocks
// nothing at all. What stops new taps is the route being switched off, and only a stray refund (one
// made with Restro's key that has no row of ours) does that; a row already written is sent even
// then. Nothing here logs an amount, a provider id or a key.
//
// A refund that has to wait holds back no other (#1290): a run goes through all of them a page at a
// time, for at most `RUN_BUDGET_MS`, and the next run goes on where it stopped (`RefundProgress`).
// One that was sent and is still not read back after a day is told to Restro's team once
// (`payment.refund_unread`), and goes on being read. Those that nothing can be asked about are counted
// and logged, once after a start and again when their number changes.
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
  type RefundBlocked,
  type RefundPlace,
  refundBoundsProblem,
  wholeCardRefundProblem,
} from '@restro/core/service'
import type { DbPool } from '@restro/db'

import { describeError } from '../errors'
import type { Logger } from '../logger'
import { RefundKeyAnswers, settleRefundKeys } from '../payments/refund-key'
import { refusalFields } from '../payments/refusal-log'
import { type HeldRefundTimes, readHeldRefunds } from './held-refunds'
import { callIdOf } from './payment-account'
import { defineJob, type JobDefinition } from './types'

export interface PaymentRefundDeps {
  readonly providers: ReadonlyMap<string, PaymentProvider>
}

/** Why nothing can be asked about a refund, as the log says it. */
type CantAsk = RefundBlocked | 'no_adapter'

/** What one run leaves to the next. Kept in the worker's memory only: a restart begins anew. */
export interface RefundProgress {
  /**
   * Where the last run stopped: after this refund, or null where it came through all of them; the
   * first run after a start begins with the oldest.
   */
  after: RefundPlace | null
  /** How many refunds the log last named for each reason nothing can be asked about them. */
  warned?: ReadonlyMap<CantAsk, number>
  /** When each card with a refund the provider holds is read next. */
  heldTimes?: HeldRefundTimes
}

/**
 * How long a run goes on to a next refund. Well under the queue's 120 seconds, so that the calls of
 * the last one still fit; one refund is always handled, however slow the run before it was.
 */
const RUN_BUDGET_MS = 45_000

/** How many refunds that nothing can be asked about a run's log line names. */
const BLOCKED_NAMED = 10

/** What one run did, for the log. */
export type RefundRunResult = Readonly<
  Record<'sent' | 'failed' | 'unknown' | 'readBack' | 'waiting', number>
>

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
 * message), or one that stays to be sent. Says how it is recorded to have ended: not gone through, or
 * that nobody knows (Restro was removed from the account after a call that nothing answered, #1290);
 * null where it still waits.
 */
async function recordNotSent(
  env: Env,
  row: PendingRefund,
  answer:
    | { readonly outcome: 'failed'; readonly code: string; readonly requestId?: string | null }
    | { readonly outcome: 'unanswered'; readonly requestId: string | null }
    | { readonly outcome: 'listed' | 'unread' },
): Promise<'failed' | 'unknown' | null> {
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
  if (result.status !== 'accepted' || result.details?.waiting === true) return null
  return result.details?.unknown === true ? 'unknown' : 'failed'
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
 * `listed` says whether the provider's list holds this refund, made by a call whose answer was lost;
 * `earlier` whether it holds one asked for before it that nobody knew the end of, and that one did not
 * fail.
 */
async function readBack(
  env: Env,
  provider: PaymentProvider,
  row: PendingRefund,
): Promise<{
  readonly recorded: boolean
  readonly listed: boolean
  readonly earlier: boolean
} | null> {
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
        pending: refund.pending,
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
    earlier: refunds.value.some(
      ({ failed, restroRefundId }) =>
        !failed && restroRefundId !== undefined && row.earlierUnknown.includes(restroRefundId),
    ),
  }
}

/**
 * `readBack` for a refund whose result isn't known: one that throws says as little as one the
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

/**
 * Tells Restro's team that a refund sent a day ago was never read back. Asked after the refund's own
 * reading, whatever came of it: core looks again, and says nothing of one that is on record by now.
 */
async function sayUnread(env: Env, row: PendingRefund): Promise<void> {
  try {
    await applyService(
      env.pool,
      { type: 'payment.refund_unread', refundId: row.refundId },
      as(row, env),
    )
  } catch (error) {
    env.log.error(
      { refundId: row.refundId, err: describeError(error) },
      'a refund that was never read back could not be told of',
    )
  }
}

/** Sends one refund, where it is not sent, and reads it back. Counts in `did` what came of it. */
async function runOne(
  env: Env,
  provider: PaymentProvider,
  row: PendingRefund,
  keyAnswers: RefundKeyAnswers,
  did: Record<keyof RefundRunResult, number>,
): Promise<void> {
  let current = row
  if (row.providerRefundRef === null) {
    // Before the bounds too: a refund that may have been made is not failed unread.
    if (row.readFirst) {
      const read = await lookFor(env, provider, row)
      if (read === null) {
        const ended = await recordNotSent(env, row, { outcome: 'unread' })
        if (ended === 'unknown') {
          env.log.warn(
            { refundId: row.refundId },
            'a refund ended with nobody knowing whether it went through',
          )
        }
        did[ended ?? 'waiting'] += 1
        return
      }
      if (read.listed) {
        if (read.recorded) did.readBack += 1
        else {
          await recordNotSent(env, row, { outcome: 'listed' })
          did.waiting += 1
        }
        return
      }
      if (read.earlier) {
        // The guest has this money already (#1290). The reading just ended this refund, unless a call
        // of it is open too: then it waits, and Restro's team is told.
        env.log.warn(
          { refundId: row.refundId },
          'a refund is not sent: an earlier one of the same money went through',
        )
        did[(await recordNotSent(env, row, { outcome: 'listed' })) ?? 'waiting'] += 1
        return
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
      if (await recordNotSent(env, row, { outcome: 'failed', code: problem })) did.failed += 1
      return
    }
    if (!provider.capabilities.lineRefund) {
      env.log.warn(
        { refundId: row.refundId, code: 'not_supported' },
        'the provider offers no line refund here',
      )
      if (await recordNotSent(env, row, { outcome: 'failed', code: 'not_supported' })) {
        did.failed += 1
      }
      return
    }
    if (!(await mayCall(env, row))) {
      did.waiting += 1
      return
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
        env.log.warn({ refundId: row.refundId, err: describeError(error) }, 'the refund call threw')
        return { kind: 'unknown' as const, reason: 'threw' }
      })
    if (answer.kind === 'unknown') {
      // No answer is not "no": the same key asks again next run, and the provider refunds once.
      env.log.warn({ refundId: row.refundId }, 'a refund got no final answer; asked again next run')
      await recordNotSent(env, row, { outcome: 'unanswered', requestId: callIdOf(answer) })
      did.waiting += 1
      return
    }
    if (answer.kind === 'refused') {
      env.log.warn(
        { refundId: row.refundId, ...refusalFields(answer.refusal) },
        'the provider refused a refund',
      )
      const requestId = callIdOf(answer)
      if (answer.refusal.code === 'amount_above_remaining') {
        // Something went back that Restro did not know of: read it first, so that the next try
        // asks for what is left. The list may also show this very refund.
        const read = await lookFor(env, provider, row)
        if (read?.listed && read.recorded) {
          did.readBack += 1
          return
        }
        if (read === null || read.listed) {
          // What is left is not known yet (`unanswered`), or the refund is there and could not be
          // recorded (`listed`): the key stays, and the wait's clock runs.
          await recordNotSent(
            env,
            row,
            read === null ? { outcome: 'unanswered', requestId } : { outcome: 'listed' },
          )
          did.waiting += 1
          return
        }
      }
      const { code } = answer.refusal
      if (code === 'access_lost') keyAnswers.refusedOne(row)
      if (await recordNotSent(env, row, { outcome: 'failed', code, requestId })) did.failed += 1
      else did.waiting += 1
      return
    }
    keyAnswers.tookOne(row)
    if (!(await recordSent(env, row, answer.result.ref.provider))) {
      did.waiting += 1
      return
    }
    did.sent += 1
    current = { ...row, providerRefundRef: answer.result.ref.provider }
  }
  const read = await lookFor(env, provider, current)
  if (read?.recorded === true) {
    did.readBack += 1
    return
  }
  // Core ends it where Restro was removed from the account: nothing can be read there any more.
  const ended = read === null ? await recordNotSent(env, current, { outcome: 'unread' }) : null
  if (ended === 'unknown') {
    env.log.warn(
      { refundId: row.refundId },
      'a refund ended with nobody knowing whether it went through',
    )
  }
  did[ended ?? 'waiting'] += 1
}

/**
 * One run over the refunds of ours that are not final. Never throws for what a provider causes.
 * `progress` carries on from the last run; `budgetMs` is how long this one goes on to a next refund.
 */
export async function runPaymentRefunds(
  env: Env,
  deps: PaymentRefundDeps,
  progress: RefundProgress = { after: null },
  budgetMs: number = RUN_BUDGET_MS,
): Promise<RefundRunResult> {
  const did = { sent: 0, failed: 0, unknown: 0, readBack: 0, waiting: 0 }
  const keyAnswers = new RefundKeyAnswers()
  const blocked = new Map<CantAsk, { count: number; refundIds: string[] }>()
  const cantAsk = (reason: CantAsk, refundId: string) => {
    did.waiting += 1
    const said = blocked.get(reason) ?? { count: 0, refundIds: [] }
    said.count += 1
    if (said.refundIds.length < BLOCKED_NAMED) said.refundIds.push(refundId)
    blocked.set(reason, said)
  }
  const startedAt = performance.now()
  let stopped = false
  for await (const entry of pendingRefunds(env.pool, { from: progress.after })) {
    if ('blocked' in entry) {
      cantAsk(entry.blocked, entry.place.refundId)
    } else {
      const row = entry.refund
      const provider = deps.providers.get(row.providerKind)
      if (provider === undefined) cantAsk('no_adapter', row.refundId)
      else {
        try {
          await runOne(env, provider, row, keyAnswers, did)
        } catch (error) {
          env.log.warn(
            { refundId: row.refundId, err: describeError(error) },
            'a refund step failed',
          )
          did.waiting += 1
        }
      }
      if (row.unreadForADay) await sayUnread(env, row)
    }
    progress.after = entry.place
    if (performance.now() - startedAt >= budgetMs) {
      stopped = true
      break
    }
  }
  if (!stopped) progress.after = null
  // They stay for good where their venue is deleted, so a line a run would bury other warnings. A run
  // that was stopped saw only some of them: it can show that there are more than was said, never less.
  const warned = new Map(stopped ? progress.warned : [])
  for (const [reason, said] of blocked) {
    const before = progress.warned?.get(reason) ?? 0
    if (stopped ? said.count > before : said.count !== before) {
      env.log.warn({ reason, ...said }, 'refunds that can’t be sent or read')
    }
    warned.set(reason, stopped ? Math.max(said.count, before) : said.count)
  }
  progress.warned = warned
  progress.heldTimes ??= new Map()
  try {
    const held = await readHeldRefunds(
      env,
      deps,
      progress.heldTimes,
      () => performance.now() - startedAt < budgetMs,
    )
    did.readBack += held.read
    did.waiting += held.unread
  } catch (error) {
    env.log.error({ err: describeError(error) }, 'the refunds a provider holds could not be read')
  }
  try {
    await settleRefundKeys(env, deps.providers, keyAnswers)
  } catch (error) {
    env.log.error({ err: describeError(error) }, 'the refund key’s alert could not be settled')
  }
  return did
}

/** `payment-refund-tick`: sends and reads back Restro's own refunds, every minute. */
export function createPaymentRefundJob(deps: PaymentRefundDeps): JobDefinition {
  const progress: RefundProgress = { after: null }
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
      const env = { pool: context.pool, log: context.log, jobId }
      const result = await runPaymentRefunds(env, deps, progress)
      context.log.debug({ ...result }, JOB_NAMES.paymentRefundTick)
    },
  })
}
