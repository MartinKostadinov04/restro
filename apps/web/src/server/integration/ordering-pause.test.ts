// The Status card's Ordering row from a connection pause row (#918): times on the venue's clock,
// the reason for everyone, the codes and the last probes for Restro's team only, a row written
// before the diagnosis read as before, and nothing of an error's text ever in the view.
import { describe, expect, it } from 'vitest'

import { orderingPauseOf } from './service'

const SECRET = 'hunter2-made-up-secret'
// 20:14 UTC is 22:14 in Sofia (UTC+2 in December).
const since = Date.parse('2026-12-05T20:14:00Z')
const iso = (minutes: number) => new Date(since + minutes * 60_000).toISOString()

const diagnosis = {
  lastGood: { at: iso(-1), ms: 140 },
  lastFailure: { at: iso(0), source: 'probe', class: 'http_5xx', httpStatus: 503, ms: 812 },
  recent: [
    { at: iso(0), outcome: 'bad', class: 'http_5xx', ms: 812 },
    { at: iso(1), outcome: 'good', ms: 120 },
  ],
}
const row = (details: Record<string, unknown>) => ({
  startedAt: new Date(since),
  nextProbeAt: new Date(since + 2 * 60_000),
  details: { breaker: { open: { since } }, unstable: false, ...details },
  cause: 'pos_unreachable',
  timezone: 'Europe/Sofia',
})

describe('the Ordering row of a connection pause', () => {
  it('gives an owner the times and the reason, without the codes or the probes', () => {
    expect(orderingPauseOf(row({ diagnosis }), false)).toEqual({
      since: '22:14',
      lastGood: '22:13',
      nextCheck: '22:16',
      failure: { class: 'http_5xx', ms: 812, team: null },
      cause: 'pos_unreachable',
      recent: [],
    })
  })

  it('gives Restro’s team the codes and the last probes as well', () => {
    expect(orderingPauseOf(row({ diagnosis }), true)).toEqual({
      since: '22:14',
      lastGood: '22:13',
      nextCheck: '22:16',
      failure: {
        class: 'http_5xx',
        ms: 812,
        team: { class: 'http_5xx', httpStatus: 503, ms: 812 },
      },
      cause: 'pos_unreachable',
      recent: [
        { time: '22:14', outcome: 'bad', class: 'http_5xx', ms: 812 },
        { time: '22:15', outcome: 'good', class: null, ms: 120 },
      ],
    })
  })

  it('reads a row written before the diagnosis: the times it has, no reason', () => {
    expect(orderingPauseOf(row({}), true)).toEqual({
      since: '22:14',
      lastGood: null,
      nextCheck: '22:16',
      failure: null,
      cause: 'pos_unreachable',
      recent: [],
    })
  })

  it('carries the cause for everyone when it has words, and null when it has none', () => {
    expect(orderingPauseOf({ ...row({ diagnosis }), cause: 'training_mode' }, false).cause).toBe(
      'training_mode',
    )
    expect(orderingPauseOf({ ...row({ diagnosis }), cause: 'made_up' }, false).cause).toBeNull()
  })

  it('gives no reason for a failure older than the pause', () => {
    const older = { ...diagnosis, lastFailure: { ...diagnosis.lastFailure, at: iso(-30) } }
    expect(orderingPauseOf(row({ diagnosis: older }), false).failure).toBeNull()
  })

  it('never carries an error’s text, wherever a row might hold one', () => {
    const polluted = row({
      note: SECRET,
      diagnosis: {
        ...diagnosis,
        lastFailure: {
          ...diagnosis.lastFailure,
          message: `GET https://pos.example.test/?k=${SECRET}`,
        },
      },
    })
    for (const operator of [false, true]) {
      const text = JSON.stringify(orderingPauseOf(polluted, operator))
      expect(text).not.toContain(SECRET)
      expect(text).not.toContain('example.test')
    }
    // A diagnosis holding text of its own is not read at all: the row says no reason.
    expect(orderingPauseOf(polluted, true).failure).toBeNull()
  })
})
