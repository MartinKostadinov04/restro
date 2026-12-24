// "Restro will never charge this payment" (#1290), for the tests of every place that captures: the
// worker's command that writes it, two commands that meet on one payment at the same moment, and a
// provider that lets a test act while it is being read.
import { randomUUID } from 'node:crypto'

import type { PaymentProvider } from '@restro/core'
import { applyService } from '@restro/core/service'
import type { DbPool } from '@restro/db'

import { withOwnerClient } from './database'

export interface CaptureStopsDeps {
  /** Read at each call: the suites open their pool before their tests. */
  readonly pool: () => DbPool
  /** Read at each call: the suites make their venue before their tests. */
  readonly venue: () => { readonly tenantId: string; readonly venueId: string }
  readonly ownerUrl: () => string
}

export function captureStops(deps: CaptureStopsDeps) {
  const asWorker = async (command: Parameters<typeof applyService>[1]) =>
    (
      await applyService(deps.pool(), command, {
        ...deps.venue(),
        origin: 'worker',
        actor: { kind: 'system' },
        jobId: `stop-${randomUUID()}`,
      })
    ).result
  /** The worker's record that the payment is never charged, with why. */
  const stop = (paymentId: string, reason?: 'access_refused' | 'paying_paused') =>
    asWorker({
      type: 'payment.stop_capture',
      paymentId,
      ...(reason === undefined ? {} : { reason }),
    } as Parameters<typeof applyService>[1])
  /** What a worker writes down right before it asks the provider for a card's money. */
  const attempt = (paymentId: string, holdId?: string) =>
    asWorker({
      type: 'payment.step',
      paymentId,
      ...(holdId === undefined ? {} : { holdId }),
      step: 'capture',
      outcome: 'attempting',
      answer: null,
      idempotencyKey: `${paymentId}-race`,
    } as Parameters<typeof applyService>[1])

  /** How many times the payment carries the record. */
  const records = (paymentId: string) =>
    withOwnerClient(deps.ownerUrl(), async (client) => {
      const { rows } = await client.query<{ count: string }>(
        `select count(*) from restro.payment_steps
          where payment_id = $1 and step = 'stopCapture' and outcome = 'done'
            and hold_id is null and idempotency_key is null`,
        [paymentId],
      )
      return Number(rows[0]?.count)
    })

  /**
   * `first` and `second` on connections of their own, both waiting for the payment's row when it is
   * let go, `first` ahead in the line: what each was answered.
   */
  const atTheSameMoment = (
    paymentId: string,
    first: (paymentId: string) => ReturnType<typeof stop>,
    second: (paymentId: string) => ReturnType<typeof stop>,
  ) =>
    withOwnerClient(deps.ownerUrl(), async (client) => {
      await client.query('begin')
      await client.query('select 1 from restro.payments where id = $1 for update', [paymentId])
      const own = await client.query<{ pid: number }>('select pg_backend_pid() as pid')
      const waiting = async (count: number) => {
        for (let tries = 0; tries < 400; tries += 1) {
          // The activity is a snapshot kept for the whole transaction: read it anew each time.
          await client.query('select pg_stat_clear_snapshot()')
          // The row's holder blocks the first one; the first one blocks the second.
          const { rows } = await client.query<{ count: string }>(
            `with recursive line as (
               select $1::int as pid
               union
               select a.pid from pg_stat_activity a join line on line.pid = any(pg_blocking_pids(a.pid))
             ) select count(*) - 1 as count from line`,
            [own.rows[0]?.pid],
          )
          if (Number(rows[0]?.count) >= count) return
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        throw new Error(`${count} commands never waited for the payment`)
      }
      const one = first(paymentId)
      await waiting(1)
      const two = second(paymentId)
      await waiting(2)
      await client.query('commit')
      return Promise.all([one, two])
    })

  return { asWorker, stop, attempt, records, atTheSameMoment }
}

/** `provider`, with `during` run and awaited inside the first reading of a card payment. */
export function duringTheFirstRead(
  provider: PaymentProvider,
  during: () => Promise<unknown>,
): PaymentProvider {
  let read = false
  return new Proxy(provider, {
    get(target, name) {
      const value = Reflect.get(target, name, target)
      if (typeof value !== 'function') return value
      if (name !== 'readPayment') return value.bind(target)
      return async (...args: Parameters<PaymentProvider['readPayment']>) => {
        if (!read) {
          read = true
          await during()
        }
        return provider.readPayment(...args)
      }
    },
  })
}
