// What a payment keeps about why it stopped (#1290), for the worker's suites: why it could not be
// ended after a removal, and the provider's own id of each call.

import type { PaymentProvider, PaymentWriteOutcome } from '@restro/core'

type Query = <Row extends object>(sql: string, params?: unknown[]) => Promise<Row[]>

/** Why Restro could not end the payment by itself, as its record says it, oldest first. */
export function notEndedOf(query: Query) {
  return async (paymentId: string): Promise<string[]> =>
    (
      await query<{ reason: string }>(
        `select reason from restro.log_entries
          where payment_id = $1 and kind = 'payment.not_ended' order by seq`,
        [paymentId],
      )
    ).map((row) => row.reason)
}

/** Each recorded step that keeps the provider's id of its call, as `step:outcome:id`, in order. */
export function requestIdsOf(query: Query) {
  return async (paymentId: string): Promise<string[]> =>
    (
      await query<{ said: string }>(
        `select step || ':' || outcome || ':' || request_id as said from restro.payment_steps
          where payment_id = $1 and request_id is not null order by seq`,
        [paymentId],
      )
    ).map((row) => row.said)
}

/**
 * `provider` as one that names its answers: a write it answers carries an id of its own, one that
 * got no answer carries none. `named` lists the ones it gave, as `requestIdsOf` reads them.
 */
export function namingCalls(provider: PaymentProvider) {
  const named: string[] = []
  const naming =
    <R, T>(step: string, write: (request: R) => Promise<PaymentWriteOutcome<T>>) =>
    async (request: R): Promise<PaymentWriteOutcome<T>> => {
      const outcome = await write(request)
      if (outcome.kind === 'unknown') return outcome
      const requestId = `req_Call${named.length + 1}`
      named.push(`${step}:${outcome.kind}:${requestId}`)
      if (outcome.kind === 'done') return { ...outcome, requestId }
      const trace = { type: null, status: 402, code: null, requestId }
      return { ...outcome, refusal: { ...outcome.refusal, trace } }
    }
  const answering: PaymentProvider = {
    ...provider,
    createHold: naming('createHold', (request) => provider.createHold(request)),
    capture: naming('capture', (request) => provider.capture(request)),
    release: naming('release', (request) => provider.release(request)),
  }
  return { provider: answering, named }
}
