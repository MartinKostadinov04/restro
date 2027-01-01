import { PERMISSION_KEYS, PERMISSION_LIST, VIEW_PERMISSIONS, withNeeds } from '@restro/core'
import { describe, expect, it } from 'vitest'

import {
  AREAS,
  blockedBy,
  CLUB_PERMISSIONS,
  groupChoices,
  groupKeys,
  type Limits,
  listedKeys,
  searchKeys,
} from './role-ticks'

const limits = (held: string[] = [], extra: Partial<Limits> = {}): Limits => ({
  held: new Set(held),
  cantAdd: {},
  holderHoldsMore: false,
  ...extra,
})
const groups = AREAS.flatMap((area) => area.groups)
const one = (group: (typeof groups)[number], choice: string, on: Limits) =>
  groupChoices(group, on).choices.find((candidate) => candidate.choice === choice)

describe('the permissions the roles page shows', () => {
  it('shows every permission of the list but Restro’s own, each in one group, in both languages', () => {
    const shown = groups.flatMap((group) => groupKeys(group, true))
    const club = PERMISSION_KEYS.filter((key) => PERMISSION_LIST[key].place !== 'restro')
    expect([...shown].sort()).toEqual([...club].sort())
    expect(CLUB_PERMISSIONS).toEqual(club)
    for (const key of club) {
      expect(PERMISSION_LIST[key].label.en.trim()).not.toBe('')
      expect(PERMISSION_LIST[key].label.bg).toMatch(/[Ѐ-ӿ]/)
    }
  })

  it('offers the owners’ permission in no other role', () => {
    expect(groups.flatMap((group) => groupKeys(group))).not.toContain('owner.owners')
  })

  it('finds by name and by group, in the language shown', () => {
    const group = PERMISSION_LIST['menu.see'].group
    const keys = groupKeys(group)
    const label = PERMISSION_LIST['menu.see'].label
    expect(searchKeys(label.en.toUpperCase(), 'en', group, keys)).toContain('menu.see')
    expect(searchKeys(label.bg, 'bg', group, keys)).toContain('menu.see')
    expect(searchKeys('zzzz', 'en', group, keys)).toEqual([])
  })

  it('stores each permission for "Everything", never the group', () => {
    for (const group of groups) {
      const everything = one(group, 'all', limits())
      expect(everything?.add).toEqual(groupKeys(group))
      expect(everything?.left).toBe(0)
    }
  })

  it('takes out what is not for looking with "View only", and everything with "None"', () => {
    for (const group of groups) {
      const keys = groupKeys(group)
      const seeing = keys.filter((key) => VIEW_PERMISSIONS.includes(key))
      const view = one(group, 'view', limits(keys))
      expect(view === undefined).toBe(seeing.length === 0)
      if (view !== undefined) {
        expect(view.remove).toEqual(keys.filter((key) => !seeing.includes(key)))
        expect(view.add).toEqual([])
      }
      expect(one(group, 'none', limits(keys))?.remove).toEqual(keys)
    }
  })

  it('leaves out what the viewer may not add, and offers no choice that would change nothing', () => {
    const group = groups.find(
      (candidate) => groupKeys(candidate).length > 2,
    ) as (typeof groups)[number]
    const keys = groupKeys(group)
    // The permission nothing else in the group needs, so refusing it leaves the rest.
    const refused = keys.find((key) =>
      keys.every((other) => other === key || !withNeeds([other]).includes(key)),
    ) as (typeof keys)[number]
    const some = one(group, 'all', limits([], { cantAdd: { [refused]: {} } }))
    expect(some?.add).toEqual(keys.filter((key) => key !== refused))
    expect(some?.left).toBe(1)
    const cantAdd = Object.fromEntries(keys.map((key) => [key, {}]))
    expect(one(group, 'all', limits([], { cantAdd }))?.locked).toBe('sf_cant_give')
  })

  it('takes nothing out while somebody who has the role holds more', () => {
    const group = groups[0] as (typeof groups)[number]
    const keys = groupKeys(group)
    const none = one(group, 'none', limits(keys, { holderHoldsMore: true }))
    expect(none).toMatchObject({ remove: [], locked: 'sf_holder_more' })
  })

  it('refuses a tick whose need the viewer may not add', () => {
    const key = CLUB_PERMISSIONS.find((candidate) => withNeeds([candidate]).length > 1)
    const need = withNeeds([key as (typeof CLUB_PERMISSIONS)[number]]).find((k) => k !== key)
    const on = limits([], { cantAdd: { [need as string]: {} } })
    expect(blockedBy(on, key as never)).toBe(need)
    expect(blockedBy(limits([need as string], { cantAdd: on.cantAdd }), key as never)).toBeNull()
  })

  it('reads the keys a save answers, split over several details', () => {
    expect(
      listedKeys({ added: 'menu.see,design.see', added2: 'codes.see', x: 1 }, 'added'),
    ).toEqual(['menu.see', 'design.see', 'codes.see'])
    expect(listedKeys({ alsoAdded: 'menu.see' }, 'added')).toEqual([])
  })
})
