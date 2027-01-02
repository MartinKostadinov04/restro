import { describe, expect, it } from 'vitest'

import { PERMISSION_KEYS, PERMISSION_LIST } from './list'
import { VIEW_PERMISSIONS } from './view'

/** "View only" stores these, so a key that changes something must not be among them. */
const VIEW_UNDER_ANOTHER_NAME = [
  'records.log',
  'records.night',
  'records.past',
  'records.tips',
  'records.money',
]

describe('the permissions to see', () => {
  it('holds every key that says "see", and the Log and night screens', () => {
    const seeing = PERMISSION_KEYS.filter((key) => /[._]see$/.test(key))
    expect([...VIEW_PERMISSIONS].sort()).toEqual([...seeing, ...VIEW_UNDER_ANOTHER_NAME].sort())
  })

  it('needs nothing but other permissions to see, so "View only" never adds a way to change', () => {
    for (const key of VIEW_PERMISSIONS) {
      for (const needed of PERMISSION_LIST[key].needs) expect(VIEW_PERMISSIONS).toContain(needed)
    }
  })
})
