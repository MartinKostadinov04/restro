// @vitest-environment jsdom

// The booking page's own rules (#582, #583): when it stops asking how the prepayment stands, and
// what the guest's own link does with a pay step the server refused.

import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { settled, useBookingBinding, useGuestLinkBinding } from './booking-page'

const LOADED = {
  organizationId: 'tn_01J0000000000000000000000A',
  venueId: 'vn_01J0000000000000000000000A',
} as unknown as Parameters<typeof useGuestLinkBinding>[0]

const BOOKING = {
  night: '2026-12-31',
  time: '22:30',
  partySize: 4,
  spots: [],
  state: 'confirmed',
  canCancel: true,
  nightStarted: false,
  prepayment: { amountMinor: 2000, currency: 'EUR', canPay: true, receiptEmail: false },
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('when the page stops asking about a prepayment', () => {
  it('asks no more once Restro lost access to the account (D213)', () => {
    for (const confirmed of [true, false]) {
      expect(settled('not_charged', confirmed)).toBe(true)
      expect(settled('checking', confirmed)).toBe(true)
      expect(settled('charged', confirmed)).toBe(true)
      expect(settled('preparing', confirmed)).toBe(false)
    }
    expect(settled('held', true)).toBe(false)
    expect(settled('held', false)).toBe(true)
  })
})

describe('the guest’s own link while card payments are stopped (#1290, D214 number 11)', () => {
  it('names itself as a page that knows the stop, and keeps what the server says of it', async () => {
    const prepaymentStopped = { state: 'held', amountMinor: 2000, currency: 'EUR' }
    const fetched = vi.fn(async (_url: string, _init?: RequestInit) =>
      json({ ...BOOKING, prepayment: null, prepaymentStopped }),
    )
    vi.stubGlobal('fetch', fetched)
    const { result } = renderHook(() => useGuestLinkBinding(LOADED, 'a-token', vi.fn()))
    await waitFor(() =>
      expect(result.current?.booking?.prepaymentStopped).toEqual(prepaymentStopped),
    )
    expect(fetched.mock.calls[0]?.[1]?.headers).toMatchObject({ 'X-Restro-Stops': '5' })
  })
})

describe('a prepayment refunded in full (#1388)', () => {
  const KEY = `restro.booking.prepayment.${LOADED?.venueId}`
  const HANDLE = 'AbCdEfGhIjKlMnOpQrStUv'

  afterEach(() => window.sessionStorage.clear())

  /** The page after paying, whose prepayment the server says was taken. */
  async function after(refund: object) {
    window.sessionStorage.setItem(KEY, JSON.stringify({ handle: HANDLE, confirmed: true }))
    vi.stubGlobal('fetch', async () => json({ state: 'taken', terms: null, form: null, ...refund }))
    const { result } = renderHook(() => useBookingBinding(LOADED as never, null, 'en_US'))
    await waitFor(() => expect(result.current?.prepayment).toBe('taken'))
    return result.current
  }

  it('is told to the page after paying, and only when the server says so', async () => {
    expect(await after({})).toMatchObject({ prepaymentRefunded: false })
    cleanup()
    expect(await after({ refundedInFull: true })).toMatchObject({ prepaymentRefunded: true })
  })

  it('is kept on the guest’s own link', async () => {
    const prepaymentRefunded = { amountMinor: 2000, currency: 'EUR' }
    vi.stubGlobal('fetch', async () => json({ ...BOOKING, prepayment: null, prepaymentRefunded }))
    const { result } = renderHook(() => useGuestLinkBinding(LOADED, 'a-token', vi.fn()))
    await waitFor(() => expect(result.current?.booking).toMatchObject({ prepaymentRefunded }))
  })
})

describe('a pay step refused on the guest’s own link (D213)', () => {
  it.each(['checking', 'charged'])(
    'reads the booking again and shows that the prepayment ended %s, with no failure line',
    async (ending) => {
      // CI builds with a Turnstile key; with one, the pay step waits for a script jsdom never loads.
      vi.stubEnv('NEXT_PUBLIC_TURNSTILE_SITE_KEY', '')
      const reads = [json(BOOKING), json({ ...BOOKING, prepayment: null, prepaymentEnded: ending })]
      const posts: string[] = []
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
          if (init?.method !== 'POST') return reads.shift()
          posts.push(url)
          return json({ ok: false, refusal: 'unavailable' }, 409)
        }),
      )
      const onPaying = vi.fn()
      const { result } = renderHook(() => useGuestLinkBinding(LOADED, 'a-token', onPaying))
      await waitFor(() => expect(result.current?.booking?.prepayment?.canPay).toBe(true))

      act(() => result.current?.pay?.(false))

      await waitFor(() => expect(result.current?.booking?.prepaymentEnded).toBe(ending))
      expect(posts).toEqual(['/api/booking/link/a-token/pay'])
      expect(result.current?.booking?.prepayment).toBeNull()
      expect(result.current?.refusal).toBeNull()
      expect(result.current?.payFailed).toBe(false)
      expect(onPaying).not.toHaveBeenCalled()
    },
  )
})

// A prepayment that changed after the page read its file (D222 point 6).
describe('a changed prepayment', () => {
  const FORM = {
    night: '2026-12-31',
    partySize: 4,
    name: 'Mira',
    phone: '+359888123456',
    email: 'mira@example.com',
  }

  it('shows both amounts, sends the new one once confirmed, and remembers it after Back', async () => {
    vi.stubEnv('NEXT_PUBLIC_TURNSTILE_SITE_KEY', '')
    const sent: { actionId: string; seenPrepaymentMinor: number }[] = []
    const answers = [
      { oldMinor: 0, newMinor: 2000, currency: 'EUR' },
      { oldMinor: 2000, newMinor: 3000, currency: 'EUR' },
      { oldMinor: 3000, newMinor: 0, currency: 'EUR' },
    ]
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url !== '/api/booking') return json({})
      sent.push(JSON.parse(String(init?.body)))
      const change = answers.shift()
      if (change === undefined) return json({ ok: true })
      return json({ ok: false, refusal: 'price_changed', change }, 409)
    })
    const { result } = renderHook(() => useBookingBinding(LOADED as never, null, 'en_US'))
    const send = () => act(async () => result.current?.send(FORM as never))
    await send()
    expect(result.current).toMatchObject({
      stage: 'form',
      refusal: null,
      prepaymentChange: { was: null, now: expect.stringContaining('20') },
    })
    await send()
    expect(result.current?.prepaymentChange?.now).toContain('30')
    act(() => result.current?.stepBack?.())
    expect(result.current?.prepaymentChange).toBeNull()
    await send()
    expect(result.current?.prepaymentChange).toMatchObject({ now: null })
    await send()
    expect(result.current?.stage).toBe('sent')
    expect(sent.map((body) => body.seenPrepaymentMinor)).toEqual([0, 2000, 3000, 0])
    expect(new Set(sent.map((body) => body.actionId)).size).toBe(1)
  })
})
