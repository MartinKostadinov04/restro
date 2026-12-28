// What a role holds, and the one function that decides it (Martin 11-09, ticket #366; D212). A
// role's row holds the new permissions, and a check that has not moved yet asks its old question
// of them. Several places ask it — the permission check (`grants.ts`), the role editor's read side
// (`staff-read.ts`), the write path (`staff.ts`) and the worker's alert delivery — and a role that
// granted somewhere what the editor does not show would be a security bug, not a display bug. So
// this file pins what `oldPermissionsOfRoles` answers, and holds those four to reading it rather
// than deciding again. Only tightens (D67).
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { PERMISSION_LIST_VERSION, type ShippedRole, shippedRole } from '../access'
import { newPermissionsOfRole, oldPermissionsOfRoles } from './access/convert'
import { DEFAULT_ROLE_PERMISSIONS, PERMISSIONS, type Permission } from './permissions'
import { addedSince } from './staff-read'

const serviceDir = fileURLToPath(new URL('.', import.meta.url))
const workerDeliver = fileURLToPath(
  new URL('../../../../apps/worker/src/alerts/deliver.ts', import.meta.url),
)

const holds = (kind: ShippedRole | null, keys: readonly string[]) =>
  oldPermissionsOfRoles([{ kind, keys }])

describe('what a role holds (#366)', () => {
  it('gives the shipped Staff and Manager roles what they always held', () => {
    for (const kind of ['staff', 'manager'] as const) {
      expect(holds(kind, shippedRole(kind).permissions)).toEqual([
        ...DEFAULT_ROLE_PERMISSIONS[kind],
      ])
    }
  })

  it('reads an edited default role from its own row, and puts nothing back', () => {
    expect(holds('staff', newPermissionsOfRole(['tables.open_close']))).toEqual([
      'tables.open_close',
    ])
    expect(holds('manager', [])).toEqual([])
  })

  it('holds the owners’ and admins’ roles to every permission, whatever their row says', () => {
    // A row edited by hand in the database must not lock a venue out of its own role editor.
    for (const kind of ['owner', 'admin', 'venue_owner'] as const) {
      expect(holds(kind, [])).toEqual([...PERMISSIONS])
      expect(holds(kind, ['records.night'])).toContain('settings.roles')
    }
  })

  it('reads a role the club made itself from its row', () => {
    expect(holds(null, newPermissionsOfRole(['log.view', 'night.view']))).toEqual([
      'log.view',
      'night.view',
    ])
    expect(holds(null, ['not.a.permission'])).toEqual([])
  })

  it('adds up the roles a person has at one place, and nothing more', () => {
    const roleOf = (held: Permission[]) => ({ kind: null, keys: newPermissionsOfRole(held) })
    expect(oldPermissionsOfRoles([])).toEqual([])
    expect(oldPermissionsOfRoles([roleOf(['log.view']), roleOf(['sold_out'])])).toEqual([
      'sold_out',
      'log.view',
    ])
  })

  // The property the next person to add a permission needs to know about. Whatever that key is,
  // an edited role does not gain it: the venue's own ticks stand, and the editor marks it new.
  it('marks what Restro added after the last edit as new, and nothing the role holds', () => {
    fc.assert(
      fc.property(
        fc.subarray(PERMISSIONS.filter((key) => key !== 'settings.codes')),
        fc.constantFrom(...PERMISSIONS),
        (ticked, added) => {
          const its = new Set<string>(
            newPermissionsOfRole([added]).filter(
              (key) =>
                !PERMISSIONS.some((p) => p !== added && newPermissionsOfRole([p]).includes(key)),
            ),
          )
          const role = {
            kind: 'staff',
            permissions: newPermissionsOfRole(ticked),
            catalogueSeen: PERMISSION_LIST_VERSION,
          }
          const since = (key: string) => PERMISSION_LIST_VERSION + (its.has(key) ? 1 : 0)
          const holdsIt = holds('staff', role.permissions).includes(added)
          const edited = addedSince({ ...role, editedAt: new Date() }, since)
          expect(edited).toEqual(its.size > 0 && !holdsIt ? [added] : [])
          expect(addedSince({ ...role, editedAt: null }, since)).toEqual([])
        },
      ),
    )
  })
})

describe('one authority, read by everything (#366)', () => {
  /** The readers that answer "what may this role do?", and the write path that hands rights out. */
  const readers = [
    join(serviceDir, 'grants.ts'),
    join(serviceDir, 'staff-read.ts'),
    join(serviceDir, 'staff.ts'),
    workerDeliver,
  ]

  it('leaves the decision to `oldPermissionsOfRoles`: nobody answers from a role’s kind', () => {
    const found = readers.flatMap((file) => {
      const text = readFileSync(file, 'utf8')
      expect(text.length).toBeGreaterThan(100)
      // Indexing the shipped table by a row's kind is the substitution #366 removed: whoever does
      // it decides for itself, and its answer can drift from the role editor's.
      const substitutes = /DEFAULT_ROLE_PERMISSIONS\[/.test(text)
      const reads = /\boldPermissionsOfRoles\b/.test(text)
      return substitutes || !reads ? [file] : []
    })
    expect(found).toEqual([])
  })
})
