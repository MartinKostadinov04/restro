// What a guest's search answers, and what it costs (#522; D174, D182). Nothing here goes near the
// real service: the service is a function the test hands in, and the only recorded answers in this
// ticket are the music package's own fixtures.
//
// The ticket's own acceptance line is the first test: with the ration spent, a guest still finds
// and can request any song already in our own table, and is told why the search is narrower.
import { MusicServiceError } from '@restro/youtube'
import { beforeEach, describe, expect, it } from 'vitest'

import { DAILY_SEARCH_RATION } from './budget'
import {
  forgetSearchAnswers,
  normaliseQuery,
  OUR_OWN_IS_ENOUGH,
  type SearchDeps,
  searchSongs,
} from './search'

const song = (ref: string, title: string, artist = 'Test') => ({
  providerRef: ref,
  title,
  artist,
  durationMs: 200_000,
  artworkUrl: null,
})

function deps(over: Partial<SearchDeps> = {}): SearchDeps & { spent: () => number } {
  let spent = 0
  const base: SearchDeps = {
    ourOwn: async () => [],
    spend: async () => {
      spent += 1
      return { ok: true, spent, ration: DAILY_SEARCH_RATION }
    },
    service: async () => ({
      songs: [song('s1', 'From the service')],
      nextPageToken: null,
      dropped: 0,
    }),
    log: () => undefined,
    ...over,
  }
  return { ...base, spent: () => spent }
}

describe('the song search a guest sees (#522)', () => {
  beforeEach(() => {
    forgetSearchAnswers()
  })

  it('answers from our own table with the ration spent, and says why it is narrower', async () => {
    const ours = [song('held', 'Edno na sto')]
    const wired = deps({
      ourOwn: async () => ours,
      spend: async () => ({ ok: false, spent: DAILY_SEARCH_RATION, ration: DAILY_SEARCH_RATION }),
      service: async () => {
        throw new Error('the service must not be called once the ration is spent')
      },
    })
    const answer = await searchSongs(wired, { query: 'edno' })
    expect(answer.songs.map((hit) => hit.providerRef)).toEqual(['held'])
    // Ours, so it is requestable whatever the service does.
    expect(answer.songs[0]?.ours).toBe(true)
    expect(answer.narrowed).toBe('ration_spent')
    expect(answer.ration).toEqual({ spent: DAILY_SEARCH_RATION, ration: DAILY_SEARCH_RATION })
  })

  it('spends nothing when our own rows already fill a phone’s screen', async () => {
    const ours = Array.from({ length: OUR_OWN_IS_ENOUGH }, (_, at) => song(`o${at}`, `Song ${at}`))
    let called = 0
    const wired = deps({
      ourOwn: async () => ours,
      service: async () => {
        called += 1
        return { songs: [], nextPageToken: null, dropped: 0 }
      },
    })
    const answer = await searchSongs(wired, { query: 'song' })
    expect(called).toBe(0)
    expect(wired.spent()).toBe(0)
    expect(answer.narrowed).toBeNull()
    expect(answer.songs).toHaveLength(OUR_OWN_IS_ENOUGH)
  })

  it('asks the service anyway when the guest asks for a wider search', async () => {
    const ours = Array.from({ length: OUR_OWN_IS_ENOUGH }, (_, at) => song(`o${at}`, `Song ${at}`))
    const wired = deps({ ourOwn: async () => ours })
    const answer = await searchSongs(wired, { query: 'song', wider: true })
    expect(wired.spent()).toBe(1)
    expect(answer.songs.some((hit) => hit.providerRef === 's1')).toBe(true)
  })

  it('shares one call between two phones typing the same thing, and one unit', async () => {
    let calls = 0
    const wired = deps({
      service: async () => {
        calls += 1
        await new Promise((resolve) => setTimeout(resolve, 5))
        return { songs: [song('s1', 'Both')], nextPageToken: null, dropped: 0 }
      },
    })
    const [first, second] = await Promise.all([
      searchSongs(wired, { query: 'both' }),
      searchSongs(wired, { query: 'Both ' }),
    ])
    expect(calls).toBe(1)
    expect(wired.spent()).toBe(1)
    expect(first.songs.map((hit) => hit.providerRef)).toEqual(['s1'])
    expect(second.songs.map((hit) => hit.providerRef)).toEqual(['s1'])
  })

  it('reuses one answer for a few hours, so the same hit all night is one call', async () => {
    const wired = deps()
    await searchSongs(wired, { query: 'again' })
    await searchSongs(wired, { query: 'again' })
    expect(wired.spent()).toBe(1)
  })

  it('shows the same recording once, ours first, and keeps a remix apart', async () => {
    const wired = deps({
      ourOwn: async () => [song('held', 'Edno na sto', 'Azis')],
      service: async () => ({
        songs: [
          song('other', 'Edno na sto (Remastered 2019)', 'Azis'),
          song('remix', 'Edno na sto (Dim4ou Remix)', 'Azis'),
        ],
        nextPageToken: null,
        dropped: 0,
      }),
    })
    const answer = await searchSongs(wired, { query: 'edno' })
    expect(answer.songs.map((hit) => hit.providerRef)).toEqual(['held', 'remix'])
    expect(answer.songs.map((hit) => hit.ours)).toEqual([true, false])
  })

  it('says so when no key is set, and never pretends the search was whole', async () => {
    const wired = deps({ ourOwn: async () => [song('held', 'Ours')], service: null })
    const answer = await searchSongs(wired, { query: 'ours' })
    expect(answer.narrowed).toBe('not_configured')
    expect(answer.songs.map((hit) => hit.providerRef)).toEqual(['held'])
    expect(wired.spent()).toBe(0)
  })

  it('stops asking for the rest of the service’s day once it says the quota is gone', async () => {
    let calls = 0
    const wired = deps({
      ourOwn: async () => [song('held', 'Ours')],
      service: async () => {
        calls += 1
        throw new MusicServiceError('quota', 'quotaExceeded')
      },
    })
    const first = await searchSongs(wired, { query: 'one' })
    expect(first.narrowed).toBe('ration_spent')
    const second = await searchSongs(wired, { query: 'two' })
    // A different query, so nothing was remembered: it is the service's refusal that held it back.
    expect(calls).toBe(1)
    expect(wired.spent()).toBe(1)
    expect(second.narrowed).toBe('ration_spent')
    expect(second.songs.map((hit) => hit.providerRef)).toEqual(['held'])
  })

  it('sends nothing anywhere for one letter', async () => {
    const wired = deps()
    const answer = await searchSongs(wired, { query: 'a' })
    expect(answer).toMatchObject({ songs: [], narrowed: 'query_too_short' })
    expect(wired.spent()).toBe(0)
  })

  it('keeps the unit when the service refuses, and still answers from our own rows', async () => {
    const wired = deps({
      ourOwn: async () => [song('held', 'Ours')],
      service: async () => {
        throw new Error('the service is not reachable')
      },
    })
    const answer = await searchSongs(wired, { query: 'ours' })
    expect(answer.narrowed).toBe('service_unavailable')
    expect(answer.songs.map((hit) => hit.providerRef)).toEqual(['held'])
    // The unit was counted before the call: "even invalid requests incur a quota cost".
    expect(wired.spent()).toBe(1)
  })

  it("strips the service's OR and leading NOT from what a guest typed, before anything is sent (#708)", async () => {
    const sent: string[] = []
    const wired = deps({
      service: async (query) => {
        sent.push(query)
        return { songs: [], nextPageToken: null, dropped: 0 }
      },
    })
    await searchSongs(wired, { query: '  yellow | -podcast  --live｜x ' })
    expect(sent).toEqual(['yellow podcast live x'])
    expect(normaliseQuery('Jay-Z - Empire')).toBe('Jay-Z Empire')
  })
})
