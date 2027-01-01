// What the settings' language list counts, against a real Postgres as the restro_app role (#1374):
// over all menus and every listed language, each thing once, from one read whatever the number of
// languages, and the "Translate" address only for a person who may edit the menu. The session is the
// only fake: the roles are real rows, because the read asks for the permission to see the menu.

import { type ChangeSet, LOCALES, type NodeId, newId } from '@restro/core'
import { apply, changeVenueLanguages, createMenu, createTag } from '@restro/core/apply'
import { prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { roleRows } from '@restro/core/role-rows-testing'
import { seedAuthority } from '@restro/core/seed-authority'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getPool } from '@/server/db'
import {
  hasDatabase,
  openOwnerPool,
  testSlug,
  useTestServerEnvironment,
} from '@/server/test-database'
import { getVenue } from '@/server/venues'

import { readUntranslated } from './untranslated'

const asked = vi.hoisted(() => ({ tenantId: '', role: 'owner', people: new Map<string, string>() }))

vi.mock('@/server/session', () => ({
  requireTenant: async () => ({
    user: { id: asked.people.get(asked.role), name: 'Tester', email: 'tester@example.test' },
    organizations: [],
    sessionId: 'session-untranslated',
    organization: { id: asked.tenantId, name: 'Club', slug: 'club', role: asked.role },
  }),
}))

describe.skipIf(!hasDatabase)('what each language of a venue still lacks', () => {
  const tenant = newId('tn')
  let owner: pg.Pool
  let venueId: string

  const set = (id: string, fieldKey: string, value: unknown) => ({
    op: 'setField',
    node: { id },
    fieldKey,
    layer: 'manual',
    scope: 'master',
    value,
  })
  const write = (ops: unknown[]) =>
    apply(
      getPool(),
      tenant,
      {
        id: newId('cs'),
        source: 'manual',
        jobId: newId('jb'),
        actor: 'user:us_test',
        observedAt: new Date().toISOString(),
        ops,
      } as unknown as ChangeSet,
      seedAuthority(tenant),
    )

  /** A menu with one section of one item, its root and ids. */
  const menuWith = async (
    title: Record<string, string>,
    name: Record<string, string>,
    shared?: NodeId,
  ) => {
    const created = await createMenu(getPool(), seedAuthority(tenant), { venueId })
    if (!created.ok) throw new Error(created.reason)
    const { rows } = await owner.query<{ root: string }>(
      'select root_node_id as root from restro.menus where id = $1',
      [created.menu.id],
    )
    const section = newId('nd')
    const item = shared ?? newId('nd')
    await write([
      {
        op: 'createNode',
        id: section,
        nodeType: 'section',
        parent: { id: rows[0]?.root },
        status: 'active',
        sortKey: 'end',
      },
      set(section, 'title', title),
      ...(shared
        ? []
        : [
            { op: 'createNode', id: item, nodeType: 'item', parent: null, status: 'active' },
            set(item, 'name', name),
            set(item, 'price', { amount_minor: 500, currency: 'EUR' }),
          ]),
      { op: 'setPlacement', item: { id: item }, section: { id: section }, sortKey: 'end' },
    ])
    return { menuId: created.menu.id, section, item }
  }

  const personAs = (role: string) => asked.people.get(role) ?? ''
  const read = async () => {
    const venue = await getVenue(tenant, venueId)
    if (venue === null) throw new Error('no venue')
    return readUntranslated(venue)
  }
  const language = (locale: (typeof LOCALES)[number]) =>
    changeVenueLanguages(getPool(), seedAuthority(tenant), {
      venueId,
      change: { kind: 'add', language: locale },
    })

  beforeAll(async () => {
    useTestServerEnvironment()
    owner = openOwnerPool()
    await prepareTenant(getPool(), { tenantId: tenant, name: 'Club' })
    await owner.query('insert into restro.auth_organization (id, name, slug) values ($1, $2, $3)', [
      tenant,
      'Club',
      testSlug('untr'),
    ])
    for (const role of ['owner', 'member']) {
      const userId = `untr-${newId('us').slice(3)}`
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
    }
    await roleRows(owner, tenant).holdEverywhere(personAs('owner'), 'owner')
  })

  beforeEach(async () => {
    asked.tenantId = tenant
    asked.role = 'owner'
    venueId = (await prepareVenue(getPool(), tenant, { name: 'Main', slug: testSlug('untr') })).id
  })

  afterAll(async () => {
    if (!owner) return
    const people = [...asked.people.values()]
    await owner.query('delete from restro.auth_member where user_id = any($1)', [people])
    await owner.query('delete from restro.auth_organization where id = $1', [tenant])
    for (const table of [
      'log_entries',
      'events',
      'field_values',
      'placements',
      'menus',
      'tags',
      'nodes',
      'role_assignments',
      'staff_members',
      'roles',
      'venues',
    ]) {
      await owner.query(`delete from restro.${table} where tenant_id = $1`, [tenant])
    }
    await owner.query('delete from restro.auth_user where id = any($1)', [people])
    await owner.query('delete from restro.tenants where id = $1', [tenant])
    await owner.end()
  })

  it('counts over all menus, each thing once, and leads to the first gap', async () => {
    const first = await menuWith(
      { bg_BG: 'Коктейли', en_US: 'Cocktails' },
      {
        bg_BG: 'Лимонада',
        en_US: 'Lemonade',
      },
    )
    // The second menu holds the same item again, and the only gap in English: its title.
    const second = await menuWith({ bg_BG: 'Бира' }, {}, first.item)
    await createTag(getPool(), seedAuthority(tenant), { venueId, label: { bg_BG: 'Ново' } })
    await language('de_DE')

    const rows = await read()
    expect(rows?.bg_BG).toEqual({ items: 0, sections: 0, tags: 0, href: null })
    expect(rows?.en_US).toEqual({
      items: 0,
      sections: 1,
      tags: 1,
      href: `/venues/${venueId}/studio?menu=${second.menuId}&section=${second.section}&names=1&untranslated=en_US`,
    })
    // German is off and was added a moment ago: counted and reached the same way.
    expect(rows?.de_DE).toEqual({
      items: 1,
      sections: 2,
      tags: 1,
      href: `/venues/${venueId}/studio?menu=${first.menuId}&section=${first.section}&untranslated=de_DE`,
    })

    // The last gap filled: nothing is left.
    await write([
      set(first.item, 'name', { bg_BG: 'Лимонада', en_US: 'Lemonade', de_DE: 'Limonade' }),
      set(first.section, 'title', { bg_BG: 'Коктейли', en_US: 'Cocktails', de_DE: 'Cocktails' }),
      set(second.section, 'title', { bg_BG: 'Бира', en_US: 'Beer', de_DE: 'Bier' }),
    ])
    expect((await read())?.de_DE).toMatchObject({ items: 0, sections: 0, tags: 1 })
  })

  it('gives a person who may not edit the menu the counts and no address', async () => {
    await menuWith({ bg_BG: 'Коктейли' }, { bg_BG: 'Лимонада' })
    asked.role = 'member'
    // Somebody without a role here may not see the menu either, so nothing is counted for them.
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(await read()).toBeNull()
    logged.mockRestore()
    const roles = roleRows(owner, tenant)
    const manager = await roles.venueRole({ venueId, name: 'Manager', kind: 'manager' })
    await roles.holdAtVenue(await roles.personOf(personAs('member')), venueId, manager)
    expect((await read())?.en_US).toEqual({ items: 1, sections: 1, tags: 0, href: null })
  })

  it('reads as often for eleven languages as for two', async () => {
    await menuWith({ bg_BG: 'Коктейли' }, { bg_BG: 'Лимонада' })
    await menuWith({ bg_BG: 'Бира' }, { bg_BG: 'Светло' })
    const queries = vi.spyOn(pg.Client.prototype, 'query')
    const count = async () => {
      queries.mockClear()
      const rows = await read()
      return { languages: Object.keys(rows ?? {}).length, queries: queries.mock.calls.length }
    }
    const two = await count()
    for (const locale of LOCALES.filter((one) => one !== 'bg_BG' && one !== 'en_US')) {
      await language(locale)
    }
    const eleven = await count()
    queries.mockRestore()
    expect([two.languages, eleven.languages]).toEqual([2, LOCALES.length])
    expect(two.queries).toBeGreaterThan(0)
    expect(eleven.queries).toBe(two.queries)
  })

  it('answers null when the count fails, so the list still works', async () => {
    const venue = await getVenue(tenant, venueId)
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    asked.tenantId = 'not-a-tenant'
    expect(await readUntranslated(venue as never)).toBeNull()
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('untranslated_read_failed'))
    logged.mockRestore()
  })
})
