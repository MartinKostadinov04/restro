// What a role holds, and the one function that decides it (Martin 11-09, ticket #366; D212). A
// role's row holds the new permissions, and a check that has not moved yet asks its old question
// of them. Several places ask it — the permission check (`grants.ts`), the role editor's read side
// (`staff-read.ts`), the write path (`staff.ts`) and the worker's alert delivery — and a role that
// granted somewhere what the editor does not show would be a security bug, not a display bug. So
// this file pins what `oldPermissionsOfRoles` answers, and holds the first three to reading it
// rather than deciding again. The alerts ask the new list (#1275), which the old one can't answer:
// the worker reads `rolesHold`, may name no kind of role, and is shown to answer as the permission
// check does. Only tightens (D67).

import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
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
import {
  DEFAULT_ROLE_PERMISSIONS,
  PERMISSIONS,
  type Permission,
} from '../testing/old-permissions/list'
import { prepareVenue } from '../testing/prepare-venue'
import { roleRows } from '../testing/role-rows'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { readStanding, rolesHold, rolesOfEverybodyAt } from './access'
import { applyService, readStaffSettings, readTeamRoles } from './index'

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
})

describe('one authority, read by everything (#366)', () => {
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

const OPTIONS = {
  sealPublicKey: generateKeyPairSync('x25519').publicKey,
  pinPepper: 'a-test-pepper-of-at-least-32-characters',
}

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

describe.skipIf(!hasDatabase)(
  'a default role answers from its row, never its shipped list (#1281)',
  () => {
    let world: ServiceWorld

    beforeAll(async () => {
      world = await openServiceWorld('role-stored')
    })
    afterAll(async () => {
      await world?.close()
    })

    const withNeeds = (key: PermissionKey): PermissionKey[] => [
      key,
      ...PERMISSION_LIST[key].needs.flatMap((need) => withNeeds(need as PermissionKey)),
    ]

    /** A role of the venue, or of the organisation for Admin, holding exactly `keys`. */
    async function role(
      kind: 'staff' | 'manager' | 'venue_owner' | 'admin' | null,
      keys: readonly PermissionKey[],
    ): Promise<string> {
      const rows = roleRows(world.owner, world.tenantId)
      const id =
        kind === 'admin'
          ? await rows.organizationRole(kind)
          : await rows.venueRole({
              venueId: world.venueId,
              name: `Role ${newId('rl')}`,
              kind: kind ?? undefined,
              permissions: [],
            })
      await world.owner.query('update restro.roles set permissions = $1 where id = $2', [keys, id])
      return id
    }

    it.each(['staff', 'manager', 'venue_owner', 'admin'] as const)(
      'reads, shows and hands out only what the stored %s role holds',
      async (kind) => {
        const held = [
          ...new Set(
            ['people.edit', 'people.give_role', 'roles.see'].flatMap((k) =>
              withNeeds(k as VenueKey),
            ),
          ),
        ]
        // Shipped with the role, taken out of the stored one.
        const gone = 'tonight.see'
        expect(shippedRole(kind).permissions).toContain(gone)
        const id = await role(kind, held)
        const userId = await world.addUser('member')
        const rows = roleRows(world.owner, world.tenantId)
        await rows.holdAtVenue(
          await rows.personOf(userId),
          kind === 'admin' ? null : world.venueId,
          id,
        )
        const actor = { kind: 'user', userId, sessionId: randomUUID() } as const
        const at = { tenantId: world.tenantId, venueId: world.venueId, actor }

        const { access } = await readStanding(world.app, { ...at, signedInAt: new Date() })
        const may = VENUE_KEYS.filter((key) => access.holds(key, { venueId: world.venueId }))
        expect(may.toSorted()).toEqual(held.toSorted())

        const settings = await readStaffSettings(world.app, at)
        const team = await readTeamRoles(world.app, at)
        if (!settings.ok || !team.ok) throw new Error('not read')
        // Admin is no role of the venue's settings; the team screen lists it.
        const shown = [
          ...settings.settings.roles.filter((one) => one.id === id),
          ...team.team.roles.filter((one) => one.ref === id),
        ]
        expect(shown.length).toBeGreaterThan(0)
        for (const one of shown) expect([...one.permissions].toSorted()).toEqual(held.toSorted())

        const add = async (roleId: string) =>
          (
            await applyService(
              world.app,
              { type: 'staff.add', displayName: 'Ana', roleId: roleId as `rl_${string}` },
              { ...at, origin: 'staff', jobId: `req-${randomUUID()}`, signedInAt: new Date() },
              OPTIONS,
            )
          ).result
        expect(await add(await role(null, [gone]))).toMatchObject({ code: 'permission_not_held' })
        expect(await add(await role(null, ['roles.see', 'people.see']))).toMatchObject({
          status: 'accepted',
        })
      },
      30_000,
    )
  },
)
