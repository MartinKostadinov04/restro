import type { VenueKey } from '@restro/core'
import { describe, expect, it } from 'vitest'

import { type PushRecipient, pushTargets } from './push-targets'

const person = (userId: string, switchedOn: boolean, ...keys: VenueKey[]): PushRecipient => ({
  userId,
  switchedOn,
  holds: (key) => keys.includes(key),
})
const ids = (list: readonly PushRecipient[]) => list.map((p) => p.userId)

const MONEY = ['payments.todo_see', 'payments.alerts'] as const
const manager = person('manager', true, 'payments.todo_see')
const waiter = person('waiter', true, 'calls.see')
const offManager = person('offManager', false, 'payments.todo_see')
const offRunner = person('offRunner', false, ...MONEY)
const runner = person('runner', true, ...MONEY)

describe('who an alert pushes to (#87)', () => {
  it('rings only for switched-on people who hold what it asks', () => {
    const all = [runner, manager, waiter, offManager]
    expect(ids(pushTargets(all, 'payments.todo_see'))).toEqual(['runner', 'manager'])
    expect(ids(pushTargets(all, 'calls.see'))).toEqual(['waiter'])
  })

  it('rings for money only whoever holds the permission of that', () => {
    expect(ids(pushTargets([runner, manager, waiter], 'payments.alerts'))).toEqual(['runner'])
  })

  it('never silences it: when no switched-on person holds it, every holder rings', () => {
    const all = [waiter, offManager, offRunner]
    expect(ids(pushTargets(all, 'payments.todo_see'))).toEqual(['offManager', 'offRunner'])
    // A switched-on person who may see the money, and not be rung about it, doesn't stand in the way.
    expect(ids(pushTargets([manager, offRunner], 'payments.alerts'))).toEqual(['offRunner'])
    expect(ids(pushTargets([manager, offRunner], 'payments.todo_see'))).toEqual(['manager'])
  })

  it('rings nobody else for a kind that is for the list alone', () => {
    expect(pushTargets([waiter, offManager], 'payments.todo_see', true)).toEqual([])
    expect(ids(pushTargets([manager, offManager], 'payments.todo_see', true))).toEqual(['manager'])
  })

  it('rings nobody when nobody holds it, or when it is for nobody at the venue', () => {
    expect(pushTargets([waiter], 'payments.todo_see')).toEqual([])
    expect(pushTargets([runner, waiter], null)).toEqual([])
  })
})
