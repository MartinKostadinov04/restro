// The nightly song refresh (#522; D174): what it is scheduled to do, and what it does without a
// key. Nothing here calls the music service — the service's own boundary is tested on recorded
// responses in `packages/music/youtube`, and this file never holds a key.
import { JOB_NAMES } from '@restro/core'
import { describe, expect, it } from 'vitest'
import { SONG_CACHE_DAYS } from '../src/jobs/purge'
import {
  createSongRefreshJob,
  hasMusicKey,
  musicKeyOf,
  REFRESH_AFTER_DAYS,
} from '../src/jobs/song-refresh'

const KEY_VARIABLE = ['MUSIC', 'SEARCH', 'API', 'KEY'].join('_')

describe('the song refresh job (#522)', () => {
  it('asks again well before the thirty days the provider allows', () => {
    expect(REFRESH_AFTER_DAYS).toBeLessThan(SONG_CACHE_DAYS)
    // Enough slack that a night the worker is down and a retry the next night both fit inside.
    expect(SONG_CACHE_DAYS - REFRESH_AFTER_DAYS).toBeGreaterThanOrEqual(7)
  })

  it('reads the key from the environment, trimmed, and treats blank as none', () => {
    expect(musicKeyOf({})).toBeNull()
    expect(musicKeyOf({ [KEY_VARIABLE]: '  ' })).toBeNull()
    expect(musicKeyOf({ [KEY_VARIABLE]: ' abc \n' })).toBe('abc')
    expect(hasMusicKey({})).toBe(false)
    expect(hasMusicKey({ [KEY_VARIABLE]: 'abc' })).toBe(true)
  })

  it('runs nightly, away from a club’s evening, under its own job name', () => {
    const job = createSongRefreshJob({ apiKey: null })
    expect(job.name).toBe(JOB_NAMES.songRefresh)
    expect(job.schedule).toEqual({ cron: '10 5 * * *', tz: 'Europe/Sofia' })
  })

  it('refreshes nothing and says so once when no key is set, instead of failing', async () => {
    const job = createSongRefreshJob({ apiKey: null })
    const said: { fields: unknown; message: string }[] = []
    const log = {
      warn: (fields: unknown, message: string) => said.push({ fields, message }),
      info: () => undefined,
    }
    // No pool is touched: without a key the handler returns before it reads anything.
    await job.handler?.([], {
      log,
      now: () => new Date('2026-11-30T03:10:00Z'),
      pool: null,
    } as never)
    expect(said).toHaveLength(1)
    expect(said[0]?.message).toContain('no music key')
    // The variable's name may be said; its value never is, and there is none here.
    expect(JSON.stringify(said)).not.toMatch(/AIza/)
  })
})
