import { getTableConfig, PgTable } from 'drizzle-orm/pg-core'
import { describe, expect, it } from 'vitest'

import { isTenantId } from './internal/pool'
import * as schema from './schema'
import { APP_DELETE_TABLES, APP_SCHEMA, TABLE_ACCESS, type TableAccess } from './table-access'

const tables = (Object.values(schema) as unknown[])
  .filter((value): value is PgTable => value instanceof PgTable)
  .map((table) => getTableConfig(table))

describe('table access list', () => {
  const access: Record<string, TableAccess> = TABLE_ACCESS

  it('lists every table of the Drizzle schema and nothing else', () => {
    expect(tables.map((table) => table.name).sort()).toEqual(Object.keys(access).sort())
  })

  it('puts every table in schema restro', () => {
    for (const table of tables) expect(table.schema, table.name).toBe(APP_SCHEMA)
  })

  it('matches each table’s tenancy to its columns', () => {
    for (const table of tables) {
      const hasTenantId = table.columns.some((column) => column.name === 'tenant_id')
      const tenancy = access[table.name]?.tenancy
      if (tenancy === 'tenant' || tenancy === 'tenant-or-system') {
        expect(hasTenantId, `${table.name} needs tenant_id`).toBe(true)
      } else {
        expect(hasTenantId, `${table.name} must not have tenant_id`).toBe(false)
      }
    }
  })

  it('never grants the app role UPDATE or DELETE on templates (immutable rows)', () => {
    expect(TABLE_ACCESS.templates.app).toEqual(['SELECT', 'INSERT'])
  })

  it('lets the purge role read and delete provider notices, nothing more (#166)', () => {
    expect([...(access.provider_notices?.purge ?? [])].sort()).toEqual(['DELETE', 'SELECT'])
  })

  // D83, made precise by Martin 10-12: the app role deletes only the three row kinds apply()
  // removes as the action itself, plus Better Auth's session and verification rows. Widening
  // this list is a guardrail change (D67): stop and ask.
  it('lets the app role DELETE only from the five tables D83 names', () => {
    const deletable = Object.entries(access)
      .filter(([, table]) => table.app.includes('DELETE'))
      .map(([name]) => name)
      .sort()
    expect(deletable).toEqual([...APP_DELETE_TABLES].sort())
  })

  /**
   * The only system tables the purge role may delete from, each named by a decision and, for the
   * last of them, by Martin's own yes:
   *
   * - `provider_notices` — D83 and #166: the payment provider's notices, 18 months on.
   * - `songs` — D174: a song row the provider no longer returns, or that nothing refers to any
   *   more, dropped in the daily tick beside `purgeProviderNotices`.
   * - `music_searches` — D182 and Martin, 11-30, asked "May the cleanup job also delete old rows
   *   of the music-search count table?" and answering "Yes, allow it": the days gone by of the
   *   search's own ration.
   */
  const PURGED_SYSTEM_TABLES = new Set(['provider_notices', 'songs', 'music_searches'])

  it('names exactly three system tables the purge role may erase, and no more (D67)', () => {
    expect([...PURGED_SYSTEM_TABLES].sort()).toEqual([
      'music_searches',
      'provider_notices',
      'songs',
    ])
    const erasedSystem = Object.entries(access)
      .filter(([, table]) => table.tenancy === 'system' && (table.purge ?? []).includes('DELETE'))
      .map(([name]) => name)
      .sort()
    expect(erasedSystem).toEqual(['music_searches', 'provider_notices', 'songs'])
  })

  it('gives the purge role DELETE only on tenant data, INSERT only on its own records, never UPDATE', () => {
    for (const [name, table] of Object.entries(access)) {
      const purge: readonly string[] = table.purge ?? []
      expect(purge.includes('UPDATE'), `${name}: the purge role never updates`).toBe(false)
      if (purge.includes('DELETE')) {
        // The three platform-level tables it erases, each named by a decision and no others: the
        // provider's notices, 18 months on (#166); the song catalogue, whose rows the music
        // provider's own policy caps at thirty days (D174 points 4 and 5: "Dropping is the purge
        // job's, through `restro_purge`, in the daily purge tick beside `purgeProviderNotices`");
        // and the music search's own ration, whose days gone by go the same way (D182, and
        // Martin's "Yes, allow it" of 11-30). A fourth name here is a guardrail change (D67):
        // stop and ask.
        const expected = PURGED_SYSTEM_TABLES.has(name) ? 'system' : 'tenant'
        expect(
          table.tenancy,
          `${name}: the purge role deletes tenant data only, except ${[...PURGED_SYSTEM_TABLES].join(' and ')}`,
        ).toBe(expected)
      }
      if (purge.includes('INSERT')) {
        expect(
          ['tombstones', 'purge_log'],
          `${name}: the purge role writes only its records`,
        ).toContain(name)
      }
      if (name.startsWith('auth_') || name === 'templates' || name === 'worker_heartbeats') {
        expect(purge, `${name}: the purge role never touches it`).toEqual([])
      }
    }
    // What a purge erases must be erasable: every venue-owned table.
    for (const name of [
      'venues',
      'menus',
      'nodes',
      'placement_removals',
      'placements',
      'field_values',
      'source_records',
      'source_links',
      'events',
      'job_runs',
      'snapshots',
      'publish_pointers',
      'item_first_published',
      'tags',
      'attributes',
      'option_headings',
      'areas',
      'tables',
      'menu_routes',
      'venue_slug_history',
    ]) {
      expect(access[name]?.purge, name).toContain('DELETE')
    }
  })
})

describe('isTenantId', () => {
  it.each(['tn_1', 'tn_4f9KzQ2mX7pL0aBcDeFgHi'])('accepts %s', (value) => {
    expect(isTenantId(value)).toBe(true)
  })

  it.each(['', 'tn_', 'vn_abc', 'TN_abc', 'tn_abc ', 'tn_a-b', "tn_a';--", null, 42])(
    'rejects %j',
    (value) => {
      expect(isTenantId(value)).toBe(false)
    },
  )
})
