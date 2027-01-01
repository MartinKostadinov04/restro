// The "card payments are stopped" flag and the "Card payment needs a look" mark (#1290) as each
// panel's own load gives them to its screen: Tables, the three Reservations views, Song requests and
// End of night. What marks a payment is core's (`payment-look.test.ts`); here is that every panel
// is told, who is offered Reconnect, and that nothing else leaves. The venue never saved its
// reservation or song settings: it is told all the same. Needs a real Postgres.

import { createHash, randomUUID } from 'node:crypto'
import { newId, serviceDate } from '@restro/core'
import { createArea, createTable } from '@restro/core/apply'
import {
  prepareModules,
  prepareOpenedModules,
  prepareTenant,
  prepareVenue,
} from '@restro/core/prepare-venue'
import { roleRows } from '@restro/core/role-rows-testing'
import { seedAuthority, seedCan } from '@restro/core/seed-authority'
import type { Permission } from '@restro/core/service'
import type { DbPool, Venue } from '@restro/db'
import type pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { holdRoleAtVenue } from '../../scripts/lib/seed-venue-role'
import { getPool } from './db'
import { payingFlagOf } from './paying-flag'
import { loadFloorPlan, loadGuestList, loadReservationNight } from './reservations/load'
import { loadDjView } from './songs/load'
import { loadTablesView } from './tables/service'
import {
  cleanUp,
  hasDatabase,
  openOwnerPool,
  testSlug,
  useTestServerEnvironment,
} from './test-database'
import { loadNightPayments } from './tonight/payment-load'

const SEED = ['restro', 'system', 'test-seed'] as const
const HOUR = 3_600_000
const sha = (text: string) => createHash('sha256').update(text).digest('hex')

describe('the flag for one person (#1290)', () => {
  it('offers Reconnect on their own sign-in, never on a shared device holding the same right', () => {
    const offered = (device: boolean) =>
      payingFlagOf(
        { problem: 'lost', providerKind: 'sim-pay' },
        { source: null, held: ['settings.connect_payments'], device },
      ).canReconnect
    expect(offered(false)).toBe(true)
    expect(offered(true)).toBe(false)
  })
})

describe.skipIf(!hasDatabase)('card payments that stopped, on each staff panel (#1290)', () => {
  let owner: pg.Pool
  let app: DbPool
  let venue: Venue
  let night: string
  let tableId: string
  let sittingId: string
  const tenantId = newId('tn')
  const ownerId = `look-${newId('us').slice(3)}`
  const memberId = `look-${newId('us').slice(3)}`
  const deviceSession = `device-${ownerId}`
  const account = `simacct_${randomUUID().replaceAll('-', '')}`

  const run = (text: string, values: unknown[] = []) => owner.query(text, values)

  /** Everything the panels are told, for this person on this session. */
  async function panels(userId = ownerId, sessionId = `s-${userId}`, canConnect = true) {
    const actor = { kind: 'user', userId, sessionId } as const
    const scope = { tenantId, venue, actor }
    const tables = await loadTablesView(
      {
        pool: app,
        tenantId,
        see: seedCan('tables.see', tenantId, venue.id),
        venue,
        canManage: true,
        person: {
          canMarkPaymentTables: false,
          canConnectPayments: canConnect,
          email: 'owner@example.test',
        },
      },
      null,
    )
    const list = await loadReservationNight(scope, {})
    const plan = await loadFloorPlan(scope, {})
    const guests = await loadGuestList(scope)
    const songs = await loadDjView({ tenantId, venueId: venue.id, actor })
    const end = await loadNightPayments({ ...scope, sourceNone: 'the POS' }, {})
    return { tables, list, plan, guests, songs, end }
  }
  const flagsOf = ({
    tables,
    list,
    plan,
    guests,
    songs,
    end,
  }: Awaited<ReturnType<typeof panels>>) => {
    if (!list.ok || !plan.ok || !guests.ok || !songs.ok || !end.ok) throw new Error('refused')
    return {
      tables: tables.flag ?? null,
      list: list.frame.flag ?? null,
      plan: plan.frame.flag ?? null,
      guests: guests.frame.flag ?? null,
      songs: songs.view.flag ?? null,
      end: end.payments.stopped ?? null,
    }
  }
  const stopped = (fields: Record<string, unknown>) =>
    run(
      `update restro.payment_accounts
          set paying_paused_at = $2, state = $3 where venue_id = $1`,
      [venue.id, fields.paused === true ? new Date() : null, fields.state ?? 'connected'],
    )

  async function addPayment(state: string, over: { song?: string; booking?: string } = {}) {
    const id = newId('py')
    const table = over.song === undefined && over.booking === undefined
    await run(
      `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, reservation_id, song_request_id,
          service_date, kind, state, handle_hash, amount_minor, tip_minor, currency, provider_kind,
          provider_account_ref, capture_before, settled_at, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 4000, 0, 'EUR', 'sim-pay', $12, $13,
               $14, $15, $16, $17)`,
      [
        id,
        tenantId,
        venue.id,
        table ? tableId : null,
        table ? sittingId : null,
        over.booking ?? null,
        over.song ?? null,
        night,
        table ? 'on_bill' : over.song === undefined ? 'prepayment' : 'song_request',
        state,
        sha(id),
        account,
        new Date(Date.now() - HOUR),
        state === 'held' ? null : new Date(),
        ...SEED,
      ],
    )
    return id
  }

  beforeAll(async () => {
    useTestServerEnvironment()
    owner = openOwnerPool()
    app = getPool()
    await prepareTenant(app, { tenantId, name: 'Look club' })
    venue = await prepareVenue(app, tenantId, { name: 'Look club', slug: testSlug('look') })
    night = serviceDate(new Date(), venue.timezone, venue.serviceDayEndsAt)
    const modules = { reservations: true, song_requests: true }
    await prepareOpenedModules(app, tenantId, { venueId: venue.id, opened: modules })
    await prepareModules(app, tenantId, { venueId: venue.id, modules })
    const area = await createArea(app, seedAuthority(tenantId), venue.id, 'Main hall')
    if (!area.ok) throw new Error('area refused')
    const table = await createTable(app, seedAuthority(tenantId), {
      areaId: area.area.id,
      number: '1',
      name: null,
    })
    if (!table.ok) throw new Error('table refused')
    tableId = table.table.id
    sittingId = newId('st')
    await run(
      `insert into restro.sittings
         (id, tenant_id, venue_id, table_id, service_date, opened_how, source, actor, job_id)
       values ($1, $2, $3, $4, $5, 'one', $6, $7, $8)`,
      [sittingId, tenantId, venue.id, tableId, night, ...SEED],
    )
    await run(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, connected_at, source, actor, job_id)
       values ($1, $2, 'sim-pay', $3, 'connected', now(), $4, $5, $6)`,
      [tenantId, venue.id, account, ...SEED],
    )
    await run('insert into restro.auth_organization (id, name, slug) values ($1, $2, $3)', [
      tenantId,
      'Look club',
      tenantId.toLowerCase().replaceAll('_', '-'),
    ])
    for (const [userId, name] of [
      [ownerId, 'Owner'],
      [memberId, 'Door'],
    ] as const) {
      await run('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
        userId,
        name,
        `${userId}@example.test`,
      ])
      await run(
        `insert into restro.auth_member (id, organization_id, user_id, role)
         values ($1, $2, $3, 'member')`,
        [`mb-${userId}`, tenantId, userId],
      )
    }
    const roles = roleRows(owner, tenantId)
    await roles.holdEverywhere(ownerId, 'owner')
    await run(
      `insert into restro.shared_devices
         (id, tenant_id, venue_id, name, session_id, role_id, role_holder, source, actor, job_id)
       select $1, $2, $3, 'Door tablet', $4, r.id, r.holder, $5, $6, $7
         from restro.roles r where r.id = $8`,
      [
        newId('dv'),
        tenantId,
        venue.id,
        deviceSession,
        ...SEED,
        await roles.organizationRole('shared_tablet'),
      ],
    )
  }, 120_000)

  beforeEach(() => stopped({}))

  afterAll(async () => {
    if (!owner) return
    const client = await owner.connect()
    try {
      await client.query("set session_replication_role = 'replica'")
      const { rows } = await client.query<{ name: string }>(
        `select c.table_name as name from information_schema.columns c
           join information_schema.tables t using (table_schema, table_name)
          where c.table_schema = 'restro' and c.column_name = 'tenant_id'
            and t.table_type = 'BASE TABLE'`,
      )
      for (const { name } of rows) {
        await client.query(`delete from restro."${name}" where tenant_id = $1`, [tenantId])
      }
      await client.query("set session_replication_role = 'origin'")
    } finally {
      client.release()
    }
    await cleanUp(owner, { userIds: [ownerId, memberId], organizationIds: [tenantId] })
    await owner.end()
  }, 120_000)

  it('flags every panel with what stopped, and none while card payments work', async () => {
    const none = { tables: null, list: null, plan: null, guests: null, songs: null, end: null }
    expect(flagsOf(await panels())).toEqual(none)
    for (const [fields, state] of [
      [{ paused: true }, 'paused'],
      [{ state: 'lost_access' }, 'lost'],
    ] as const) {
      await stopped(fields)
      const flag = { state, provider: 'Sim Pay', source: null, canReconnect: true }
      expect(flagsOf(await panels())).toEqual({
        tables: flag,
        list: flag,
        plan: flag,
        guests: flag,
        songs: flag,
        // The page's own frame says who may connect and what the till is called.
        end: { state, provider: 'Sim Pay' },
      })
    }
  }, 60_000)

  it("flags none while Restro's own connection pause shows", async () => {
    await stopped({ paused: true })
    const pause = newId('pa')
    await run(
      `insert into restro.pauses
         (id, tenant_id, venue_id, service_date, scope, target_id, cause, restro_started,
          source, actor, job_id)
       values ($1, $2, $3, $4, 'venue', $3, 'pos_unreachable', true, $5, $6, $7)`,
      [pause, tenantId, venue.id, night, ...SEED],
    )
    try {
      expect(Object.values(flagsOf(await panels())).every((flag) => flag === null)).toBe(true)
    } finally {
      await run('update restro.pauses set lifted_at = now() where id = $1', [pause])
    }
  }, 60_000)

  it('offers Reconnect only to a person who may connect payments', async () => {
    await stopped({ state: 'lost_access' })
    const works: readonly Permission[] = ['reservations.tonight', 'songs.queue']
    const offered = async (held: readonly Permission[]) => {
      await holdRoleAtVenue(owner, {
        tenantId,
        venueId: venue.id,
        userId: memberId,
        displayName: 'Door',
        roleName: 'Door',
        permissions: held,
      })
      const actor = { kind: 'user', userId: memberId, sessionId: `s-${memberId}` } as const
      const list = await loadReservationNight({ tenantId, venue, actor }, {})
      const songs = await loadDjView({ tenantId, venueId: venue.id, actor })
      if (!list.ok || !songs.ok) throw new Error('refused')
      return [list.frame.flag, songs.view.flag].map((flag) => flag?.canReconnect)
    }
    expect(await offered(works)).toEqual([false, false])
    expect(await offered([...works, 'settings.connect_payments'])).toEqual([true, true])
    const { tables } = await panels(ownerId, `s-${ownerId}`, false)
    expect(tables.flag).toMatchObject({ state: 'lost', canReconnect: false })
  }, 60_000)

  it("never offers it on a shared device, an owner's account included", async () => {
    await stopped({ state: 'lost_access' })
    const actor = { kind: 'user', userId: ownerId, sessionId: deviceSession } as const
    const list = await loadReservationNight({ tenantId, venue, actor }, {})
    if (!list.ok) throw new Error('refused')
    expect(list.frame.flag).toMatchObject({ state: 'lost', canReconnect: false })
  }, 60_000)

  it('marks the table on Tables, the booking in the list and the song on its card', async () => {
    const [bookingId, songId, requestId, priceId] = [
      newId('rv'),
      newId('sg'),
      newId('sq'),
      newId('pl'),
    ]
    await run(
      `insert into restro.reservations
         (id, tenant_id, venue_id, service_date, starts_at, kind, status, party_size, party_label,
          source, actor, job_id)
       values ($1, $2, $3, $4::date, ($4::date + time '20:00') at time zone 'UTC', 'booking',
               'reserved', 4, 'Maria', 'restro', 'system', 'test-seed')`,
      [bookingId, tenantId, venue.id, night],
    )
    await run(
      `insert into restro.song_prices
         (id, tenant_id, venue_id, request_minor, greeting_minor, currency, source, actor, job_id)
       values ($1, $2, $3, 1000, 3800, 'EUR', $4, $5, $6)`,
      [priceId, tenantId, venue.id, ...SEED],
    )
    await run(
      `insert into restro.songs (id, provider_kind, provider_ref, title, artist, source, actor, job_id)
       values ($1, 'sim-music', $2, 'Alpha', 'A Band', $3, $4, $5)`,
      [songId, `ref-${songId}`, ...SEED],
    )
    await run(
      `insert into restro.song_requests
         (id, tenant_id, venue_id, service_date, kind, song_id, guest_session_hash, status, is_free,
          amount_minor, price_id, currency, supporters, asked_at, release_by, source, actor, job_id)
       values ($1, $2, $3, $4, 'song', $5, $6, 'with_dj', false, 1000, $7, 'EUR', 1, now(),
               now() + interval '1 hour', 'guest', 'guest', 'test-seed')`,
      [requestId, tenantId, venue.id, night, songId, sha(requestId), priceId],
    )
    await run(
      `insert into restro.song_awaiting
         (tenant_id, venue_id, service_date, song_request_id, entered_no, source, actor, job_id)
       values ($1, $2, $3, $4, 1, $5, $6, $7)`,
      [tenantId, venue.id, night, requestId, ...SEED],
    )
    await addPayment('outcome_unknown')
    await addPayment('outcome_unknown', { song: requestId })
    const prepaymentId = await addPayment('held', { booking: bookingId })
    await run(
      `update restro.reservations
          set prepay_payment_id = $2, prepay_state = 'held', prepay_minor = 4000,
              prepay_currency = 'EUR'
        where id = $1`,
      [bookingId, prepaymentId],
    )

    const { tables, list, songs } = await panels()
    if (!list.ok || !songs.ok) throw new Error('refused')
    const row = tables.halls.flatMap((hall) => hall.tables).find((one) => one.id === tableId)
    // The kind and the provider's name, and nothing else: no amount, no name, no reason, no id.
    expect(row?.looks).toEqual([{ look: 'unknown', provider: 'Sim Pay' }])
    expect(songs.view.set.find((one) => one.id === requestId)?.looks).toEqual([
      { look: 'unknown', provider: 'Sim Pay' },
    ])
    expect(list.night.rows.find((one) => one.id === bookingId)?.look).toBe('open')
  }, 60_000)
})
