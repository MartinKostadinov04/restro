import { describe, expect, it } from 'vitest'

import {
  isPermissionKey,
  PERMISSION_GROUPS,
  PERMISSION_KEYS,
  PERMISSION_LIST,
  PERMISSION_LIST_VERSION,
  type PermissionEntry,
  type PermissionKey,
  type PermissionListWithout,
  RETIRED_PERMISSIONS,
  type RetiredPermission,
  signInReaches,
} from './index'

const entries = Object.entries(PERMISSION_LIST) as [PermissionKey, PermissionEntry][]
const at = (place: PermissionEntry['place']) => entries.filter(([, entry]) => entry.place === place)

describe('the permission list', () => {
  it('has the 157 permissions a club can hold, and four of Restro’s own', () => {
    expect(at('venue')).toHaveLength(145)
    expect(at('org')).toHaveLength(12)
    expect(at('restro').map(([key]) => key)).toEqual([
      'restro.refunds_on',
      'restro.module_open',
      'restro.pause_lift',
      'restro.test_catalogue',
    ])
  })

  it('names each once within its group, in both languages, and leaves no group empty', () => {
    for (const language of ['en', 'bg'] as const) {
      const names = entries.map(([, { group, label }]) => `${group}: ${label[language].trim()}`)
      expect(new Set(names).size).toBe(entries.length)
      expect(names.filter((name) => name.endsWith(': '))).toEqual([])
    }
    expect([...new Set(entries.map(([, { group }]) => group))]).toEqual(
      Object.keys(PERMISSION_GROUPS),
    )
  })

  it('needs only permissions of the same place, never in a circle, never a stronger sign-in', () => {
    const chain = (key: string, seen: readonly string[]): void => {
      expect(seen, `${key} needs itself`).not.toContain(key)
      if (!isPermissionKey(key)) throw new Error(`${key} is not on the list`)
      for (const need of PERMISSION_LIST[key].needs) chain(need, [...seen, key])
    }
    for (const [key, entry] of entries) {
      chain(key, [])
      for (const need of entry.needs) {
        const needed = PERMISSION_LIST[need as PermissionKey]
        expect(needed.place, `${key} needs ${need}`).toBe(entry.place)
        expect(signInReaches(entry.signIn, needed.signIn), `${key} needs ${need}`).toBe(true)
      }
    }
    // The same for the compiler: a need that is on no list doesn't pass.
    type Needs = (typeof PERMISSION_LIST)[PermissionKey]['needs'][number]
    const known: Needs extends PermissionKey ? true : false = true
    expect(known).toBe(true)
  })

  it('gives each shipped role everything its own permissions need', () => {
    for (const [key, { needs, roles }] of entries) {
      for (const need of needs) {
        const { roles: also } = PERMISSION_LIST[need as PermissionKey]
        expect(also, `${key} needs ${need}`).toEqual(expect.arrayContaining([...roles]))
      }
    }
  })

  it('gives a venue’s role nothing of the whole organisation, and no role anything of Restro’s', () => {
    for (const [key, { roles }] of at('org')) {
      for (const role of roles) expect(['owner', 'admin'], key).toContain(role)
    }
    for (const [key, { roles }] of at('restro')) expect(roles, key).toEqual([])
    for (const [key, { roles }] of [...at('venue'), ...at('org')])
      expect(roles, key).toContain('owner')
  })

  it('is at the version of its last change', () => {
    const retired = Object.values<RetiredPermission>(RETIRED_PERMISSIONS)
    const changes = [
      ...entries.map(([, { since }]) => since),
      ...retired.flatMap(({ since, until }) => [since, until]),
    ]
    expect(changes.every((version) => Number.isInteger(version) && version >= 1)).toBe(true)
    expect(Math.max(...changes)).toBe(PERMISSION_LIST_VERSION)
  })

  it('knows a key from any other string', () => {
    expect(PERMISSION_KEYS.every(isPermissionKey)).toBe(true)
    for (const other of ['tables.open_close', 'constructor', '', null, undefined]) {
      expect(isPermissionKey(other)).toBe(false)
    }
  })

  it('makes a missing field, a wrong shelf and a retired key compile errors', () => {
    const whole = PERMISSION_LIST['menu.see']
    const { signIn: _signIn, ...unsigned } = whole
    // @ts-expect-error every field is required
    const missing: PermissionEntry = unsigned
    // @ts-expect-error a group is in one area, and an area has one place
    const misplaced: PermissionEntry = { ...whole, group: 'styles' }
    // @ts-expect-error a key that ended is never used again
    const reused = { 'menu.old': whole } satisfies PermissionListWithout<{ 'menu.old': unknown }>
    const kept = { 'menu.new': whole } satisfies PermissionListWithout<{ 'menu.old': unknown }>
    expect([missing, misplaced, reused, kept]).toHaveLength(4)
  })
})
