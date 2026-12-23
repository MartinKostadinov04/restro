// The organisation's roles and who has them (migration 0093, D212), as restro_app under row-level
// security: another organisation reads and writes nothing, no link reaches across organisations,
// and the database itself holds the rules that must survive a mistake in the code: one live row for
// each person, role and place, the Owner role never for one venue, none of Restro's own permissions
// in a role, no Owner or Admin role on a tablet and no tablet's role on a person. Skipped without a
// database.
import { eq } from 'drizzle-orm'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  createPool,
  type DbPool,
  logEntries,
  roleAssignments,
  roles,
  sharedDevices,
  staffMembers,
  tenants,
  venues,
  withTenant,
} from '../src/index'
import { type WriteTx, withTenantWrite } from '../src/write/index'
import {
  appDatabaseUrl,
  cleanUp,
  databaseError,
  hasDatabase,
  openOwnerPool,
  testId,
  testPublicId,
} from './database'

const RLS_VIOLATION = /violates row-level security policy/
const PROVENANCE = { source: 'worker', actor: 'system', jobId: 'jb_test' } as const

type Kind = 'owner' | 'admin' | 'shared_tablet' | 'manager'
const HOLDER = { owner: 'owner', admin: 'admin', shared_tablet: 'tablet', manager: 'any' } as const

function fixture() {
  return {
    tenantId: testId('tn'),
    venueId: testId('vn'),
    personId: testId('sm'),
    deviceId: testId('dv'),
    roles: {
      owner: testId('rl'),
      admin: testId('rl'),
      shared_tablet: testId('rl'),
      manager: testId('rl'),
    },
  }
}
type Fixture = ReturnType<typeof fixture>

describe.skipIf(!hasDatabase)('the roles of an organisation (migration 0093)', () => {
  const a = fixture()
  const b = fixture()
  let app: DbPool
  let owner: pg.Pool

  const role = (f: Fixture, over: Partial<typeof roles.$inferInsert> = {}) => ({
    id: testId('rl'),
    tenantId: f.tenantId,
    name: 'DJ booth',
    permissions: ['songs.manage'],
    catalogueSeen: 1,
    ...PROVENANCE,
    ...over,
  })
  const assignment = (
    f: Fixture,
    kind: Kind,
    over: Partial<typeof roleAssignments.$inferInsert> = {},
  ) => ({
    id: testId('ra'),
    tenantId: f.tenantId,
    staffMemberId: f.personId,
    roleId: f.roles[kind],
    roleHolder: HOLDER[kind] as string,
    ...PROVENANCE,
    ...over,
  })
  /** Tries a write as the organisation and undoes it; the database's answer, or null when it took it. */
  async function refusal(f: Fixture, write: (tx: WriteTx) => Promise<unknown>) {
    const undo = new Error('undo')
    try {
      await withTenantWrite(app, f.tenantId, async (tx) => {
        await write(tx)
        throw undo
      })
    } catch (error) {
      return error === undo ? null : await databaseError(Promise.reject(error))
    }
    return null
  }

  beforeAll(async () => {
    owner = await openOwnerPool()
    app = createPool(appDatabaseUrl(), { applicationName: 'restro-db-tests' })
    for (const f of [a, b]) {
      await withTenantWrite(app, f.tenantId, async (tx) => {
        await tx.insert(tenants).values({ id: f.tenantId, name: 'Club' })
        await tx.insert(venues).values({
          id: f.venueId,
          tenantId: f.tenantId,
          name: 'Club',
          slug: 'main',
          publicId: testPublicId(),
        })
        await tx
          .insert(staffMembers)
          .values({ id: f.personId, tenantId: f.tenantId, displayName: 'Maria', ...PROVENANCE })
        for (const kind of ['owner', 'admin', 'shared_tablet', 'manager'] as const) {
          await tx.insert(roles).values(role(f, { id: f.roles[kind], name: kind, kind }))
        }
        await tx.insert(sharedDevices).values({
          id: f.deviceId,
          tenantId: f.tenantId,
          venueId: f.venueId,
          name: 'Bar tablet',
          sessionId: `session-${f.tenantId}`,
          roleId: f.roles.shared_tablet,
          roleHolder: 'tablet',
          ...PROVENANCE,
        })
        await tx.insert(roleAssignments).values(assignment(f, 'owner'))
      })
    }
  })

  afterAll(async () => {
    await app?.end()
    if (owner) {
      await cleanUp(owner, { tenants: [a.tenantId, b.tenantId] })
      await owner.end()
    }
  })

  describe('another organisation', () => {
    it('reads nothing', async () => {
      for (const f of [a, b]) {
        const seen = await withTenant(app, f.tenantId, async (tx) => [
          ...(await tx.select({ tenantId: roles.tenantId }).from(roles)),
          ...(await tx.select({ tenantId: roleAssignments.tenantId }).from(roleAssignments)),
        ])
        expect(seen).toEqual(Array(5).fill({ tenantId: f.tenantId }))
      }
    })

    it('writes nothing', async () => {
      expect(await refusal(a, (tx) => tx.insert(roles).values(role(b)))).toMatch(RLS_VIOLATION)
      expect(
        await refusal(a, (tx) => tx.insert(roleAssignments).values(assignment(b, 'admin'))),
      ).toMatch(RLS_VIOLATION)
      await withTenantWrite(app, a.tenantId, async (tx) => {
        await tx.update(roles).set({ name: 'Taken' }).where(eq(roles.id, b.roles.manager))
        await tx
          .update(roleAssignments)
          .set({ endedAt: new Date() })
          .where(eq(roleAssignments.staffMemberId, b.personId))
      })
      const { rows } = await owner.query(
        `select r.name, s.ended_at from restro.roles r, restro.role_assignments s
          where r.id = $1 and s.staff_member_id = $2`,
        [b.roles.manager, b.personId],
      )
      expect(rows).toEqual([{ name: 'manager', ended_at: null }])
    })

    it.each([
      ['role', { roleId: b.roles.admin }, /role_assignments_role_fk/],
      ['person', { staffMemberId: b.personId }, /role_assignments_staff_member_fk/],
      ['venue', { venueId: b.venueId }, /role_assignments_venue_fk/],
    ] as const)('has no %s that can be linked', async (_what, over, constraint) => {
      expect(
        await refusal(a, (tx) => tx.insert(roleAssignments).values(assignment(a, 'admin', over))),
      ).toMatch(constraint)
    })

    it('has no role a tablet can hold', async () => {
      expect(
        await refusal(a, (tx) => tx.update(sharedDevices).set({ roleId: b.roles.shared_tablet })),
      ).toMatch(/shared_devices_role_fk/)
    })
  })

  describe('one live row for each person, role and place', () => {
    it.each([
      ['the whole organisation', null],
      ['one venue', a.venueId],
    ])('at %s, and again once it has ended', async (_place, venueId) => {
      const again = (tx: WriteTx) =>
        tx.insert(roleAssignments).values(assignment(a, 'manager', { venueId }))
      expect(
        await refusal(a, async (tx) => {
          await again(tx)
          await again(tx)
        }),
      ).toMatch(/role_assignments_live_/)
      expect(
        await refusal(a, async (tx) => {
          await again(tx)
          await tx
            .update(roleAssignments)
            .set({ endedAt: new Date() })
            .where(eq(roleAssignments.roleId, a.roles.manager))
          await again(tx)
        }),
      ).toBeNull()
    })
  })

  describe('the Owner role', () => {
    it('is never held for one venue only', async () => {
      const atVenue = assignment(a, 'owner', { venueId: a.venueId })
      expect(await refusal(a, (tx) => tx.insert(roleAssignments).values(atVenue))).toMatch(
        /role_assignments_owner_everywhere/,
      )
      // Nor by saying it is another kind of role: the foreign key holds the two equal.
      expect(
        await refusal(a, (tx) =>
          tx.insert(roleAssignments).values({ ...atVenue, roleHolder: 'any' }),
        ),
      ).toMatch(/role_assignments_role_fk/)
    })

    it('is one in the organisation, never edited and never archived', async () => {
      expect(await refusal(a, (tx) => tx.insert(roles).values(role(a, { kind: 'owner' })))).toMatch(
        /roles_shipped_unique/,
      )
      for (const change of [{ editedAt: new Date() }, { archivedAt: new Date() }]) {
        expect(
          await refusal(a, (tx) => tx.update(roles).set(change).where(eq(roles.id, a.roles.owner))),
        ).toMatch(/roles_owner_fixed/)
      }
    })
  })

  it.each([
    ["one of Restro's own", ['orders.see', 'restro.module_open']],
    ["one of Restro's own hidden in another", ['orders.see,restro.module_open']],
    ['something that is no key', ['']],
  ])('refuses %s in a role', async (_what, permissions) => {
    expect(await refusal(a, (tx) => tx.insert(roles).values(role(a, { permissions })))).toMatch(
      /roles_permissions/,
    )
  })

  describe('a shared tablet', () => {
    const hold = (kind: Kind, roleHolder: string) => (tx: WriteTx) =>
      tx.update(sharedDevices).set({ roleId: a.roles[kind], roleHolder })

    it('holds the role shipped for it, another role that is not above it, or none yet', async () => {
      expect(await refusal(a, hold('shared_tablet', 'tablet'))).toBeNull()
      expect(await refusal(a, hold('manager', 'any'))).toBeNull()
      expect(
        await refusal(a, (tx) => tx.update(sharedDevices).set({ roleId: null, roleHolder: null })),
      ).toBeNull()
    })

    it.each(['owner', 'admin'] as const)('never holds the %s role', async (kind) => {
      expect(await refusal(a, hold(kind, kind))).toMatch(/shared_devices_role/)
      expect(await refusal(a, hold(kind, 'any'))).toMatch(/shared_devices_role_fk/)
      expect(
        await refusal(a, (tx) =>
          tx.update(sharedDevices).set({ roleId: a.roles[kind], roleHolder: null }),
        ),
      ).toMatch(/shared_devices_role/)
    })

    it('has a role no person can have', async () => {
      const taken = assignment(a, 'shared_tablet')
      expect(await refusal(a, (tx) => tx.insert(roleAssignments).values(taken))).toMatch(
        /role_assignments_holder/,
      )
      expect(
        await refusal(a, (tx) =>
          tx.insert(roleAssignments).values({ ...taken, roleHolder: 'any' }),
        ),
      ).toMatch(/role_assignments_role_fk/)
    })
  })

  describe("the organisation's own Log entries", () => {
    const entry = {
      tenantId: a.tenantId,
      kind: 'role.changed',
      retention: 'record',
      ...PROVENANCE,
    }

    it('carry neither a venue nor a service day, and are records', async () => {
      const day = '2026-10-22'
      const write = (over: object) =>
        refusal(a, (tx) => tx.insert(logEntries).values({ ...entry, ...over }))
      expect(await write({})).toBeNull()
      expect(await write({ venueId: a.venueId, serviceDate: day })).toBeNull()
      for (const over of [{ serviceDate: day }, { venueId: a.venueId }, { retention: 'night' }]) {
        expect(await write(over)).toMatch(/log_entries_organization/)
      }
    })
  })
})
