// The page's own wording rule (#564, #559): no line promises a closing hour after the night was
// ended, and the reservation counts say "so far" only while the night is still going.
import { describe, expect, it } from 'vitest'

import { nightStateLine, reservationsAreSoFar } from './night-state'

const base = { dayEndsAt: '07:00', endedAt: null }

describe('the night state line', () => {
  it('promises the closing hour only while the night is going on', () => {
    expect(nightStateLine({ ...base, today: true, ended: false })).toEqual({
      key: 'nt_live',
      time: '07:00',
    })
  })

  it('says the night was ended, and when, never the closing hour', () => {
    expect(nightStateLine({ ...base, today: true, ended: true, endedAt: '13:17' })).toEqual({
      key: 'nt_ended',
      time: '13:17',
    })
  })

  it('says it was ended even where the time is not known', () => {
    expect(nightStateLine({ ...base, today: true, ended: true })).toEqual({
      key: 'nt_ended_plain',
    })
  })

  it('reads an earlier night as closed at its day’s end', () => {
    expect(nightStateLine({ ...base, today: false, ended: false })).toEqual({
      key: 'nt_closed',
      time: '07:00',
    })
  })
})

describe('the reservation counts', () => {
  it('are the record so far only on a night still going', () => {
    expect(reservationsAreSoFar({ today: true, ended: false })).toBe(true)
    expect(reservationsAreSoFar({ today: true, ended: true })).toBe(false)
    expect(reservationsAreSoFar({ today: false, ended: false })).toBe(false)
  })
})
