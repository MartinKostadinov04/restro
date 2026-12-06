// What one network may search for (#963). The limiter's own machinery is proved in
// `../server/guard/network-volume.test.ts` and the budget's ceiling in
// `../server/songs/guest-limits.test.ts`; what is proved here is the search's own wiring: every
// attempt is counted — a search the provider then refuses has already cost its count, as a unit of
// the ration has — and a network over the budget keeps the songs our own table holds, with a
// narrowed line of its own rather than a refusal.
import { MusicServiceError } from '@restro/youtube'
import { describe, expect, it, vi } from 'vitest'

import { VolumeLimiter } from '../server/guard/network-volume'
import { SONG_ASK_LIMITS } from '../server/songs/guest-api'
import { SONG_SEARCH_LIMITS, searchAllowed, songSearches } from './limits'
import { forgetSearchAnswers, type SpendState, searchSongs } from './search'

const NET = '203.0.113.7'
const HEADERS = new Headers({ 'cf-connecting-ip': NET })

const OUR_OWN = [
  { providerRef: 'r1', title: 'Едно на сто', artist: 'Преслава', durationMs: 1, artworkUrl: null },
] as const

function room() {
  const clock = { now: 0 }
  return { clock, limiter: new VolumeLimiter(SONG_SEARCH_LIMITS, () => clock.now) }
}

describe('the search budget of one network (#963)', () => {
  it('is the song endpoints’ own write budget, on the shared window', () => {
    // One "network" is a club's whole room behind its wi-fi, never one guest, so the number is
    // sized for a room. Lowering it towards one visit's handful of calls would block the club.
    expect(SONG_SEARCH_LIMITS.blockAfter).toBe(3_000)
    expect(SONG_SEARCH_LIMITS.blockAfter).toBe(SONG_ASK_LIMITS.blockAfter)
    expect(SONG_SEARCH_LIMITS.windowMs).toBe(SONG_ASK_LIMITS.windowMs)
    expect(SONG_SEARCH_LIMITS.blockMs).toBe(SONG_ASK_LIMITS.blockMs)
  })

  it('counts the attempt and refuses at the budget’s own search', () => {
    const { limiter } = room()
    for (let search = 1; search < SONG_SEARCH_LIMITS.blockAfter; search += 1) {
      expect(searchAllowed(HEADERS, 'vn_1', limiter)).toBe(true)
    }
    expect(limiter.stateOf(NET)?.count).toBe(SONG_SEARCH_LIMITS.blockAfter - 1)
    const blocked = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    expect(searchAllowed(HEADERS, 'vn_1', limiter)).toBe(false)
    // The venue is logged once, so a room that has gone quiet can be found; never the address.
    expect(blocked).toHaveBeenCalledTimes(1)
    expect(blocked.mock.calls[0]?.[0]).toContain('music_search_limit_reached')
    expect(blocked.mock.calls[0]?.[0]).not.toContain(NET)
    blocked.mockRestore()
  })

  it('counts a search the provider then refuses, exactly as the ration does', async () => {
    forgetSearchAnswers()
    const { limiter } = room()
    const spends: number[] = []
    expect(searchAllowed(HEADERS, 'vn_1', limiter)).toBe(true)
    const answer = await searchSongs(
      {
        ourOwn: async () => OUR_OWN,
        spend: async (): Promise<SpendState> => {
          spends.push(1)
          return { ok: true, spent: 1, ration: 90 }
        },
        service: async () => {
          throw new MusicServiceError('temporary', 'the service is away')
        },
        log: () => undefined,
      },
      { query: 'преслава', wider: true },
    )
    // The call failed, the unit is gone and so is the count: nothing is given back.
    expect(spends).toHaveLength(1)
    expect(answer.narrowed).toBe('service_unavailable')
    expect(limiter.stateOf(NET)?.count).toBe(1)
  })

  it('keeps our own rows for a network over the budget, with its own narrowed line', async () => {
    forgetSearchAnswers()
    const answer = await searchSongs(
      {
        ourOwn: async () => OUR_OWN,
        // What the action's `spend` answers while the network is blocked: nothing of the
        // platform's day is touched, so no unit of the ration is spent for a blocked room.
        spend: async (): Promise<SpendState> => ({
          ok: false,
          spent: 0,
          ration: 0,
          why: 'too_many_searches',
        }),
        service: async () => {
          throw new Error('the provider must not be asked')
        },
        log: () => undefined,
      },
      { query: 'преслава', wider: true },
    )
    expect(answer.narrowed).toBe('too_many_searches')
    expect(answer.songs.map((song) => song.providerRef)).toEqual(['r1'])
  })

  it('remembers one set of counters for the whole process', () => {
    expect(songSearches).toBeInstanceOf(VolumeLimiter)
  })
})
