// Set-up shared by the integration tests of the service path (they need a real Postgres; see
// ../apply/test-database.ts). It lives outside core/service because it writes service tables
// directly, which the write-target guard rightly forbids every non-test file there. One world per test file: a tenant with its Better Auth organisation,
// a venue with an area and tables, and helpers that seed what #72 and the commands will write
// later (people, roles, shared devices, sittings, sent orders). Seeds go in through the owner pool:
// they stand in for writers that don't exist yet, never for the service path under test.
import { createPool, type DbPool } from '@restro/db'
import type pg from 'pg'

import { shippedRole } from '../access'
import { upsertBarsyVenues } from '../apply/barsy-venues'
import { setModules, setOpenedModules } from '../apply/modules'
import { provisionTenant, provisionVenue } from '../apply/provision'
import { createIntegration } from '../apply/sources'
import { createArea, createTable } from '../apply/tables'
import { appDatabaseUrl, cleanUp, openOwnerPool, testSlug } from '../apply/test-database'
import { newId } from '../ids'
import { newPermissionsOfRole } from '../service/access'
import { isPermission } from '../service/permissions'
import { storedServiceCapabilities } from '../service-capabilities-config'
import { serviceDate } from '../service-day'
import { DEFAULT_GUEST_FEATURES } from '../theme/presentation'

/** The provenance of seeded rows. */
const SEED = ['restro', 'system', 'test-seed'] as const

/** One test file's tenant, venue and tables, and the helpers that seed the rest. */
export interface ServiceWorld {
  readonly app: DbPool
  readonly owner: pg.Pool
  readonly tenantId: string
  readonly venueId: string
  /** Four tables of the venue, in creation order. */
  readonly tables: readonly string[]
  /**
   * An account (auth_user), a member of the organisation when `role` is given: `owner` and `admin`
   * hold that role for the whole organisation, `left` is the mark of somebody who left, and any
   * other word is a plain member.
   */
  addUser(role?: string): Promise<string>
  /**
   * A person with a role at the venue holding what these permissions give, as the staff settings
   * would save them; linked to an account if given (the account's person, when it has one).
   */
  addStaff(permissions: readonly string[], userId?: string): Promise<string>
  /** A shared device of the venue signed in with `sessionId`. */
  addSharedDevice(sessionId: string): Promise<string>
  /** A grant to Restro's admin team for this account. */
  addOperator(userId: string, revoked?: boolean): Promise<void>
  /** Gives the venue access to song requests and switches them on: a venue starts with neither. */
  switchSongRequestsOn(): Promise<void>
  /** Opens a sitting on the table (what `table.open` will do) and returns its id. */
  openSitting(tableId: string, serviceDate?: string): Promise<string>
  /**
   * Serves the four tables from one POS instance whose recorded declaration is `capabilities`
   * (code names, as a connector declares them; what the floor reading records, #78). Called
   * again, it replaces the declaration.
   */
  declareCapabilities(capabilities: Readonly<Record<string, boolean>>): Promise<void>
  /** A sent order of the table's open sitting, made by `actionId`. */
  addSentOrder(input: {
    readonly tableId: string
    readonly sittingId: string
    readonly actionId: string
    readonly reference: string
    readonly serviceDate?: string
  }): Promise<string>
  /**
   * Makes saves overlap for certain: another connection holds the venue's row `FOR UPDATE`, every
   * `start` is called without waiting, the test waits until each is really blocked on a lock, then
   * the row is released and the saves' answers come back in order. `Promise.all` alone does not
   * make two commands meet; this does (a shared lock taken first and upgraded later deadlocks here).
   */
  saveTogether<T>(starts: readonly (() => Promise<T>)[]): Promise<T[]>
  /** Removes everything this world made. */
  close(): Promise<void>
}

/** Builds a world named `name` (used in the venue's slug and the pool's application name). */
export async function openServiceWorld(name: string): Promise<ServiceWorld> {
  const owner = openOwnerPool()
  const app = createPool(appDatabaseUrl(), { applicationName: `restro-core-${name}-tests` })
  const tenantId = newId('tn')
  const users: string[] = []

  await provisionTenant(app, { tenantId, name: `Service ${name}` })
  // The tenant id is the Better Auth organisation id (D122 §7): owners and admins are its members.
  await owner.query('insert into restro.auth_organization (id, name, slug) values ($1, $2, $1)', [
    tenantId,
    `Service ${name}`,
  ])
  const venue = await provisionVenue(app, tenantId, { name: 'Club', slug: testSlug(name) })
  // Ordering from the phone is on (the Design tab's switch): guests may order, as the service
  // path's tests need. A test that is about the switch turns it off itself.
  await owner.query(
    `update restro.venues set settings = jsonb_set(settings, '{guest_features}', $2::jsonb) where id = $1`,
    [venue.id, JSON.stringify({ ...DEFAULT_GUEST_FEATURES, ordering: true })],
  )
  const area = await createArea(app, tenantId, venue.id, 'Hall')
  if (!area.ok) throw new Error(`area refused: ${JSON.stringify(area)}`)
  const tables: string[] = []
  for (const number of ['1', '2', '3', '4']) {
    const table = await createTable(app, tenantId, { areaId: area.area.id, name: null, number })
    if (!table.ok) throw new Error(`table refused: ${JSON.stringify(table)}`)
    tables.push(table.table.id)
  }

  const today = (): string => serviceDate(new Date(), venue.timezone, venue.serviceDayEndsAt)
  let instanceId: string | null = null

  /** The account's person in the organisation, made if it has none. */
  async function personOf(userId: string | undefined, name = 'Waiter'): Promise<string> {
    if (userId !== undefined) {
      const { rows } = await owner.query<{ id: string }>(
        `select id from restro.staff_members
          where tenant_id = $1 and user_id = $2 and archived_at is null`,
        [tenantId, userId],
      )
      if (rows[0] !== undefined) return rows[0].id
    }
    const id = newId('sm')
    await owner.query(
      `insert into restro.staff_members (id, tenant_id, display_name, user_id, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [id, tenantId, name, userId ?? null, ...SEED],
    )
    return id
  }

  /** Makes the organisation's own Owner, Admin or Shared tablet role if it has none. */
  async function haveRole(kind: 'owner' | 'admin' | 'shared_tablet'): Promise<void> {
    const { name, permissions } = shippedRole(kind)
    await owner.query(
      `insert into restro.roles
         (id, tenant_id, name, permissions, kind, catalogue_seen, source, actor, job_id)
       values ($1, $2, $3, $4, $5, 1, $6, $7, $8) on conflict do nothing`,
      [newId('rl'), tenantId, name, [...permissions], kind, ...SEED],
    )
  }

  /** Gives the person the organisation's own Owner or Admin role. */
  async function holdForEveryVenue(staffMemberId: string, kind: 'owner' | 'admin'): Promise<void> {
    await haveRole(kind)
    await owner.query(
      `insert into restro.role_assignments
         (id, tenant_id, staff_member_id, role_id, role_holder, source, actor, job_id)
       select $1, r.tenant_id, $3, r.id, r.holder, $5, $6, $7 from restro.roles r
        where r.tenant_id = $2 and r.kind = $4 and r.archived_at is null`,
      [newId('ra'), tenantId, staffMemberId, kind, ...SEED],
    )
  }

  return {
    app,
    owner,
    tenantId,
    venueId: venue.id,
    tables,

    async addUser(role) {
      const userId = `svc-${newId('us').slice(3)}`
      users.push(userId)
      await owner.query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
        userId,
        'Test person',
        `${userId}@example.test`,
      ])
      if (role !== undefined) {
        await owner.query(
          'insert into restro.auth_member (id, organization_id, user_id, role) values ($1, $2, $3, $4)',
          [`mb-${userId}`, tenantId, userId, role === 'left' ? 'left' : 'member'],
        )
        if (role === 'owner' || role === 'admin') {
          await holdForEveryVenue(await personOf(userId, 'Test person'), role)
        }
      }
      return userId
    },

    async addStaff(permissions, userId) {
      const staffMemberId = await personOf(userId)
      const roleId = newId('rl')
      const held = newPermissionsOfRole(permissions.filter(isPermission))
      await owner.query(
        `insert into restro.roles
           (id, tenant_id, venue_id, name, permissions, catalogue_seen, source, actor, job_id)
         values ($1, $2, $3, $4, $5, 1, $6, $7, $8)`,
        [roleId, tenantId, venue.id, `Role ${roleId.slice(3, 9)}`, held, ...SEED],
      )
      await owner.query(
        `insert into restro.role_assignments
           (id, tenant_id, staff_member_id, venue_id, role_id, role_holder, source, actor, job_id)
         values ($1, $2, $3, $4, $5, 'any', $6, $7, $8)`,
        [newId('ra'), tenantId, staffMemberId, venue.id, roleId, ...SEED],
      )
      return staffMemberId
    },

    async addSharedDevice(sessionId) {
      const id = newId('dv')
      await haveRole('shared_tablet')
      await owner.query(
        `insert into restro.shared_devices
           (id, tenant_id, venue_id, name, session_id, role_id, role_holder, source, actor, job_id)
         select $1, $2, $3, 'Bar tablet', $4, r.id, r.holder, $5, $6, $7 from restro.roles r
          where r.tenant_id = $2 and r.kind = 'shared_tablet' and r.archived_at is null`,
        [id, tenantId, venue.id, sessionId, ...SEED],
      )
      return id
    },

    async addOperator(userId, revoked = false) {
      await owner.query(
        `insert into restro.operators (user_id, granted_by, revoked_at)
         values ($1, 'test', case when $2 then now() else null end)`,
        [userId, revoked],
      )
    },

    async openSitting(tableId, serviceDate = today()) {
      const id = newId('st')
      await owner.query(
        `insert into restro.sittings (id, tenant_id, venue_id, table_id, service_date, opened_how, source, actor, job_id)
         values ($1, $2, $3, $4, $5, 'one', $6, $7, $8)`,
        [id, tenantId, venue.id, tableId, serviceDate, ...SEED],
      )
      return id
    },

    async declareCapabilities(capabilities) {
      if (instanceId === null) {
        const created = await createIntegration(app, tenantId, {
          kind: 'sim',
          host: `${tenantId.slice(3, 15).toLowerCase()}.service-world.test`,
        })
        instanceId = created.id
        await upsertBarsyVenues(app, tenantId, created.id, [{ bid: 1, name: 'Club' }])
        for (const tableId of tables) {
          await owner.query(
            `insert into restro.places (id, tenant_id, integration_id, bid, place_id, place_num, is_public, table_id)
             values ($1, $2, $3, 1, $4, $4, true, $1)`,
            [tableId, tenantId, created.id, tableId],
          )
        }
      }
      await owner.query(
        `update restro.integrations
            set config = config || jsonb_build_object('service_capabilities', $2::jsonb)
          where id = $1`,
        [instanceId, JSON.stringify(storedServiceCapabilities(capabilities))],
      )
    },

    async addSentOrder(input) {
      const id = newId('so')
      await owner.query(
        `insert into restro.sent_orders
           (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, reference, state,
            lines, total_minor, action_id, source, actor, job_id)
         values ($1, $2, $3, $4, $5, $6, 'on_bill', $7, 'waiting', '[{"n":1}]'::jsonb, 500, $8,
                 'guest', 'guest', 'test-seed')`,
        [
          id,
          tenantId,
          venue.id,
          input.tableId,
          input.sittingId,
          input.serviceDate ?? today(),
          input.reference,
          input.actionId,
        ],
      )
      return id
    },

    async switchSongRequestsOn() {
      const venueId = venue.id
      await setOpenedModules(app, tenantId, { venueId, opened: { song_requests: true } })
      await setModules(app, tenantId, { venueId, modules: { song_requests: true } })
    },

    async saveTogether(starts) {
      const holder = await owner.connect()
      try {
        await holder.query('begin')
        await holder.query('select 1 from restro.venues where id = $1 for update', [venue.id])
        const saves = starts.map((start) => start())
        const deadline = Date.now() + 10_000
        for (;;) {
          const { rows } = await owner.query<{ waiting: string }>(
            `select count(*) as waiting from pg_stat_activity
              where datname = current_database() and wait_event_type = 'Lock'`,
          )
          if (Number(rows[0]?.waiting) >= starts.length) break
          if (Date.now() > deadline) throw new Error('the saves never waited for the venue row')
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
        await holder.query('commit')
        return await Promise.all(saves)
      } finally {
        holder.release()
      }
    },

    async close() {
      await app.end()
      await cleanUp(owner, [tenantId])
      await owner.query('delete from restro.operators where user_id = any($1)', [users])
      await owner.query('delete from restro.auth_member where organization_id = $1', [tenantId])
      await owner.query('delete from restro.auth_organization where id = $1', [tenantId])
      await owner.query('delete from restro.auth_user where id = any($1)', [users])
      await owner.end()
    },
  }
}
