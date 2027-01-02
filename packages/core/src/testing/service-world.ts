// Set-up shared by the integration tests of the service path (they need a real Postgres; see
// ../apply/test-database.ts). It lives outside core/service because it writes service tables
// directly, which the write-target guard rightly forbids every non-test file there. One world per test file: a tenant with its Better Auth organisation,
// a venue with an area and tables, and helpers that seed what #72 and the commands will write
// later (people, roles, shared devices, sittings, sent orders). Seeds go in through the owner pool:
// they stand in for writers that don't exist yet, never for the service path under test.
import { createPool, type DbPool } from '@restro/db'
import type pg from 'pg'
import { seedAuthority } from '../access/seed-authority'

import { upsertBarsyVenues } from '../apply/barsy-venues'
import { createIntegration } from '../apply/sources'
import { createArea, createTable } from '../apply/tables'
import { appDatabaseUrl, cleanUp, openOwnerPool, testSlug } from '../apply/test-database'
import { newId } from '../ids'
import { DEFAULT_ORDERING_SETTINGS } from '../ordering-settings'
import { storedServiceCapabilities } from '../service-capabilities-config'
import { serviceDate } from '../service-day'
import { DEFAULT_GUEST_FEATURES } from '../theme/presentation'
import { untilNoneCanGoOn, untilWaitingBehind } from './lock-waits'
import { openHoursAround } from './open-hours'
import { withoutTimeLimits } from './overlap'
import { prepareModules, prepareOpenedModules, prepareTenant, prepareVenue } from './prepare-venue'
import { roleRows } from './role-rows'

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
  /** Adds the item `itemId` to the hand-made venue's items: placed nowhere yet, so on no menu. */
  addItem(itemId: string): Promise<void>
  /**
   * Gives the venue hours that hold `now`, on every weekday (`openHoursAround`): its phones can
   * order. A venue starts with none, which is closed (#1338). A test with a clock of its own names
   * its instant. Left out, `now` is when the world was made, so a file's day end is chosen once
   * and does not move when a later call comes after 07:00 (#1495).
   */
  openAroundTheClock(now?: Date): Promise<void>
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
   * the row is released. None may commit until every one stands before its own commit or waits for
   * a lock another has: saves that share no lock all read before any of them is saved, every time.
   * The answers come back in order. `Promise.all` alone does not make two commands meet; this does
   * (a shared lock taken first and upgraded later deadlocks here). The test needs a limit of 30
   * seconds, or Vitest's own hides what a failed wait was waiting for.
   */
  saveTogether<T>(starts: readonly (() => Promise<T>)[]): Promise<T[]>
  /** Removes everything this world made. */
  close(): Promise<void>
}

/**
 * Builds a world named `name` (used in the venue's slug and the pool's application name). Its
 * service day ends at 07:00, or at 12:00 when it is made between 04:00 and 07:00: a night or a
 * sitting opened at the real time must not end under the test (#1495). A file whose tests name
 * their own instants passes `dayEndsAt` instead.
 */
export async function openServiceWorld(
  name: string,
  options: { readonly dayEndsAt?: string } = {},
): Promise<ServiceWorld> {
  const owner = openOwnerPool()
  const app = createPool(appDatabaseUrl(), { applicationName: `restro-core-${name}-tests` })
  const tenantId = newId('tn')
  const users: string[] = []

  await prepareTenant(app, { tenantId, name: `Service ${name}` })
  // The tenant id is the Better Auth organisation id (D122 §7): owners and admins are its members.
  await owner.query('insert into restro.auth_organization (id, name, slug) values ($1, $2, $1)', [
    tenantId,
    `Service ${name}`,
  ])
  const venue = await prepareVenue(app, tenantId, { name: 'Club', slug: testSlug(name) })
  // Ordering from the phone is on (the Design tab's switch): guests may order, as the service
  // path's tests need. A test that is about the switch turns it off itself.
  await owner.query(
    `update restro.venues set settings = jsonb_set(settings, '{guest_features}', $2::jsonb) where id = $1`,
    [venue.id, JSON.stringify({ ...DEFAULT_GUEST_FEATURES, ordering: true })],
  )
  const area = await createArea(app, seedAuthority(tenantId), venue.id, 'Hall')
  if (!area.ok) throw new Error(`area refused: ${JSON.stringify(area)}`)
  const tables: string[] = []
  for (const number of ['1', '2', '3', '4']) {
    const table = await createTable(app, seedAuthority(tenantId), {
      areaId: area.area.id,
      name: null,
      number,
    })
    if (!table.ok) throw new Error(`table refused: ${JSON.stringify(table)}`)
    tables.push(table.table.id)
  }

  const madeAt = new Date()
  let dayEndsAt = options.dayEndsAt ?? openHoursAround(madeAt, venue.timezone).serviceDayEndsAt
  await owner.query('update restro.venues set service_day_ends_at = $2 where id = $1', [
    venue.id,
    dayEndsAt,
  ])
  const today = (): string => serviceDate(new Date(), venue.timezone, dayEndsAt)
  let instanceId: string | null = null

  const rows = roleRows(owner, tenantId)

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
          await rows.holdEverywhere(userId, role)
        }
      }
      return userId
    },

    async addStaff(permissions, userId) {
      const staffMemberId = await rows.personOf(userId ?? null, 'Waiter')
      const id = newId('rl')
      const name = `Role ${id.slice(3, 9)}`
      await rows.venueRole({ id, venueId: venue.id, name, permissions })
      await rows.holdAtVenue(staffMemberId, venue.id, id)
      return staffMemberId
    },

    async addSharedDevice(sessionId) {
      const id = newId('dv')
      await rows.organizationRole('shared_tablet')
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

    async openAroundTheClock(now = madeAt) {
      const { serviceDayEndsAt, serviceHours } = openHoursAround(now, venue.timezone)
      await owner.query(
        `update restro.venues
            set service_day_ends_at = $2, settings = jsonb_set(settings, '{ordering}',
                  coalesce(settings->'ordering', $3::jsonb) || jsonb_build_object('serviceHours', $4::jsonb))
          where id = $1`,
        [
          venue.id,
          serviceDayEndsAt,
          JSON.stringify(DEFAULT_ORDERING_SETTINGS),
          JSON.stringify(serviceHours),
        ],
      )
      dayEndsAt = serviceDayEndsAt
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
        const created = await createIntegration(app, seedAuthority(tenantId), {
          kind: 'sim',
          host: `${tenantId.slice(3, 15).toLowerCase()}.service-world.test`,
        })
        instanceId = created.id
        await upsertBarsyVenues(app, seedAuthority(tenantId), created.id, [
          { bid: 1, name: 'Club' },
        ])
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

    async addItem(itemId) {
      await owner.query(
        `insert into restro.nodes (id, tenant_id, node_type) values ($1, $2, 'item')`,
        [itemId, tenantId],
      )
    },

    async switchSongRequestsOn() {
      const venueId = venue.id
      await prepareOpenedModules(app, tenantId, { venueId, opened: { song_requests: true } })
      await prepareModules(app, tenantId, { venueId, modules: { song_requests: true } })
    },

    async saveTogether(starts) {
      const holder = await owner.connect()
      let holdCommits = false
      let stopped = 0
      let held = 0
      const failed: unknown[] = []
      let letGo = () => {}
      const open = new Promise<void>((resolve) => {
        letGo = resolve
      })
      return withoutTimeLimits(
        async () => {
          let settled: Promise<unknown> = Promise.resolve()
          try {
            await holder.query('begin')
            await holder.query('select 1 from restro.venues where id = $1 for update', [venue.id])
            const saves = starts.map((start) => start())
            // One that ends without a commit has stopped too.
            const ended = () => {
              stopped += 1
            }
            const failing = (error: unknown) => {
              failed.push(error)
              ended()
            }
            settled = Promise.all(saves.map((save) => save.then(ended, failing)))
            const pids = await untilWaitingBehind(owner, holder, starts.length, failed)
            holdCommits = true
            // Not `commit`, which is held back from here on; the holder changed nothing.
            await holder.query('rollback')
            await untilNoneCanGoOn(owner, pids, () => stopped)
            // Otherwise a commit sent in another form would pass by, and the saves meet by luck.
            if (held === 0 && failed.length === 0) {
              throw new Error('no save was held at its commit, so nothing made them meet')
            }
            letGo()
            return await Promise.all(saves)
          } finally {
            // Ends the session, and the lock with it if a step above failed; then no save is left
            // running into the next test.
            letGo()
            holder.release(true)
            await settled
          }
        },
        (text) => {
          if (!holdCommits || text !== 'commit') return null
          stopped += 1
          held += 1
          return open
        },
      )
    },

    async close() {
      await app.end()
      await cleanUp(owner, [tenantId])
      await owner.query('delete from restro.operators where user_id = any($1)', [users])
      // The accounts `phone.save` made, which the world never saw.
      await owner.query(
        `delete from restro.auth_user u using restro.auth_member m
          where m.user_id = u.id and m.organization_id = $1 and u.email like '%@people.restro.invalid'`,
        [tenantId],
      )
      await owner.query('delete from restro.auth_member where organization_id = $1', [tenantId])
      await owner.query('delete from restro.auth_organization where id = $1', [tenantId])
      await owner.query('delete from restro.auth_user where id = any($1)', [users])
      await owner.end()
    },
  }
}
