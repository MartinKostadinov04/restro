// The simulated payment provider's control (#597): from outside the worker's process, the next
// hold, capture or release of the simulated provider is refused with a named code, the next card is
// declined, and both are cleared. It exists only where the process runs the simulated provider: a
// worker paying through Stripe has no route for it at all (the path answers as any unknown one,
// whatever the token), and the simulator named in production still stops the start (D67).
import { request } from 'node:http'

import { newId } from '@restro/core'
import { afterEach, describe, expect, it } from 'vitest'

import { paymentProviders, sharedSimPayEngine } from '../connectors'
import { type HealthServer, startHealthServer } from '../health-server'
import { createLogger } from '../logger'
import { mountSimPayControl } from '../worker'
import { SIM_PAY_CONTROL_PATH } from './sim-pay-control'

const TOKEN = 'a-service-token-of-at-least-32-characters'
const SIM = { PAYMENTS_ENV: 'test', WORKER_PAYMENTS_SIM: 'on' }
// A made-up key of the right shape: no real key is ever in a test.
const STRIPE = { PAYMENTS_ENV: 'test', STRIPE_SECRET_KEY: `sk_test_${'A1b2C3d4'.repeat(4)}` }

const silent = () => createLogger({ level: 'warn', pretty: false, destination: { write() {} } })

function call(
  port: number,
  path: string,
  options: { method?: string; host?: string; token?: string | null; body?: unknown } = {},
): Promise<{ status: number; text: string }> {
  const headers: Record<string, string> = {
    host: options.host ?? `localhost:${port}`,
    'content-type': 'application/json',
  }
  if (options.token !== null) headers.authorization = `Bearer ${options.token ?? TOKEN}`
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, path, method: options.method ?? 'POST', agent: false, headers },
      (res) => {
        let text = ''
        res.on('data', (chunk) => {
          text += chunk
        })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text }))
      },
    )
    req.on('error', reject)
    req.end(JSON.stringify(options.body ?? { do: 'clear' }))
  })
}

describe('the simulated provider’s control (#597)', () => {
  let server: HealthServer | undefined

  afterEach(async () => {
    await server?.close()
    server = undefined
    sharedSimPayEngine(SIM)?.clearFaults()
  })

  async function serve(env: NodeJS.ProcessEnv, token: string | null = TOKEN) {
    server = await startHealthServer(0, () => ({
      httpStatus: 200,
      body: { status: 'ok', lastBeatAt: null, pgboss: 'started' },
    }))
    const mounted = mountSimPayControl(server, env, token, await silent())
    return { port: server.port, mounted }
  }

  it('does not exist where the provider is Stripe: no route, answered as any unknown path', async () => {
    const { port, mounted } = await serve(STRIPE)
    expect(mounted).toBe(false)
    const unknown = await call(port, '/internal/no-such-endpoint')
    expect(unknown.status).toBe(404)
    for (const asked of [
      call(port, SIM_PAY_CONTROL_PATH),
      call(port, SIM_PAY_CONTROL_PATH, { token: null }),
      call(port, SIM_PAY_CONTROL_PATH, { method: 'GET' }),
      call(port, SIM_PAY_CONTROL_PATH, {
        body: { do: 'refuse', step: 'capture', code: 'capture_refused' },
      }),
    ]) {
      // Not a refusal (401, 403, 405): the same answer as a path the server never had.
      expect(await asked).toEqual(unknown)
    }
  })

  it('does not exist with no provider at all, nor without the service token', async () => {
    expect((await serve({ PAYMENTS_ENV: 'test' })).mounted).toBe(false)
    await server?.close()
    expect((await serve(SIM, null)).mounted).toBe(false)
  })

  it('stops the start where the simulator is named in production, as the provider does', async () => {
    await expect(serve({ PAYMENTS_ENV: 'production', WORKER_PAYMENTS_SIM: 'on' })).rejects.toThrow(
      /production/,
    )
    expect(() =>
      paymentProviders({ PAYMENTS_ENV: 'production', WORKER_PAYMENTS_SIM: 'on' }),
    ).toThrow()
  })

  it('is an internal endpoint where it exists: a private host name, POST and the token', async () => {
    const { port, mounted } = await serve(SIM)
    expect(mounted).toBe(true)
    expect((await call(port, SIM_PAY_CONTROL_PATH, { host: 'worker.example.com' })).status).toBe(
      404,
    )
    expect((await call(port, SIM_PAY_CONTROL_PATH, { token: null })).status).toBe(401)
    expect((await call(port, SIM_PAY_CONTROL_PATH, { token: `${TOKEN}x` })).status).toBe(401)
    expect((await call(port, SIM_PAY_CONTROL_PATH, { method: 'GET' })).status).toBe(405)
    for (const body of [
      { do: 'refuse', step: 'capture' },
      { do: 'refuse', step: 'capture', code: 'card_declined' },
      { do: 'refuse', step: 'refund', code: 'not_supported' },
      { do: 'clear', extra: true },
      { do: 'explode' },
    ]) {
      expect((await call(port, SIM_PAY_CONTROL_PATH, { body })).status).toBe(400)
    }
  })

  it('refuses the next hold, capture and release of the process’s provider, each with its code', async () => {
    const { port } = await serve(SIM)
    const provider = paymentProviders(SIM).get('sim-pay')
    const engine = sharedSimPayEngine(SIM)
    if (provider === undefined || engine === null) throw new Error('no simulated provider')
    const accountRef = engine.addAccount()
    const set = (step: string, code: string) =>
      call(port, SIM_PAY_CONTROL_PATH, { body: { do: 'refuse', step, code } })
    const hold = async () => {
      const paymentId = newId('py')
      return provider.createHold({
        paymentId,
        accountRef,
        amountMinor: 2_000,
        currency: 'EUR',
        idempotencyKey: `${paymentId}:hold`,
        description: 'Control Bar',
      })
    }

    const asked = await set('hold', 'not_supported')
    expect(asked.status).toBe(200)
    expect(JSON.parse(asked.text)).toEqual({
      status: 'accepted',
      set: { do: 'refuse', step: 'hold', code: 'not_supported' },
    })
    expect(await hold()).toEqual({
      kind: 'refused',
      refusal: { code: 'not_supported', scope: 'payment', detail: null },
    })
    // Once: the next hold is made.
    const made = await hold()
    if (made.kind !== 'done') throw new Error(`the hold answered ${made.kind}`)
    const paymentRef = made.result.paymentRef
    engine.guest.pay(paymentRef)

    expect((await set('hold', 'request_invalid')).status).toBe(200)
    expect(await hold()).toMatchObject({
      kind: 'refused',
      refusal: { code: 'request_invalid', scope: 'payment' },
    })

    expect((await set('release', 'not_found')).status).toBe(200)
    expect(
      await provider.release({ accountRef, paymentRef, idempotencyKey: 'release-refused' }),
    ).toMatchObject({ kind: 'refused', refusal: { code: 'not_found' } })

    expect((await set('capture', 'capture_refused')).status).toBe(200)
    const capture = (key: string) =>
      provider.capture({ accountRef, paymentRef, amountMinor: 2_000, idempotencyKey: key })
    expect(await capture('capture-1')).toMatchObject({
      kind: 'refused',
      refusal: { code: 'capture_refused', scope: 'payment' },
    })
    expect(await capture('capture-2')).toMatchObject({ kind: 'done' })
  })

  it('declines the next card the guest presents, and clears what it set', async () => {
    const { port } = await serve(SIM)
    const provider = paymentProviders(SIM).get('sim-pay')
    const engine = sharedSimPayEngine(SIM)
    if (provider === undefined || engine === null) throw new Error('no simulated provider')
    const accountRef = engine.addAccount()
    const paymentId = newId('py')
    const made = await provider.createHold({
      paymentId,
      accountRef,
      amountMinor: 2_000,
      currency: 'EUR',
      idempotencyKey: `${paymentId}:hold`,
      description: 'Control Bar',
    })
    if (made.kind !== 'done') throw new Error(`the hold answered ${made.kind}`)
    const read = async () => {
      const reading = await provider.readPayment(accountRef, made.result.paymentRef)
      return reading.complete ? reading.value.status : null
    }

    expect((await call(port, SIM_PAY_CONTROL_PATH, { body: { do: 'decline_card' } })).status).toBe(
      200,
    )
    engine.guest.pay(made.result.paymentRef)
    expect(await read()).toBe('failed')

    // Set, then cleared: the guest's next card is held.
    await call(port, SIM_PAY_CONTROL_PATH, { body: { do: 'decline_card' } })
    expect((await call(port, SIM_PAY_CONTROL_PATH, { body: { do: 'clear' } })).status).toBe(200)
    engine.guest.pay(made.result.paymentRef)
    expect(await read()).toBe('held')
  })
})
