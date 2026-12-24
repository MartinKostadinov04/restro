// @vitest-environment jsdom
// The song page reads a request for as long as its line can still change, and then stops (#1323).

import { type SongGuestRequest, type SongsState, SongsStateSchema } from '@restro/shell'
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useSongs } from './use-songs'

vi.mock('@/music/actions', () => ({ searchSongsAction: vi.fn() }))

const IDS = { organization: 'tn_0000000000000000000001', venue: 'vn_0000000000000000000001' }
const POLL_MS = 6_000
const HOUR_MS = 3_600_000

function request(over: Partial<SongGuestRequest> = {}): SongGuestRequest {
  return {
    id: 'sq_0000000000000000000001',
    kind: 'song',
    title: 'Song',
    artist: 'Artist',
    isFree: false,
    ownFree: false,
    status: 'played',
    place: null,
    attachedToId: null,
    ahead: null,
    moneyState: 'held',
    moneyWasHeld: true,
    reason: null,
    amountMinor: 500,
    currency: 'EUR',
    canWithdraw: false,
    withdrawn: false,
    report: null,
    canReport: false,
    ...over,
  }
}

const FREE = { isFree: true, ownFree: true, moneyState: null, moneyWasHeld: false, amountMinor: 0 }

let mine: SongGuestRequest[] = []
let reads = 0
let visibility: DocumentVisibilityState = 'visible'

function reply(): SongsState {
  return SongsStateSchema.parse({
    venueName: 'Venue',
    door: 'open',
    price: { requestMinor: 500, greetingMinor: null, currency: 'EUR' },
    greetings: false,
    freeGreetings: false,
    freeRequests: false,
    livePaid: [],
    showNames: false,
    releaseMinutes: 60,
    timeZone: 'Europe/Sofia',
    canPay: true,
    mine,
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  reads = 0
  visibility = 'visible'
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      // The queue's published file is read too, and is not what is counted here.
      if (!url.startsWith('/api/songs?')) return new Response(null, { status: 404 })
      reads += 1
      return Response.json(reply())
    }),
  )
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(document, 'visibilityState')
})

/** One poll at a time: React holds an update until its `act` ends, so a long one would not read. */
async function pass(ms: number) {
  let left = ms
  do {
    const step = Math.min(left, POLL_MS)
    await act(() => vi.advanceTimersByTimeAsync(step))
    left -= step
  } while (left > 0)
}

async function open(...rows: SongGuestRequest[]) {
  mine = rows
  const { result } = renderHook(() => useSongs(IDS))
  await pass(0)
  expect(result.current.stage).toBe('ready')
  return result
}

describe('useSongs, reading the guest’s requests again', () => {
  it('shows the payment of a played song without a reload, and then stops', async () => {
    const result = await open(request())
    mine = [request({ moneyState: 'captured' })]
    await pass(POLL_MS)
    expect(result.current.state?.mine[0]?.moneyState).toBe('captured')
    const settled = reads
    await pass(HOUR_MS)
    expect(reads).toBe(settled)
  })

  it('puts a free song back to waiting when the DJ undoes the mark', async () => {
    const result = await open(request(FREE))
    mine = [request({ ...FREE, status: 'waiting' })]
    await pass(POLL_MS)
    expect(result.current.state?.mine[0]?.status).toBe('waiting')
    // Live again: read for as long as it takes.
    const before = reads
    await pass(100 * POLL_MS)
    expect(reads).toBe(before + 100)
  })

  it('gives up on a payment that never ends', async () => {
    await open(request())
    await pass(HOUR_MS)
    expect(reads).toBe(1 + 120)
  })

  it('does not read on a request that ended without a play', async () => {
    await open(request({ status: 'released', moneyState: 'released', reason: 'night_ended' }))
    await pass(HOUR_MS)
    expect(reads).toBe(1)
  })

  it('neither reads nor uses up the wait while the page is hidden', async () => {
    await open(request())
    visibility = 'hidden'
    await pass(HOUR_MS)
    expect(reads).toBe(1)
    visibility = 'visible'
    await pass(HOUR_MS)
    expect(reads).toBe(1 + 120)
  })
})
