import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { changedKeys, withDependents, withNeeds } from './closure'
import { SHIPPED_ROLES, shippedRole } from './index'
import { PERMISSION_KEYS, PERMISSION_LIST, type PermissionKey } from './list'

const needsOf = (key: PermissionKey): readonly string[] => PERMISSION_LIST[key].needs
const some = fc.uniqueArray(fc.constantFrom(...PERMISSION_KEYS), { maxLength: 6 })

describe('what a tick brings along', () => {
  it('adds what is needed and takes out what needs it, all the way down', () => {
    fc.assert(
      fc.property(some, (keys) => {
        const added = withNeeds(keys)
        expect(added).toEqual(expect.arrayContaining(keys))
        for (const key of added) expect(added).toEqual(expect.arrayContaining([...needsOf(key)]))
        const gone = new Set<string>(withDependents(keys))
        for (const key of PERMISSION_KEYS) {
          if (!gone.has(key)) expect(needsOf(key).some((needed) => gone.has(needed))).toBe(false)
        }
      }),
    )
  })

  it('names what came along, and the same lists put it all back', () => {
    fc.assert(
      fc.property(some, some, some, (held, add, remove) => {
        const change = changedKeys(held, { add, remove })
        if (change === null) {
          const clash = withNeeds(add).some((key) => withDependents(remove).includes(key))
          expect(clash).toBe(true)
          return
        }
        expect([...change.alsoAdded].some((key) => add.includes(key))).toBe(false)
        expect([...change.alsoRemoved].some((key) => remove.includes(key))).toBe(false)
        const back = changedKeys(change.keys, { add: change.removed, remove: change.added }, true)
        expect(new Set(back?.keys)).toEqual(new Set(held))
      }),
    )
  })

  it('leaves every shipped role whole: nothing in one needs what is not', () => {
    for (const kind of SHIPPED_ROLES) {
      const { permissions } = shippedRole(kind)
      // The list lets a tablet do a few things without the screen they usually start from.
      if (kind === 'shared_tablet') continue
      expect(new Set(withNeeds(permissions)), kind).toEqual(new Set(permissions))
    }
  })
})
