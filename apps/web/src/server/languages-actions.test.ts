// The menu languages action against a real Postgres, as the restro_app role (D218): what
// `changeLanguagesAction` writes, who may call it, and what it answers. The session is the only
// fake: it says who is asking and in which organisation. Each role is a real member, since what
// somebody may do is read from the database.
import { type ChangeSet, newId } from '@restro/core'
import { apply, provisionMenu, provisionTenant, provisionVenue } from '@restro/core/apply'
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

  beforeAll(async () => {
    useTestServerEnvironment()
    owner = openOwnerPool()
    const pool = getPool()
    await provisionTenant(pool, { tenantId: tenant, name: 'Club' })
    await provisionTenant(pool, { tenantId: otherTenant, name: 'Another club' })
    await owner.query('insert into restro.auth_organization (id, name, slug) values ($1, $2, $3)', [
      tenant,
      'Club',
      testSlug('languages'),
    ])
    for (const role of ['owner', 'admin', 'member']) {
      const userId = `lang-${newId('us').slice(3)}`
      asked.people.set(role, userId)
      await owner.query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
        userId,
        'Tester',
        `${userId}@example.test`,
      ])
      await owner.query(
        'insert into restro.auth_member (id, organization_id, user_id, role) values ($1, $2, $3, $4)',
        [`mb-${userId}`, tenant, userId, role],
      )
    }
    foreignVenueId = (
      await provisionVenue(pool, otherTenant, { name: 'Else', slug: testSlug('else') })
    ).id
  })

  beforeEach(async () => {
    asked.role = 'owner'
    asked.tenantId = tenant
    // A new venue reads Bulgarian and English, Bulgarian the main one.
    venueId = (await provisionVenue(getPool(), tenant, { name: 'Main', slug: testSlug('lang') })).id
    revalidated.length = 0
  })

  afterAll(async () => {
    if (owner) {
      const tenants = [tenant, otherTenant]
      for (const table of [
        'log_entries',
        'events',
        'field_values',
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
      undo: { kind: 'remove', language: 'de_DE' },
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
    const menu = await provisionMenu(getPool(), tenant, venueId)
    const [section, item] = [newId('nd'), newId('nd')]
    const manual = (id: string, fieldKey: string, value: unknown) => ({
      op: 'setField',
      node: { id },
      fieldKey,
      layer: 'manual',
      scope: 'master',
      value,
    })
    await apply(getPool(), tenant, {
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
    } as unknown as ChangeSet)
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

  it('says a venue deleted meanwhile is gone', async () => {
    await owner.query('update restro.venues set archived_at = now() where id = $1', [venueId])
    expect(await change({ kind: 'add', language: 'de_DE' })).toEqual({
      ok: false,
      error: 'invalid',
    })
  })
})
