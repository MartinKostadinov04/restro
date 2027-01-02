// The service step of the purge (#84; D111, D122 §7, D83) on Postgres, as the restro_purge role,
// with the clock at 26 October 2026, 15:00 in Sofia: every row goes on its date and none a moment
// before (31 days for the night's rows, 18 months for record Log entries, `retain_until` for sent
// orders and sittings); an active pause, a sent order a payment names, the original of a kept
// duplicate and a staff member a kept record entry names stay; a push subscription goes 31 days
// after it was revoked, a live one never; one content-free `purge_log` row
// counts what went. The app role cannot delete any of it, the venue purge erases every service
// row of the venue, and the hourly tick closes the ended service days. Skipped without a database
// or the purge role.
// Payments (#112) go 18 months after they settled (`retain_until`), with their lines and steps, and
// none a moment before, one waiting for a manager's answer among them; one with an open dispute or
// not settled stays. A venue's purge waits while one of its payments is kept, and erases nothing
// meanwhile; an unanswered one holds it only to its own 18 months.
// The catalogue step (#522) erases a song row nothing refers to any more 30 days after it was last
// taken from the music service, keeps one a request or a cooldown names, and erases the search's
// spent days past their quarter. And the whole purge's declared record of the keys into the tables
// it erases from is checked against Postgres: every key named, none named that is not there, and
// the keys no step answers for held at the baseline, which is empty (D67).
// The six keys #706 answered have a test each: an archived staff member is held back while a
// reservation he took, a private note he wrote or a shared device he was last on names him, and
// goes the moment that row does; a deleted table is held back while a payment line of a split bill
// or a spot of the floor plan names it, and a deleted area while a table of it or a booking that
// asked for it is left. In each case the step runs to its end — before #706 it aborted, and an
// aborted step looks from outside exactly like nothing being due.

import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { LocalPublishStore } from '@restro/assets'
import { newId, serviceDate } from '@restro/core'
import {
  archiveVenue,
  createArea,
  createTable,
  provisionVenue,
  restoreVenue,
} from '@restro/core/apply'
import { prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { seedAuthority } from '@restro/core/seed-authority'
import {
  PAYMENT_LINES_NOT_BACK_KIND,
  PAYMENT_UNCONFIRMED_KIND,
  restroTrace,
} from '@restro/core/service'
import { createPool, type DbPool } from '@restro/db'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  PAYMENT_NAMING_TABLES,
  purgeCatalogue,
  purgeOrphanDeviceAccounts,
  purgeProviderNotices,
  purgeService,
  purgeTables,
  purgeVenue,
  RATION_DAYS,
  SONG_CACHE_DAYS,
} from '../src/jobs/purge'
import {
  KEYS_WITHOUT_A_STEP,
  keysWithoutAStep,
  purgeKeysNotAccountedFor,
  ROUTINE_ERASED_TABLES,
} from '../src/jobs/purge-keys'
import { closeServiceDays, dueServiceDays } from '../src/jobs/service-day'
import {
  allowSlowSetup,
  createTestDatabase,
  hasDatabase,
  type TestDatabase,
  testSlug,
  withOwnerClient,
} from './database'

allowSlowSetup()

const hasPurge =
  hasDatabase && (process.env.DATABASE_PURGE_PASSWORD || process.env.DATABASE_URL_PURGE)

/** The purge's clock: 15:00 in Sofia. */
const NOW = new Date('2026-10-26T12:00:00Z')
// Night rows: the 24th ended 31 days and 8 hours ago, the 25th not yet 31 days ago.
const NIGHT_DUE = '2026-09-24'
const NIGHT_KEPT = '2026-09-25'
// Record Log entries: 18 months back is 26 April 2025, 15:00, inside that day's night.
const RECORD_DUE = '2025-04-25'
const RECORD_KEPT = '2025-04-26'
const OLD_DAY = '2025-04-01'
const UNTIL_DUE = '2026-10-26T11:59:59Z'
const UNTIL_KEPT = '2026-10-26T12:00:01Z'
const SEED = ['restro', 'system', 'test-seed'] as const
const quiet = { info: () => undefined, warn: () => undefined }
let references = 0

describe.skipIf(!hasPurge)('the service purge (as the restro_purge role)', () => {
  let db: TestDatabase
  let pool: DbPool
  let purgePool: DbPool
  const tenantId = newId('tn')
  let venueId: string
  let tableId: string
  const ids: Record<string, string> = {}

  const query = <T = Record<string, unknown>>(text: string, values: unknown[] = []) =>
    withOwnerClient(db.ownerUrl, async (client) => (await client.query(text, values)).rows as T[])
  const exists = async (table: string, id: string, column = 'id') =>
    (await query(`select 1 from restro.${table} where ${column} = $1`, [id])).length === 1

  async function venueWithTable(name: string) {
    const venue = await prepareVenue(pool, tenantId, { name, slug: testSlug('service-purge') })
    const area = await createArea(pool, seedAuthority(tenantId), venue.id, 'Hall')
    if (!area.ok) throw new Error(area.reason)
    const table = await createTable(pool, seedAuthority(tenantId), {
      areaId: area.area.id,
      name: null,
      number: '1',
    })
    if (!table.ok) throw new Error(table.reason)
    return { venueId: venue.id, tableId: table.table.id }
  }
  async function sitting(venue: string, table: string, day: string, until: string | null) {
    const id = newId('st')
    await query(
      `insert into restro.sittings
         (id, tenant_id, venue_id, table_id, service_date, opened_how, ended_at, end_reason,
          retain_until, source, actor, job_id)
       values ($1, $2, $3, $4, $5, 'one', now(), 'staff_closed', $6, $7, $8, $9)`,
      [id, tenantId, venue, table, day, until, ...SEED],
    )
    return id
  }
  async function sentOrder(
    venue: string,
    table: string,
    sittingId: string,
    day: string,
    until: string | null,
    duplicateOf: string | null = null,
  ) {
    const id = newId('so')
    references += 1
    await query(
      `insert into restro.sent_orders
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, reference, state,
          lines, total_minor, retain_until, duplicate_of, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, 'on_bill', $12, 'added', '[{"n":1}]'::jsonb, 500, $7, $8,
               $9, $10, $11)`,
      [
        id,
        tenantId,
        venue,
        table,
        sittingId,
        day,
        until,
        duplicateOf,
        ...SEED,
        `R${String(references).padStart(4, '0')}`,
      ],
    )
    return id
  }
  async function note(venue: string, sentOrderId: string, day: string) {
    await query(
      `insert into restro.sent_order_notes
         (tenant_id, venue_id, sent_order_id, line_id, note, service_date, source, actor, job_id)
       values ($1, $2, $3, 'ol_1', 'no ice', $4, $5, $6, $7)`,
      [tenantId, venue, sentOrderId, day, ...SEED],
    )
  }
  async function waiterCall(venue: string, table: string, sittingId: string, day: string) {
    const id = newId('wc')
    await query(
      `insert into restro.waiter_calls
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, state, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, 'lapsed', $7, $8, $9)`,
      [id, tenantId, venue, table, sittingId, day, ...SEED],
    )
    return id
  }
  async function alert(
    venue: string,
    day: string,
    kind = 'pos.unreachable',
    subjectId = venue,
    done = false,
  ) {
    const id = newId('al')
    await query(
      `insert into restro.alerts
         (id, tenant_id, venue_id, service_date, kind, subject_id, done_at, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, case when $7 then now() else null end, $8, $9, $10)`,
      [id, tenantId, venue, day, kind, subjectId, done, ...SEED],
    )
    return id
  }
  async function pause(venue: string, day: string, lifted: boolean) {
    const id = newId('pa')
    await query(
      `insert into restro.pauses
         (id, tenant_id, venue_id, service_date, scope, target_id, cause, restro_started,
          lifted_at, source, actor, job_id)
       values ($1, $2, $3, $4, 'venue', $3, 'manual', true,
               case when $5 then now() else null end, $6, $7, $8)`,
      [id, tenantId, venue, day, lifted, ...SEED],
    )
    return id
  }
  async function logEntry(
    venue: string,
    day: string,
    retention: 'night' | 'record',
    actor = 'system',
    staffMemberId: string | null = null,
  ) {
    const [row] = await query<{ seq: string }>(
      `insert into restro.log_entries
         (tenant_id, venue_id, service_date, kind, retention, details, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6::jsonb, 'restro', $7, 'test-seed')
       returning seq::text`,
      [
        tenantId,
        venue,
        day,
        retention === 'night' ? 'sitting.ended' : 'staff.changed',
        retention,
        JSON.stringify(staffMemberId === null ? {} : { staffMemberId }),
        actor,
      ],
    )
    return row?.seq ?? ''
  }
  async function archivedStaff(venue: string, until: string) {
    const id = newId('sm')
    const roleId = newId('rl')
    await query(
      `insert into restro.staff_members
         (id, tenant_id, display_name, archived_at, retain_until, source, actor, job_id)
       values ($1, $2, 'Waiter', now(), $3, $4, $5, $6)`,
      [id, tenantId, until, ...SEED],
    )
    await query(
      `insert into restro.venue_roles (id, tenant_id, venue_id, name, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [roleId, tenantId, venue, `Role ${roleId.slice(3, 9)}`, ...SEED],
    )
    await query(
      `insert into restro.staff_assignments
         (tenant_id, staff_member_id, venue_id, role_id, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [tenantId, id, venue, roleId, ...SEED],
    )
    return id
  }
  async function pushSubscription(userId: string, revokedAt: string | null) {
    const endpointHash = createHash('sha256').update(randomUUID()).digest('hex')
    await query(
      `insert into restro.push_subscriptions
         (tenant_id, user_id, endpoint_hash, endpoint, p256dh, auth, revoked_at, source, actor,
          job_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        tenantId,
        userId,
        endpointHash,
        `https://push.example.test/${endpointHash}`,
        'p'.repeat(64),
        'a'.repeat(22),
        revokedAt,
        ...SEED,
      ],
    )
    return endpointHash
  }
  async function payment(venue: string, table: string, sittingId: string, sentOrderId: string) {
    const id = newId('py')
    await query(
      `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, sent_order_id, service_date, kind, state,
          handle_hash, currency, provider_kind, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, 'pay_first', 'requested', $8, 'EUR', 'sim',
               $9, $10, $11)`,
      [
        id,
        tenantId,
        venue,
        table,
        sittingId,
        sentOrderId,
        OLD_DAY,
        createHash('sha256').update(randomUUID()).digest('hex'),
        ...SEED,
      ],
    )
    return id
  }
  /** A card payment on the bill, settled in `state` and kept until `until`, with a line and a step. */
  async function settledPayment(
    venue: string,
    table: string,
    sittingId: string,
    until: string,
    state = 'released',
    reason = 'cancelled',
    dispute: string | null = null,
  ) {
    const id = newId('py')
    await query(
      `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, reason,
          handle_hash, amount_minor, currency, provider_kind, settled_at, retain_until, dispute,
          source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, 'on_bill', $7, $8, $9, 1450, 'EUR', 'sim-pay',
               $10::timestamptz - interval '18 months', $10, $11, $12, $13, $14)`,
      [
        id,
        tenantId,
        venue,
        table,
        sittingId,
        OLD_DAY,
        state,
        reason,
        createHash('sha256').update(randomUUID()).digest('hex'),
        until,
        dispute,
        ...SEED,
      ],
    )
    references += 1
    await query(
      `insert into restro.payment_lines
         (tenant_id, venue_id, payment_id, table_id, position, pos_line_ref, quantity,
          pos_amount_minor, display_name, source, actor, job_id)
       values ($1, $2, $3, (select p.table_id from restro.payments p where p.id = $3), 1, $4, 1, 1450, 'Gin tonic', $5, $6, $7)`,
      [tenantId, venue, id, String(9_200_000 + references), ...SEED],
    )
    await query(
      `insert into restro.payment_steps
         (tenant_id, venue_id, payment_id, step, outcome, answer, source, actor, job_id)
       values ($1, $2, $3, 'createHold', 'attempting', null, 'worker', 'system', 'test-seed')`,
      [tenantId, venue, id],
    )
    return id
  }

  /**
   * One night of song requests (#521): the night row, the price it was asked at, a request the DJ
   * marked played, the guest whose hold paid for it with their payment, the night's
   * awaiting-play row and the cooldown of the song he asked for. `until` is the payment's
   * `retain_until`.
   */
  /** One song row of the platform's catalogue, last taken from the service `ago` ago (#522). */
  async function catalogueSong(ago: string) {
    const id = newId('sg')
    await query(
      `insert into restro.songs
         (id, provider_kind, provider_ref, title, artist, first_seen_at, refreshed_at,
          source, actor, job_id)
       values ($1, 'sim-music', $2, 'Edno na sto', 'Test',
               $3::timestamptz - $4::interval, $3::timestamptz - $4::interval, $5, $6, $7)`,
      [id, randomUUID(), NOW, ago, ...SEED],
    )
    return id
  }
  /** A request of a venue that names `song`: what keeps the row (D174 point 1). */
  async function requestFor(venue: string, song: string) {
    const id = newId('sq')
    await query(
      // A free request: it needs no price row and no payment, and the song row is what it names.
      `insert into restro.song_requests
         (id, tenant_id, venue_id, service_date, kind, song_id, guest_session_hash, status,
          is_free, amount_minor, currency, source, actor, job_id)
       values ($1, $2, $3, $4, 'song', $5, $6, 'waiting', true, 0, 'EUR', $7, $8, $9)`,
      [
        id,
        tenantId,
        venue,
        NIGHT_KEPT,
        song,
        createHash('sha256').update(randomUUID()).digest('hex'),
        ...SEED,
      ],
    )
    return id
  }
  /** One spent day of the platform's search ration, `days` days back (#522). */
  async function spentDay(days: number, spent: number) {
    const [row] = await query<{ day: string }>(
      `insert into restro.music_searches
         (provider_kind, quota_date, spent, source, actor, job_id)
       values ('sim-music', ($1::timestamptz - make_interval(days => $2))::date, $3, $4, $5, $6)
       returning quota_date::text as day`,
      [NOW, days, spent, ...SEED],
    )
    return row?.day ?? ''
  }

  async function songNight(venue: string, day: string, until: string) {
    const song = newId('sg')
    const price = newId('pl')
    const request = newId('sq')
    const payment = newId('py')
    const hash = () => createHash('sha256').update(randomUUID()).digest('hex')
    await query(
      `insert into restro.songs
         (id, provider_kind, provider_ref, title, artist, source, actor, job_id)
       values ($1, 'sim-music', $2, 'Edno na sto', 'Test', $3, $4, $5)`,
      [song, randomUUID(), ...SEED],
    )
    await query(
      `insert into restro.song_nights
         (tenant_id, venue_id, service_date, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6)`,
      [tenantId, venue, day, ...SEED],
    )
    await query(
      `insert into restro.song_prices
         (id, tenant_id, venue_id, request_minor, currency, ended_at, source, actor, job_id)
       values ($1, $2, $3, 500, 'EUR', now(), $4, $5, $6)`,
      [price, tenantId, venue, ...SEED],
    )
    await query(
      `insert into restro.song_requests
         (id, tenant_id, venue_id, service_date, kind, song_id, guest_session_hash, status,
          amount_minor, currency, price_id, marked_at, marked_by, settled_at,
          source, actor, job_id)
       values ($1, $2, $3, $4, 'song', $5, $6, 'played', 500, 'EUR', $7, now(), 'staff:dj', now(),
               $8, $9, $10)`,
      [request, tenantId, venue, day, song, hash(), price, ...SEED],
    )
    await query(
      `insert into restro.payments
         (id, tenant_id, venue_id, song_request_id, service_date, kind, state, handle_hash,
          amount_minor, currency, provider_kind, settled_at, retain_until, source, actor, job_id)
       values ($1, $2, $3, $4, $5, 'song_request', 'captured', $6, 500, 'EUR', 'sim-pay',
               $7::timestamptz - interval '18 months', $7, $8, $9, $10)`,
      [payment, tenantId, venue, request, day, hash(), until, ...SEED],
    )
    await query(
      `insert into restro.song_supports
         (id, tenant_id, venue_id, song_request_id, guest_session_hash, payment_id, amount_minor,
          source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, 500, $7, $8, $9)`,
      [newId('sb'), tenantId, venue, request, hash(), payment, ...SEED],
    )
    await query(
      `insert into restro.song_awaiting
         (tenant_id, venue_id, service_date, song_request_id, entered_no, source, actor, job_id)
       values ($1, $2, $3, $4, 1, $5, $6, $7)`,
      [tenantId, venue, day, request, ...SEED],
    )
    await query(
      `insert into restro.song_cooldowns
         (tenant_id, venue_id, service_date, song_id, last_request_id, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [tenantId, venue, day, song, request, ...SEED],
    )
    return { song, price, request, payment }
  }

  beforeAll(async () => {
    db = await createTestDatabase()
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-service-purge-tests', max: 4 })
    purgePool = createPool(db.purgeUrl ?? '', { applicationName: 'restro-worker-service-purge' })
    await prepareTenant(pool, { tenantId, name: 'Retention club' })
    await query(
      `insert into restro.auth_organization (id, name, slug) values ($1, 'Retention club', $2)`,
      [tenantId, `retention-${newId('tn').slice(3, 11).toLowerCase()}`],
    )
    ;({ venueId, tableId } = await venueWithTable('Retention Bar'))
    const v = venueId
    const t = tableId

    // A sitting past its date with everything on it: all of it goes, children first.
    ids.oldSitting = await sitting(v, t, OLD_DAY, UNTIL_DUE)
    ids.oldSent = await sentOrder(v, t, ids.oldSitting, OLD_DAY, UNTIL_DUE)
    await note(v, ids.oldSent, OLD_DAY)
    ids.oldCall = await waiterCall(v, t, ids.oldSitting, OLD_DAY)
    await query(
      `insert into restro.table_orders (id, tenant_id, venue_id, table_id, sitting_id, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [newId('to'), tenantId, v, t, ids.oldSitting, ...SEED],
    )
    // A sitting a second short of its date, with its sent order.
    ids.keptSitting = await sitting(v, t, OLD_DAY, UNTIL_KEPT)
    ids.keptSent = await sentOrder(v, t, ids.keptSitting, OLD_DAY, UNTIL_KEPT)
    // The original of a kept duplicate stays with it.
    ids.original = await sentOrder(v, t, ids.keptSitting, OLD_DAY, UNTIL_DUE)
    ids.duplicate = await sentOrder(v, t, ids.keptSitting, OLD_DAY, UNTIL_KEPT, ids.original)
    // A sent order a payment names stays, and so does its sitting.
    ids.paidSitting = await sitting(v, t, OLD_DAY, UNTIL_DUE)
    ids.paidSent = await sentOrder(v, t, ids.paidSitting, OLD_DAY, UNTIL_DUE)
    ids.payment = await payment(v, t, ids.paidSitting, ids.paidSent)
    // A sitting whose day was never closed has no date: never due.
    ids.unclosedSitting = await sitting(v, t, OLD_DAY, null)

    ids.callDue = await waiterCall(v, t, ids.keptSitting, NIGHT_DUE)
    ids.callKept = await waiterCall(v, t, ids.keptSitting, NIGHT_KEPT)
    await note(v, ids.keptSent, NIGHT_DUE)
    await note(v, ids.duplicate, NIGHT_KEPT)
    ids.alertDue = await alert(v, NIGHT_DUE)
    ids.alertKept = await alert(v, NIGHT_KEPT)
    ids.pauseDue = await pause(v, NIGHT_DUE, true)
    ids.pauseActive = await pause(v, NIGHT_DUE, false)
    ids.pauseKept = await pause(v, NIGHT_KEPT, true)
    ids.nightDue = await logEntry(v, NIGHT_DUE, 'night')
    ids.nightKept = await logEntry(v, NIGHT_KEPT, 'night')
    ids.recordDue = await logEntry(v, RECORD_DUE, 'record')

    // Archived staff: free to go; named by a kept record entry (as actor, in details); named
    // only by a record entry that goes in the same run; not yet at their date.
    ids.staffFree = await archivedStaff(v, UNTIL_DUE)
    ids.staffActor = await archivedStaff(v, UNTIL_DUE)
    ids.recordKept = await logEntry(v, RECORD_KEPT, 'record', `staff:${ids.staffActor}`)
    ids.staffNamed = await archivedStaff(v, UNTIL_DUE)
    await logEntry(v, RECORD_KEPT, 'record', 'system', ids.staffNamed)
    ids.staffNamedOld = await archivedStaff(v, UNTIL_DUE)
    await logEntry(v, RECORD_DUE, 'record', `staff:${ids.staffNamedOld}`)
    ids.staffLater = await archivedStaff(v, UNTIL_KEPT)

    // Push subscriptions: revoked 31 days and a second ago, 31 days less a second ago, live.
    const userId = `svc-${newId('us').slice(3)}`
    await query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
      userId,
      'Owner',
      `${userId}@example.test`,
    ])
    ids.pushDue = await pushSubscription(userId, '2026-09-25T11:59:59Z')
    ids.pushKept = await pushSubscription(userId, '2026-09-25T12:00:01Z')
    ids.pushLive = await pushSubscription(userId, null)
  })

  afterAll(async () => {
    await purgePool?.end()
    await pool?.end()
    await db?.drop()
  })

  it('erases each row on its date and none before', async () => {
    // A night's items are in no retention list: a row from long past the 18 months stays (#359).
    const itemId = newId('nd')
    await query(
      `insert into restro.night_items
         (tenant_id, venue_id, service_date, item_id, quantity, amount_minor, sent_orders,
          source, actor, job_id)
       values ($1, $2, $3, $4, 2, 900, 1, $5, $6, $7)`,
      [tenantId, venueId, OLD_DAY, itemId, ...SEED],
    )
    const { counts } = await purgeService({ purgePool }, { tenantId, now: NOW })
    expect(counts).toMatchObject({
      sent_order_notes: 2,
      table_orders: 1,
      waiter_calls: 2,
      alerts: 1,
      pauses: 1,
      log_entries: 3,
      sent_orders: 1,
      sittings: 1,
      staff_assignments: 2,
      staff_members: 2,
      push_subscriptions: 1,
    })

    expect(await exists('sittings', ids.oldSitting ?? '')).toBe(false)
    expect(await exists('sent_orders', ids.oldSent ?? '')).toBe(false)
    expect(await exists('waiter_calls', ids.oldCall ?? '')).toBe(false)
    expect(await exists('sittings', ids.keptSitting ?? '')).toBe(true)
    expect(await exists('sent_orders', ids.keptSent ?? '')).toBe(true)
    expect(await exists('sent_orders', ids.original ?? '')).toBe(true)
    expect(await exists('sent_orders', ids.duplicate ?? '')).toBe(true)
    expect(await exists('sent_orders', ids.paidSent ?? '')).toBe(true)
    expect(await exists('sittings', ids.paidSitting ?? '')).toBe(true)
    expect(await exists('payments', ids.payment ?? '')).toBe(true)
    expect(await exists('sittings', ids.unclosedSitting ?? '')).toBe(true)

    expect(await exists('waiter_calls', ids.callDue ?? '')).toBe(false)
    expect(await exists('waiter_calls', ids.callKept ?? '')).toBe(true)
    expect(await query('select service_date::text as d from restro.sent_order_notes')).toEqual([
      { d: NIGHT_KEPT },
    ])
    expect(await exists('alerts', ids.alertDue ?? '')).toBe(false)
    expect(await exists('alerts', ids.alertKept ?? '')).toBe(true)
    expect(await exists('pauses', ids.pauseDue ?? '')).toBe(false)
    expect(await exists('pauses', ids.pauseActive ?? '')).toBe(true)
    expect(await exists('pauses', ids.pauseKept ?? '')).toBe(true)
    expect(await exists('log_entries', ids.nightDue ?? '', 'seq')).toBe(false)
    expect(await exists('log_entries', ids.nightKept ?? '', 'seq')).toBe(true)
    expect(await exists('log_entries', ids.recordDue ?? '', 'seq')).toBe(false)
    expect(await exists('log_entries', ids.recordKept ?? '', 'seq')).toBe(true)

    expect(await exists('staff_members', ids.staffFree ?? '')).toBe(false)
    expect(await exists('staff_members', ids.staffNamedOld ?? '')).toBe(false)
    expect(await exists('staff_members', ids.staffActor ?? '')).toBe(true)
    expect(await exists('staff_members', ids.staffNamed ?? '')).toBe(true)
    expect(await exists('staff_members', ids.staffLater ?? '')).toBe(true)
    expect(await exists('staff_assignments', ids.staffFree ?? '', 'staff_member_id')).toBe(false)
    expect(await exists('staff_assignments', ids.staffActor ?? '', 'staff_member_id')).toBe(true)
    expect(await exists('push_subscriptions', ids.pushDue ?? '', 'endpoint_hash')).toBe(false)
    expect(await exists('push_subscriptions', ids.pushKept ?? '', 'endpoint_hash')).toBe(true)
    expect(await exists('push_subscriptions', ids.pushLive ?? '', 'endpoint_hash')).toBe(true)
    expect(await exists('night_items', itemId, 'item_id')).toBe(true)
  })

  it('logs the run as counts only, once, and a run with nothing due logs nothing', async () => {
    const logged = await query<{ subject_id: string; counts: Record<string, unknown> }>(
      `select subject_id, counts from restro.purge_log where kind = 'service'`,
    )
    expect(logged).toHaveLength(1)
    expect(logged[0]?.subject_id).toBe(tenantId)
    for (const value of Object.values(logged[0]?.counts ?? {})) expect(typeof value).toBe('number')

    const again = await purgeService({ purgePool }, { tenantId, now: NOW })
    expect(Object.values(again.counts).every((rows) => rows === 0)).toBe(true)
    expect(await query(`select 1 from restro.purge_log where kind = 'service'`)).toHaveLength(1)
  })

  it('lets the rows a second later go a second later', async () => {
    const later = new Date(NOW.getTime() + 2000)
    const { counts } = await purgeService({ purgePool }, { tenantId, now: later })
    expect(counts).toMatchObject({ staff_members: 1, push_subscriptions: 1 })
    expect(await exists('push_subscriptions', ids.pushKept ?? '', 'endpoint_hash')).toBe(false)
    expect(await exists('push_subscriptions', ids.pushLive ?? '', 'endpoint_hash')).toBe(true)
    expect(await exists('staff_members', ids.staffLater ?? '')).toBe(false)
  })

  it('erases the provider notices 18 months after they were received, as the purge role only (#166)', async () => {
    const notice = async (eventId: string, receivedAt: string, handled: boolean) => {
      await query(
        `insert into restro.provider_notices
           (provider_kind, event_id, live, type, kind, received_at, handled_at, source, actor, job_id)
         values ('sim', $1, false, 'payment.updated', 'payment', $2::timestamptz,
                 case when $3::boolean then $2::timestamptz end, $4, $5, $6)`,
        [eventId, receivedAt, handled, ...SEED],
      )
    }
    const present = async (eventId: string) =>
      (await query('select 1 from restro.provider_notices where event_id = $1', [eventId]))
        .length === 1
    await notice('evt_due_handled', '2025-04-26T12:00:00Z', true)
    await notice('evt_due_waiting', '2025-04-01T12:00:00Z', false)
    await notice('evt_kept_by_a_moment', '2025-04-26T12:00:01Z', true)
    await notice('evt_recent', '2026-10-01T12:00:00Z', false)
    // The app role cannot erase one, nor can the pool of any other role run the step.
    const client = new pg.Client({ connectionString: db.appUrl })
    await client.connect()
    try {
      await expect(client.query('delete from restro.provider_notices')).rejects.toMatchObject({
        code: '42501',
      })
    } finally {
      await client.end()
    }
    await expect(purgeProviderNotices({ purgePool: pool }, { now: NOW })).rejects.toThrow(
      /restro_purge/,
    )
    expect(await present('evt_due_handled')).toBe(true)

    expect(await purgeProviderNotices({ purgePool }, { now: NOW })).toEqual({ notices: 2 })
    expect(await present('evt_due_handled')).toBe(false)
    expect(await present('evt_due_waiting')).toBe(false)
    expect(await present('evt_kept_by_a_moment')).toBe(true)
    expect(await present('evt_recent')).toBe(true)
    // A moment later the third is due too.
    expect(
      await purgeProviderNotices({ purgePool }, { now: new Date(NOW.getTime() + 1000) }),
    ).toEqual({ notices: 1 })
    expect(await present('evt_kept_by_a_moment')).toBe(false)
    expect(await present('evt_recent')).toBe(true)
  })

  it('refuses the app role any delete', async () => {
    const client = new pg.Client({ connectionString: db.appUrl })
    await client.connect()
    try {
      for (const table of [
        'log_entries',
        'sent_orders',
        'sittings',
        'waiter_calls',
        'alerts',
        'pauses',
        'sent_order_notes',
        'staff_members',
        'service_days',
        'night_items',
      ]) {
        await expect(client.query(`delete from restro.${table}`)).rejects.toMatchObject({
          code: '42501',
        })
      }
    } finally {
      await client.end()
    }
  })

  it('closes the ended service days on the hourly tick, oldest first, once', async () => {
    const { venueId: v, tableId: t } = await venueWithTable('Closing Bar')
    const [venue] = await query<{ timezone: string; ends: string }>(
      'select timezone, service_day_ends_at::text as ends from restro.venues where id = $1',
      [v],
    )
    const today = serviceDate(new Date(), venue?.timezone ?? '', venue?.ends ?? '')
    const first = await sitting(v, t, '2026-01-10', null)
    await sentOrder(v, t, first, '2026-01-10', null)
    await sitting(v, t, '2026-01-11', null)
    await sitting(v, t, today, null)

    const due = (await dueServiceDays(pool, new Date())).filter((day) => day.venueId === v)
    expect(due.map((day) => day.serviceDate)).toEqual(['2026-01-10', '2026-01-11'])
    expect(await closeServiceDays(pool, new Date(), quiet)).toBeGreaterThanOrEqual(2)
    expect(
      await query(
        'select service_date::text as d from restro.service_days where venue_id = $1 order by 1',
        [v],
      ),
    ).toEqual([{ d: '2026-01-10' }, { d: '2026-01-11' }])
    const [kept] = await query<{ retain_until: Date | null }>(
      'select retain_until from restro.sittings where id = $1',
      [first],
    )
    expect(kept?.retain_until?.getTime() ?? 0).toBeGreaterThan(Date.now() + 500 * 24 * 3600 * 1000)
    expect((await dueServiceDays(pool, new Date())).filter((day) => day.venueId === v)).toEqual([])
  })

  it('keeps the later days of a venue open while an earlier one is refused', async () => {
    const { venueId: v, tableId: t } = await venueWithTable('Waiting Bar')
    const first = await sitting(v, t, '2026-01-10', null)
    const inFlight = await sentOrder(v, t, first, '2026-01-10', null)
    await query(`update restro.sent_orders set state = 'waiting' where id = $1`, [inFlight])
    await sitting(v, t, '2026-01-11', null)
    const closedDays = () =>
      query('select service_date::text as d from restro.service_days where venue_id = $1', [v])

    const waits: unknown[] = []
    const log = { info: (fields: unknown) => waits.push(fields), warn: () => undefined }
    await closeServiceDays(pool, new Date(), log)
    expect(await closedDays()).toEqual([])
    expect(waits).toContainEqual(
      expect.objectContaining({ venueId: v, serviceDate: '2026-01-10', code: 'orders_open' }),
    )

    await query(`update restro.sent_orders set state = 'added' where id = $1`, [inFlight])
    await closeServiceDays(pool, new Date(), quiet)
    expect(await closedDays()).toHaveLength(2)
  })

  it('keeps the open alert of a pause still on, however old, and erases done ones', async () => {
    const { venueId: v } = await venueWithTable('Paused Bar')
    const fortyDaysAgo = '2026-09-16'
    const onPause = await pause(v, fortyDaysAgo, false)
    const open = await alert(v, fortyDaysAgo, 'ordering_paused', onPause)
    const donePause = await alert(v, fortyDaysAgo, 'ordering_paused', newId('pa'), true)
    const doneOther = await alert(v, fortyDaysAgo, 'pos.unreachable', v, true)
    // An open alert someone must press Done on still goes after 31 days (the default for now).
    const openOther = await alert(v, fortyDaysAgo, 'pos.unreachable', v)

    await purgeService({ purgePool }, { tenantId, now: NOW })
    expect(await exists('pauses', onPause)).toBe(true)
    expect(await exists('alerts', open)).toBe(true)
    for (const id of [donePause, doneOther, openOther]) {
      expect(await exists('alerts', id), id).toBe(false)
    }
  })

  it('keeps an open alert only an answer closes past 31 days, until the record cutoff (#530)', async () => {
    const { venueId: v } = await venueWithTable('Report Bar')
    const fortyDaysAgo = '2026-09-16'
    const twoYearsAgo = '2024-09-16'
    // An open report (and an open payment question, the same rule, read from the flag) outlives the
    // 31 days; a report left "reviewing" has no `done_at` either, so it is kept too.
    const openReport = await alert(v, fortyDaysAgo, 'song_report', newId('sq'))
    const openUnconfirmed = await alert(v, fortyDaysAgo, PAYMENT_UNCONFIRMED_KIND, newId('py'))
    const openNotBack = await alert(v, fortyDaysAgo, PAYMENT_LINES_NOT_BACK_KIND, newId('py'))
    // Answered, it goes at 31 days like any done alert.
    const closedReport = await alert(v, fortyDaysAgo, 'song_report', newId('sq'), true)
    // Open for longer than the record cutoff: nothing is kept for ever (D83).
    const ancientReport = await alert(v, twoYearsAgo, 'song_report', newId('sq'))
    const ancientQuestion = await alert(v, twoYearsAgo, PAYMENT_UNCONFIRMED_KIND, newId('py'))

    await purgeService({ purgePool }, { tenantId, now: NOW })
    for (const id of [openReport, openUnconfirmed, openNotBack]) {
      expect(await exists('alerts', id), id).toBe(true)
    }
    for (const id of [closedReport, ancientReport, ancientQuestion]) {
      expect(await exists('alerts', id), id).toBe(false)
    }
  })

  it('erases a payment 18 months after it settled, with its lines and steps, and none before', async () => {
    const v = venueId
    const t = tableId
    const s = ids.keptSitting ?? ''
    const due = await settledPayment(v, t, s, UNTIL_DUE)
    const later = await settledPayment(v, t, s, UNTIL_KEPT)
    // A dispute that closed keeps its payment until its retention, extended to close + 6 months
    // by `payment.observe` (#222, M6): not before.
    const closedDispute = await settledPayment(
      v,
      t,
      s,
      '2099-01-01T00:00:00Z',
      'released',
      'cancelled',
      'lost',
    )
    // A refund row goes with its payment, and stays with one that is kept.
    const refund = (paymentId: string) =>
      query(
        `insert into restro.payment_refunds
           (id, tenant_id, venue_id, payment_id, amount_minor, service_date, source, actor, job_id)
         values ($1, $2, $3, $4, 300, $5, $6, $7, $8)`,
        [newId('rf'), tenantId, v, paymentId, OLD_DAY, ...SEED],
      )
    await refund(due)
    await refund(later)
    // Waiting for a manager's answer: due at its 18 months like any other payment, and none
    // before (Martin 12-03): an unanswered question does not keep the money record for ever.
    const asking = await settledPayment(v, t, s, UNTIL_DUE, 'unconfirmed', 'close_unknown')
    const askingLater = await settledPayment(v, t, s, UNTIL_KEPT, 'unconfirmed', 'lines_not_back')
    // Disputed and still open: kept, however old, whether or not it also waits for an answer.
    const disputed = await settledPayment(v, t, s, UNTIL_DUE, 'released', 'cancelled', 'open')
    const askingDisputed = await settledPayment(
      v,
      t,
      s,
      UNTIL_DUE,
      'unconfirmed',
      'close_unknown',
      'open',
    )
    // The due one never freed its payment table (R9): its lease goes with it; the kept one's stays.
    const lease = async (holder: string) => {
      const key = newId('tb')
      await query(
        `insert into restro.locks (tenant_id, venue_id, scope, key, holder, fence, taken_at,
           source, actor, job_id)
         values ($1, $2, 'payment_table', $3, $4, 1, now(), $5, $6, $7)`,
        [tenantId, v, key, holder, ...SEED],
      )
      return key
    }
    const dueLease = await lease(due)
    const laterLease = await lease(later)
    const leaseOf = (key: string) =>
      query('select holder from restro.locks where scope = $1 and key = $2', ['payment_table', key])
    const { counts } = await purgeService({ purgePool }, { tenantId, now: NOW })
    expect(counts).toMatchObject({
      payments: 2,
      payment_lines: 2,
      payment_steps: 2,
      payment_refunds: 1,
      locks: 1,
    })
    expect(
      await query('select 1 from restro.payment_refunds where payment_id = $1', [due]),
    ).toEqual([])
    expect(
      await query('select 1 from restro.payment_refunds where payment_id = $1', [later]),
    ).toHaveLength(1)
    expect(await leaseOf(dueLease)).toEqual([])
    expect(await leaseOf(laterLease)).toEqual([{ holder: later }])
    for (const gone of [due, asking]) {
      expect(await exists('payments', gone)).toBe(false)
      expect(
        await query('select 1 from restro.payment_lines where payment_id = $1', [gone]),
      ).toEqual([])
      expect(
        await query('select 1 from restro.payment_steps where payment_id = $1', [gone]),
      ).toEqual([])
    }
    for (const kept of [
      later,
      askingLater,
      closedDispute,
      disputed,
      askingDisputed,
      ids.payment ?? '',
    ]) {
      expect(await exists('payments', kept)).toBe(true)
    }
    expect(
      await query('select 1 from restro.payment_lines where payment_id = $1', [later]),
    ).toHaveLength(1)
    // A second later, the next two go, the unanswered one among them; the open disputes stay.
    const next = await purgeService(
      { purgePool },
      { tenantId, now: new Date(NOW.getTime() + 2000) },
    )
    expect(next.counts).toMatchObject({ payments: 2 })
    expect(await exists('payments', later)).toBe(false)
    expect(await exists('payments', askingLater)).toBe(false)
    expect(await exists('payments', disputed)).toBe(true)
    expect(await exists('payments', askingDisputed)).toBe(true)
  })

  it('makes the purge of a venue wait while one of its payments is kept, erasing nothing', async () => {
    const { venueId: v, tableId: t } = await venueWithTable('Kept Bar')
    const s = await sitting(v, t, OLD_DAY, UNTIL_DUE)
    const keptUntil = new Date(Date.now() + 86_400_000).toISOString()
    const kept = await settledPayment(v, t, s, keptUntil)
    await query(`update restro.venues set archived_at = now() - interval '31 days' where id = $1`, [
      v,
    ])
    const root = await mkdtemp(path.join(tmpdir(), 'restro-payment-purge-'))
    try {
      const store = new LocalPublishStore({ rootDir: root })
      const first = await purgeVenue({ purgePool, pool, store }, { tenantId, venueId: v })
      expect(first.status).toBe('payments_kept')
      expect(await exists('payments', kept)).toBe(true)
      expect(await exists('sittings', s)).toBe(true)
      expect(await query('select 1 from restro.venues where id = $1', [v])).toHaveLength(1)
      // Once it is due, the venue goes with it.
      await query(
        `update restro.payments set retain_until = now() - interval '1 second' where id = $1`,
        [kept],
      )
      const second = await purgeVenue({ purgePool, pool, store }, { tenantId, venueId: v })
      expect(second.status).toBe('purged')
      expect(await exists('payments', kept)).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("purges a deleted venue whose last payment still waits for a manager's answer, at its 18 months", async () => {
    // Nobody can answer a deleted venue's question any more: the payment is kept to its own 18
    // months and no longer, so the venue's purge (D83) is not held for ever (Martin 12-03).
    const { venueId: v, tableId: t } = await venueWithTable('Unanswered Bar')
    const s = await sitting(v, t, OLD_DAY, UNTIL_DUE)
    const keptUntil = new Date(Date.now() + 86_400_000).toISOString()
    const asking = await settledPayment(v, t, s, keptUntil, 'unconfirmed', 'close_unknown')
    await query(`update restro.venues set archived_at = now() - interval '31 days' where id = $1`, [
      v,
    ])
    const root = await mkdtemp(path.join(tmpdir(), 'restro-unanswered-purge-'))
    try {
      const store = new LocalPublishStore({ rootDir: root })
      const first = await purgeVenue({ purgePool, pool, store }, { tenantId, venueId: v })
      expect(first.status).toBe('payments_kept')
      expect(await exists('payments', asking)).toBe(true)
      await query(
        `update restro.payments set retain_until = now() - interval '1 second' where id = $1`,
        [asking],
      )
      const second = await purgeVenue({ purgePool, pool, store }, { tenantId, venueId: v })
      expect(second.status).toBe('purged')
      expect(await exists('payments', asking)).toBe(false)
      expect(await query('select 1 from restro.venues where id = $1', [v])).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('erases every service row of a purged venue', async () => {
    const { venueId: v, tableId: t } = await venueWithTable('Gone Bar')
    const bar = newId('br')
    await query(
      `insert into restro.bars (id, tenant_id, venue_id, name, source_key)
       values ($1, $2, $3, 'Main bar', 'main')`,
      [bar, tenantId, v],
    )
    await query('update restro.tables set bar_id = $2 where id = $1', [t, bar])
    const s = await sitting(v, t, OLD_DAY, UNTIL_KEPT)
    const so = await sentOrder(v, t, s, OLD_DAY, UNTIL_KEPT)
    await query('update restro.sent_orders set bar_id = $2 where id = $1', [so, bar])
    await note(v, so, OLD_DAY)
    // Its payments are past their 18 months: they go with the venue.
    const paid = await payment(v, t, s, so)
    await query(
      `update restro.payments set state = 'released', reason = 'cancelled', settled_at = $2,
         retain_until = now() - interval '1 second' where id = $1`,
      [paid, OLD_DAY],
    )
    // A night of song requests of the same venue, its payment past its 18 months as well.
    await songNight(v, OLD_DAY, UNTIL_DUE)
    await waiterCall(v, t, s, OLD_DAY)
    await alert(v, OLD_DAY)
    await pause(v, OLD_DAY, false)
    await logEntry(v, OLD_DAY, 'record')
    await archivedStaff(v, UNTIL_KEPT)
    await query(
      `insert into restro.service_days (tenant_id, venue_id, service_date, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6)`,
      [tenantId, v, OLD_DAY, ...SEED],
    )
    await query(
      `insert into restro.night_items
         (tenant_id, venue_id, service_date, item_id, quantity, amount_minor, sent_orders,
          source, actor, job_id)
       values ($1, $2, $3, $4, 1, 500, 1, $5, $6, $7)`,
      [tenantId, v, OLD_DAY, newId('nd'), ...SEED],
    )
    await query(
      `insert into restro.shared_devices (id, tenant_id, venue_id, name, session_id, source, actor, job_id)
       values ($1, $2, $3, 'Bar tablet', 'session-gone', $4, $5, $6)`,
      [newId('dv'), tenantId, v, ...SEED],
    )
    await query(
      `insert into restro.device_pairing_codes
         (tenant_id, device_id, venue_id, name, selector, code_hash, expires_at, source, actor, job_id)
       values ($1, $2, $3, 'Bar 2', 'K7Q', repeat('a', 64), now(), $4, $5, $6)`,
      [tenantId, newId('dv'), v, ...SEED],
    )
    await query(
      `insert into restro.bill_readings (tenant_id, venue_id, table_id, read_at, complete, source, actor, job_id)
       values ($1, $2, $3, now(), true, $4, $5, $6)`,
      [tenantId, v, t, ...SEED],
    )
    await query(
      `insert into restro.locks (tenant_id, venue_id, scope, key, source, actor, job_id)
       values ($1, $2, 'order_slot', $3, $4, $5, $6)`,
      [tenantId, v, t, ...SEED],
    )
    await query(`update restro.venues set archived_at = now() - interval '31 days' where id = $1`, [
      v,
    ])

    const root = await mkdtemp(path.join(tmpdir(), 'restro-service-purge-'))
    try {
      const store = new LocalPublishStore({ rootDir: root })
      const result = await purgeVenue({ purgePool, pool, store }, { tenantId, venueId: v })
      expect(result.status).toBe('purged')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
    for (const table of [
      'bars',
      'sittings',
      'sent_orders',
      'sent_order_notes',
      'payments',
      'waiter_calls',
      'alerts',
      'pauses',
      'log_entries',
      'service_days',
      'night_items',
      'staff_assignments',
      'venue_roles',
      'shared_devices',
      'device_pairing_codes',
      'person_phone_codes',
      'bill_readings',
      'locks',
      'song_awaiting',
      'song_cooldowns',
      'song_supports',
      'song_requests',
      'song_nights',
      'song_prices',
      'song_settings',
    ]) {
      expect(await query(`select 1 from restro.${table} where venue_id = $1`, [v]), table).toEqual(
        [],
      )
    }
    // The organisation's staff member is not the venue's: the staff step lets it go.
    expect(
      await query(`select 1 from restro.staff_members where retain_until = $1`, [UNTIL_KEPT]),
    ).not.toEqual([])
  })

  it("takes a purged venue's paired tablets' own accounts with it, and no other venue's (#863)", async () => {
    // A tablet paired with a one-time code (D153): its own user on the reserved domain, a member
    // of the organisation, a session, a sign-in account row, and a Web Push subscription it made
    // as itself. One at the venue being purged, one at another venue of the same organisation.
    async function pairedTablet(venue: string) {
      const userId = newId('us')
      await query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
        userId,
        'Restro device',
        `device-${userId.slice(3, 27).toLowerCase()}@devices.restro.invalid`,
      ])
      await query(
        `insert into restro.auth_member (id, organization_id, user_id, role)
         values ($1, $2, $3, 'member')`,
        [`mb-${randomUUID()}`, tenantId, userId],
      )
      const sessionId = `se-${randomUUID()}`
      await query(
        `insert into restro.auth_session (id, expires_at, token, user_id)
         values ($1, now() + interval '1 year', $2, $3)`,
        [sessionId, `tk-${randomUUID()}`, userId],
      )
      await query(
        `insert into restro.auth_account (id, account_id, provider_id, user_id)
         values ($1, $2, 'device-pairing', $2)`,
        [`ac-${randomUUID()}`, userId],
      )
      const deviceId = newId('dv')
      await query(
        `insert into restro.shared_devices
           (id, tenant_id, venue_id, name, session_id, account_user_id, credential_hash, source,
            actor, job_id)
         values ($1, $2, $3, 'Bar tablet', $4, $5, $6, $7, $8, $9)`,
        [deviceId, tenantId, venue, sessionId, userId, 'd'.repeat(64), ...SEED],
      )
      return { userId, deviceId }
    }
    const authRows = async (userId: string) =>
      (
        await query<{ users: number; sessions: number; members: number; accounts: number }>(
          `select (select count(*)::int from restro.auth_user where id = $1) as users,
                  (select count(*)::int from restro.auth_session where user_id = $1) as sessions,
                  (select count(*)::int from restro.auth_member where user_id = $1) as members,
                  (select count(*)::int from restro.auth_account where user_id = $1) as accounts`,
          [userId],
        )
      )[0]

    const { venueId: gone } = await venueWithTable('Tablet Bar')
    const { venueId: stays } = await venueWithTable('Other Tablet Bar')
    const tablet = await pairedTablet(gone)
    const push = await pushSubscription(tablet.userId, null)
    const neighbour = await pairedTablet(stays)
    // A device row at the venue naming a staff member's own account, with a push subscription:
    // the routine keeps the account, and so its subscription stays too (#873's note, #935).
    const staffed = await pairedTablet(gone)
    await query(
      `insert into restro.staff_members (id, tenant_id, display_name, user_id, source, actor, job_id)
       values ($1, $2, 'Staffed tablet', $3, $4, $5, $6)`,
      [newId('sm'), tenantId, staffed.userId, ...SEED],
    )
    const staffedPush = await pushSubscription(staffed.userId, null)
    // A browser a staff account marked shared itself: a device row with no account of its own.
    await query(
      `insert into restro.shared_devices (id, tenant_id, venue_id, name, session_id, source, actor, job_id)
       values ($1, $2, $3, 'Till browser', 'session-staff', $4, $5, $6)`,
      [newId('dv'), tenantId, gone, ...SEED],
    )
    await query(`update restro.venues set archived_at = now() - interval '31 days' where id = $1`, [
      gone,
    ])

    const root = await mkdtemp(path.join(tmpdir(), 'restro-device-purge-'))
    try {
      const store = new LocalPublishStore({ rootDir: root })
      const result = await purgeVenue({ purgePool, pool, store }, { tenantId, venueId: gone })
      expect(result.status).toBe('purged')
      if (result.status !== 'purged') return
      expect(result.counts).toMatchObject({
        shared_devices: 3,
        device_accounts: 1,
        push_subscriptions: 1,
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }

    expect(await query('select 1 from restro.shared_devices where venue_id = $1', [gone])).toEqual(
      [],
    )
    expect(await authRows(tablet.userId)).toEqual({
      users: 0,
      sessions: 0,
      members: 0,
      accounts: 0,
    })
    expect(await exists('push_subscriptions', push, 'endpoint_hash')).toBe(false)
    // The staff member's account and its subscription stay.
    expect((await authRows(staffed.userId))?.users).toBe(1)
    expect(await exists('push_subscriptions', staffedPush, 'endpoint_hash')).toBe(true)
    // The other venue's tablet, of the same organisation, is untouched.
    expect(await exists('shared_devices', neighbour.deviceId)).toBe(true)
    expect(await authRows(neighbour.userId)).toEqual({
      users: 1,
      sessions: 1,
      members: 1,
      accounts: 1,
    })
    // The purge log counts the accounts under their own name.
    const [log] = await query<{ counts: Record<string, number> }>(
      `select counts from restro.purge_log where kind = 'venue' and subject_id = $1 order by seq`,
      [gone],
    )
    expect(log?.counts).toMatchObject({ shared_devices: 3, device_accounts: 1 })
  })

  it('erases the tablet accounts a refused pairing left behind once a day old, as the tick does (#935)', async () => {
    // A refused pairing's leftover: the tablet's own user, a member of the organisation with a
    // session, but no device row. One made two days ago, one an hour ago (a pairing in flight).
    async function leftover(age: string) {
      const userId = newId('us')
      await query(
        `insert into restro.auth_user (id, name, email, created_at)
         values ($1, 'Restro device', $2, now() - $3::interval)`,
        [userId, `device-${userId.slice(3, 27).toLowerCase()}@devices.restro.invalid`, age],
      )
      await query(
        `insert into restro.auth_member (id, organization_id, user_id, role)
         values ($1, $2, $3, 'member')`,
        [`mb-${randomUUID()}`, tenantId, userId],
      )
      await query(
        `insert into restro.auth_session (id, expires_at, token, user_id)
         values ($1, now() + interval '1 year', $2, $3)`,
        [`se-${randomUUID()}`, `tk-${randomUUID()}`, userId],
      )
      return userId
    }
    const old = await leftover('2 days')
    const recent = await leftover('1 hour')
    const users = async (userId: string) =>
      (
        await query<{ users: number; sessions: number }>(
          `select (select count(*)::int from restro.auth_user where id = $1) as users,
                  (select count(*)::int from restro.auth_session where user_id = $1) as sessions`,
          [userId],
        )
      )[0]

    expect(await purgeOrphanDeviceAccounts({ purgePool }, { tenantId })).toEqual({ accounts: 1 })
    expect(await users(old)).toEqual({ users: 0, sessions: 0 })
    expect(await users(recent)).toEqual({ users: 1, sessions: 1 })
    // The purge log counts the accounts, never names them.
    const logged = () =>
      query<{ subject_id: string; counts: Record<string, number> }>(
        `select subject_id, counts from restro.purge_log
          where tenant_id = $1 and kind = 'service' and counts ? 'device_accounts'`,
        [tenantId],
      )
    expect(await logged()).toEqual([{ subject_id: tenantId, counts: { device_accounts: 1 } }])
    // Nothing more is due: no second log row.
    expect(await purgeOrphanDeviceAccounts({ purgePool }, { tenantId })).toEqual({ accounts: 0 })
    expect(await logged()).toHaveLength(1)
  })

  /** Somebody's own phone as `phone.save` leaves it, live or ended, signed in and with an alert device. */
  async function ownPhone(staffMemberId: string, ended: boolean) {
    const key = randomUUID()
    const [had] = await query<{ user_id: string | null }>(
      'select user_id from restro.staff_members where id = $1',
      [staffMemberId],
    )
    const userId = had?.user_id ?? newId('us')
    if (!had?.user_id) {
      await query(`insert into restro.auth_user (id, name, email) values ($1, 'Somebody', $2)`, [
        userId,
        `${userId.toLowerCase()}@people.restro.invalid`,
      ])
      await query(
        `insert into restro.auth_member (id, organization_id, user_id, role)
         values ($1, $2, $3, 'member')`,
        [`mb-${key}`, tenantId, userId],
      )
      await query('update restro.staff_members set user_id = $2 where id = $1', [
        staffMemberId,
        userId,
      ])
    }
    await query(
      `insert into restro.auth_passkey
         (id, user_id, credential_id, public_key, rp_id, copyable, copied, revoked_at)
       values ($1, $2, $1, 'a-key', 'localhost', true, true, case when $3 then now() end)`,
      [key, userId, ended],
    )
    await query(
      `insert into restro.auth_session (id, expires_at, token, user_id, made_by, passkey_id)
       values ($1, now() + interval '30 days', $1, $2, 'passkey', $3)`,
      [`se-${key}`, userId, key],
    )
    const phoneId = newId('pn')
    await query(
      `insert into restro.person_phones
         (id, tenant_id, staff_member_id, passkey_id, given_by, revoked_at, source, actor, job_id)
       values ($1, $2, $3, $4, 'operator:us_team', case when $5 then now() end, $6, $7, $8)`,
      [phoneId, tenantId, staffMemberId, key, ended, ...SEED],
    )
    return { phoneId, userId, passkeyId: key, sessionId: `se-${key}` }
  }
  async function phoneCode(staffMemberId: string, venue: string, ended: boolean) {
    const id = newId('pc')
    const selector = `${references % 10}${Math.floor(references / 10) % 10}${ended ? 'X' : 'A'}`
    references += 1
    await query(
      `insert into restro.person_phone_codes
         (id, tenant_id, staff_member_id, venue_id, given_by, selector, code_hash, expires_at,
          ended_at, end_reason, source, actor, job_id)
       values ($1, $2, $3, $4, 'operator:us_team', $5, $6, now() + interval '10 minutes',
               case when $7 then now() end, case when $7 then 'used' end, $8, $9, $10)`,
      [id, tenantId, staffMemberId, venue, selector, 'c'.repeat(64), ended, ...SEED],
    )
    return id
  }
  const accountsLogged = () =>
    query<{ counts: Record<string, number> }>(
      `select counts from restro.purge_log
        where tenant_id = $1 and kind = 'service' and counts ? 'phone_accounts'`,
      [tenantId],
    )

  it('erases a venue with live and ended phones and codes; the phones stay their people’s (#1280)', async () => {
    const { venueId: gone } = await venueWithTable('Phone Bar')
    const { venueId: stays } = await venueWithTable('Other Phone Bar')
    const person = await archivedStaff(gone, UNTIL_KEPT)
    const live = await ownPhone(person, false)
    const ended = await ownPhone(person, true)
    const used = await phoneCode(person, gone, true)
    const waiting = await phoneCode(person, gone, false)
    const other = await phoneCode(person, stays, true)
    await query(`update restro.venues set archived_at = now() - interval '31 days' where id = $1`, [
      gone,
    ])
    const root = await mkdtemp(path.join(tmpdir(), 'restro-phone-purge-'))
    try {
      const store = new LocalPublishStore({ rootDir: root })
      expect(
        await purgeVenue({ purgePool, pool, store }, { tenantId, venueId: gone }),
      ).toMatchObject({ status: 'purged', counts: { person_phone_codes: 2, venues: 1 } })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
    for (const id of [used, waiting]) expect(await exists('person_phone_codes', id)).toBe(false)
    expect(await exists('person_phone_codes', other)).toBe(true)
    for (const phone of [live, ended]) {
      expect(await exists('person_phones', phone.phoneId)).toBe(true)
      expect(await exists('auth_session', phone.sessionId)).toBe(true)
    }
  })

  it('erases a person’s phones, codes, passkeys and the account they signed in to with the person (#1280)', async () => {
    const { venueId: venue } = await venueWithTable('Phone Club')
    const due = await archivedStaff(venue, UNTIL_DUE)
    const kept = await archivedStaff(venue, UNTIL_KEPT)
    const theirs = [await ownPhone(due, false), await ownPhone(due, true)]
    const codes = [await phoneCode(due, venue, true), await phoneCode(due, venue, false)]
    const push = await pushSubscription(theirs[0]?.userId ?? '', null)
    const other = [await ownPhone(kept, false), await ownPhone(kept, true)]
    const otherCode = await phoneCode(kept, venue, false)
    // An account unlinked from its person stays as long as an ended phone of theirs names its key.
    const unlinked = await archivedStaff(venue, UNTIL_KEPT)
    const before = await ownPhone(unlinked, true)
    await query('update restro.staff_members set user_id = null where id = $1', [unlinked])

    const { counts } = await purgeService({ purgePool }, { tenantId, now: NOW })
    expect(counts).toMatchObject({
      person_phones: 2,
      person_phone_codes: 2,
      staff_members: 1,
      phone_accounts: 1,
    })
    expect(await exists('staff_members', due)).toBe(false)
    for (const id of codes) expect(await exists('person_phone_codes', id)).toBe(false)
    for (const phone of theirs) {
      expect(await exists('person_phones', phone.phoneId)).toBe(false)
      expect(await exists('auth_passkey', phone.passkeyId)).toBe(false)
      expect(await exists('auth_session', phone.sessionId)).toBe(false)
      expect(await exists('auth_user', phone.userId)).toBe(false)
      expect(await exists('auth_member', phone.userId, 'user_id')).toBe(false)
    }
    expect(await exists('push_subscriptions', push, 'endpoint_hash')).toBe(false)
    expect(await exists('person_phone_codes', otherCode)).toBe(true)
    for (const phone of [...other, before]) {
      expect(await exists('person_phones', phone.phoneId)).toBe(true)
      expect(await exists('auth_user', phone.userId)).toBe(true)
    }
    expect(await accountsLogged()).toMatchObject([{ counts: { phone_accounts: 1 } }])
    // Nothing more is due, and nothing more is logged.
    expect((await purgeService({ purgePool }, { tenantId, now: NOW })).counts).not.toHaveProperty(
      'phone_accounts',
    )
    expect(await accountsLogged()).toHaveLength(1)
  })

  it('keeps what Restro’s team changed for 18 months (D211)', async () => {
    const checks = { openCardPayment: async () => null }
    const kinds = [
      'restro.venue_created',
      'restro.changed',
      'restro.venue_deleted',
      'restro.venue_restored',
    ]
    // Noon in Sofia on each day, written as the team's own changes write them.
    for (const day of [RECORD_DUE, RECORD_KEPT]) {
      const trace = restroTrace({
        userId: 'us_team',
        sessionId: 'sess-team',
        jobId: day,
        now: new Date(`${day}T09:00:00Z`),
      })
      const { id: v } = await provisionVenue(
        pool,
        seedAuthority(tenantId),
        { name: 'Team Bar', slug: testSlug('team') },
        trace,
      )
      const area = await createArea(pool, seedAuthority(tenantId), v, 'Terrace', trace)
      if (!area.ok) throw new Error(area.reason)
      await archiveVenue(pool, seedAuthority(tenantId), v, checks, trace)
      await restoreVenue(pool, seedAuthority(tenantId), v, trace)
    }
    const left = async () =>
      (
        await query<{ line: string }>(
          `select service_date::text || ' ' || kind as line from restro.log_entries
            where tenant_id = $1 and actor = 'operator:us_team' order by seq`,
          [tenantId],
        )
      ).map((row) => row.line)
    const of = (day: string) => kinds.map((kind) => `${day} ${kind}`)
    expect(await left()).toEqual([...of(RECORD_DUE), ...of(RECORD_KEPT)])
    await purgeService({ purgePool }, { tenantId, now: NOW })
    expect(await left()).toEqual(of(RECORD_KEPT))
  })

  it('erases an entry of the organisation 18 months after it was written (D212)', async () => {
    const entry = async (at: string) => {
      const [row] = await query<{ seq: string }>(
        `insert into restro.log_entries
           (tenant_id, kind, retention, details, at, source, actor, job_id)
         values ($1, 'role.changed', 'record', '{}', $2, $3, $4, $5) returning seq::text`,
        [tenantId, at, ...SEED],
      )
      return row?.seq ?? ''
    }
    const due = await entry('2025-04-26T12:00:00Z')
    const kept = await entry('2025-04-26T12:00:01Z')
    const { counts } = await purgeService({ purgePool }, { tenantId, now: NOW })
    expect(counts.log_entries).toBe(1)
    expect(await exists('log_entries', due, 'seq')).toBe(false)
    expect(await exists('log_entries', kept, 'seq')).toBe(true)
  })

  it('erases who had which role with the person, and with the venue it was held in (D212)', async () => {
    const { venueId: venue } = await venueWithTable('Roles')
    const roleId = newId('rl')
    await query(
      `insert into restro.roles
         (id, tenant_id, name, permissions, catalogue_seen, source, actor, job_id)
       values ($1, $2, 'Door', '{}', 1, $3, $4, $5)`,
      [roleId, tenantId, ...SEED],
    )
    // Until step 8 of the permissions plan a role names the venue whose settings edit it.
    const venuesOwn = newId('rl')
    await query(
      `insert into restro.roles
         (id, tenant_id, venue_id, name, permissions, catalogue_seen, source, actor, job_id)
       values ($1, $2, $3, 'Door', '{}', 1, $4, $5, $6)`,
      [venuesOwn, tenantId, venue, ...SEED],
    )
    const hold = async (staffMemberId: string, venueId: string | null, role = roleId) => {
      const id = newId('ra')
      await query(
        `insert into restro.role_assignments
           (id, tenant_id, staff_member_id, role_id, role_holder, venue_id, source, actor, job_id)
         values ($1, $2, $3, $4, 'any', $5, $6, $7, $8)`,
        [id, tenantId, staffMemberId, role, venueId, ...SEED],
      )
      return id
    }
    const gone = await archivedStaff(venue, UNTIL_DUE)
    const stays = await archivedStaff(venue, UNTIL_KEPT)
    const heldByGone = await hold(gone, null)
    const everywhere = await hold(stays, null)
    const here = await hold(stays, venue)
    await hold(stays, venue, venuesOwn)
    await purgeService({ purgePool }, { tenantId, now: NOW })
    expect(await exists('staff_members', gone)).toBe(false)
    expect(await exists('role_assignments', heldByGone)).toBe(false)
    expect(await exists('role_assignments', here)).toBe(true)

    await query(`update restro.venues set archived_at = '2026-01-01' where id = $1`, [venue])
    const root = await mkdtemp(path.join(tmpdir(), 'restro-purge-roles-'))
    try {
      const store = new LocalPublishStore({ rootDir: root })
      const purged = await purgeVenue({ purgePool, pool, store }, { tenantId, venueId: venue })
      expect(purged.status).toBe('purged')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
    expect(await exists('venues', venue)).toBe(false)
    expect(await exists('role_assignments', here)).toBe(false)
    expect(await exists('role_assignments', everywhere)).toBe(true)
    expect(await exists('roles', roleId)).toBe(true)
    expect(await exists('roles', venuesOwn)).toBe(false)
  })

  it('erases a night of song requests on its date, the guest before their payment (#521)', async () => {
    const { venueId: v } = await venueWithTable('Song Bar')
    // Past the record cutoff: everything of that night goes, and the guest's row must go
    // before his payment or the payment's own 18 months could not be served at all.
    const gone = await songNight(v, RECORD_DUE, UNTIL_DUE)
    // Older than 31 days but not yet 18 months: the night's working rows go, the request and the
    // money stay. A `retain_until` in the future keeps the payment whatever the request's date.
    const kept = await songNight(v, RECORD_KEPT, UNTIL_KEPT)
    // Inside the 31 days: nothing of it goes.
    const fresh = await songNight(v, NIGHT_KEPT, UNTIL_KEPT)

    const result = await purgeService({ purgePool }, { tenantId, now: NOW })
    expect(result.counts).toMatchObject({
      song_awaiting: 2,
      song_cooldowns: 2,
      song_supports: 1,
      song_requests: 1,
      song_nights: 1,
      song_prices: 1,
    })

    expect(await exists('song_requests', gone.request)).toBe(false)
    expect(await exists('song_supports', gone.request, 'song_request_id')).toBe(false)
    expect(await exists('payments', gone.payment)).toBe(false)
    expect(await exists('song_nights', RECORD_DUE, 'service_date')).toBe(false)
    expect(await exists('song_prices', gone.price)).toBe(false)

    expect(await exists('song_requests', kept.request)).toBe(true)
    expect(await exists('song_supports', kept.request, 'song_request_id')).toBe(true)
    expect(await exists('payments', kept.payment)).toBe(true)
    expect(await exists('song_prices', kept.price)).toBe(true)
    // Its awaiting-play row and its cooldown were the night's, and that night is long over.
    expect(await exists('song_awaiting', kept.request, 'song_request_id')).toBe(false)
    expect(await exists('song_cooldowns', kept.request, 'last_request_id')).toBe(false)

    expect(await exists('song_awaiting', fresh.request, 'song_request_id')).toBe(true)
    expect(await exists('song_cooldowns', fresh.request, 'last_request_id')).toBe(true)
    expect(await exists('song_requests', fresh.request)).toBe(true)
    // The venue's song settings are the venue's, not the night's: no run of the service step
    // touches the catalogue either, which belongs to no venue.
    expect(await exists('songs', gone.song)).toBe(true)
  })

  it('clears every table that names a payment before the money goes, and no other (D67)', async () => {
    // Read out of Postgres, not written down twice: every foreign key that points at `payments`.
    const naming = (
      await query<{ table: string }>(
        `select distinct c.conrelid::regclass::text as table
           from pg_constraint c
          where c.contype = 'f' and c.confrelid = 'restro.payments'::regclass`,
      )
    )
      .map((row) => row.table.replace(/^restro\./, ''))
      .sort()
    expect(naming).toEqual([...PAYMENT_NAMING_TABLES].sort())
    // After a run of the retention step, no table that names a payment still holds a due one: a
    // new table with a key into `payments` and no step of its own fails here, rather than aborting
    // every organisation's purge in the night.
    await purgeService({ purgePool }, { tenantId, now: NOW })
    for (const table of naming) {
      const [left] = await query<{ n: number }>(
        `select count(*)::int as n from restro.${table}
          where payment_id in (select id from restro.payments p
                                where p.retain_until is not null and p.retain_until <= $1
                                  and p.settled_at is not null
                                  and (p.dispute is null or p.dispute <> 'open'))`,
        [NOW],
      )
      expect(left, table).toMatchObject({ n: 0 })
    }
  })

  it("lets a guest's row go with their payment, before their request is 18 months old (#521)", async () => {
    const { venueId: v } = await venueWithTable('Boundary Bar')
    // The night is not yet past the record cutoff, so the request itself stays; the payment
    // settled a moment over 18 months ago, so the money is due. Erasing it with the guest's
    // row still naming it would abort the whole run.
    const edge = await songNight(v, RECORD_KEPT, UNTIL_DUE)
    const result = await purgeService({ purgePool }, { tenantId, now: NOW })
    expect(result.counts).toMatchObject({ song_supports: 1 })
    expect(await exists('payments', edge.payment)).toBe(false)
    expect(await exists('song_supports', edge.request, 'song_request_id')).toBe(false)
    // The request is the night's row and keeps its own date: it goes at its own 18 months.
    expect(await exists('song_requests', edge.request)).toBe(true)
  })

  it('erases a song row nothing refers to once it has gone 30 days unrefreshed (#522, D174)', async () => {
    const { venueId: v } = await venueWithTable('Catalogue Club')
    const stale = `${SONG_CACHE_DAYS + 1} days`
    // Three rows: one nothing refers to and long unrefreshed, one as old that a request names,
    // and one asked about yesterday.
    const free = await catalogueSong(stale)
    const fresh = await catalogueSong('1 day')
    const held = await catalogueSong(stale)
    await requestFor(v, held)

    const result = await purgeCatalogue({ purgePool, pool }, { now: NOW })
    expect(result.songs).toBeGreaterThanOrEqual(1)
    expect(result.kept).toBe(0)
    expect(await exists('songs', free)).toBe(false)
    expect(await exists('songs', fresh)).toBe(true)
    // A row a venue's own request names stays, although the transaction that erases cannot see
    // that request: the referrers are read organisation by organisation first.
    expect(await exists('songs', held)).toBe(true)
  })

  it("erases the search's spent days past their quarter and keeps the recent ones (#522)", async () => {
    const old = await spentDay(RATION_DAYS + 1, 90)
    const recent = await spentDay(RATION_DAYS - 1, 5)
    const result = await purgeCatalogue({ purgePool, pool }, { now: NOW })
    expect(result.days).toBeGreaterThanOrEqual(1)
    expect(await exists('music_searches', old, 'quota_date')).toBe(false)
    expect(await exists('music_searches', recent, 'quota_date')).toBe(true)
  })

  it('keeps an archived staff member while a reservation, a note or a device names him (#706, D67)', async () => {
    const { venueId: v } = await venueWithTable('Leavers Bar')
    // Four members archived long enough and past their 18 months. Three are named by one kept row
    // each, of the three kinds `staff_members` is pointed at by and no step clears; the fourth is
    // named by nothing. Before #706 the step aborted on the first of those keys and erased none of
    // the four, which from outside looked exactly like nothing being due.
    const byReservation = await archivedStaff(v, UNTIL_DUE)
    const byNote = await archivedStaff(v, UNTIL_DUE)
    const byDevice = await archivedStaff(v, UNTIL_DUE)
    const free = await archivedStaff(v, UNTIL_DUE)

    const reservation = newId('rv')
    await query(
      `insert into restro.reservations
         (id, tenant_id, venue_id, service_date, starts_at, kind, status, party_size, party_label,
          made_by, source, actor, job_id)
       values ($1, $2, $3, $4, now(), 'booking', 'reserved', 2, 'Ivan', $5, $6, $7, $8)`,
      [reservation, tenantId, v, OLD_DAY, byReservation, ...SEED],
    )
    const guest = newId('gu')
    await query(
      `insert into restro.guests
         (id, tenant_id, venue_id, phone_key, name, source, actor, job_id)
       values ($1, $2, $3, '359888000900', 'Regular', $4, $5, $6)`,
      [guest, tenantId, v, ...SEED],
    )
    await query(
      `insert into restro.guest_private_notes
         (tenant_id, venue_id, guest_id, staff_member_id, note, source, actor, job_id)
       values ($1, $2, $3, $4, 'Always asks for the corner booth', $5, $6, $7)`,
      [tenantId, v, guest, byNote, ...SEED],
    )
    const device = newId('dv')
    await query(
      `insert into restro.shared_devices
         (id, tenant_id, venue_id, name, session_id, person_staff_member_id, person_at,
          source, actor, job_id)
       values ($1, $2, $3, 'Bar tablet', $4, $5, now(), $6, $7, $8)`,
      [device, tenantId, v, `session-${device}`, byDevice, ...SEED],
    )

    // The step runs and erases the one member nothing names; the three are held back, not lost.
    const { counts } = await purgeService({ purgePool }, { tenantId, now: NOW })
    expect(counts).toMatchObject({ staff_members: 1 })
    expect(await exists('staff_members', free)).toBe(false)
    for (const held of [byReservation, byNote, byDevice]) {
      expect(await exists('staff_members', held), held).toBe(true)
    }
    // Their assignments stay with them: a member held back is held back whole.
    expect(await exists('staff_assignments', byReservation, 'staff_member_id')).toBe(true)

    // And each goes the moment the row that named him does (here by hand; in a venue's life by
    // that venue's own purge, which erases all three kinds).
    await query('delete from restro.reservations where id = $1', [reservation])
    await query('delete from restro.guest_private_notes where staff_member_id = $1', [byNote])
    await query('delete from restro.shared_devices where id = $1', [device])
    const after = await purgeService({ purgePool }, { tenantId, now: NOW })
    expect(after.counts).toMatchObject({ staff_members: 3 })
    for (const held of [byReservation, byNote, byDevice]) {
      expect(await exists('staff_members', held), held).toBe(false)
    }
  })

  it('keeps a deleted table a payment line or a spot names, and an area a booking asked for (#706, D67)', async () => {
    const { venueId: v, tableId: anchor } = await venueWithTable('Floor Bar')
    const makeTable = async (areaId: string, number: string) => {
      const made = await createTable(pool, seedAuthority(tenantId), { areaId, name: null, number })
      if (!made.ok) throw new Error(made.reason)
      return made.table.id
    }
    const makeArea = async (name: string) => {
      const made = await createArea(pool, seedAuthority(tenantId), v, name)
      if (!made.ok) throw new Error(made.reason)
      return made.area.id
    }
    const hall = (
      await query<{ area_id: string }>('select area_id from restro.tables where id = $1', [anchor])
    )[0]?.area_id as string
    const lineTable = await makeTable(hall, '2')
    const freeTable = await makeTable(hall, '3')
    const spotArea = await makeArea('Terrace')
    const spotTable = await makeTable(spotArea, '4')
    const freeArea = await makeArea('Garden')
    const askedArea = await makeArea('Balcony')

    // A payment on the anchor table with one line on another table: a split bill (D160 §2), the
    // case `purgeTables`' guard on `payments` does not cover.
    const s = await sitting(v, anchor, OLD_DAY, UNTIL_KEPT)
    const so = await sentOrder(v, anchor, s, OLD_DAY, UNTIL_KEPT)
    const pay = await payment(v, anchor, s, so)
    await query(
      `insert into restro.payment_lines
         (tenant_id, venue_id, payment_id, table_id, position, quantity, pos_amount_minor,
          display_name, source, actor, job_id)
       values ($1, $2, $3, $4, 1, 1, 500, 'Rakia', $5, $6, $7)`,
      [tenantId, v, pay, lineTable, ...SEED],
    )
    // A spot of the floor plan on a third table, and a booking that asked for an Area.
    const plan = newId('fp')
    await query(
      `insert into restro.floor_plans
         (id, tenant_id, venue_id, name, is_current, source, actor, job_id)
       values ($1, $2, $3, 'Main floor', true, $4, $5, $6)`,
      [plan, tenantId, v, ...SEED],
    )
    await query(
      `insert into restro.spots
         (id, tenant_id, venue_id, plan_id, name, kind, x, y, width, height, table_id,
          source, actor, job_id)
       values ($1, $2, $3, $4, 'Booth 1', 'booth', 10, 20, 60, 40, $5, $6, $7, $8)`,
      [newId('sp'), tenantId, v, plan, spotTable, ...SEED],
    )
    const asked = newId('rv')
    await query(
      `insert into restro.reservations
         (id, tenant_id, venue_id, service_date, starts_at, kind, status, party_size, party_label,
          requested_area_id, source, actor, job_id)
       values ($1, $2, $3, $4, now(), 'booking', 'reserved', 2, 'Mila', $5, $6, $7, $8)`,
      [asked, tenantId, v, OLD_DAY, askedArea, ...SEED],
    )

    // All three tables and all three areas deleted 31 days before the purge's clock.
    await query(
      `update restro.tables set archived_at = $2::timestamptz - interval '31 days'
        where id = any($1::text[])`,
      [[lineTable, freeTable, spotTable], NOW],
    )
    await query(
      `update restro.areas set archived_at = $2::timestamptz - interval '31 days'
        where id = any($1::text[])`,
      [[spotArea, freeArea, askedArea], NOW],
    )

    const root = await mkdtemp(path.join(tmpdir(), 'restro-table-keys-'))
    try {
      const store = new LocalPublishStore({ rootDir: root })
      // One table and one area go; the rest are held back, and the step runs to its end.
      expect(
        await purgeTables({ purgePool, pool, store }, { tenantId, venueId: v, now: NOW }),
      ).toEqual({
        tables: 1,
        areas: 1,
      })
      expect(await exists('tables', freeTable)).toBe(false)
      expect(await exists('areas', freeArea)).toBe(false)
      expect(await exists('tables', lineTable)).toBe(true)
      expect(await exists('tables', spotTable)).toBe(true)
      // The Terrace waits for the table a spot holds: a table names its area NOT NULL, so erasing
      // the area under a held-back table would abort the step.
      expect(await exists('areas', spotArea)).toBe(true)
      expect(await exists('areas', askedArea)).toBe(true)

      // Once nothing names them, the table and its area go in the same run.
      await query('delete from restro.payment_lines where payment_id = $1', [pay])
      await query('delete from restro.spots where table_id = $1', [spotTable])
      await query('delete from restro.reservations where id = $1', [asked])
      expect(
        await purgeTables({ purgePool, pool, store }, { tenantId, venueId: v, now: NOW }),
      ).toEqual({
        tables: 2,
        areas: 2,
      })
      expect(await exists('tables', lineTable)).toBe(false)
      expect(await exists('tables', spotTable)).toBe(false)
      expect(await exists('areas', spotArea)).toBe(false)
      expect(await exists('areas', askedArea)).toBe(false)
      // The anchor table is not deleted at all: the step never touches a live one.
      expect(await exists('tables', anchor)).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('names every foreign key into a table it may erase, and no other (D67, #522)', async () => {
    // Both sides out of Postgres: the tables the purge role may delete from, with the ones it
    // erases through a routine (`auth_user`, #863), and the keys that point into them. A key with
    // no answer aborts the step it falls in and erases nothing.
    const keys = (
      await query<{ key: string }>(
        `select c.conrelid::regclass::text || '.' || c.conname as key
           from pg_constraint c
          where c.contype = 'f' and c.connamespace = 'restro'::regnamespace
            and (c.confrelid::regclass::text in (
                   select 'restro.' || quote_ident(table_name)
                     from information_schema.role_table_grants
                    where grantee = 'restro_purge' and privilege_type = 'DELETE'
                      and table_schema = 'restro')
                 or c.confrelid in (select ('restro.' || quote_ident(t))::regclass
                                      from unnest($1::text[]) as t))`,
        [ROUTINE_ERASED_TABLES],
      )
    ).map((row) => row.key.replace(/^restro\./, '').replace(/"/g, ''))
    expect(keys.length).toBeGreaterThan(100)
    expect(purgeKeysNotAccountedFor(keys)).toEqual({ missing: [], gone: [] })
    // The baseline of keys no step answers for may shrink, never grow (D67), and #706 emptied it:
    // every key now has a step that answers for it, so a new "no step names it" answer fails here
    // rather than landing as a line in the record alone.
    expect(keysWithoutAStep()).toEqual([...KEYS_WITHOUT_A_STEP].sort())
    expect(KEYS_WITHOUT_A_STEP).toEqual([])
  })
})
