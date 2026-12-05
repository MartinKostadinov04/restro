// The pause causes with words of their own (#921) are codes that really exist: the breaker's three
// (#919), the probe's two, and the connector's refusal codes. The worker's own test pins
// `PROBE_CAUSES`.
import { describe, expect, it } from 'vitest'

import { REFUSAL_CODES } from '../connectors/service/schemas'
import {
  PAUSE_CAUSES,
  pauseCauseOf,
  REFUSED_PAUSE_CAUSES,
  refusedPauseCauseOf,
  TEAM_PAUSE_CAUSES,
  teamPauseCauseOf,
  WAITING_PAUSE_CAUSES,
} from '../pause-causes'
import { BREAKER_CAUSES } from './breaker'

describe('the causes of a pause', () => {
  it('are the breaker’s causes and codes a POS refuses with, and nothing invented', () => {
    expect([...WAITING_PAUSE_CAUSES, ...TEAM_PAUSE_CAUSES].sort()).toEqual(
      Object.values(BREAKER_CAUSES).sort(),
    )
    const probe = ['training_mode', 'fiscal_device']
    for (const cause of REFUSED_PAUSE_CAUSES) {
      expect([...REFUSAL_CODES, ...probe]).toContain(cause)
    }
  })

  it('knows each one, and no other', () => {
    for (const cause of PAUSE_CAUSES) expect(pauseCauseOf(cause)).toBe(cause)
    for (const other of ['staff', 'busy', 'read_failed', 'made_up', '', null, undefined]) {
      expect(pauseCauseOf(other)).toBeNull()
    }
    expect(refusedPauseCauseOf('credentials')).toBe('credentials')
    expect(refusedPauseCauseOf('pos_unreachable')).toBeNull()
    expect(refusedPauseCauseOf('pos_answer_unreadable')).toBeNull()
  })

  it('has one cause that Restro’s team must fix: an answer it can’t read (#919)', () => {
    expect(TEAM_PAUSE_CAUSES).toEqual([BREAKER_CAUSES.unreadable])
    expect(teamPauseCauseOf('pos_answer_unreadable')).toBe('pos_answer_unreadable')
    for (const other of ['pos_unreachable', 'credentials', 'other', null]) {
      expect(teamPauseCauseOf(other)).toBeNull()
    }
  })
})
