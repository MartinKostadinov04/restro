// The reads of "Fill in from a file" against a real Postgres, as the restro_app role: what the
// list of a menu holds, what a batch of rows would do to it, and which menus answer at all.
// Everything here is made up (D190).
import { type ChangeSet, newId } from '@restro/core'
import {
  apply,
  createMenu,
  provisionMenu,
  provisionTenant,
  provisionVenue,
} from '@restro/core/apply'
import { createPool, type DbPool } from '@restro/db'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { FillRow } from '@/fill/rows'
import { appDatabaseUrl, hasDatabase, openOwnerPool, testSlug } from '../test-database'
import { type FillMenu, type FillScope, fillListOf, previewRows, readFillMenu } from './service'

const eur = (amountMinor: number) => ({ amount_minor: amountMinor, currency: 'EUR' })
const ml = (value: number) => ({ value, unit: 'ml' })

describe.skipIf(!hasDatabase)('fill in from a file, the reads (as restro_app)', () => {
  const tenant = newId('tn')
  const otherTenant = newId('tn')
  const integration = newId('in')
  const [drinks, bottles, soda, water, loose, foreign] = Array.from({ length: 6 }, () =>
    newId('nd'),
  ) as [string, string, string, string, string, string]
  const [photo, ours] = [newId('as'), newId('as')]
  let app: DbPool
  let owner: pg.Pool
  let scope: FillScope
  let otherVenue: FillScope
  let otherOrganisation: FillScope

  const menuOf = async (at: FillScope = scope): Promise<FillMenu> => {
    const menu = await readFillMenu(at)
    if (menu === null) throw new Error('no menu')
    return menu
  }

  beforeAll(async () => {
    owner = openOwnerPool()
    app = createPool(appDatabaseUrl(), { applicationName: 'restro-web-fill-tests' })
    await provisionTenant(app, { tenantId: tenant, name: 'Fill test club' })
    await provisionTenant(app, { tenantId: otherTenant, name: 'Another club' })
    const venueAt = async (tenantId: string, name: string): Promise<FillScope> => {
      const venue = await provisionVenue(app, tenantId, { name, slug: testSlug('fill') })
      const menu = await provisionMenu(app, tenantId, venue.id)
      return { pool: app, tenantId, venueId: venue.id, menuId: menu.id }
    }
    scope = await venueAt(tenant, 'Main')
    otherVenue = await venueAt(tenant, 'Second')
    otherOrganisation = await venueAt(otherTenant, 'Other')
    await owner.query(
      `insert into restro.integrations (id, tenant_id, kind, host) values ($1, $2, 'sim', 'demo.example')`,
      [integration, tenant],
    )
    const record = newId('sr')
    await owner.query(
      `insert into restro.source_records
         (id, tenant_id, integration_id, external_type, external_id, scope, content_hash, raw, payload)
       values ($1, $2, $3, 'article', 'pos-article-77', 'master', $4, '{}', '{}'::jsonb)`,
      [record, tenant, integration, 'a'.repeat(64)],
    )
    const changeSet = (source: string, ops: unknown[]): ChangeSet =>
      ({
        id: newId('cs'),
        source,
        jobId: newId('jb'),
        actor: source === 'manual' ? 'user:us_test' : `integration:${integration}`,
        observedAt: new Date().toISOString(),
        ops,
      }) as ChangeSet
    const fromPos = (id: string, fieldKey: string, value: unknown, at = 'master') => ({
      op: 'setField',
      node: { id },
      fieldKey,
      layer: 'till',
      scope: at,
      value,
      sourceRecordId: record,
      mappingVersion: 1,
    })
    const byHand = (id: string, fieldKey: string, value: unknown) => ({
      op: 'setField',
      node: { id },
      fieldKey,
      layer: 'manual',
      scope: 'master',
      value,
    })
    const node = (id: string, nodeType: string, parent: string | null) => ({
      op: 'createNode',
      id,
      nodeType,
      parent: parent === null ? null : { id: parent },
      status: 'active',
    })
    const place = (item: string, section: string) => ({
      op: 'setPlacement',
      item: { id: item },
      section: { id: section },
      sortKey: 'end',
    })
    const link = (id: string, externalId: string, externalType = 'article') => ({
      op: 'linkSource',
      node: { id },
      link: { integration, externalType, externalId },
    })
    const venueScope = `venue:${scope.venueId}`
    const applied = async (tenantId: string, set: ChangeSet) => {
      await apply(app, tenantId, set, { atomic: true })
    }
    await applied(
      tenant,
      changeSet(`till:${integration}`, [
        node(drinks, 'section', scope.menuId),
        node(bottles, 'section', scope.menuId),
        link(drinks, 'pos-category-1', 'category'),
        link(bottles, 'pos-category-2', 'category'),
        fromPos(drinks, 'title', { bg_BG: 'Напитки', en_US: 'Drinks' }),
        fromPos(bottles, 'title', { bg_BG: 'Бутилки' }),
        node(soda, 'item', null),
        node(water, 'item', null),
        node(loose, 'item', null),
        link(soda, 'pos-article-77'),
        link(water, 'pos-article-78'),
        link(loose, 'pos-article-79'),
        fromPos(soda, 'name', { bg_BG: 'Газирана', en_US: 'Soda' }),
        fromPos(soda, 'price', eur(450), venueScope),
        fromPos(soda, 'portion', ml(330)),
        fromPos(soda, 'image', { asset_id: photo, alt: { bg_BG: 'Снимка' }, focal: null }),
        fromPos(water, 'name', { bg_BG: 'Вода' }),
        fromPos(water, 'price', eur(1250), venueScope),
        fromPos(loose, 'name', { bg_BG: 'Нова' }),
        fromPos(loose, 'price', eur(100), venueScope),
        // Water is in both sections, soda in the second only.
        place(water, drinks),
        place(soda, bottles),
        place(water, bottles),
      ]),
    )
    await applied(
      tenant,
      changeSet('manual', [
        byHand(soda, 'description', { bg_BG: 'Освежаваща', de_DE: 'Frisch' }),
        byHand(water, 'image', { asset_id: ours, alt: {}, focal: null }),
        {
          ...byHand(soda, 'portion', ml(500)),
          layer: 'override',
          basis: ml(330),
        },
      ]),
    )
    await applied(
      otherTenant,
      changeSet('manual', [
        node(foreign, 'item', null),
        byHand(foreign, 'name', { bg_BG: 'Чужда' }),
      ]),
    )
  }, 60_000)

  afterAll(async () => {
    await app?.end()
    if (owner) {
      const tenants = [tenant, otherTenant]
      for (const table of [
        'events',
        'field_values',
        'placements',
        'source_links',
        'menus',
        'nodes',
        'source_records',
        'integrations',
        'venues',
      ]) {
        await owner.query(`delete from restro.${table} where tenant_id = any($1)`, [tenants])
      }
      await owner.query('delete from restro.tenants where id = any($1)', [tenants])
      await owner.end()
    }
  })

  it('lists every item of the menu once, in its order, with what it has today', async () => {
    const list = fillListOf(await menuOf())
    expect(list.languages).toEqual(['bg_BG', 'en_US'])
    expect(list.items).toEqual([
      {
        code: water,
        section: 'Напитки',
        name: 'Вода',
        price: '12,50\u00a0€',
        picture_now: true,
      },
      {
        code: soda,
        section: 'Бутилки',
        name: 'Газирана',
        price: '4,50\u00a0€',
        // German is not switched on at this venue, so the list has no such column.
        'description.bg_BG': 'Освежаваща',
        portion: '500 ml',
        'alt.bg_BG': 'Снимка',
        picture_now: true,
      },
      { code: loose, name: 'Нова', price: '1,00\u00a0€', picture_now: false },
    ])
  })

  it('holds no POS id and no key but the list’s own (rule 3)', async () => {
    const list = fillListOf(await menuOf())
    expect(JSON.stringify(list)).not.toMatch(/pos-|till|as_|in_/)
  })

  it('a list given back untouched changes nothing, with "Also replace" on', async () => {
    const menu = await menuOf()
    const rows = fillListOf(menu).items.map(({ picture_now: _, ...cells }) => ({ cells }))
    for (const row of previewRows(menu, rows, true)) {
      expect(row.kind).toBe('matched')
      if (row.kind === 'left_out') continue
      expect(row.cells.filter((cell) => cell.answer !== 'same')).toEqual([])
    }
  })

  it('answers each row in its place: its item, its cells, and what each field held', async () => {
    const cells: FillRow = {
      code: soda,
      name: 'Soda',
      'description.bg_BG': 'Леденостудена',
      'description.en_US': 'Ice cold',
      portion: '0,33 л',
    }
    const rows = previewRows(
      await menuOf(),
      [{ cells: { name: 'Няма такава' } }, { cells }, { cells: { name: 'Нова', portion: '1 l' } }],
      false,
    )
    expect(rows).toEqual([
      { kind: 'left_out', reason: 'no_match' },
      {
        kind: 'matched',
        itemId: soda,
        item: { name: 'Газирана', section: 'Бутилки' },
        cells: [
          {
            cell: 'description.bg_BG',
            answer: 'kept',
            now: 'Освежаваща',
            after: 'Леденостудена',
          },
          { cell: 'description.en_US', answer: 'new', now: null, after: 'Ice cold' },
          { cell: 'portion', answer: 'kept', now: '500 ml', after: '0.33 l' },
        ],
        loaded: {
          description: {
            manual: { bg_BG: 'Освежаваща', de_DE: 'Frisch' },
            override: null,
            till: null,
          },
          portion: { manual: null, override: ml(500), till: ml(330) },
          image: {
            manual: null,
            override: null,
            till: { asset_id: photo, alt: { bg_BG: 'Снимка' }, focal: null },
          },
        },
      },
      {
        kind: 'suggested',
        itemId: loose,
        reason: 'no_known_code',
        item: { name: 'Нова', section: undefined },
        cells: [{ cell: 'portion', answer: 'new', now: null, after: '1 l' }],
        loaded: {
          description: { manual: null, override: null, till: null },
          portion: { manual: null, override: null, till: null },
          image: { manual: null, override: null, till: null },
        },
      },
    ])
  })

  it('takes a picture’s asset, or that it is on its way, by row', async () => {
    const cells = { code: loose, picture: 'new.png' }
    const answers = previewRows(
      await menuOf(),
      [{ cells, asset: ours }, { cells, asset: 'pending' }, { cells }],
      false,
    ).map((row) => (row.kind === 'left_out' ? [] : row.cells))
    expect(answers).toEqual([
      [{ cell: 'picture', answer: 'new', now: null, after: ours }],
      [{ cell: 'picture', answer: 'new', now: null, after: null }],
      [{ cell: 'picture', answer: 'unusable', reason: 'picture_missing' }],
    ])
  })

  it('knows no item of another menu, by its code or its name', async () => {
    const rows = [{ cells: { code: foreign } }, { cells: { code: foreign, name: 'Чужда' } }]
    expect(previewRows(await menuOf(), rows, true)).toEqual([
      { kind: 'left_out', reason: 'no_name' },
      { kind: 'left_out', reason: 'no_match' },
    ])
    // The other venue of the same organisation: this venue's items are not on its menu.
    expect(
      previewRows(await menuOf(otherVenue), [{ cells: { code: soda, name: 'Soda' } }], true),
    ).toEqual([{ kind: 'left_out', reason: 'no_match' }])
  })

  it('answers for one of the venue’s own menus only', async () => {
    expect(await readFillMenu({ ...scope, menuId: otherVenue.menuId })).toBeNull()
    expect(await readFillMenu({ ...scope, menuId: otherOrganisation.menuId })).toBeNull()
    expect(await readFillMenu({ ...otherOrganisation, tenantId: tenant })).toBeNull()
    const second = await createMenu(app, tenant, { venueId: scope.venueId, name: 'Lunch' })
    if (!second.ok) throw new Error(second.reason)
    expect((await menuOf({ ...scope, menuId: second.menu.id })).doc.menu.id).toBe(second.menu.id)
  })
})
