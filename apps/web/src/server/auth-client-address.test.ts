// Better Auth's sign-in limit counts per client network, read as the app reads it (#867). These
// go through Better Auth's real handler and limiter (3 sign-ins in 10 seconds per address), set up
// with the same `advanced.ipAddress` and handler wrapper as `createAuth`, but on Better Auth's
// in-memory database so they need no Postgres: no account exists, so a try that gets through is
// answered 401 and one the limiter refuses 429. `security/sign-in.red.test.ts` covers the real
// `createAuth` on Postgres.
import { betterAuth } from 'better-auth'
import { describe, expect, it } from 'vitest'

import {
  AUTH_IP_ADDRESS,
  CLIENT_ADDRESS_HEADER,
  countingByClientNetwork,
  withClientAddress,
} from './auth-client-address'
import type { ClientAddressSource } from './guard/bad-codes'

const ORIGIN = 'http://localhost:3000'
const SIGN_IN_LIMIT = 3

function authReading(from: ClientAddressSource) {
  return countingByClientNetwork(
    betterAuth({
      secret: 'x'.repeat(32),
      baseURL: ORIGIN,
      emailAndPassword: { enabled: true },
      rateLimit: { enabled: true },
      advanced: { ipAddress: AUTH_IP_ADDRESS },
      logger: { disabled: true },
    }),
    from,
  )
}

const modes = { cloudflare: authReading('cloudflare'), proxy: authReading('proxy') }

/** A sign-in's status: 401 (let through, wrong password) or 429 (refused by the limiter). */
async function signIn(from: ClientAddressSource, headers: Record<string, string>) {
  const response = await modes[from].handler(
    new Request(`${ORIGIN}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN, ...headers },
      body: JSON.stringify({ email: 'nobody@example.test', password: 'wrong-password-000' }),
    }),
  )
  return response.status
}

/** Sends the limit's worth of sign-ins with `first`, then one with `then`: 429 when one bucket. */
async function sameBucket(
  from: ClientAddressSource,
  first: (attempt: number) => Record<string, string>,
  then: Record<string, string>,
): Promise<boolean> {
  for (let attempt = 0; attempt < SIGN_IN_LIMIT; attempt++) {
    expect(await signIn(from, first(attempt))).toBe(401)
  }
  return (await signIn(from, then)) === 429
}

/** The limiter's memory outlives a test (it is Better Auth's, per process): fresh addresses each. */
let next = 1
const fresh = () => `198.51.100.${next++}`
const freshV6 = () => `2001:db8:${(next++).toString(16)}:1`

describe.each(['cloudflare', 'proxy'] as const)('Better Auth reading %s', (from) => {
  it('keeps one bucket whatever first X-Forwarded-For entry the client claims', async () => {
    const last = fresh()
    const forwarded = (claimed: string) => ({ 'x-forwarded-for': `${claimed}, ${last}` })
    expect(
      await sameBucket(from, (attempt) => forwarded(`203.0.113.${attempt}`), forwarded('6.6.6.6')),
    ).toBe(true)
  })

  it('counts two different last entries as two buckets', async () => {
    const a = { 'x-forwarded-for': `203.0.113.9, ${fresh()}` }
    const b = { 'x-forwarded-for': `203.0.113.9, ${fresh()}` }
    expect(await sameBucket(from, () => a, b)).toBe(false)
    // And `a` itself is now full.
    expect(await signIn(from, a)).toBe(429)
  })

  it('ignores an address header the client sends in our own name', async () => {
    const last = fresh()
    const request = (attempt: number) => ({
      'x-forwarded-for': last,
      [CLIENT_ADDRESS_HEADER]: `192.0.2.${attempt}`,
    })
    expect(await sameBucket(from, request, request(99))).toBe(true)
  })

  it('counts an IPv6 address by its /64', async () => {
    const prefix = freshV6()
    const at = (host: number) => ({ 'x-forwarded-for': `${prefix}:0:${host.toString(16)}:1:1` })
    expect(await sameBucket(from, (attempt) => at(attempt), at(0xbeef))).toBe(true)
    const other = { 'x-forwarded-for': `${freshV6()}::1` }
    expect(await sameBucket(from, () => other, { 'x-forwarded-for': `${freshV6()}::1` })).toBe(
      false,
    )
  })
})

describe('the proxy mode', () => {
  it('ignores a CF-Connecting-IP or X-Real-IP the client made up', async () => {
    const last = fresh()
    const spoofed = (attempt: number) => ({
      'cf-connecting-ip': `203.0.113.${attempt}`,
      'x-real-ip': `192.0.2.${attempt}`,
      'x-forwarded-for': last,
    })
    expect(await sameBucket('proxy', spoofed, spoofed(99))).toBe(true)
  })
})

describe('the cloudflare mode', () => {
  it('counts by CF-Connecting-IP first, whatever the other two say', async () => {
    const edge = fresh()
    const rest = () => ({ 'x-real-ip': fresh(), 'x-forwarded-for': `${fresh()}, ${fresh()}` })
    const fromEdge = () => ({ 'cf-connecting-ip': edge, ...rest() })
    expect(await sameBucket('cloudflare', fromEdge, fromEdge())).toBe(true)
    // The same X-Real-IP and X-Forwarded-For with another CF-Connecting-IP is another bucket.
    const same = rest()
    const a = { ...same, 'cf-connecting-ip': fresh() }
    const b = { ...same, 'cf-connecting-ip': fresh() }
    expect(await sameBucket('cloudflare', () => a, b)).toBe(false)
  })

  it('counts by X-Real-IP when no CF-Connecting-IP came', async () => {
    const real = fresh()
    const railway = () => ({ 'x-real-ip': real, 'x-forwarded-for': fresh() })
    expect(await sameBucket('cloudflare', railway, railway())).toBe(true)
  })
})

describe('a request with no address', () => {
  it('shares one bucket with every other request that has none, on that path', async () => {
    // Better Auth's own fallback: 127.0.0.1 under NODE_ENV test (as here) or development,
    // `no-trusted-ip` otherwise. Either way one count for all of them.
    expect(await sameBucket('cloudflare', () => ({}), {})).toBe(true)
    // Better Auth keeps one store per process: the proxy mode's request with none meets the same
    // full bucket, and so does one with only a CF-Connecting-IP, which that mode does not read.
    expect(await signIn('proxy', {})).toBe(429)
    expect(await signIn('proxy', { 'cf-connecting-ip': fresh() })).toBe(429)
  })

  it('passes no address header to Better Auth', () => {
    for (const from of ['cloudflare', 'proxy'] as const) {
      const request = withClientAddress(
        new Request(ORIGIN, { headers: { [CLIENT_ADDRESS_HEADER]: '192.0.2.1' } }),
        from,
      )
      expect(request.headers.has(CLIENT_ADDRESS_HEADER)).toBe(false)
    }
  })
})

describe('withClientAddress', () => {
  it('takes the request Next.js hands a route: a Proxy around it, body and all', async () => {
    // As Next.js's `proxyNextRequest`: every property read from the request itself.
    const inner = new Request(`${ORIGIN}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '6.6.6.6, 198.51.100.250' },
      body: JSON.stringify({ email: 'nobody@example.test' }),
    })
    const proxied = new Proxy(inner, {
      get: (target, prop) => Reflect.get(target, prop, target),
    })
    const request = withClientAddress(proxied, 'proxy')
    expect(request.method).toBe('POST')
    expect(request.url).toBe(`${ORIGIN}/api/auth/sign-in/email`)
    expect(request.headers.get(CLIENT_ADDRESS_HEADER)).toBe('198.51.100.250')
    expect(request.headers.get('content-type')).toBe('application/json')
    expect(await request.json()).toEqual({ email: 'nobody@example.test' })
  })
})
