// The reads of "Fill in from a file" against a real Postgres, as the restro_app role: what the
// list of a menu holds, what a batch of rows would do to it, and which menus answer at all.
// Everything here is made up (D190).

import type { AssetStore } from '@restro/assets'
import { type ChangeSet, newId } from '@restro/core'
import { apply, createAsset, createMenu, recordLanguageReport } from '@restro/core/apply'
import { prepareMenu, prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { seedAuthority, seedCan } from '@restro/core/seed-authority'
import { createPool, type DbPool } from '@restro/db'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { FillRow } from '@/fill/rows'
import { CDN_BASE } from '@/guest/cdn'
import { appDatabaseUrl, hasDatabase, openOwnerPool, testSlug } from '../test-database'
import {
  type FillMenu,
  type FillScope,
  fillListOf,
  type MayFill,
  previewRows,
  readFillMenu,
  storedPictures,
  withPictures,
} from './service'

const eur = (amountMinor: number) => ({ amount_minor: amountMinor, currency: 'EUR' })
const ml = (value: number) => ({ value, unit: 'ml' })
/** Somebody who may change everything a file can fill in. */
const may: MayFill = () => true

describe.skipIf(!hasDatabase)('fill in from a file, the reads (as restro_app)', () => {
  const tenant = newId('tn')
  const otherTenant = newId('tn')
  const integration = newId('in')
  const [drinks, mineral, bottles] = [newId('nd'), newId('nd'), newId('nd')]
  const [soda, water, sparkling] = [newId('nd'), newId('nd'), newId('nd')]
  const [loose, foreign] = [newId('nd'), newId('nd')]
  const [size, small, large] = [newId('nd'), newId('nd'), newId('nd')]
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
    await prepareTenant(app, { tenantId: tenant, name: 'Fill test club' })
    await prepareTenant(app, { tenantId: otherTenant, name: 'Another club' })
    const venueAt = async (tenantId: string, name: string): Promise<FillScope> => {
      const venue = await prepareVenue(app, tenantId, { name, slug: testSlug('fill') })
      const menu = await prepareMenu(app, tenantId, venue.id)
      return {
        pool: app,
        tenantId,
        venueId: venue.id,
        menuId: menu.id,
        see: seedCan('menu.see', tenantId, venue.id),
      }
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
      await apply(app, tenantId, set, seedAuthority(tenantId), { atomic: true })
    }
    await applied(
      tenant,
      changeSet(`till:${integration}`, [
        node(drinks, 'section', scope.menuId),
        node(mineral, 'section', drinks),
        node(bottles, 'section', scope.menuId),
        link(drinks, 'pos-category-1', 'category'),
        link(bottles, 'pos-category-2', 'category'),
        link(mineral, 'pos-category-3', 'category'),
        fromPos(drinks, 'title', { bg_BG: 'Напитки', en_US: 'Drinks' }),
        fromPos(bottles, 'title', { bg_BG: 'Бутилки' }),
        fromPos(mineral, 'title', { bg_BG: 'Минерални' }),
        node(soda, 'item', null),
        node(water, 'item', null),
        node(sparkling, 'item', null),
        node(loose, 'item', null),
        link(soda, 'pos-article-77'),
        link(water, 'pos-article-78'),
        link(loose, 'pos-article-79'),
        link(sparkling, 'pos-article-80'),
        fromPos(soda, 'name', { bg_BG: 'Газирана', en_US: 'Soda' }),
        fromPos(soda, 'price', eur(450), venueScope),
        fromPos(soda, 'portion', ml(330)),
        fromPos(soda, 'image', { asset_id: photo, alt: { bg_BG: 'Снимка' }, focal: null }),
        { ...node(size, 'modifier_group', soda), sortKey: 'end' },
        { ...node(small, 'option', size), sortKey: 'end' },
        { ...node(large, 'option', size), sortKey: 'end' },
        link(size, 'pos-group-1', 'option_group'),
        link(small, 'pos-option-1', 'option'),
        link(large, 'pos-option-2', 'option'),
        fromPos(size, 'name', { bg_BG: 'Размер' }),
        fromPos(small, 'name', { bg_BG: 'Малка; 0,3 л' }),
        fromPos(large, 'name', { bg_BG: 'Голяма' }),
        fromPos(water, 'name', { bg_BG: 'Вода' }),
        fromPos(water, 'price', eur(1250), venueScope),
        fromPos(water, 'description', { fr_FR: 'Eau plate' }),
        // The same name as the other water, in a section inside a section.
        fromPos(sparkling, 'name', { bg_BG: 'Вода' }),
        fromPos(sparkling, 'price', eur(300), venueScope),
        fromPos(loose, 'name', { bg_BG: 'Нова' }),
        fromPos(loose, 'price', eur(100), venueScope),
        // Water is in both sections, soda in the second only.
        place(water, drinks),
        place(sparkling, mineral),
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
        {
          ...byHand(soda, 'name', { bg_BG: 'Сода' }),
          layer: 'override',
          basis: { bg_BG: 'Газирана', en_US: 'Soda' },
        },
        byHand(large, 'name', { en_US: 'Large' }),
        byHand(soda, 'abv', 4.8),
        byHand(drinks, 'title', { fr_FR: 'Boissons' }),
      ]),
    )
    // French is on the venue's list because the POS fills it.
    const languages = await recordLanguageReport(app, seedAuthority(tenant), scope.venueId, {
      reported_at: new Date().toISOString(),
      offered: ['bg_BG', 'fr_FR'],
      filled: { bg_BG: 10, fr_FR: 9 },
      total: 10,
    })
    expect(languages.listed).toContain('fr_FR')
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
        'assets',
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
    expect(list.languages).toEqual(['bg_BG', 'en_US', 'fr_FR'])
    expect(list.items).toEqual([
      {
        code: water,
        names: ['Вода'],
        sections: ['Напитки', 'Drinks', 'Boissons', 'Бутилки'],
        section: 'Напитки',
        name: 'Вода',
        pos_name: 'Вода',
        price: '12,50\u00a0€',
        'description.fr_FR': 'Eau plate',
        picture_now: true,
      },
      {
        code: sparkling,
        names: ['Вода'],
        sections: ['Минерални'],
        section: 'Минерални',
        name: 'Вода',
        pos_name: 'Вода',
        price: '3,00\u00a0€',
        picture_now: false,
      },
      {
        code: soda,
        names: ['Сода', 'Soda', 'Газирана'],
        sections: ['Бутилки'],
        section: 'Бутилки',
        name: 'Сода',
        pos_name: 'Газирана',
        price: '4,50\u00a0€',
        // Ours over the POS's, in the one language it has; the other shows the POS's.
        'menu_name.bg_BG': 'Сода',
        abv: '4,8',
        // German is not on this venue's list, so the list has no such column.
        'description.bg_BG': 'Освежаваща',
        portion: '500 ml',
        // As the POS calls them; the cell holds our names alone, each at its option's place.
        option_list: [
          { id: small, name: 'Малка; 0,3 л', groupId: size, group: 'Размер' },
          { id: large, name: 'Голяма', groupId: size, group: 'Размер' },
        ],
        'options.en_US': '; Large',
        'alt.bg_BG': 'Снимка',
        picture_now: true,
      },
      {
        code: loose,
        name: 'Нова',
        pos_name: 'Нова',
        price: '1,00\u00a0€',
        picture_now: false,
        names: ['Нова'],
        sections: [],
      },
    ])
    expect(list.sections).toEqual([
      {
        code: drinks,
        section: 'Напитки',
        names: ['Напитки', 'Drinks', 'Boissons'],
        'section_name.fr_FR': 'Boissons',
      },
      { code: mineral, section: 'Минерални', names: ['Минерални'], inside: 'Напитки' },
      { code: bottles, section: 'Бутилки', names: ['Бутилки'] },
    ])
  })

  it('shows the small size of a picture, and the original while no sizes are made', async () => {
    const stored = [
      { id: photo, checksum: 'b'.repeat(64), variants: '{"thumb":320,"card":640,"full":800}' },
      { id: ours, checksum: 'c'.repeat(64), variants: null },
    ]
    for (const { id, checksum, variants } of stored) {
      await owner.query(
        `insert into restro.assets
           (id, tenant_id, origin, status, checksum, storage_key, content_type, variants)
         values ($1, $2, 'upload', 'stored', $3, $4, 'image/png', $5::jsonb)`,
        [id, tenant, checksum, `fill/${id}`, variants],
      )
    }
    const store = { getUrl: async (key: string) => `signed:${key}` } as unknown as AssetStore
    const menu = await menuOf()
    const list = await withPictures(scope, menu, fillListOf(menu), async () => store)
    const address = (code: string) => list.items.find((item) => item.code === code)?.picture_url
    expect(address(soda)).toBe(`${CDN_BASE}/a/${photo}/w640.webp`)
    expect(address(water)).toBe(`signed:fill/${ours}`)
    expect(address(loose)).toBeUndefined()
  })

  it('holds no POS id and no key but the list’s own (rule 3)', async () => {
    const list = fillListOf(await menuOf())
    expect(JSON.stringify(list)).not.toMatch(/pos-|till|as_|in_/)
  })

  it('a list given back untouched changes nothing, with "Also replace" on', async () => {
    const menu = await menuOf()
    const { items, sections } = fillListOf(menu)
    const rows = [
      // As the files print it: `name` is the POS's.
      ...items.map(
        ({
          picture_now: _,
          option_list: _options,
          names: _names,
          sections: _sections,
          pos_name,
          ...cells
        }) => ({
          cells: { ...cells, ...(pos_name === undefined ? {} : { name: pos_name }) },
          replace: true,
        }),
      ),
      ...sections.map(({ names: _names, inside: _inside, ...cells }) => ({
        // Without a name of ours a row of a section has nothing to fill in, and is not sent.
        cells: { 'section_name.bg_BG': '', ...cells },
        replace: true,
      })),
    ]
    for (const row of previewRows(menu, rows, may)) {
      expect(row.kind).toBe('matched')
      if (row.kind === 'left_out') continue
      expect(row.cells.filter((cell) => cell.answer !== 'same')).toEqual([])
    }
  })

  it('says which name each option gets, and what the options held, only where a row names them', async () => {
    const row = { itemId: soda, replace: false }
    const [named, other] = previewRows(
      await menuOf(),
      [
        { ...row, cells: { 'options.fr_FR': 'Petite; Grande' } },
        { ...row, cells: { 'description.en_US': 'Fresh' } },
      ],
      may,
    )
    expect(named).toMatchObject({
      cells: [
        {
          cell: 'options.fr_FR',
          answer: 'new',
          names: [
            { option: 'Малка; 0,3 л', now: null, after: 'Petite' },
            { option: 'Голяма', now: null, after: 'Grande' },
          ],
        },
      ],
      options: [
        { id: small, groupId: size, name: { till: { bg_BG: 'Малка; 0,3 л' }, manual: null } },
        { id: large, groupId: size, name: { manual: { en_US: 'Large' } } },
      ],
    })
    expect(other).not.toHaveProperty('options')
    // Whoever may not name them is told so, and shown nothing of them.
    const [refused] = previewRows(
      await menuOf(),
      [{ ...row, cells: { 'options.fr_FR': 'Petite; Grande' } }],
      (cell) => !cell.startsWith('options.'),
    )
    expect(refused).toMatchObject({ cells: [{ answer: 'unusable', reason: 'not_allowed' }] })
    expect(refused).not.toHaveProperty('options')
  })

  it('knows an item by the section inside a section it is in', async () => {
    const cells: FillRow = { name: 'Вода', section: 'Минерални' }
    const rows = [cells, { ...cells, code: sparkling }, { ...cells, code: water }]
    expect(
      previewRows(
        await menuOf(),
        rows.map((row) => ({ cells: row, replace: false })),
        may,
      ),
    ).toMatchObject([
      {
        kind: 'suggested',
        itemId: sparkling,
        reason: 'no_known_code',
        item: { section: 'Минерални' },
      },
      { kind: 'matched', itemId: sparkling },
      { kind: 'suggested', itemId: water, reason: 'namesake' },
    ])
  })

  it('uses every language on the venue’s list, one from the POS included, and no other', async () => {
    const cells: FillRow = {
      code: loose,
      'description.fr_FR': 'Nouvelle',
      'description.de_DE': 'Neu',
    }
    expect(previewRows(await menuOf(), [{ cells, replace: true }], may)).toMatchObject([
      {
        cells: [
          { cell: 'description.de_DE', answer: 'unusable', reason: 'language_off' },
          { cell: 'description.fr_FR', answer: 'new' },
        ],
      },
    ])
  })

  it('replaces what is there only on the rows that say so', async () => {
    const cells: FillRow = { code: soda, 'description.bg_BG': 'Леденостудена' }
    expect(
      previewRows(
        await menuOf(),
        [
          { cells, replace: true },
          { cells, replace: false },
        ],
        may,
      ),
    ).toMatchObject([{ cells: [{ answer: 'replaces' }] }, { cells: [{ answer: 'kept' }] }])
  })

  it('answers each row in its place: its item, its cells, and what each field held', async () => {
    const cells: FillRow = {
      code: soda,
      name: 'Soda',
      'description.bg_BG': 'Леденостудена',
      'description.en_US': 'Ice cold',
      portion: '0,33 л',
    }
    const nothing = { manual: null, override: null, till: null }
    const rows = previewRows(
      await menuOf(),
      [{ name: 'Няма такава' }, cells, { name: 'Нова', portion: '1 l' }].map((row) => ({
        cells: row,
        replace: false,
      })),
      may,
    )
    expect(rows).toEqual([
      { kind: 'left_out', reason: 'no_match' },
      {
        kind: 'matched',
        itemId: soda,
        item: { name: 'Сода', section: 'Бутилки' },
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
          name: {
            manual: null,
            override: { bg_BG: 'Сода' },
            till: { bg_BG: 'Газирана', en_US: 'Soda' },
          },
          abv: { manual: 4.8, override: null, till: null },
          description: {
            manual: { bg_BG: 'Освежаваща', de_DE: 'Frisch' },
            override: null,
            till: null,
          },
          portion: { manual: null, override: ml(500), till: ml(330) },
          allergens: nothing,
          dietary: nothing,
          tags: nothing,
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
          name: { manual: null, override: null, till: { bg_BG: 'Нова' } },
          abv: { manual: null, override: null, till: null },
          description: { manual: null, override: null, till: null },
          portion: { manual: null, override: null, till: null },
          allergens: nothing,
          dietary: nothing,
          tags: nothing,
          image: { manual: null, override: null, till: null },
        },
      },
    ])
  })

  it('finds a section by its name, in any language, and says what its new name would do', async () => {
    const rows = [
      { section: 'drinks', 'section_name.en_US': 'Cold drinks' },
      { code: bottles, section: 'Бутилки', 'section_name.en_US': 'Bottles' },
      { section: 'Вода', 'section_name.en_US': 'Water' },
    ].map((cells) => ({ cells, replace: true }))
    expect(previewRows(await menuOf(), rows, may)).toEqual([
      {
        kind: 'suggested',
        itemId: drinks,
        reason: 'no_known_code',
        item: { name: 'Напитки', section: undefined },
        cells: [
          {
            cell: 'section_name.en_US',
            answer: 'replaces',
            now: 'Drinks',
            after: 'Cold drinks',
          },
        ],
        loaded: {
          title: {
            manual: { fr_FR: 'Boissons' },
            override: null,
            till: { bg_BG: 'Напитки', en_US: 'Drinks' },
          },
        },
      },
      expect.objectContaining({ kind: 'matched', itemId: bottles }),
      { kind: 'left_out', reason: 'no_match' },
    ])
  })

  it('answers a cell the person may not fill in as such, and the rest of its row as ever', async () => {
    const cells: FillRow = { code: soda, 'menu_name.en_US': 'Fizz', abv: '150' }
    const translator: MayFill = (column) => column !== 'abv'
    expect(previewRows(await menuOf(), [{ cells, replace: true }], translator)).toMatchObject([
      {
        cells: [
          { cell: 'menu_name.en_US', answer: 'replaces', now: 'Soda', after: 'Fizz' },
          { cell: 'abv', answer: 'unusable', reason: 'not_allowed' },
        ],
      },
    ])
  })

  it('takes a picture’s asset, or that it is on its way, by row', async () => {
    const row = { cells: { code: loose, picture: 'new.png' }, replace: false }
    const answers = previewRows(
      await menuOf(),
      [{ ...row, asset: ours }, { ...row, asset: 'pending' }, row],
      may,
    ).map((row) => (row.kind === 'left_out' ? [] : row.cells))
    expect(answers).toEqual([
      [{ cell: 'picture', answer: 'new', now: null, after: ours }],
      [{ cell: 'picture', answer: 'new', now: null, after: null }],
      [{ cell: 'picture', answer: 'unusable', reason: 'picture_missing' }],
    ])
  })

  it('claims an old picture it finds stored, so the nightly cleanup keeps it (#830)', async () => {
    const id = newId('as')
    const checksum = 'e'.repeat(64)
    await createAsset(app, seedAuthority(tenant), {
      actor: 'system',
      id,
      origin: 'upload',
      contentType: 'image/png',
      checksum,
      width: 10,
      height: 10,
      storageKey: `${tenant}/${id}/original.png`,
    })
    const client = await owner.connect()
    try {
      // Past the trigger that keeps `updated_at` current.
      await client.query('begin')
      await client.query('set local session_replication_role = replica')
      await client.query(
        "update restro.assets set updated_at = now() - interval '100 days' where id = $1",
        [id],
      )
      await client.query('commit')
    } finally {
      client.release()
    }

    expect(
      await storedPictures(app, seedAuthority(tenant, 'fill', { venueId: scope.venueId }), {
        checksums: [checksum],
        actor: 'system',
      }),
    ).toEqual([{ checksum, assetId: id, ready: false }])

    const { rows } = await owner.query(
      "select updated_at > now() - interval '1 hour' as renewed from restro.assets where id = $1",
      [id],
    )
    expect(rows).toEqual([{ renewed: true }])
  })

  it('knows no item of another menu, by its code or its name', async () => {
    const rows = [{ code: foreign }, { code: foreign, name: 'Чужда' }].map((cells) => ({
      cells,
      replace: true,
    }))
    expect(previewRows(await menuOf(), rows, may)).toEqual([
      { kind: 'left_out', reason: 'no_name' },
      { kind: 'left_out', reason: 'no_match' },
    ])
    // The other venue of the same organisation: this venue's items are not on its menu.
    expect(
      previewRows(
        await menuOf(otherVenue),
        [{ cells: { code: soda, name: 'Soda' }, replace: true }],
        may,
      ),
    ).toEqual([{ kind: 'left_out', reason: 'no_match' }])
  })

  it('answers for one of the venue’s own menus only', async () => {
    expect(await readFillMenu({ ...scope, menuId: otherVenue.menuId })).toBeNull()
    expect(await readFillMenu({ ...scope, menuId: otherOrganisation.menuId })).toBeNull()
    expect(await readFillMenu({ ...otherOrganisation, tenantId: tenant })).toBeNull()
    const second = await createMenu(app, seedAuthority(tenant), {
      venueId: scope.venueId,
      name: 'Lunch',
    })
    if (!second.ok) throw new Error(second.reason)
    expect((await menuOf({ ...scope, menuId: second.menu.id })).doc.menu.id).toBe(second.menu.id)
  })
})
