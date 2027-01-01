// The menu languages card's server side against a real Postgres, as the restro_app role (D218): what
// `changeLanguagesAction` writes, who may call it and what it answers, and what `readLanguagesCard`
// gives the card. The session is the only fake: it says who is asking and in which organisation.
// Each role is a real member, since what somebody may do is read from the database.

import { type ChangeSet, newId } from '@restro/core'
import { apply, recordLanguageReport } from '@restro/core/apply'
import { prepareMenu, prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { roleRows } from '@restro/core/role-rows-testing'
import { seedAuthority } from '@restro/core/seed-authority'
import type pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getPool } from '@/server/db'
import { venueScreenPaths } from '@/server/revalidate-venue'
import {
  hasDatabase,
  openOwnerPool,
  testSlug,
  useTestServerEnvironment,
} from '@/server/test-database'
import { getVenue } from '@/server/venues'

import { readLanguagesCard } from './languages'
import { changeLanguagesAction } from './languages-actions'

const asked = vi.hoisted(() => ({ tenantId: '', role: 'owner', people: new Map<string, string>() }))
const revalidated = vi.hoisted(() => [] as string[])

vi.mock('@/server/session', () => ({
  requireTenant: async () => ({
    user: { id: asked.people.get(asked.role), name: 'Tester', email: 'tester@example.test' },
    organizations: [],
    sessionId: 'session-languages',
    organization: { id: asked.tenantId, name: 'Club', slug: 'club', role: asked.role },
  }),
}))
vi.mock('next/cache', () => ({ revalidatePath: (path: string) => revalidated.push(path) }))

describe.skipIf(!hasDatabase)('the menu languages action (as the restro_app role)', () => {
  const tenant = newId('tn')
  const otherTenant = newId('tn')
  let owner: pg.Pool
  let venueId: string
  let foreignVenueId: string

  /** The venue's languages as stored, read with the owner connection. */
  const stored = async (id: string) =>
    (
      await owner.query<{ main: string; shown: Record<string, boolean> | null }>(
        `select default_locale as main, settings -> 'menu_languages' -> 'shown' as shown
           from restro.venues where id = $1`,
        [id],
      )
    ).rows[0]
  const change = (step: Record<string, unknown>, id = venueId) =>
    changeLanguagesAction({ venueId: id, change: step })

  /** A menu of one item, both sections and item named in Bulgarian, the item not in English. */
  const itemWithoutEnglishName = async () => {
    const menu = await prepareMenu(getPool(), tenant, venueId)
    const [section, item] = [newId('nd'), newId('nd')]
    const manual = (id: string, fieldKey: string, value: unknown) => ({
      op: 'setField',
      node: { id },
      fieldKey,
      layer: 'manual',
      scope: 'master',
      value,
    })
    await apply(
      getPool(),
      tenant,
      {
        id: newId('cs'),
        source: 'manual',
        jobId: newId('jb'),
        actor: 'user:us_test',
        observedAt: new Date().toISOString(),
        ops: [
          {
            op: 'createNode',
            id: section,
            nodeType: 'section',
            parent: { id: menu.id },
            status: 'active',
            sortKey: 'end',
          },
          manual(section, 'title', { bg_BG: 'Коктейли', en_US: 'Cocktails' }),
          { op: 'createNode', id: item, nodeType: 'item', parent: null, status: 'active' },
          manual(item, 'name', { bg_BG: 'Лимонада' }),
          manual(item, 'price', { amount_minor: 500, currency: 'EUR' }),
          { op: 'setPlacement', item: { id: item }, section: { id: section }, sortKey: 'end' },
        ],
      } as unknown as ChangeSet,
      seedAuthority(tenant),
    )
  }

  beforeAll(async () => {
    useTestServerEnvironment()
    owner = openOwnerPool()
    const pool = getPool()
    await prepareTenant(pool, { tenantId: tenant, name: 'Club' })
    await prepareTenant(pool, { tenantId: otherTenant, name: 'Another club' })
    await owner.query('insert into restro.auth_organization (id, name, slug) values ($1, $2, $3)', [
      tenant,
      'Club',
      testSlug('languages'),
    ])
    for (const role of ['owner', 'admin', 'member'] as const) {
      const userId = `lang-${newId('us').slice(3)}`
      asked.people.set(role, userId)
      await owner.query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
        userId,
        'Tester',
        `${userId}@example.test`,
      ])
      await owner.query(
        'insert into restro.auth_member (id, organization_id, user_id, role) values ($1, $2, $3, $4)',
        [`mb-${userId}`, tenant, userId, 'member'],
      )
      if (role !== 'member') await roleRows(owner, tenant).holdEverywhere(userId, role)
    }
    foreignVenueId = (
      await prepareVenue(pool, otherTenant, { name: 'Else', slug: testSlug('else') })
    ).id
  })

  beforeEach(async () => {
    asked.role = 'owner'
    asked.tenantId = tenant
    // A new venue reads Bulgarian and English, Bulgarian the main one.
    venueId = (await prepareVenue(getPool(), tenant, { name: 'Main', slug: testSlug('lang') })).id
    revalidated.length = 0
  })

  afterAll(async () => {
    if (owner) {
      const tenants = [tenant, otherTenant]
      for (const table of [
        'log_entries',
        'role_assignments',
        'staff_members',
        'roles',
        'events',
        'field_values',
        'placement_removals',
        'placements',
        'menus',
        'nodes',
        'venues',
      ]) {
        await owner.query(`delete from restro.${table} where tenant_id = any($1)`, [tenants])
      }
      await owner.query('delete from restro.tenants where id = any($1)', [tenants])
      await owner.query('delete from restro.auth_member where organization_id = $1', [tenant])
      await owner.query('delete from restro.auth_organization where id = $1', [tenant])
      await owner.query('delete from restro.auth_user where id = any($1)', [
        [...asked.people.values()],
      ])
      await owner.end()
    }
  })

  it('adds a language, answers the change that takes it back, and redraws the venue', async () => {
    expect(await change({ kind: 'add', language: 'de_DE' })).toEqual({
      ok: true,
      undo: { kind: 'remove', language: 'de_DE', shown: false },
      missing: 0,
    })
    expect(await stored(venueId)).toEqual({
      main: 'bg_BG',
      shown: { bg_BG: true, en_US: true, de_DE: false },
    })
    expect(revalidated).toEqual(venueScreenPaths(venueId))
  })

  it('leaves a line in the Log saying who made the change', async () => {
    await change({ kind: 'show', language: 'en_US', shown: false })
    const { rows } = await owner.query(
      `select kind, actor, details from restro.log_entries where venue_id = $1`,
      [venueId],
    )
    expect(rows).toEqual([
      {
        kind: 'settings.changed',
        actor: `user:${asked.people.get('owner')}`,
        details: { change: 'show', language: 'en_US', shown: false },
      },
    ])
  })

  it('refuses a main language with names missing, with the number', async () => {
    await itemWithoutEnglishName()
    revalidated.length = 0
    expect(await change({ kind: 'main', language: 'en_US' })).toEqual({
      ok: false,
      error: 'names_missing',
      missing: 1,
    })
    expect((await stored(venueId))?.main).toBe('bg_BG')
    expect(revalidated).toEqual([])
  })

  it('refuses what the list does not allow: the main one off or away, one not listed', async () => {
    for (const step of [
      { kind: 'show', language: 'bg_BG', shown: false },
      { kind: 'remove', language: 'bg_BG' },
      { kind: 'show', language: 'de_DE', shown: true },
    ]) {
      expect(await change(step)).toEqual({ ok: false, error: 'invalid' })
    }
    expect(await stored(venueId)).toEqual({ main: 'bg_BG', shown: null })
  })

  it('lets an admin change them, and refuses a plain member', async () => {
    asked.role = 'member'
    expect(await change({ kind: 'add', language: 'de_DE' })).toEqual({
      ok: false,
      error: 'forbidden',
    })
    expect(await stored(venueId)).toEqual({ main: 'bg_BG', shown: null })
    expect(revalidated).toEqual([])
    asked.role = 'admin'
    expect(await change({ kind: 'add', language: 'de_DE' })).toMatchObject({ ok: true })
  })

  it('refuses a language we do not support, and a venue of another organisation', async () => {
    const invalid = { ok: false, error: 'invalid' }
    expect(await change({ kind: 'add', language: 'nl_NL' })).toEqual(invalid)
    expect(await change({ kind: 'add', language: 'de_DE' }, foreignVenueId)).toEqual(invalid)
    expect(await stored(foreignVenueId)).toEqual({ main: 'bg_BG', shown: null })
  })

  describe('what the card reads', () => {
    const read = async () => {
      const venue = await getVenue(tenant, venueId)
      if (venue === null) throw new Error('no venue')
      return readLanguagesCard(venue)
    }

    it('gives a person who may change them each language with the names it misses', async () => {
      await itemWithoutEnglishName()
      await change({ kind: 'add', language: 'de_DE' })
      expect(await read()).toEqual({
        canChange: true,
        rows: [
          { locale: 'bg_BG', main: true, shown: true, fromTill: false, missing: 0 },
          { locale: 'en_US', main: false, shown: true, fromTill: false, missing: 1 },
          { locale: 'de_DE', main: false, shown: false, fromTill: false, missing: 2 },
        ],
      })
      // The number under the greyed "make main" is the one the server refuses with.
      expect(await change({ kind: 'main', language: 'de_DE' })).toMatchObject({ missing: 2 })
    })

    it('says where each language comes from at a venue with a POS', async () => {
      await recordLanguageReport(getPool(), seedAuthority(tenant), venueId, {
        offered: ['bg_BG', 'de_DE', 'it_IT'],
        filled: { bg_BG: 10, de_DE: 9, it_IT: 1 },
        total: 10,
        reported_at: '2026-01-10T03:00:00.000Z',
      })
      expect((await read()).rows).toMatchObject([
        { locale: 'bg_BG', main: true, shown: true, fromTill: true },
        { locale: 'en_US', main: false, shown: true, fromTill: false },
        { locale: 'de_DE', main: false, shown: true, fromTill: true },
        { locale: 'it_IT', main: false, shown: false, fromTill: true },
      ])
    })

    it('gives a plain member the list, without the right to change it', async () => {
      asked.role = 'member'
      expect(await read()).toEqual({
        canChange: false,
        rows: [
          { locale: 'bg_BG', main: true, shown: true, fromTill: false, missing: null },
          { locale: 'en_US', main: false, shown: true, fromTill: false, missing: null },
        ],
      })
      asked.role = 'admin'
      expect(await read()).toMatchObject({ canChange: true })
    })
  })

  it('says a venue deleted meanwhile is gone', async () => {
    await owner.query('update restro.venues set archived_at = now() where id = $1', [venueId])
    expect(await change({ kind: 'add', language: 'de_DE' })).toEqual({
      ok: false,
      error: 'invalid',
    })
  })
})
