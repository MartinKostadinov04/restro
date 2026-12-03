// The contract test of the music service's boundary (#522): every call goes through recorded
// responses, and nothing here reaches the real service. The recordings live in
// `fixtures/recordings/` and say in their own `source` field where their shapes came from.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { MusicServiceError } from './errors'
import {
  collapseDuplicates,
  DETAILS_REFS_PER_CALL,
  MAX_ANSWER_BYTES,
  refreshSongs,
  searchMusic,
} from './search'
import { loadRecording, noSleep, recordedFetcher, TEST_API_KEY } from './testing/index'

const replay = (name: string) => ({
  fetcher: recordedFetcher(loadRecording(name)),
  sleep: noSleep,
})

const BG = 'BG'

describe('the music service boundary, on recorded responses', () => {
  it('answers a search with songs, one of each recording, and drops what is not one', async () => {
    const result = await searchMusic(
      { query: 'yellow', apiKey: TEST_API_KEY, country: BG },
      replay('a-search-answers-songs'),
    )
    // Five results came back: the song, the same recording under another release (collapsed), a
    // podcast in the Music category, a live broadcast, and one blocked in the guest's country.
    expect(result.songs).toEqual([
      {
        providerRef: 'yKNxeF4KMsY',
        title: 'Coldplay - Yellow (Official Video)',
        artist: 'Coldplay',
        durationMs: 272_000,
        artworkUrl: 'https://i.ytimg.com/vi/yKNxeF4KMsY/hqdefault.jpg',
      },
    ])
    expect(result.nextPageToken).toBe('CBkQAA')
    expect(result.dropped).toBe(4)
  })

  it('returns nothing for a podcast title, in either language (#522 acceptance)', async () => {
    const result = await searchMusic(
      { query: 'music makers podcast', apiKey: TEST_API_KEY, country: BG },
      replay('a-podcast-title-returns-nothing'),
    )
    expect(result.songs).toEqual([])
    expect(result.dropped).toBe(4)
  })

  it('keeps a song with "podcast" inside a word, and still drops the real one (#522 acceptance)', async () => {
    const result = await searchMusic(
      { query: 'podcasting blues', apiKey: TEST_API_KEY, country: BG },
      replay('a-word-containing-podcast-is-kept'),
    )
    expect(result.songs.map((song) => song.title)).toEqual([
      'Podcasting Blues - The Signals (Official Audio)',
      'Coldplay - Clocks (Official Video)',
    ])
  })

  it('says `quota` when the service refuses the day, and nothing else', async () => {
    const failure = await searchMusic(
      { query: 'yellow', apiKey: TEST_API_KEY, country: BG },
      replay('the-service-s-quota-is-gone'),
    ).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(MusicServiceError)
    expect(failure).toMatchObject({ failure: 'quota', reason: 'quotaExceeded' })
  })

  it('does not retry a 429: one call, a `quota` failure (#708)', async () => {
    const recorded = recordedFetcher(loadRecording('the-service-says-too-many-requests'))
    let calls = 0
    const fetcher = ((...args: Parameters<typeof fetch>) => {
      calls += 1
      return recorded(...args)
    }) as typeof fetch
    const failure = await searchMusic(
      { query: 'yellow', apiKey: TEST_API_KEY, country: BG },
      { fetcher, sleep: noSleep },
    ).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(MusicServiceError)
    expect(failure).toMatchObject({ failure: 'quota' })
    expect(calls).toBe(1)
  })

  it('still retries a 503 once (#708)', async () => {
    let calls = 0
    const fetcher = (async () => {
      calls += 1
      return new Response('{}', { status: 503 })
    }) as unknown as typeof fetch
    const failure = await searchMusic(
      { query: 'yellow', apiKey: TEST_API_KEY, country: BG },
      { fetcher, sleep: noSleep },
    ).catch((error: unknown) => error)
    expect(failure).toMatchObject({ failure: 'temporary' })
    expect(calls).toBe(2)
  })

  it('refuses an oversized answer as malformed without reading the rest or parsing it (#708)', async () => {
    const chunk = new TextEncoder().encode(`${' '.repeat(64 * 1024 - 1)}x`)
    const chunks = Math.ceil(MAX_ANSWER_BYTES / chunk.byteLength) * 20
    let pulled = 0
    const realParse = JSON.parse
    let parsed = 0
    JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
      parsed += 1
      return realParse(...args)
    }) as typeof JSON.parse
    try {
      const fetcher = (async () => {
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (pulled >= chunks) return controller.close()
            pulled += 1
            controller.enqueue(chunk)
          },
        })
        return new Response(body, { status: 200 })
      }) as unknown as typeof fetch
      const failure = await searchMusic(
        { query: 'yellow', apiKey: TEST_API_KEY, country: BG },
        { fetcher, sleep: noSleep },
      ).catch((error: unknown) => error)
      expect(failure).toMatchObject({ failure: 'malformed', reason: 'body_too_large' })
    } finally {
      JSON.parse = realParse
    }
    expect(pulled).toBeLessThan(chunks)
    expect(parsed).toBe(0)
  })

  it('refreshes by id, reports what the service no longer returns, and ignores a country', async () => {
    const result = await refreshSongs(
      { refs: ['yKNxeF4KMsY', 'bbbbbbbbbb2', 'cccccccccc9'], apiKey: TEST_API_KEY },
      replay('a-refresh-finds-one-song-gone'),
    )
    // The first is blocked in BG and a refresh still keeps it: a country's block is not a reason
    // to forget a song a guest somewhere chose (D174 point 1).
    expect(result.songs.map((song) => song.providerRef)).toEqual(['yKNxeF4KMsY', 'bbbbbbbbbb2'])
    expect(result.gone).toEqual(['cccccccccc9'])
  })

  it('refuses a refresh batch bigger than the fifty D174 names', async () => {
    const refs = Array.from({ length: DETAILS_REFS_PER_CALL + 1 }, (_, at) =>
      `ref${String(at).padStart(8, '0')}`.slice(0, 11),
    )
    await expect(refreshSongs({ refs, apiKey: TEST_API_KEY })).rejects.toThrow(/fifty|50/)
  })

  it('collapses the same recording under different releases, and never a remix', () => {
    const song = (title: string, artist = 'Coldplay') => ({
      providerRef: 'x'.repeat(11),
      title,
      artist,
      durationMs: 1,
      artworkUrl: null,
    })
    const kept = collapseDuplicates([
      song('Coldplay - Yellow (Official Video)'),
      song('Coldplay - Yellow [Official Audio] HD'),
      song('Coldplay - Yellow (Remastered 2021)'),
      song('Coldplay - Yellow (Tiësto Remix)'),
      song('Coldplay - Clocks'),
    ])
    expect(kept.map((entry) => entry.title)).toEqual([
      'Coldplay - Yellow (Official Video)',
      'Coldplay - Yellow (Tiësto Remix)',
      'Coldplay - Clocks',
    ])
  })
})

describe('the recordings themselves', () => {
  const dir = join(fileURLToPath(new URL('../', import.meta.url)), 'fixtures', 'recordings')

  it('exist, say where their shapes came from, and carry no key (#522)', () => {
    const files = readdirSync(dir).filter((name) => name.endsWith('.json'))
    expect(files.length).toBeGreaterThan(3)
    for (const file of files) {
      const recording = loadRecording(file.replace(/\.json$/, ''))
      expect(recording.source, file).toMatch(/developers\.google\.com/)
      expect(readFileSync(join(dir, file), 'utf8'), file).not.toMatch(/AIza|api[_-]?key/i)
    }
  })
})
