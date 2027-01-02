// D103's no-foreign-key rule, made real (ticket #342; task T85, part four). As D103 stands
// corrected on 11-09 (Martin), the rule covers GUEST EVENTS only: no table of the events area holds
// a foreign key into the core, so guest events can move to an edge ingest without touching the
// menu engine. Money is deliberately outside it: `payments` and its siblings keep their foreign
// keys into venues, tables, sittings, bars and sent orders, and this file asserts nothing about
// them beyond naming them as the proof that the catalogue query sees real keys.
//
// It reads the live catalogue after `pnpm db:migrate` (not a hand-kept list of keys), so a table
// created tomorrow is covered the day it exists. Which table belongs to which area is defined in
// src/table-areas.ts (one list, no separate schemas: D219); PINNED_AREAS below writes it out table
// by table, so a table added without a stated area fails here (#364).
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { APP_SCHEMA, TABLE_ACCESS } from '../src/table-access'
import { NON_CORE_TABLE_AREAS, TABLE_AREAS, type TableArea, tablesInArea } from '../src/table-areas'
import { hasDatabase, openOwnerPool } from './database'

interface ForeignKey {
  /** `schema.table` that holds the key. */
  readonly from: string
  /** `schema.table` it points at. */
  readonly to: string
  readonly constraint: string
}

const FOREIGN_KEYS_SQL = `
  select cn.nspname || '.' || c.relname as "from",
         pn.nspname || '.' || p.relname as "to",
         k.conname as "constraint"
  from pg_constraint k
  join pg_class c on c.oid = k.conrelid
  join pg_namespace cn on cn.oid = c.relnamespace
  join pg_class p on p.oid = k.confrelid
  join pg_namespace pn on pn.oid = p.relnamespace
  where k.contype = 'f'
  order by 1, 2, 3`

const areaOfName = (qualified: string): TableArea | undefined => {
  const [schema, name] = qualified.split('.')
  return schema === APP_SCHEMA ? (TABLE_AREAS as Record<string, TableArea>)[name ?? ''] : undefined
}

/** Foreign keys held by a table of `from` that point at a table of `to`, as readable lines. */
function crossing(keys: readonly ForeignKey[], from: TableArea, to: TableArea): string[] {
  return keys
    .filter((key) => areaOfName(key.from) === from && areaOfName(key.to) === to)
    .map((key) => `${key.from} -> ${key.to} (${key.constraint})`)
}

/**
 * Every table of `TABLE_ACCESS` and the area it belongs to, written out (#364). src/table-areas.ts
 * makes core the default, so without this a new table would turn core silently and D103's rule
 * would never look at it. Here a table added to `TABLE_ACCESS` and not to this list fails, and so
 * does a table listed here that is not there. The list is in the test because it names the
 * connector's tables: the vendor-words guardrail (D67) keeps them out of `src` and skips tests.
 */
const PINNED_AREAS: Readonly<Record<string, TableArea>> = {
  // core: venues, menus and documents, publishing, tables and service, the connector, the purge
  tenants: 'core',
  venues: 'core',
  templates: 'core',
  integrations: 'core',
  barsy_venues: 'core',
  menus: 'core',
  nodes: 'core',
  placement_removals: 'core',
  placements: 'core',
  field_values: 'core',
  source_records: 'core',
  source_links: 'core',
  events: 'core',
  job_runs: 'core',
  places: 'core',
  assets: 'core',
  areas: 'core',
  tables: 'core',
  menu_routes: 'core',
  venue_slug_history: 'core',
  organization_slug_history: 'core',
  snapshots: 'core',
  publish_pointers: 'core',
  item_first_published: 'core',
  tags: 'core',
  attributes: 'core',
  option_headings: 'core',
  design_styles: 'core',
  tombstones: 'core',
  purge_log: 'core',
  bars: 'core',
  sittings: 'core',
  table_orders: 'core',
  sent_orders: 'core',
  sent_order_notes: 'core',
  locks: 'core',
  bill_readings: 'core',
  log_entries: 'core',
  waiter_calls: 'core',
  alerts: 'core',
  pauses: 'core',
  service_days: 'core',
  night_items: 'core',
  staff_members: 'core',
  venue_roles: 'core',
  staff_assignments: 'core',
  roles: 'core',
  role_assignments: 'core',
  shared_devices: 'core',
  device_pairing_codes: 'core',
  person_phones: 'core',
  person_phone_codes: 'core',
  push_subscriptions: 'core',
  // events: guest events, no foreign key into the core (D103)
  guest_events: 'events',
  // money (D125, D126)
  payments: 'money',
  payment_lines: 'money',
  payment_steps: 'money',
  payment_holds: 'money',
  payment_refunds: 'money',
  payment_accounts: 'money',
  provider_notices: 'money',
  // bookings: reservations (#323)
  floor_plans: 'bookings',
  spots: 'bookings',
  venue_spot_kinds: 'bookings',
  reservations: 'bookings',
  reservation_spots: 'bookings',
  reservation_settings: 'bookings',
  reservation_nights: 'bookings',
  guests: 'bookings',
  guest_private_notes: 'bookings',
  // auth: Better Auth and Restro's own admin team
  operators: 'auth',
  auth_user: 'auth',
  auth_session: 'auth',
  auth_account: 'auth',
  auth_passkey: 'auth',
  auth_verification: 'auth',
  auth_organization: 'auth',
  auth_member: 'auth',
  auth_invitation: 'auth',
  // song requests (#521): service rows of the night, so core, as every other service table is
  // (sittings, sent orders, the Log, the locks). The money a guest holds is a `payments` row,
  // which is money above. Whether song requests become an area of their own, as reservations did,
  // is a call for D103 itself and not for this ticket.
  songs: 'core',
  song_prices: 'core',
  song_settings: 'core',
  song_nights: 'core',
  song_requests: 'core',
  song_supports: 'core',
  song_awaiting: 'core',
  song_cooldowns: 'core',
  // The music search's daily count (#522): nobody's venue and nobody's money — one row per
  // provider per the service's quota day. Core, like the catalogue it rations calls for.
  music_searches: 'core',
  // One venue's share of that same day (#963): a venue's row, with a foreign key into `venues`,
  // so core like the rest of the search's counting and like every other venue row.
  music_venue_searches: 'core',
  // jobs: the worker's own bookkeeping
  worker_heartbeats: 'jobs',
}

const WHAT_TO_DO =
  'decide its area; name it in src/table-areas.ts unless it is core; add it to PINNED_AREAS here'

/** Where the pinned list and the code disagree, one readable line each; empty when they agree. */
function areaDrift(
  pinned: Readonly<Record<string, TableArea>>,
  actual: Readonly<Record<string, TableArea>>,
): string[] {
  const lines: string[] = []
  for (const name of Object.keys(actual).sort()) {
    const want = pinned[name]
    if (want === undefined) lines.push(`${name}: in TABLE_ACCESS but not pinned (${WHAT_TO_DO})`)
    else if (want !== actual[name])
      lines.push(`${name}: pinned as ${want}, but src/table-areas.ts says ${actual[name]}`)
  }
  for (const name of Object.keys(pinned).sort()) {
    if (!(name in actual)) lines.push(`${name}: pinned but not in TABLE_ACCESS (remove it here)`)
  }
  return lines
}

describe('the pinned area of every table (#364)', () => {
  it('states an area for every table, and src/table-areas.ts agrees with it', () => {
    expect(areaDrift(PINNED_AREAS, TABLE_AREAS)).toEqual([])
  })

  it('fails, saying what to do, for a table added to TABLE_ACCESS and not pinned', () => {
    const actual = { ...TABLE_AREAS, zz_new_table: 'core' as const }
    expect(areaDrift(PINNED_AREAS, actual)).toEqual([
      `zz_new_table: in TABLE_ACCESS but not pinned (${WHAT_TO_DO})`,
    ])
  })

  it('fails for a table pinned but not in TABLE_ACCESS', () => {
    const pinned = { ...PINNED_AREAS, zz_gone: 'events' as const }
    expect(areaDrift(pinned, TABLE_AREAS)).toEqual([
      'zz_gone: pinned but not in TABLE_ACCESS (remove it here)',
    ])
  })

  it('fails for a table whose pinned area differs from the code (a silent default to core)', () => {
    const pinned = { ...PINNED_AREAS, reservations: 'core' as const }
    expect(areaDrift(pinned, TABLE_AREAS)).toEqual([
      'reservations: pinned as core, but src/table-areas.ts says bookings',
    ])
  })

  it('puts the reservation tables in the bookings area', () => {
    expect(tablesInArea('bookings')).toEqual([
      'floor_plans',
      'guest_private_notes',
      'guests',
      'reservation_nights',
      'reservation_settings',
      'reservation_spots',
      'reservations',
      'spots',
      'venue_spot_kinds',
    ])
  })
})

describe('the table areas list', () => {
  const areas: Record<string, TableArea> = TABLE_AREAS

  it('gives every table of the access list an area, and names no table that is not there', () => {
    expect(Object.keys(areas).sort()).toEqual(Object.keys(TABLE_ACCESS).sort())
    for (const name of Object.keys(NON_CORE_TABLE_AREAS))
      expect(TABLE_ACCESS, name).toHaveProperty(name)
  })

  // A second, narrower check beside PINNED_AREAS: a table named for guest events is in events.
  it('keeps every table named for guest events in the events area (core is only the default)', () => {
    const named = Object.keys(TABLE_ACCESS).filter((name) => /^guest_event/.test(name))
    expect(named.length).toBeGreaterThan(0)
    for (const name of named) expect(areas[name], name).toBe('events')
  })

  it('puts guest events in the events area and the provenance log, which shares a name, in core', () => {
    expect(tablesInArea('events')).toEqual(['guest_events'])
    expect(areas.events).toBe('core')
  })

  it('puts the paying tables in money (D127), where the rule does not reach them', () => {
    expect(tablesInArea('money')).toEqual([
      'payment_accounts',
      'payment_holds',
      'payment_lines',
      'payment_refunds',
      'payment_steps',
      'payments',
      'provider_notices',
    ])
  })
})

describe('the crossing finder', () => {
  const keys: ForeignKey[] = [
    { from: 'restro.guest_events', to: 'restro.venues', constraint: 'fk_a' },
    { from: 'restro.guest_events', to: 'restro.guest_events', constraint: 'fk_self' },
    { from: 'restro.payments', to: 'restro.venues', constraint: 'fk_b' },
    { from: 'restro.venues', to: 'restro.tenants', constraint: 'fk_c' },
  ]

  it('reports an events table pointing into the core and nothing else', () => {
    expect(crossing(keys, 'events', 'core')).toEqual([
      'restro.guest_events -> restro.venues (fk_a)',
    ])
  })

  it('leaves money alone (the rule is scoped to guest events, Martin 11-09)', () => {
    expect(crossing(keys, 'money', 'core')).toEqual(['restro.payments -> restro.venues (fk_b)'])
  })
})

describe.skipIf(!hasDatabase)('foreign keys of the events area, in the live catalogue', () => {
  let owner: pg.Pool
  let keys: ForeignKey[]
  let tableNames: string[]

  beforeAll(async () => {
    owner = await openOwnerPool()
    keys = (await owner.query<ForeignKey>(FOREIGN_KEYS_SQL)).rows
    tableNames = (
      await owner.query<{ name: string }>(
        `select c.relname as name from pg_class c
         where c.relnamespace = $1::regnamespace and c.relkind in ('r', 'p', 'f') order by 1`,
        [APP_SCHEMA],
      )
    ).rows.map((row) => row.name)
  })

  afterAll(async () => {
    await owner?.end()
  })

  it('has an area for every table in the database, so a new table cannot dodge the rule', () => {
    const unplaced = tableNames.filter((name) => !(name in TABLE_AREAS))
    expect(unplaced, 'add them to src/table-areas.ts').toEqual([])
    const missing = Object.keys(TABLE_AREAS).filter((name) => !tableNames.includes(name))
    expect(missing, 'listed but not in the database').toEqual([])
  })

  it('reads real keys (the query sees the catalogue; money keeps its keys into the core)', () => {
    expect(keys.length).toBeGreaterThan(50)
    expect(crossing(keys, 'money', 'core').length).toBeGreaterThanOrEqual(6)
    expect(keys.some((key) => key.from === 'restro.payments' && key.to === 'restro.venues')).toBe(
      true,
    )
  })

  it('holds no foreign key from a table of the events area into a core table (D103)', () => {
    expect(crossing(keys, 'events', 'core')).toEqual([])
  })

  it('holds no foreign key from the events area to any other area either', () => {
    // The rule names the core; a key into auth or jobs would tie guest events down just as much.
    const away = keys
      .filter((key) => areaOfName(key.from) === 'events' && areaOfName(key.to) !== 'events')
      .map((key) => `${key.from} -> ${key.to} (${key.constraint})`)
    expect(away).toEqual([])
  })

  it('holds no foreign key from the core into the events area (the other direction)', () => {
    expect(crossing(keys, 'core', 'events')).toEqual([])
  })

  it('would see an events table that did point into the core (the query catches a breach)', async () => {
    const client = await owner.connect()
    try {
      await client.query('begin')
      await client.query(
        `create table ${APP_SCHEMA}.zz_probe_events (venue_id text references ${APP_SCHEMA}.venues (id))`,
      )
      const probe = (await client.query<ForeignKey>(FOREIGN_KEYS_SQL)).rows
      const found = probe.filter((key) => key.from === `${APP_SCHEMA}.zz_probe_events`)
      expect(found.map((key) => key.to)).toEqual([`${APP_SCHEMA}.venues`])
      // Placed in the events area, the finder reports it.
      const placed = (name: string) =>
        name === 'zz_probe_events' ? 'events' : TABLE_AREAS[name as keyof typeof TABLE_AREAS]
      expect(
        probe.filter(
          (key) =>
            placed(key.from.split('.')[1] ?? '') === 'events' &&
            placed(key.to.split('.')[1] ?? '') === 'core',
        ).length,
      ).toBe(1)
    } finally {
      await client.query('rollback')
      client.release()
    }
  })
})
