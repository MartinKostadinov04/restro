// `POST /api/songs/report` (#530; row 1.18): the door's own half. The command is proved on a real
// Postgres (`packages/core/src/service/songs/reports.test.ts`); here it is a stub, so what is held
// is what the door owes: the body is the fixed shape, the session is his own cookie, the refusals
// are the endpoint's own codes, a report queues no job, and nothing in an answer can state a time.
import { newId } from '@restro/core'
import type { DbPool } from '@restro/db'
import { SONG_REPORT_REFUSALS } from '@restro/shell'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { VOLUME_WINDOW, VolumeLimiter } from '../guard/network-volume'

const reportSong = vi.fn()

vi.mock('@restro/core/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@restro/core/service')>()),
  reportSong: (...args: unknown[]) => reportSong(...args),
}))

const { handleSongReport } = await import('./guest-api')
const { songSessionCookieName } = await import('./guest-session')

const tenantId = newId('tn')
const venueId = newId('vn')
const songRequestId = newId('sq')
const pool = {} as DbPool
const COOKIE = 'A'.repeat(43)

const body = (over: Record<string, unknown> = {}) => ({
  organization: tenantId,
  venue: venueId,
  actionId: crypto.randomUUID(),
  songRequestId,
  reason: 'song',
  ...over,
})

function post(input: unknown, cookie: string | null = COOKIE): Request {
  return new Request('https://restro.test/api/songs/report', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-forwarded-for': '203.0.113.9',
      ...(cookie === null ? {} : { Cookie: `${songSessionCookieName(venueId)}=${cookie}` }),
    },
    body: JSON.stringify(input),
  })
}

describe('POST /api/songs/report (#530)', () => {
  beforeEach(() => reportSong.mockReset())

  it('files the reason against his own request, with his session and the tap’s action id', async () => {
    reportSong.mockResolvedValue({ status: 'accepted', actionId: 'a', details: {} })
    const form = body({ reason: 'money' })
    const response = await handleSongReport(post(form), { pool })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, songRequestId, state: 'open' })
    const input = reportSong.mock.calls[0]?.[1] as Record<string, unknown>
    expect(input).toMatchObject({
      tenantId,
      venueId,
      actionId: form.actionId,
      songRequestId,
      reason: 'money',
    })
    expect(input.sessionHash).toMatch(/^[0-9a-f]{64}$/)
    // A report moves nothing the queue file carries and opens no payment: no job is handed over.
    expect(input).not.toHaveProperty('queueJobs')
    expect(Object.keys(input)).not.toContain('tableId')
  })

  it('answers with nothing that can state a time', async () => {
    reportSong.mockResolvedValue({ status: 'accepted', actionId: 'a', details: {} })
    const answer = (await (await handleSongReport(post(body()), { pool })).json()) as object
    expect(Object.keys(answer).sort()).toEqual(['ok', 'songRequestId', 'state'])
  })

  it('names a second report as report_open, and a reason that cannot apply as its own refusal', async () => {
    for (const code of ['report_open', 'reason_not_applicable', 'request_missing']) {
      reportSong.mockResolvedValue({ status: 'refused', actionId: null, code })
      const response = await handleSongReport(post(body()), { pool })
      expect(response.status).toBe(409)
      expect(await response.json()).toEqual({ ok: false, refusal: code })
    }
  })

  it('answers any other refusal as unavailable, and only ever with a code of its own list', async () => {
    reportSong.mockResolvedValue({ status: 'refused', actionId: null, code: 'busy' })
    const answer = (await (await handleSongReport(post(body()), { pool })).json()) as {
      refusal: string
    }
    expect(answer.refusal).toBe('unavailable')
    expect(SONG_REPORT_REFUSALS).toContain(answer.refusal)
  })

  it('takes only the four reasons, and no free text, without calling the command', async () => {
    for (const bad of [
      body({ reason: 'it was bad' }),
      body({ reason: 'song', note: 'free text' }),
      body({ reason: undefined }),
      body({ songRequestId: 'nope' }),
    ]) {
      const response = await handleSongReport(post(bad), { pool })
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ ok: false, refusal: 'invalid_request' })
    }
    expect(reportSong).not.toHaveBeenCalled()
  })

  it('treats a phone with no session as one with no request of its own', async () => {
    const response = await handleSongReport(post(body(), null), { pool })
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ ok: false, refusal: 'request_missing' })
    expect(reportSong).not.toHaveBeenCalled()
  })

  it('answers a network past its limit with rate_limited, without calling the command', async () => {
    const asks = new VolumeLimiter({ ...VOLUME_WINDOW, blockAfter: 1 })
    const logged = vi.spyOn(console, 'info').mockImplementation(() => {})
    const response = await handleSongReport(post(body()), { pool, asks })
    expect(response.status).toBe(429)
    expect(await response.json()).toEqual({ ok: false, refusal: 'rate_limited' })
    expect(reportSong).not.toHaveBeenCalled()
    // The block names the venue, so a room that has gone dark can be found (#962), and nothing of
    // the guest's: not his address (203.0.113.9, the request's), not his session.
    const line = JSON.parse(String(logged.mock.calls[0]?.[0])) as Record<string, unknown>
    expect(line).toEqual({ level: 'info', event: 'songs_limit_reached', venueId })
    logged.mockRestore()
  })
})
