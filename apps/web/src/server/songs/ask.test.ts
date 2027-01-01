// `POST /api/songs/ask` (#1206): the guest's choice of a free request reaches the call that asks.
//
// The page sends `free: true` only where the guest chose the second door at a venue with a price
// (D162, #992). What this door owes is to hand that choice on, and to leave it out otherwise. What
// the choice then does is proved on a real Postgres, through the same function this route calls
// (`packages/core/src/service/songs/free-door.test.ts`); here that function is a stub.
import { newId } from '@restro/core'
import type { DbPool } from '@restro/db'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const askForSong = vi.fn()

vi.mock('@restro/core/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@restro/core/service')>()),
  askForSong: (...args: unknown[]) => askForSong(...args),
  readGuestSongs: async () => ({ door: 'open' }),
}))

const { handleSongAsk } = await import('./guest-api')

const tenantId = newId('tn')
const venueId = newId('vn')
const songRequestId = newId('sq')
const songId = newId('sg')
const HANDLE = 'AAAAAAAAAAAAAAAAAAAAAA'

const deps = {
  pool: {} as DbPool,
  chooseSong: async () => ({ ok: true as const, songId, known: true }),
}

function post(over: Record<string, unknown> = {}): Request {
  return new Request('https://restro.test/api/songs/ask', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.41' },
    body: JSON.stringify({
      organization: tenantId,
      venue: venueId,
      actionId: crypto.randomUUID(),
      providerRef: 'e2e-guest-1',
      ...over,
    }),
  })
}

describe('POST /api/songs/ask: the free choice (#1206)', () => {
  beforeEach(() => askForSong.mockReset())

  it('hands the choice on, and answers with no card step', async () => {
    askForSong.mockResolvedValue({
      status: 'accepted',
      actionId: 'a',
      details: { songRequestId, free: true },
    })
    const response = await handleSongAsk(post({ free: true }), deps)
    expect(askForSong.mock.calls[0]?.[1]).toMatchObject({ songId, free: true })
    expect(await response.json()).toMatchObject({ ok: true, songRequestId, payment: null })
  })

  it.each([
    ['left out', {}],
    ['false', { free: false }],
  ])('says nothing of it where the flag is %s: the ordinary, paid ask', async (_case, over) => {
    askForSong.mockResolvedValue({
      status: 'accepted',
      actionId: 'a',
      details: { songRequestId, free: false },
      paymentHandle: HANDLE,
    })
    const response = await handleSongAsk(post(over), deps)
    expect(Object.keys(askForSong.mock.calls[0]?.[1] as object)).not.toContain('free')
    expect(await response.json()).toMatchObject({ ok: true, payment: { handle: HANDLE } })
  })

  it('words the refusal of a free ask for the guest’s screen', async () => {
    askForSong.mockResolvedValue({ status: 'refused', actionId: null, code: 'free_not_allowed' })
    const response = await handleSongAsk(post({ free: true }), deps)
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ ok: false, refusal: 'free_not_allowed' })
  })

  it('hands on what the button showed, and answers a changed price with both amounts (D222)', async () => {
    const change = { oldMinor: 500, newMinor: 700, currency: 'EUR' }
    askForSong.mockResolvedValue({
      status: 'refused',
      actionId: null,
      code: 'price_changed',
      details: change,
    })
    const response = await handleSongAsk(post({ seenMinor: 500 }), deps)
    expect(askForSong.mock.calls[0]?.[1]).toMatchObject({ seenMinor: 500 })
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ ok: false, refusal: 'price_changed', change })
  })

  it('leaves a page that sends no amount to the command, and refuses one that is no amount', async () => {
    askForSong.mockResolvedValue({
      status: 'refused',
      actionId: null,
      code: 'page_outdated',
      details: {},
    })
    const response = await handleSongAsk(post(), deps)
    expect(askForSong.mock.calls[0]?.[1]).toMatchObject({ seenMinor: undefined })
    expect(await response.json()).toEqual({ ok: false, refusal: 'page_outdated' })
    for (const seenMinor of [-1, 4.5, '500', null]) {
      const wrong = await handleSongAsk(post({ seenMinor }), deps)
      expect(wrong.status).toBe(400)
    }
    expect(askForSong).toHaveBeenCalledTimes(1)
  })
})
