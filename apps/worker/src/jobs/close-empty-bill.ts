// One try at closing a bill whose items were all paid from the phones (ticket #1465, D221), as a
// waiter clears an empty bill off a table. `reading.record` decided it and holds the table's write
// slot for it; this makes the call, outside any transaction, and `bill.close_ended` records the answer
// and frees the slot.
//
// The answer decides nothing about the bill: the reading job reads the table again right after, and
// that reading does. Every answer but a plain "done" or a refusal is recorded `unknown`. A call that
// got no answer may still land later, after the slot ran out and an order has joined the bill: the POS
// never closes a bill that holds a line, so that order is safe.
//
// A worker that dies here leaves the slot to run out (`closeLeaseSeconds`) and the sweep of the
// orders' slots to free it; the next reading then decides again, and the try stays counted.

import { randomUUID } from 'node:crypto'

import {
  JOB_NAMES,
  OrderSendJobSchema,
  type PosRef,
  prepareJob,
  SERVICE_TIMINGS,
  type ServiceConnector,
  type ServiceContext,
  type ServiceTimings,
  type TableReadJob,
  type WriteOutcome,
} from '@restro/core'
import { applyService, type BILL_CLOSE_OUTCOMES, type FailureFields } from '@restro/core/service'
import type { DbPool } from '@restro/db'

import type { Logger } from '../logger'
import type { Limiter } from '../sync/limiter'
import type { ConnectionBreakers } from './breaker'
import { type Bounded, bounded } from './connection'
import { failureOfError } from './connection-failure'
import type { JobQueue } from './types'

/** The refusal scopes that are the connection's, not the bill's: they pause it at once. */
const LOGIN_SCOPES: ReadonlySet<string> = new Set(['login', 'venue'])

/** What `reading.record` asked for: the bill, and the payment and number the slot is held under. */
export interface CloseToMake {
  readonly bill: PosRef
  readonly table: PosRef
  readonly paymentId: string
  readonly fence: number
}

/** What the reading job hands over of its own surroundings. */
export interface CloseEnvironment {
  readonly pool: DbPool
  readonly log: Logger
  readonly now: () => Date
  /** Sends the order that waited while the bill was being closed, and queues the breaker's probe. */
  readonly queue?: JobQueue | undefined
}

export interface CloseCallDeps {
  readonly connector: ServiceConnector
  readonly context: ServiceContext
  readonly budget: Limiter
  readonly breakers: ConnectionBreakers
  readonly integrationId: string
  readonly timings?: ServiceTimings
}

type Ended = {
  readonly outcome: (typeof BILL_CLOSE_OUTCOMES)[number]
  readonly answer: string | null
}

/** Makes the call and records how it ended. Never throws for what a POS causes. */
export async function closeEmptiedBill(
  env: CloseEnvironment,
  payload: TableReadJob,
  close: CloseToMake,
  deps: CloseCallDeps,
): Promise<Ended> {
  const ended = await call(env, payload, close, deps)
  const { result } = await applyService(
    env.pool,
    {
      type: 'bill.close_ended',
      tableId: payload.tableId,
      paymentId: close.paymentId,
      fence: close.fence,
      ...ended,
    },
    {
      tenantId: payload.tenantId,
      venueId: payload.venueId,
      origin: 'worker',
      actor: { kind: 'integration', integrationId: deps.integrationId },
      jobId: `close-empty-bill-${randomUUID()}`,
    },
  )
  if (result.status === 'refused') {
    env.log.warn({ code: result.code, tableId: payload.tableId }, 'a bill close was not recorded')
  }
  await sendWaitingOrder(env, payload)
  return ended
}

async function call(
  env: CloseEnvironment,
  payload: TableReadJob,
  close: CloseToMake,
  { connector, context, budget, breakers, integrationId, timings = SERVICE_TIMINGS }: CloseCallDeps,
): Promise<Ended> {
  const record = (event: Parameters<ConnectionBreakers['record']>[2]) =>
    breakers.record(env, { tenantId: payload.tenantId, integrationId }, event)
  const began = Date.now()
  let answer: Bounded<WriteOutcome<unknown>>
  try {
    answer = await bounded(budget, timings.writeTimeoutMs, async () => {
      if (connector.closeEmptyBill === undefined) throw new Error('the connector has no such close')
      return connector.closeEmptyBill(context, {
        bill: close.bill,
        table: close.table,
        ref: `close-empty-${randomUUID()}`,
      })
    })
  } catch (error) {
    env.log.warn({ integrationId, tableId: payload.tableId, err: error }, 'closing a bill threw')
    await record({ kind: 'write_timeout', failure: failureOfError(error, Date.now() - began) })
    return { outcome: 'unknown', answer: 'threw' }
  }
  // The call never left: nothing to tell the breaker.
  if (answer.kind === 'no_turn') return { outcome: 'unknown', answer: 'no_turn' }
  const failure = (kind: FailureFields['class']): FailureFields => ({
    class: kind,
    ms: Math.round(Date.now() - began),
  })
  if (answer.kind === 'late') {
    await record({ kind: 'write_timeout', failure: failure('timeout') })
    return { outcome: 'unknown', answer: 'late' }
  }
  const outcome = answer.value
  if (outcome.kind === 'unknown') {
    await record({ kind: 'write_timeout', failure: failure('unknown') })
    return { outcome: 'unknown', answer: 'unknown' }
  }
  if (outcome.kind === 'done') {
    await record({ kind: 'call', ok: true })
    return { outcome: 'done', answer: null }
  }
  const { code, scope } = outcome.refusal
  if (code === 'read_failed') {
    await record({ kind: 'call', ok: false, failure: { class: 'refused', posCode: code } })
  } else if (LOGIN_SCOPES.has(scope)) {
    await record({ kind: 'refused', cause: code, source: 'write' })
  } else if (code !== 'busy') {
    await record({ kind: 'call', ok: true })
  }
  return { outcome: 'refused', answer: code }
}

/** An order sent while the call was in the air waits for the slot: it goes now. */
async function sendWaitingOrder(env: CloseEnvironment, payload: TableReadJob): Promise<void> {
  if (env.queue === undefined) return
  try {
    const job = prepareJob(
      JOB_NAMES.orderSend,
      OrderSendJobSchema.parse({
        tenantId: payload.tenantId,
        venueId: payload.venueId,
        tableId: payload.tableId,
      }),
    )
    await env.queue.send(JOB_NAMES.orderSend, job.data, {
      singletonKey: job.singletonKey,
      ...(job.group === undefined ? {} : { group: job.group }),
    })
  } catch (error) {
    env.log.warn({ tableId: payload.tableId, err: error }, 'an order send could not be queued')
  }
}
