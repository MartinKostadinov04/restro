import { describe, expect, it } from 'vitest'

import {
  type GroupedPause,
  groupReasonOf,
  groupsDue,
  PAUSE_GROUP,
  type PriorGroupAlert,
  pauseReasonOf,
  sharedReason,
} from './pause-group'

const MIN = 60_000
const T0 = Date.UTC(2026, 11, 5, 21, 0, 0)

let counter = 0
const pause = (at: number, over: Partial<GroupedPause> = {}): GroupedPause => {
  counter += 1
  return {
    tenantId: `org_${counter}`,
    venueId: `vn_${counter}`,
    integrationId: `in_${counter}`,
    posKind: 'barsy',
    startedAt: T0 + at * MIN,
    reason: 'timeout',
    ...over,
  }
}

const alertAt = (at: number, count: number, posKind = 'barsy'): PriorGroupAlert => ({
  posKind,
  count,
  raisedAt: T0 + at * MIN,
})

describe('groupsDue (#920)', () => {
  it('raises one alert for two pauses on the same kind within 5 minutes, across organisations', () => {
    const due = groupsDue([pause(0), pause(4)], [], T0 + 5 * MIN)
    expect(due).toHaveLength(1)
    expect(due[0]).toMatchObject({ posKind: 'barsy', count: 2, reason: 'timeout' })
  })

  it('hangs the alert on the newest pause', () => {
    const newest = pause(3)
    const [group] = groupsDue([pause(0), newest, pause(1)], [], T0 + 4 * MIN)
    expect(group?.anchor).toBe(newest)
  })

  it('raises one more alert for a third pause, and not within 10 minutes of the last', () => {
    const first = [pause(0), pause(1)]
    const all = [...first, pause(3)]
    // The first alert went at minute 1; the third pause joined at minute 3.
    const prior = [alertAt(1, 2)]
    expect(groupsDue(all, prior, T0 + 4 * MIN)).toEqual([])
    expect(groupsDue(all, prior, T0 + 10 * MIN)).toEqual([])
    const [again] = groupsDue(all, prior, T0 + 11 * MIN)
    expect(again).toMatchObject({ count: 3 })
  })

  it('raises nothing again while the count has not grown', () => {
    expect(groupsDue([pause(0), pause(1)], [alertAt(1, 2)], T0 + 30 * MIN)).toEqual([])
  })

  it('raises nothing for two different kinds', () => {
    expect(groupsDue([pause(0), pause(1, { posKind: 'other_pos' })], [], T0 + 2 * MIN)).toEqual([])
  })

  it('raises nothing for pauses 6 minutes apart, and counts the pauses of one window only', () => {
    expect(groupsDue([pause(0), pause(6)], [], T0 + 7 * MIN)).toEqual([])
    const [group] = groupsDue([pause(0), pause(6), pause(8)], [], T0 + 9 * MIN)
    expect(group?.count).toBe(2)
  })

  it('counts a pause exactly 5 minutes after the first', () => {
    expect(groupsDue([pause(0), pause(5)], [], T0 + 6 * MIN)).toHaveLength(1)
  })

  it('announces a new group after an earlier one was announced and ended', () => {
    const later = [pause(60), pause(61)]
    expect(groupsDue(later, [alertAt(1, 2)], T0 + 62 * MIN)).toHaveLength(1)
  })

  it('does not announce an old outage a restarted worker finds', () => {
    expect(groupsDue([pause(0), pause(1)], [], T0 + 2 * MIN + PAUSE_GROUP.freshMs)).toEqual([])
  })

  it('announces each kind’s group on its own', () => {
    const due = groupsDue(
      [pause(0), pause(1), pause(0, { posKind: 'b' }), pause(2, { posKind: 'b' })],
      [alertAt(2, 2, 'barsy')],
      T0 + 3 * MIN,
    )
    expect(due.map((group) => group.posKind)).toEqual(['b'])
  })
})

describe('the reason of a group (#920, #918’s classes)', () => {
  it('is the one most of the pauses share', () => {
    const due = groupsDue(
      [
        pause(0, { reason: 'connect' }),
        pause(1, { reason: 'connect' }),
        pause(2, { reason: 'slow' }),
      ],
      [],
      T0 + 3 * MIN,
    )
    expect(due[0]?.reason).toBe('connect')
  })

  it('falls back to none on a tie, a plurality, or unknown classes', () => {
    expect(sharedReason(['timeout', 'connect'])).toBeNull()
    expect(sharedReason(['timeout', 'timeout', 'connect', 'slow', null])).toBeNull()
    expect(sharedReason([null, null, 'timeout'])).toBeNull()
    expect(sharedReason([])).toBeNull()
    expect(sharedReason(['timeout', 'timeout', null])).toBe('timeout')
  })

  it('knows the class of a pause as the Status card words it', () => {
    expect(pauseReasonOf('pos_unreachable', 'timeout')).toBe('timeout')
    expect(pauseReasonOf('pos_unreachable', 'unknown')).toBeNull()
    expect(pauseReasonOf('pos_unreachable', 'other')).toBeNull()
    expect(pauseReasonOf('pos_unreachable', null)).toBeNull()
    // A cause Restro's team must fix says so whatever the class (#919): the new unreadable class.
    expect(pauseReasonOf('pos_answer_unreadable', 'unparseable')).toBe('pos_answer_unreadable')
    // A refusal says its cause where it has words, else just that it refused.
    expect(pauseReasonOf('credentials', 'refused')).toBe('credentials')
    expect(pauseReasonOf('something_new', 'refused')).toBe('refused')
    expect(pauseReasonOf('unconfirmed_orders', 'unparseable')).toBe('unparseable')
  })

  it('reads a stored reason only when it is one of the list', () => {
    expect(groupReasonOf('timeout')).toBe('timeout')
    expect(groupReasonOf('barsy.local')).toBeNull()
    expect(groupReasonOf(undefined)).toBeNull()
  })
})
