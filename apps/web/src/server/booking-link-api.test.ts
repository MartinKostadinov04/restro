// The guest's own link's two handlers (#579) with core's booking module stubbed: the booking goes
// out with the contract's fields only; an unknown, a malformed and an expired token get the same
// 404; a query or body of the wrong shape is refused before the database is asked; a Cancel passes
// the token (never in a command) with Turnstile and answers the booking as it stands; a refusal is
// worded; every answer is no-store with no referrer; the token never reaches the log. The module
// itself is tested on Postgres in core (`guest-link.test.ts`).
import { newId } from '@restro/core'
import type { DbPool } from '@restro/db'
import { GUEST_STOPS_HEADER, GUEST_STOPS_KNOWN } from '@restro/shell'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { VOLUME_WINDOW, VolumeLimiter, type VolumeLimits } from './guard/network-volume'

const core = vi.hoisted(() => ({
  readGuestBooking: vi.fn(),
  cancelGuestBooking: vi.fn(),
  payGuestBooking: vi.fn(),
}))
const log = vi.hoisted(() => ({ logError: vi.fn(), logInfo: vi.fn(), logWarn: vi.fn() }))

vi.mock('@restro/core/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@restro/core/service')>()),
  readGuestBooking: core.readGuestBooking,
  cancelGuestBooking: core.cancelGuestBooking,
  payGuestBooking: core.payGuestBooking,
}))
vi.mock('./log', () => log)

const { handleGuestLinkCancel, handleGuestLinkPay, handleGuestLinkRead } = await import(
  './booking-link-api'
)

const ORG = newId('tn')
const VENUE = newId('vn')
const ACTION = '7d1f2c3a-4b5e-4f60-8a71-92b3c4d5e6f7'
/** A token's shape; core is stubbed, so it opens what the stub says. */
const TOKEN = `${'Ab0_'.repeat(10)}Ab0`
const pool = { sentinel: 'pool' } as unknown as DbPool
const LINK_KEY = `web-test-guest-link-key-${'w'.repeat(32)}`
const humanCheck = vi.fn(async () => 'passed' as const)
const queueJobs = vi.fn(async () => {})

/** What core answers for a booking: more than the wire may carry. */
const CORE_BOOKING = {
  venueName: 'Club Night',
  night: '2026-12-12',
  time: '22:30',
  partySize: 4,
  spots: ['Bar 2'],
  state: 'confirmed',
  canCancel: true,
  nightStarted: false,
  prepayment: null,
}

const WIRE_BOOKING = {
  night: '2026-12-12',
  time: '22:30',
  partySize: 4,
  spots: ['Bar 2'],
  state: 'confirmed',
  canCancel: true,
  nightStarted: false,
  prepayment: null,
}

function deps(limits: Partial<VolumeLimits> = {}) {
  const limiter = new VolumeLimiter({ ...VOLUME_WINDOW, blockAfter: 100, ...limits })
  return { pool, humanCheck, limiter, queueJobs, guestLinkKey: LINK_KEY }
}

const read = (token = TOKEN, query = `organization=${ORG}&venue=${VENUE}`) =>
  new Request(`http://localhost/api/booking/link/${token}?${query}`)
const post = (body: unknown) =>
  new Request(`http://localhost/api/booking/link/${TOKEN}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.7' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
const FORM = { organization: ORG, venue: VENUE, actionId: ACTION, humanToken: 'turnstile-token' }

function logged(): string {
  return JSON.stringify([
    ...log.logInfo.mock.calls,
    ...log.logWarn.mock.calls,
    ...log.logError.mock.calls,
  ])
}

beforeEach(() => {
  core.readGuestBooking.mockReset()
  core.cancelGuestBooking.mockReset()
  core.payGuestBooking.mockReset()
  log.logError.mockReset()
  log.logInfo.mockReset()
  log.logWarn.mockReset()
  humanCheck.mockClear()
})

describe('GET /api/booking/link/<token>', () => {
  it("answers that one booking with the contract's fields only, never stored", async () => {
    core.readGuestBooking.mockResolvedValue(CORE_BOOKING)
    const response = await handleGuestLinkRead(read(), TOKEN, deps())
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    expect(await response.json()).toEqual(WIRE_BOOKING)
    expect(core.readGuestBooking).toHaveBeenCalledWith(pool, {
      tenantId: ORG,
      venueId: VENUE,
      token: TOKEN,
      guestLinkKey: LINK_KEY,
      now: expect.any(Date),
      prepaymentsAllowed: false,
    })
  })

  it("carries a pending prepayment's amount, its pay step and the receipt tick's offer (#668)", async () => {
    const prepayment = { amountMinor: 2000, currency: 'EUR', canPay: true, receiptEmail: true }
    core.readGuestBooking.mockResolvedValue({ ...CORE_BOOKING, prepayment })
    const response = await handleGuestLinkRead(read(), TOKEN, deps())
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ...WIRE_BOOKING, prepayment })
  })

  it('carries how a prepayment ended when Restro lost access to the account (D213)', async () => {
    for (const prepaymentEnded of ['not_charged', 'checking']) {
      core.readGuestBooking.mockResolvedValue({ ...CORE_BOOKING, prepaymentEnded })
      const response = await handleGuestLinkRead(read(), TOKEN, deps())
      expect(await response.json()).toEqual({ ...WIRE_BOOKING, prepaymentEnded })
    }
  })

  it('tells only a page that can read it that the card was charged after all (#1290)', async () => {
    core.readGuestBooking.mockResolvedValue({ ...CORE_BOOKING, prepaymentEnded: 'charged' })
    const known = read()
    known.headers.set(GUEST_STOPS_HEADER, GUEST_STOPS_KNOWN)
    const response = await handleGuestLinkRead(known, TOKEN, deps())
    expect(await response.json()).toEqual({ ...WIRE_BOOKING, prepaymentEnded: 'charged' })
    // A page from before reads a value it doesn't know as no booking at all.
    const older = await handleGuestLinkRead(read(), TOKEN, deps())
    expect(await older.json()).toEqual(WIRE_BOOKING)
  })

  it('gives an unknown, a malformed and an expired token the same 404', async () => {
    core.readGuestBooking.mockResolvedValue(null)
    const bodies: unknown[] = []
    for (const token of [TOKEN, 'not-a-token', 'x'.repeat(4000)]) {
      const response = await handleGuestLinkRead(read(token), token, deps())
      expect(response.status).toBe(404)
      bodies.push(await response.json())
    }
    expect(new Set(bodies.map((body) => JSON.stringify(body))).size).toBe(1)
    expect(bodies[0]).toEqual({ ok: false, refusal: 'link_unknown' })
    // A long path is cut before it is hashed: no more work than a real token.
    const longest = core.readGuestBooking.mock.calls[2]?.[1] as { token: string }
    expect(longest.token.length).toBeLessThanOrEqual(128)
  })

  it('refuses a query of the wrong shape before asking the database', async () => {
    for (const query of [`venue=${VENUE}`, `organization=acme&venue=${VENUE}`, `token=${TOKEN}`]) {
      const response = await handleGuestLinkRead(read(TOKEN, query), TOKEN, deps())
      expect(response.status).toBe(404)
    }
    expect(core.readGuestBooking).not.toHaveBeenCalled()
  })

  it('makes a network that asks too often wait', async () => {
    core.readGuestBooking.mockResolvedValue(CORE_BOOKING)
    const limited = deps({ blockAfter: 2 })
    expect((await handleGuestLinkRead(read(), TOKEN, limited)).status).toBe(200)
    expect((await handleGuestLinkRead(read(), TOKEN, limited)).status).toBe(429)
    expect(core.readGuestBooking).toHaveBeenCalledTimes(1)
    // The block names the venue, which is what the head of the file says the logs do (#975), and
    // nothing of the guest's: not the token, not the address the request came from.
    expect(log.logInfo).toHaveBeenCalledWith('booking_link_limit_reached', { venueId: VENUE })
    for (const value of [TOKEN, '203.0.113.7']) expect(logged()).not.toContain(value)
  })
})

describe('POST /api/booking/link/<token>', () => {
  it('cancels with Turnstile and the email queued, and answers the booking as it stands', async () => {
    core.cancelGuestBooking.mockResolvedValue({
      status: 'accepted',
      actionId: ACTION,
      ref: null,
      details: {},
    })
    core.readGuestBooking.mockResolvedValue({
      ...CORE_BOOKING,
      state: 'cancelled',
      canCancel: false,
    })
    const response = await handleGuestLinkCancel(post(FORM), TOKEN, deps())
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({
      ok: true,
      booking: { ...WIRE_BOOKING, state: 'cancelled', canCancel: false },
    })
    expect(core.cancelGuestBooking).toHaveBeenCalledWith(
      pool,
      expect.objectContaining({
        tenantId: ORG,
        venueId: VENUE,
        token: TOKEN,
        guestLinkKey: LINK_KEY,
        actionId: ACTION,
        humanToken: 'turnstile-token',
        humanCheck,
        queueJobs,
      }),
    )
  })

  it('answers a night that has started in the page words, and a gone link with the 404', async () => {
    core.cancelGuestBooking.mockResolvedValueOnce({
      status: 'refused',
      actionId: ACTION,
      code: 'night_started',
      details: {},
    })
    const started = await handleGuestLinkCancel(post(FORM), TOKEN, deps())
    expect(started.status).toBe(409)
    expect(await started.json()).toEqual({ ok: false, refusal: 'night_started' })

    core.cancelGuestBooking.mockResolvedValueOnce({
      status: 'refused',
      actionId: ACTION,
      code: 'link_unknown',
      details: {},
    })
    const gone = await handleGuestLinkCancel(post(FORM), TOKEN, deps())
    expect(gone.status).toBe(404)
    expect(await gone.json()).toEqual({ ok: false, refusal: 'link_unknown' })

    core.cancelGuestBooking.mockResolvedValueOnce({
      status: 'refused',
      actionId: ACTION,
      code: 'human_check',
      details: {},
    })
    expect((await handleGuestLinkCancel(post(FORM), TOKEN, deps())).status).toBe(403)
  })

  it('refuses a body of the wrong shape, past its cap or not JSON', async () => {
    for (const body of [
      { ...FORM, reservationId: newId('rv') },
      { ...FORM, tokenHash: 'a'.repeat(64) },
      { ...FORM, actionId: 'one' },
      '{not json',
    ]) {
      const response = await handleGuestLinkCancel(post(body), TOKEN, deps())
      expect(response.status).toBe(400)
    }
    const big = await handleGuestLinkCancel(
      post({ ...FORM, humanToken: 'x'.repeat(9000) }),
      TOKEN,
      deps(),
    )
    expect(big.status).toBe(413)
    expect(await big.json()).toEqual({ ok: false, refusal: 'too_large' })
    expect(core.cancelGuestBooking).not.toHaveBeenCalled()
  })

  it('logs neither the token nor the network', async () => {
    core.readGuestBooking.mockResolvedValueOnce(null)
    await handleGuestLinkRead(read(), TOKEN, deps())
    core.cancelGuestBooking.mockRejectedValueOnce(new Error('database down'))
    const failed = await handleGuestLinkCancel(post(FORM), TOKEN, deps())
    expect(failed.status).toBe(500)
    core.cancelGuestBooking.mockResolvedValueOnce({
      status: 'accepted',
      actionId: ACTION,
      ref: null,
      details: {},
    })
    core.readGuestBooking.mockResolvedValueOnce(CORE_BOOKING)
    await handleGuestLinkCancel(post(FORM), TOKEN, deps())
    const text = logged()
    for (const value of [TOKEN, '203.0.113.7']) expect(text).not.toContain(value)
    expect(text).toContain(VENUE)
  })
})

describe('POST /api/booking/link/<token>/pay (#583)', () => {
  const HANDLE = 'Ab0_Ab0_Ab0_Ab0_Ab0_Ab'

  it('refuses a body past its cap with 413 too_large, before the database is asked (#1094)', async () => {
    const big = await handleGuestLinkPay(post({ ...FORM, humanToken: 'x'.repeat(9000) }), TOKEN, {
      ...deps(),
      prepaymentsAllowed: true,
    })
    expect(big.status).toBe(413)
    expect(await big.json()).toEqual({ ok: false, refusal: 'too_large' })
    expect(core.payGuestBooking).not.toHaveBeenCalled()
  })

  it('starts the prepayment with Turnstile and answers the handle the card form follows', async () => {
    core.payGuestBooking.mockResolvedValue({
      status: 'accepted',
      actionId: ACTION,
      ref: null,
      details: { prepaymentId: newId('py') },
      prepaymentHandle: HANDLE,
    })
    const response = await handleGuestLinkPay(post(FORM), TOKEN, {
      ...deps(),
      prepaymentsAllowed: true,
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({ ok: true, prepayment: { handle: HANDLE } })
    expect(core.payGuestBooking).toHaveBeenCalledWith(
      pool,
      expect.objectContaining({
        tenantId: ORG,
        venueId: VENUE,
        token: TOKEN,
        guestLinkKey: LINK_KEY,
        actionId: ACTION,
        humanToken: 'turnstile-token',
        humanCheck,
        prepaymentsAllowed: true,
        // A page published before #668 sends no tick: no receipt by email.
        receiptByEmail: false,
      }),
    )
  })

  it("passes the guest's receipt-by-email tick on, yes and no (#668)", async () => {
    core.payGuestBooking.mockResolvedValue({
      status: 'accepted',
      actionId: ACTION,
      ref: null,
      details: { prepaymentId: newId('py') },
      prepaymentHandle: HANDLE,
    })
    for (const receiptByEmail of [true, false]) {
      core.payGuestBooking.mockClear()
      const response = await handleGuestLinkPay(post({ ...FORM, receiptByEmail }), TOKEN, {
        ...deps(),
        prepaymentsAllowed: true,
      })
      expect(response.status).toBe(200)
      expect(core.payGuestBooking).toHaveBeenCalledWith(
        pool,
        expect.objectContaining({ receiptByEmail }),
      )
    }
    // Anything but a yes/no is a body of the wrong shape.
    core.payGuestBooking.mockClear()
    const wrong = await handleGuestLinkPay(post({ ...FORM, receiptByEmail: 'yes' }), TOKEN, deps())
    expect(wrong.status).toBe(400)
    expect(core.payGuestBooking).not.toHaveBeenCalled()
  })

  it('answers a gone link with the 404, a failed check with 403, a settled one with 409', async () => {
    const refusal = (code: string) => ({ status: 'refused', actionId: ACTION, code, details: {} })
    core.payGuestBooking.mockResolvedValueOnce(refusal('link_unknown'))
    expect((await handleGuestLinkPay(post(FORM), TOKEN, deps())).status).toBe(404)
    core.payGuestBooking.mockResolvedValueOnce(refusal('human_check'))
    expect((await handleGuestLinkPay(post(FORM), TOKEN, deps())).status).toBe(403)
    core.payGuestBooking.mockResolvedValueOnce(refusal('prepayment_settled'))
    const settled = await handleGuestLinkPay(post(FORM), TOKEN, deps())
    expect(settled.status).toBe(409)
    expect((await settled.json()).ok).toBe(false)
  })

  it.each(['prepayment_unknown', 'prepayment_charged_late'])(
    'answers a prepayment refused as %s with a 409 and no staff word (D213, #1290)',
    async (code) => {
      core.payGuestBooking.mockResolvedValueOnce({
        status: 'refused',
        actionId: ACTION,
        code,
        details: {},
      })
      const response = await handleGuestLinkPay(post(FORM), TOKEN, deps())
      expect(response.status).toBe(409)
      expect(await response.json()).toEqual({ ok: false, refusal: 'unavailable' })
    },
  )

  it('refuses a body of the wrong shape before asking the database, and logs no token', async () => {
    for (const body of [{ ...FORM, actionId: 'one' }, '{not json']) {
      expect((await handleGuestLinkPay(post(body), TOKEN, deps())).status).toBe(400)
    }
    expect(core.payGuestBooking).not.toHaveBeenCalled()
    core.payGuestBooking.mockRejectedValueOnce(new Error('database down'))
    expect((await handleGuestLinkPay(post(FORM), TOKEN, deps())).status).toBe(500)
    for (const value of [TOKEN, '203.0.113.7']) expect(logged()).not.toContain(value)
  })
})
