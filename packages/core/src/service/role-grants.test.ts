// What a role holds, and the one function that decides it (Martin 11-09, ticket #366; D212). A
// role's row holds the new permissions, and a check that has not moved yet asks its old question
// of them. Several places ask it — the permission check (`grants.ts`), the role editor's read side
// (`staff-read.ts`), the write path (`staff.ts`) and the worker's alert delivery — and a role that
// granted somewhere what the editor does not show would be a security bug, not a display bug. So
// this file pins what `oldPermissionsOfRoles` answers, and holds the first three to reading it
// rather than deciding again. The alerts ask the new list (#1275), which the old one can't answer:
// the worker reads `rolesHold`, may name no kind of role, and is shown to answer as the permission
// check does. Only tightens (D67).
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { withTenant } from '@restro/db'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  PERMISSION_KEYS,
  PERMISSION_LIST,
  PERMISSION_LIST_VERSION,
  type PermissionKey,
  SHIPPED_ROLES,
  type ShippedRole,
  shippedRole,
  type VenueKey,
} from '../access'
import { hasDatabase, testSlug } from '../apply/test-database'
import { newId } from '../ids'
import { newPermissionsOfRole, oldPermissionsOfRoles } from '../testing/old-permissions/convert'
import { prepareVenue } from '../testing/prepare-venue'
import { roleRows } from '../testing/role-rows'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { readStanding, rolesHold, rolesOfEverybodyAt } from './access'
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

  it('holds every permission in the Owner role, whatever its row says', () => {
    expect(holds('owner', [])).toEqual([...PERMISSIONS])
  })

  it('reads the Admin role and a venue’s own Owner role from their rows, as any other', () => {
    for (const kind of ['admin', 'venue_owner'] as const) {
      const shipped = shippedRole(kind).permissions
      expect(holds(kind, [...shipped])).toEqual([...PERMISSIONS])
      // Somebody took one out: the old question it stands for is a no, and only that one.
      const without = (gone: string) =>
        holds(
          kind,
          shipped.filter((key) => key !== gone),
        )
      expect(without('people.pin')).toEqual(
        PERMISSIONS.filter((old) => old !== 'settings.roles' && old !== 'settings.codes'),
      )
      expect(holds(kind, [])).toEqual([])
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

  /**
   * What in the text of `deliver.ts` would decide from a role itself. It may say
   * `staff` of who pressed Done, and for a name it can't find: neither is what a role holds.
   */
  const decidesItself = (source: string): string[] => {
    const text = source.replace(/(?:\bactorKind ===|\?\?) 'staff'/g, '')
    return [
      ...SHIPPED_ROLES.filter((kind) => new RegExp(`['"\`]${kind}['"\`]`).test(text)),
      ...(text.match(
        /\b(?:roles\.(?:kind|permissions)|roleAssignments|oldPermissionsOfRoles)\b/g,
      ) ?? []),
    ]
  }

  it('leaves whom an alert may reach to `rolesHold`: the worker names no kind of role', () => {
    const text = readFileSync(workerDeliver, 'utf8')
    expect(text).toMatch(/\brolesHold\(/)
    expect(text).toMatch(/\brolesOfEverybodyAt\(/)
    expect(decidesItself(text)).toEqual([])
  })

  it('refuses what the worker did before: owners by the kind of their role', () => {
    const before = [
      "const OWNER_KINDS: ReadonlySet<string | null> = new Set(['owner', 'admin', 'venue_owner'])",
      'owner: theirs.some(({ kind }) => OWNER_KINDS.has(kind)),',
      '.select({ userId: staffMembers.userId, kind: roles.kind, keys: roles.permissions })',
    ]
    expect(decidesItself(before[0] ?? '')).toEqual(['owner', 'admin', 'venue_owner'])
    expect(decidesItself(before[2] ?? '')).toEqual(['roles.kind', 'roles.permissions'])
    const text = readFileSync(workerDeliver, 'utf8')
    expect(decidesItself([text, ...before].join('\n'))).not.toEqual([])
  })
})

const VENUE_KEYS = PERMISSION_KEYS.filter(
  (key): key is VenueKey => PERMISSION_LIST[key].place === 'venue',
)

describe.skipIf(!hasDatabase)('who may be told, and who may do it (#1275)', () => {
  let world: ServiceWorld
  let elsewhere: ServiceWorld
  let venues: { readonly here: string; readonly second: string; readonly gone: string }

  beforeAll(async () => {
    world = await openServiceWorld('role-grants')
    elsewhere = await openServiceWorld('role-grants-elsewhere')
    const more = (name: string) =>
      prepareVenue(world.app, world.tenantId, { name, slug: testSlug(name.toLowerCase()) })
    venues = {
      here: world.venueId,
      second: (await more('Second')).id,
      gone: (await more('Gone')).id,
    }
    // Every module on: a module switched off stops what is done, never whom something is meant for.
    await world.owner.query(
      `update restro.venues set settings = settings || '{"modules":{"ordering":true,"reservations":true,"song_requests":true}}'::jsonb
        where tenant_id = $1`,
      [world.tenantId],
    )
  })
  afterAll(async () => {
    await elsewhere?.close()
    await world?.close()
  })

  /** One role somebody was given: which, where, and whether the role or the giving has ended. */
  const given = fc.record({
    kind: fc.constantFrom('owner', 'admin', 'venue_owner', 'manager', 'staff', null),
    keys: fc.subarray<PermissionKey>([...VENUE_KEYS], { maxLength: 12 }),
    where: fc.constantFrom('here', 'second', 'gone', 'everywhere'),
    archived: fc.nat(3).map((n) => n === 0),
    ended: fc.nat(3).map((n) => n === 0),
  })
  const somebody = fc.record({
    roles: fc.array(given, { maxLength: 4 }),
    membership: fc.constantFrom('member', 'member', 'member', 'left', undefined),
    left: fc.nat(5).map((n) => n === 0),
    ownerElsewhere: fc.boolean(),
  })
  type Somebody = typeof somebody extends fc.Arbitrary<infer T> ? T : never

  /** The organisation has one live Manager and one live Staff role; a second is a role it made. */
  const shippedTaken = new Set<string>()

  /** Writes them down; each role is a row of its own, as no two live Owner roles can be. */
  async function make(person: Somebody): Promise<string> {
    const { owner, tenantId } = world
    const userId = await world.addUser(person.membership)
    const rows = roleRows(owner, tenantId)
    const staffMemberId = await rows.personOf(userId)
    for (const role of person.roles) {
      let roleId: string
      // The Owner role is never archived: the database says so.
      if (role.kind === 'owner' || (role.kind === 'admin' && !role.archived)) {
        roleId = await rows.organizationRole(role.kind)
      } else {
        roleId = newId('rl')
        const one = (role.kind === 'manager' || role.kind === 'staff') && !role.archived
        const kind = one && shippedTaken.has(role.kind ?? '') ? null : role.kind
        if (one && kind !== null) shippedTaken.add(kind)
        await owner.query(
          `insert into restro.roles
             (id, tenant_id, name, permissions, kind, catalogue_seen, archived_at, source, actor, job_id)
           values ($1, $2, $3, $4, $5, $6, case when $7 then now() end, 'restro', 'system', 'test-seed')`,
          [
            roleId,
            tenantId,
            `Role ${roleId}`,
            role.keys,
            kind,
            PERMISSION_LIST_VERSION,
            role.archived,
          ],
        )
      }
      // The Owner role is held for the whole organisation and nowhere else: the database says so.
      const venueId =
        role.where === 'everywhere' || role.kind === 'owner' ? null : venues[role.where]
      await rows.holdAtVenue(staffMemberId, venueId, roleId)
      if (role.ended) {
        await owner.query(
          `update restro.role_assignments set ended_at = now()
            where staff_member_id = $1 and role_id = $2 and venue_id is not distinct from $3`,
          [staffMemberId, roleId, venueId],
        )
      }
    }
    if (person.left) {
      await owner.query('update restro.staff_members set archived_at = now() where id = $1', [
        staffMemberId,
      ])
    }
    if (person.ownerElsewhere) {
      await elsewhere.owner.query(
        `insert into restro.auth_member (id, organization_id, user_id, role) values ($1, $2, $3, 'member')`,
        [`mb-there-${userId}`, elsewhere.tenantId, userId],
      )
      await roleRows(elsewhere.owner, elsewhere.tenantId).holdEverywhere(userId, 'owner')
    }
    return userId
  }

  it('gives one answer for any set of roles, ended, archived and of another venue included', async () => {
    const people = new Map<string, Somebody>()
    for (const person of fc.sample(somebody, { numRuns: 120, seed: 1275 })) {
      people.set(await make(person), person)
    }
    await world.owner.query('update restro.venues set archived_at = now() where id = $1', [
      venues.gone,
    ])

    const answers = { yes: 0, no: 0 }
    for (const venueId of [...Object.values(venues), elsewhere.venueId]) {
      const told = await withTenant(world.app, world.tenantId, (tx) =>
        rolesOfEverybodyAt(tx, { tenantId: world.tenantId, venueId }),
      )
      for (const [userId, person] of people) {
        const { access } = await readStanding(world.app, {
          tenantId: world.tenantId,
          actor: { kind: 'user', userId, sessionId: randomUUID() },
          signedInAt: new Date(),
        })
        const may = VENUE_KEYS.filter((key) => access.holds(key, { venueId }))
        const isTold = VENUE_KEYS.filter((key) => rolesHold(told.get(userId) ?? [], key))
        expect(isTold, JSON.stringify({ venueId, venues, person })).toEqual(may)
        answers[may.length > 0 ? 'yes' : 'no'] += 1
      }
    }
    // The sets are worth asking about: many hold something, and many nothing.
    expect(answers.yes).toBeGreaterThan(50)
    expect(answers.no).toBeGreaterThan(50)
  }, 60_000)
})
