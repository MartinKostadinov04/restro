// Save of "Fill in from a file" (D208) against a real Postgres, as the restro_app role: which row
// writes which item, what is left out, and what the answer of a batch says. The run, Undo and the
// races are core's (`packages/core/src/apply/enrichment-runs.test.ts`). All made up (D190).

import {
  type AttributeKey,
  type ChangeSet,
  filledFields,
  newAttributeKey,
  newId,
} from '@restro/core'
import {
  apply,
  findOrCreateAttribute,
  findOrCreateTags,
  listAttributes,
  publishMenu,
  undoEnrichmentRun,
} from '@restro/core/apply'
import { prepareMenu, prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { seedAuthority, seedCan } from '@restro/core/seed-authority'
import { createPool, type DbPool } from '@restro/db'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { rowsOfTable, suggestColumns } from '@/fill/columns'
import { keyed } from '@/fill/new-attributes'
import { readFillList } from '@/fill/read'
import { FILL_LIMITS, type FillAttribute, type FillRow } from '@/fill/rows'
import { writeFillExcel } from '@/fill/write-excel'
import { appDatabaseUrl, hasDatabase, openOwnerPool, testSlug } from '../test-database'
import { type FillSaveRow, saveFillRows, startFillRun } from './save'
import {
  type FillMenu,
  type FillScope,
  fillListOf,
  type MayFill,
  previewRows,
  readFillMenu,
  withNewAttributes,
} from './service'

const ml = (value: number) => ({ value, unit: 'ml' })
/** Somebody who may change everything a file can fill in. */
const may: MayFill = () => true

describe.skipIf(!hasDatabase)('fill in from a file, Save (as restro_app)', () => {
  const tenant = newId('tn')
  const integration = newId('in')
  const record = newId('sr')
  const actor = 'user:us_filler' as const
  let app: DbPool
  let owner: pg.Pool
  let scope: FillScope
  let otherVenue: FillScope
  const sections = new Map<string, string>()

  const manual = (ops: unknown[], source = 'manual') =>
    ({
      id: newId('cs'),
      source,
      jobId: newId('jb'),
      actor: source === 'manual' ? 'user:us_somebody' : `integration:${integration}`,
      observedAt: new Date().toISOString(),
      ops,
    }) as ChangeSet
  const edit = async (ops: unknown[], source = 'manual') => {
    await apply(app, tenant, manual(ops, source), seedAuthority(tenant), { atomic: true })
  }
  const byPos = (ops: unknown[]) => edit(ops, `till:${integration}`)
  const set = (id: string, fieldKey: string, value: unknown, more: object = {}) => ({
    op: 'setField',
    node: { id },
    fieldKey,
    layer: 'manual',
    scope: 'master',
    value,
    ...more,
  })
  const fromPos = (id: string, fieldKey: string, value: unknown) =>
    set(id, fieldKey, value, { layer: 'till', sourceRecordId: record, mappingVersion: 1 })
  const node = (id: string, nodeType: string, parent: string | null) => ({
    op: 'createNode',
    id,
    nodeType,
    parent: parent === null ? null : { id: parent },
    status: 'active',
  })

  /** An item of the POS on the menu of `at`, by its name; `fields` as the POS sends them. */
  async function newItem(name: string, fields: Record<string, unknown> = {}, at = scope) {
    const id = newId('nd')
    await byPos([
      node(id, 'item', null),
      {
        op: 'linkSource',
        node: { id },
        link: { integration, externalType: 'article', externalId: `pos-${id}` },
      },
      fromPos(id, 'name', { bg_BG: name }),
      ...Object.entries(fields).map(([key, value]) => fromPos(id, key, value)),
      {
        op: 'setPlacement',
        item: { id },
        section: { id: sections.get(at.menuId) },
        sortKey: 'end',
      },
    ])
    return id
  }

  const menuOf = async (at = scope): Promise<FillMenu> => {
    const menu = await readFillMenu(at)
    if (menu === null) throw new Error('no menu')
    return menu
  }
  /** The rows as the page sends them: with what the preview showed of each item. */
  const rowsFor = async (
    rows: readonly Omit<FillSaveRow, 'loaded'>[],
    menu?: FillMenu,
  ): Promise<FillSaveRow[]> => {
    const shown = previewRows(menu ?? (await menuOf()), rows, may)
    const nothing = { manual: null, override: null, till: null }
    return rows.map((row, place) => {
      const preview = shown[place]
      const loaded =
        preview === undefined || preview.kind === 'left_out'
          ? Object.fromEntries(filledFields('item').map((key) => [key, nothing]))
          : preview.loaded
      const options = preview?.kind === 'left_out' ? undefined : preview?.options
      return { ...row, loaded, ...(options ? { options } : {}) }
    })
  }
  const row = (itemId: string | undefined, cells: FillRow, more: Partial<FillSaveRow> = {}) => ({
    cells,
    ...(itemId === undefined ? {} : { itemId }),
    replace: false,
    ...more,
  })
  const makeTags = (names: readonly string[]) =>
    findOrCreateTags(app, seedAuthority(tenant), { venueId: scope.venueId, names })
  const makeAttribute = (attribute: Pick<FillAttribute, 'label' | 'guestsSee'>) =>
    findOrCreateAttribute(app, seedAuthority(tenant), { venueId: scope.venueId, ...attribute })
  const start = async (itemIds: readonly string[]) => {
    const run = await startFillRun(
      scope,
      await menuOf(),
      { itemIds, actor, attributes: [], may, makeAttribute },
      seedAuthority(tenant, 'fill', { venueId: scope.venueId }),
    )
    if (!run.ok) throw new Error(run.error)
    return run.runId
  }
  const save = async (runId: string, rows: readonly FillSaveRow[], allowed = may) => {
    const answer = await saveFillRows(
      scope,
      await menuOf(),
      { runId, actor, rows, may: allowed, makeTags },
      seedAuthority(scope.tenantId, 'fill', { venueId: scope.venueId }),
    )
    if (!answer.ok) throw new Error(answer.error)
    return answer.rows
  }
  /** Opens a run over the items of the rows and saves them in one batch. */
  const fill = async (rows: readonly Omit<FillSaveRow, 'loaded'>[], itemIds: readonly string[]) =>
    save(await start(itemIds), await rowsFor(rows))

  const stored = async (id: string, fieldKey: string, layer = 'manual') => {
    const { rows } = await owner.query<{ value: unknown; basis: unknown }>(
      'select value, basis from restro.field_values where node_id = $1 and field_key = $2 and layer = $3',
      [id, fieldKey, layer],
    )
    return rows[0]
  }
  const personEvents = async (ids: readonly string[]) => {
    const { rows } = await owner.query<{ source: string; actor: string; job_id: string }>(
      `select source, actor, job_id from restro.events
       where node_id = any($1) and source = 'manual' order by seq`,
      [ids],
    )
    return rows
  }
  const en = (text: string): FillRow => ({ 'description.en_US': text })

  beforeAll(async () => {
    owner = openOwnerPool()
    app = createPool(appDatabaseUrl(), { applicationName: 'restro-web-fill-save-tests' })
    await prepareTenant(app, { tenantId: tenant, name: 'Fill save club' })
    const venueAt = async (name: string): Promise<FillScope> => {
      const venue = await prepareVenue(app, tenant, { name, slug: testSlug('fill-save') })
      const menu = await prepareMenu(app, tenant, venue.id)
      const section = newId('nd')
      sections.set(menu.id, section)
      await edit([node(section, 'section', menu.id), set(section, 'title', { bg_BG: 'Раздел' })])
      return {
        pool: app,
        tenantId: tenant,
        venueId: venue.id,
        menuId: menu.id,
        see: seedCan('menu.see', tenant, venue.id),
      }
    }
    scope = await venueAt('Main')
    otherVenue = await venueAt('Second')
    await owner.query(
      `insert into restro.integrations (id, tenant_id, kind, host) values ($1, $2, 'sim', 'demo.example')`,
      [integration, tenant],
    )
    await owner.query(
      `insert into restro.source_records
         (id, tenant_id, integration_id, external_type, external_id, scope, content_hash, raw, payload)
       values ($1, $2, $3, 'article', 'pos-article-1', 'master', $4, '{}', '{}'::jsonb)`,
      [record, tenant, integration, 'a'.repeat(64)],
    )
  }, 60_000)

  afterAll(async () => {
    await app?.end()
    if (owner) {
      for (const table of [
        'item_first_published',
        'publish_pointers',
        'snapshots',
        'events',
        'field_values',
        'placement_removals',
        'placements',
        'source_links',
        'menus',
        'nodes',
        'source_records',
        'job_runs',
        'assets',
        'integrations',
        'tags',
        'attributes',
        'venues',
      ]) {
        await owner.query(`delete from restro.${table} where tenant_id = $1`, [tenant])
      }
      await owner.query('delete from restro.tenants where id = $1', [tenant])
      await owner.end()
    }
  }, 60_000)

  it('leaves out the one item changed since the preview, and saves the other two', async () => {
    const [a, b, c] = [await newItem('А1'), await newItem('А2'), await newItem('А3')]
    const rows = await rowsFor([row(a, en('One')), row(b, en('Two')), row(c, en('Three'))])
    await edit([set(b, 'description', { en_US: 'Somebody else' })])
    const before = (await personEvents([a, b, c])).length
    const runId = await start([a, b, c])
    expect(await save(runId, rows)).toEqual([
      { kind: 'saved', itemId: a, written: ['description.en_US'] },
      { kind: 'left_out', itemId: b, reason: 'changed_since' },
      { kind: 'saved', itemId: c, written: ['description.en_US'] },
    ])
    expect((await stored(b, 'description'))?.value).toEqual({ en_US: 'Somebody else' })
    const written = { source: 'manual', actor, job_id: runId }
    expect((await personEvents([a, b, c])).slice(before)).toEqual([written, written])
  })

  it('does not write over a text the POS sent after the preview', async () => {
    const item = await newItem('Б1')
    const [filled] = await rowsFor([row(item, en('Ours'), { replace: true })])
    await byPos([fromPos(item, 'description', { en_US: 'From the POS' })])
    expect(await save(await start([item]), [filled as FillSaveRow])).toEqual([
      { kind: 'left_out', itemId: item, reason: 'changed_since' },
    ])
    expect(await stored(item, 'description')).toBeUndefined()
  })

  it('a change of a field the row has no cell for is no reason to leave it out', async () => {
    const item = await newItem('Б2')
    const rows = await rowsFor([row(item, en('Ours'))])
    await edit([set(item, 'portion', ml(100))])
    expect(await save(await start([item]), rows)).toMatchObject([{ kind: 'saved' }])
  })

  it('the same rows saved twice write nothing the second time', async () => {
    const item = await newItem('В1', { portion: ml(330) })
    const rows = [row(item, { ...en('Same'), portion: '0,5 л' }, { replace: true })]
    const written = ['description.en_US', 'portion']
    const loaded = await rowsFor(rows)
    const runId = await start([item])
    const saved = [{ kind: 'saved', itemId: item, written }]
    expect(await save(runId, loaded)).toEqual(saved)
    const before = await personEvents([item])
    // The batch sent again after a lost answer, then the file given a second time.
    expect(await save(runId, loaded)).toEqual(saved)
    expect(await fill(rows, [item])).toEqual([{ kind: 'unchanged', itemId: item }])
    expect(await personEvents([item])).toEqual(before)
  })

  it('writes the item the person chose, whatever the row says its name is', async () => {
    const [mojito, other] = [await newItem('Г1'), await newItem('Г2')]
    const cells: FillRow = { code: other, name: 'Г2', ...en('For the first') }
    expect(await fill([row(mojito, cells)], [mojito, other])).toMatchObject([
      { kind: 'saved', itemId: mojito },
    ])
    expect((await stored(mojito, 'description'))?.value).toEqual({ en_US: 'For the first' })
    expect(await stored(other, 'description')).toBeUndefined()
  })

  it('without a choice writes a certain match, and nothing for a suggestion', async () => {
    const [certain, suggested] = [await newItem('Д1'), await newItem('Д2')]
    expect(
      await fill(
        [
          row(undefined, { code: certain, name: 'Д1', ...en('Certain') }),
          row(undefined, { name: 'Д2', ...en('Only a suggestion') }),
          row(undefined, { name: 'Няма такава', ...en('Nobody') }),
        ],
        [certain, suggested],
      ),
    ).toEqual([
      { kind: 'saved', itemId: certain, written: ['description.en_US'] },
      { kind: 'left_out', itemId: null, reason: 'not_chosen' },
      { kind: 'left_out', itemId: null, reason: 'not_chosen' },
    ])
    expect(await stored(suggested, 'description')).toBeUndefined()
  })

  it('refuses a chosen item of another menu, and one the run was not opened for', async () => {
    const [here, unnamed] = [await newItem('Е1'), await newItem('Е2')]
    const there = await newItem('Е3', {}, otherVenue)
    expect(previewRows(await menuOf(), [row(there, en('A'))], may)).toEqual([
      { kind: 'left_out', reason: 'not_on_menu' },
    ])
    // A run opened with the other venue's item in its list does not take it in either.
    const rows = [row(there, en('A')), row(unnamed, en('B')), row(here, en('C'))]
    expect(await fill(rows, [here, there])).toEqual([
      { kind: 'left_out', itemId: null, reason: 'not_on_menu' },
      { kind: 'left_out', itemId: unnamed, reason: 'not_in_run' },
      { kind: 'saved', itemId: here, written: ['description.en_US'] },
    ])
    expect(await stored(there, 'description')).toBeUndefined()
    expect(await stored(unnamed, 'description')).toBeUndefined()
    expect(
      await startFillRun(
        scope,
        await menuOf(),
        { itemIds: [there], actor, attributes: [], may, makeAttribute },
        seedAuthority(tenant, 'fill', { venueId: scope.venueId }),
      ),
    ).toMatchObject({ ok: false })
  })

  it('writes neither of two rows of one batch about the same item', async () => {
    const [item, other] = [await newItem('Ж1'), await newItem('Ж2')]
    const rows = [
      row(item, en('One')),
      row(other, en('Other')),
      row(undefined, { code: item, ...en('Two') }),
    ]
    expect(await fill(rows, [item, other])).toEqual([
      { kind: 'left_out', itemId: item, reason: 'two_rows' },
      { kind: 'saved', itemId: other, written: ['description.en_US'] },
      { kind: 'left_out', itemId: item, reason: 'two_rows' },
    ])
    expect(await stored(item, 'description')).toBeUndefined()
  })

  it('replaces only on the rows that say so, and says which cells were written', async () => {
    const [kept, replaced] = [await newItem('З1'), await newItem('З2')]
    for (const id of [kept, replaced]) {
      await edit([set(id, 'description', { bg_BG: 'Има', en_US: 'There' })])
    }
    const cells: FillRow = { 'description.bg_BG': 'Ново', ...en('There'), portion: '1 l' }
    expect(
      await fill([row(kept, cells), row(replaced, cells, { replace: true })], [kept, replaced]),
    ).toEqual([
      { kind: 'saved', itemId: kept, written: ['portion'] },
      { kind: 'saved', itemId: replaced, written: ['description.bg_BG', 'portion'] },
    ])
    expect((await stored(kept, 'description'))?.value).toEqual({ bg_BG: 'Има', en_US: 'There' })
  })

  const undo = (runId: string, over: object = {}) =>
    undoEnrichmentRun(
      app,
      tenant,
      { venueId: scope.venueId, menuId: scope.menuId, runId, actor },
      seedAuthority(tenant, 'fill_undo', { venueId: scope.venueId, ...over }),
    )

  it('writes names, the alcohol % and a section’s name, and one Undo takes all of it back', async () => {
    const item = await newItem('К1')
    const section = sections.get(scope.menuId) as string
    const places = async () => {
      const { rows } = await owner.query(
        `select n.id, n.parent_id, n.status, p.section_id, p.sort_key from restro.nodes n
         left join restro.placements p on p.item_id = n.id where n.tenant_id = $1 order by 1, 4`,
        [tenant],
      )
      return rows
    }
    const before = await places()
    const rows = [
      row(
        item,
        { 'menu_name.bg_BG': 'Кола', 'menu_name.en_US': 'Coke', abv: '4,8' },
        { replace: true },
      ),
      row(undefined, { code: section, section: 'Раздел', 'section_name.en_US': 'Drinks' }),
    ]
    const runId = await start([item, section])
    expect(await save(runId, await rowsFor(rows))).toEqual([
      { kind: 'saved', itemId: item, written: ['menu_name.bg_BG', 'menu_name.en_US', 'abv'] },
      { kind: 'saved', itemId: section, written: ['section_name.en_US'] },
    ])
    // The POS's own name stays as it is, under ours.
    expect((await stored(item, 'name', 'till'))?.value).toEqual({ bg_BG: 'К1' })
    expect(await stored(item, 'name', 'override')).toEqual({
      value: { bg_BG: 'Кола' },
      basis: { bg_BG: 'К1' },
    })
    expect((await stored(item, 'name'))?.value).toEqual({ en_US: 'Coke' })
    expect((await stored(item, 'abv'))?.value).toBe(4.8)
    expect((await stored(section, 'title'))?.value).toEqual({ bg_BG: 'Раздел', en_US: 'Drinks' })
    // No item and no section was made, moved, hidden or removed.
    expect(await places()).toEqual(before)

    expect(await undo(runId)).toMatchObject({ restored: 1, restoredSections: 1, left: [] })
    expect(await stored(item, 'name', 'override')).toBeUndefined()
    expect(await stored(item, 'name')).toBeUndefined()
    expect(await stored(item, 'abv')).toBeUndefined()
    expect((await stored(section, 'title'))?.value).toEqual({ bg_BG: 'Раздел' })
    expect(await places()).toEqual(before)
  })

  it('takes out what the person may not fill in, and writes the rest of the item', async () => {
    const [both, none] = [await newItem('К2'), await newItem('К3')]
    const translator: MayFill = (column) => column !== 'abv'
    const loaded = await rowsFor([
      row(both, { 'menu_name.en_US': 'Gin', abv: '40' }),
      row(none, { abv: '40' }),
    ])
    expect(await save(await start([both, none]), loaded, translator)).toEqual([
      { kind: 'saved', itemId: both, written: ['menu_name.en_US'], notAllowed: true },
      { kind: 'unchanged', itemId: none, notAllowed: true },
    ])
    expect(await stored(both, 'abv')).toBeUndefined()
    expect(await stored(none, 'abv')).toBeUndefined()
  })

  it('writes nothing for a field the preview did not show', async () => {
    const item = await newItem('К4')
    const [seen] = await rowsFor([row(item, { abv: '40' })])
    const { abv: _, ...loaded } = (seen as FillSaveRow).loaded
    expect(await save(await start([item]), [{ ...(seen as FillSaveRow), loaded }])).toEqual([
      { kind: 'left_out', itemId: item, reason: 'changed_since' },
    ])
  })

  it('a changed price, section or POS name in the file changes nothing of the item (rule 5)', async () => {
    const item = await newItem('К5')
    const cells = {
      code: item,
      name: 'Друго име',
      section: 'Друга',
      price: '0,01',
      ...en('Only this'),
    }
    expect(await fill([row(item, cells)], [item])).toEqual([
      { kind: 'saved', itemId: item, written: ['description.en_US'] },
    ])
    const { rows } = await owner.query(
      "select field_key from restro.events where node_id = $1 and source = 'manual'",
      [item],
    )
    expect(rows).toEqual([{ field_key: 'description' }])
  })

  describe('allergens, labels and tags', () => {
    const tagsCalled = async (bg: string, venueId = scope.venueId) => {
      const { rows } = await owner.query<{ id: string }>(
        "select id from restro.tags where venue_id = $1 and label ->> 'bg_BG' = $2",
        [venueId, bg],
      )
      return rows.map(({ id }) => id)
    }
    const undo = (runId: string) =>
      undoEnrichmentRun(
        app,
        tenant,
        { venueId: scope.venueId, menuId: scope.menuId, runId, actor },
        seedAuthority(tenant, 'fill_undo', { venueId: scope.venueId }),
      )

    it('are saved, a new tag made once however often the file comes, and one Undo puts them back', async () => {
      const [a, b] = [await newItem('Л1'), await newItem('Л2')]
      await edit([set(b, 'dietary', ['vegan'])])
      const rows = [
        row(a, { allergens: 'мляко; milk', labels: 'Веган; Димно' }),
        row(b, { labels: 'димно' }, { replace: true }),
      ]
      const runId = await start([a, b])
      const loaded = await rowsFor(rows)
      const saved = await save(runId, loaded)
      expect(saved).toEqual([
        { kind: 'saved', itemId: a, written: ['allergens', 'labels'] },
        { kind: 'saved', itemId: b, written: ['labels'] },
      ])
      const made = await tagsCalled('Димно')
      expect(made).toHaveLength(1)
      expect((await stored(a, 'allergens'))?.value).toEqual(['milk'])
      expect((await stored(a, 'dietary'))?.value).toEqual(['vegan'])
      expect((await stored(a, 'tags'))?.value).toEqual(made)
      expect((await stored(b, 'tags'))?.value).toEqual(made)
      // The same batch again, then the same file as an upload of its own.
      expect(await save(runId, loaded)).toEqual(saved)
      expect(await fill(rows, [a, b])).toMatchObject([{ kind: 'unchanged' }, { kind: 'unchanged' }])
      expect(await tagsCalled('Димно')).toEqual(made)

      expect(await undo(runId)).toMatchObject({ restored: 2, left: [] })
      expect(await stored(a, 'allergens')).toBeUndefined()
      expect(await stored(a, 'tags')).toBeUndefined()
      expect((await stored(b, 'dietary'))?.value).toEqual(['vegan'])
      expect(await stored(b, 'tags')).toBeUndefined()
      // The tag stays in the venue's list, on no item.
      expect(await tagsCalled('Димно')).toEqual(made)
    })

    it('two uploads at the same moment make one tag', async () => {
      const [a, b] = [await newItem('Л3'), await newItem('Л4')]
      const rows = await rowsFor([row(a, { labels: 'Барбекю' }), row(b, { labels: 'БАРБЕКЮ' })])
      const runs = [await start([a]), await start([b])]
      const answers = await Promise.all(
        rows.map((one, at) => save(runs[at] as string, [one as FillSaveRow])),
      )
      expect(answers).toMatchObject([[{ kind: 'saved' }], [{ kind: 'saved' }]])
      const held = [(await stored(a, 'tags'))?.value, (await stored(b, 'tags'))?.value]
      expect(held[0]).toHaveLength(1)
      expect(held[1]).toEqual(held[0])
    })

    it('refuses the whole batch while an allergen’s word is unsettled, and writes nothing', async () => {
      const [a, b] = [await newItem('Л5'), await newItem('Л6')]
      const rows = await rowsFor([
        row(a, { allergens: 'мляко, чиния', labels: 'Никога' }),
        row(b, en('Fine')),
      ])
      const input = { runId: await start([a, b]), actor, rows, may, makeTags } as const
      const authority = seedAuthority(tenant, 'fill', { venueId: scope.venueId })
      const menu = await menuOf()
      const refused = { ok: false, error: 'invalid_input' }
      expect(await saveFillRows(scope, menu, input, authority)).toEqual(refused)
      // An answer to other words settles nothing.
      const beside = rows.map((one) => ({
        ...one,
        settled: [{ words: 'друго', allergens: ['nuts'] as const }],
      }))
      expect(await saveFillRows(scope, menu, { ...input, rows: beside }, authority)).toEqual(
        refused,
      )
      expect(await personEvents([a, b])).toEqual([])
      expect(await tagsCalled('Никога')).toEqual([])
      const settled = [{ words: 'чиния', allergens: ['nuts'] as const }]
      const sent = rows.map((one, at) => (at === 0 ? { ...one, settled } : one))
      expect(await save(input.runId, sent)).toMatchObject([{ kind: 'saved' }, { kind: 'saved' }])
      expect((await stored(a, 'allergens'))?.value).toEqual(['milk', 'nuts'])
    })

    it('whoever may not add tags makes none, and the known ones of the item go in', async () => {
      const [known] = await makeTags(['Познат']).then((made) => (made.ok ? made.tags : []))
      const item = await newItem('Л7')
      const tagger: MayFill = (asked) => asked !== 'new_tags'
      const rows = await rowsFor([row(item, { labels: 'Познат; Непознат' })])
      expect(await save(await start([item]), rows, tagger)).toEqual([
        { kind: 'saved', itemId: item, written: ['labels'], notAllowed: true },
      ])
      expect((await stored(item, 'tags'))?.value).toEqual([known?.id])
      expect(await tagsCalled('Непознат')).toEqual([])
    })

    it('whoever may change only labels writes no tag, and makes none', async () => {
      const item = await newItem('Л8')
      const diet: MayFill = (asked) => asked !== 'new_tags' && asked !== 'tags'
      const rows = await rowsFor([row(item, { labels: 'Халал; Чужд' })])
      expect(await save(await start([item]), rows, diet)).toEqual([
        { kind: 'saved', itemId: item, written: ['labels'], notAllowed: true },
      ])
      expect((await stored(item, 'dietary'))?.value).toEqual(['halal'])
      expect(await stored(item, 'tags')).toBeUndefined()
      expect(await tagsCalled('Чужд')).toEqual([])
    })

    it('a row that is kept makes no tag; an archived one is not brought back', async () => {
      const [old] = await makeTags(['Архивен']).then((made) => (made.ok ? made.tags : []))
      await owner.query('update restro.tags set archived_at = now() where id = $1', [old?.id])
      const [kept, other] = [await newItem('Л9'), await newItem('Л10')]
      await edit([set(kept, 'dietary', ['vegan'])])
      expect(
        await fill(
          [row(kept, { labels: 'Ненужен' }), row(other, { labels: 'архивен' })],
          [kept, other],
        ),
      ).toMatchObject([{ kind: 'unchanged' }, { kind: 'unchanged', archivedTags: ['архивен'] }])
      expect(await tagsCalled('Ненужен')).toEqual([])
      expect(await tagsCalled('Архивен')).toEqual([old?.id])
      expect(await stored(other, 'tags')).toBeUndefined()
    })

    it('a tag archived after the preview is left out, and the answer names it', async () => {
      const [old] = await makeTags(['Изчезнал']).then((made) => (made.ok ? made.tags : []))
      const item = await newItem('Л12')
      const rows = await rowsFor([row(item, { labels: 'Изчезнал; Веган' })])
      await owner.query('update restro.tags set archived_at = now() where id = $1', [old?.id])
      expect(await save(await start([item]), rows)).toEqual([
        { kind: 'saved', itemId: item, written: ['labels'], archivedTags: ['Изчезнал'] },
      ])
      expect((await stored(item, 'dietary'))?.value).toEqual(['vegan'])
      expect(await stored(item, 'tags')).toBeUndefined()
    })

    it('more than 100 new tags are refused before one is made', async () => {
      const item = await newItem('Л13')
      const names = Array.from({ length: 101 }, (_, at) => `Много ${at}`)
      const rows = await rowsFor([row(item, { labels: names.join('; ') })])
      const input = { runId: await start([item]), actor, rows, may, makeTags } as const
      const authority = seedAuthority(tenant, 'fill', { venueId: scope.venueId })
      expect(await saveFillRows(scope, await menuOf(), input, authority)).toEqual({
        ok: false,
        error: 'invalid_input',
      })
      expect(await tagsCalled('Много 0')).toEqual([])
      expect(await stored(item, 'tags')).toBeUndefined()
    })

    it('a tag of another venue is not one of this venue’s', async () => {
      const there = await findOrCreateTags(app, seedAuthority(tenant), {
        venueId: otherVenue.venueId,
        names: ['Общ'],
      })
      const item = await newItem('Л11')
      await fill([row(item, { labels: 'Общ' })], [item])
      const here = await tagsCalled('Общ')
      expect(here).toHaveLength(1)
      expect((await stored(item, 'tags'))?.value).toEqual(here)
      if (!there.ok) throw new Error(there.error)
      expect(there.tags.map(({ id }) => id)).not.toEqual(here)
    })
  })

  describe('the names of options', () => {
    /** An item with these options of the POS, a list for each group, in their order. */
    async function itemWith(name: string, ...groups: readonly (readonly string[])[]) {
      const id = await newItem(name)
      const options: string[] = []
      for (const [place, names] of groups.entries()) {
        const group = newId('nd')
        await byPos([
          { ...node(group, 'modifier_group', id), sortKey: 'end' },
          linked(group, 'option_group'),
          fromPos(group, 'name', { bg_BG: `Група ${place}` }),
        ])
        for (const own of names) options.push(await optionOf(group, own))
      }
      return { id, options }
    }
    const linked = (id: string, externalType: string) => ({
      op: 'linkSource',
      node: { id },
      link: { integration, externalType, externalId: `pos-${id}` },
    })
    const groupOf = async (option: string) => {
      const { rows } = await owner.query<{ parent_id: string }>(
        'select parent_id from restro.nodes where id = $1',
        [option],
      )
      return rows[0]?.parent_id as string
    }
    async function optionOf(group: string, name: string) {
      const id = newId('nd')
      await byPos([
        { ...node(id, 'option', group), sortKey: 'end' },
        linked(id, 'option'),
        fromPos(id, 'name', { bg_BG: name }),
      ])
      return id
    }
    const names = (text: string): FillRow => ({ 'options.en_US': text })
    const own = async (ids: readonly string[]) => {
      const all = await Promise.all(ids.map((id) => stored(id, 'name')))
      return all.map((one) => (one?.value as { en_US?: string } | undefined)?.en_US ?? null)
    }

    it('go to the options of each group in the POS’s order, and one Undo takes them back', async () => {
      const { id, options } = await itemWith('О1', ['Малка', 'Голяма'], ['С лед'])
      const before = await Promise.all(options.map((option) => stored(option, 'name', 'till')))
      const runId = await start([id])
      const rows = await rowsFor([row(id, names('Small; Large; With ice'))])
      const written = [{ kind: 'saved', itemId: id, written: ['options.en_US'] }]
      expect(await save(runId, rows)).toEqual(written)
      expect(await own(options)).toEqual(['Small', 'Large', 'With ice'])
      // Sent again after a lost answer.
      expect(await save(runId, rows)).toEqual(written)
      // The POS's own names, and how many options there are, stay as they were.
      expect(await Promise.all(options.map((option) => stored(option, 'name', 'till')))).toEqual(
        before,
      )
      const undone = await undo(runId)
      expect(undone).toMatchObject({ ok: true, left: [] })
      expect(await own(options)).toEqual([null, null, null])
    })

    it('Undo leaves the option somebody renamed after the upload, and names its item', async () => {
      const { id, options } = await itemWith('О2', ['Малка', 'Голяма'])
      const runId = await start([id])
      await save(runId, await rowsFor([row(id, names('Small; Large'))]))
      await edit([set(options[1] as string, 'name', { en_US: 'Extra large' })])
      const undone = await undo(runId)
      expect(undone).toMatchObject({ ok: true, left: [{ itemId: id, reason: 'changed_since' }] })
      expect(await own(options)).toEqual([null, 'Extra large'])
    })

    it.each<[string, (options: readonly string[], item: string) => Promise<unknown>]>([
      ['renamed', ([first]) => byPos([fromPos(first as string, 'name', { bg_BG: 'Мини' })])],
      [
        'put in another order',
        async ([first]) => {
          const parent = { id: await groupOf(first as string) }
          return edit([{ op: 'moveNode', node: { id: first }, parent, sortKey: 'a9' }])
        },
      ],
      ['added to', async ([first]) => optionOf(await groupOf(first as string), 'Средна')],
      [
        'made fewer',
        ([first]) => byPos([{ op: 'setNodeStatus', node: { id: first }, status: 'archived' }]),
      ],
    ])('writes no name when the options were %s after the preview', async (_, change) => {
      const { id, options } = await itemWith('О3', ['Малка', 'Голяма'])
      const rows = await rowsFor([row(id, { ...names('Small; Large'), ...en('Tea') })])
      await change(options, id)
      expect(await save(await start([id]), rows)).toEqual([
        { kind: 'left_out', itemId: id, reason: 'changed_since' },
      ])
      expect(await own(options)).toEqual([null, null])
      expect(await stored(id, 'description')).toBeUndefined()
    })

    it('numbers that differ write nothing without an answer, however the row was sent', async () => {
      const { id, options } = await itemWith('О4', ['Малка', 'Голяма'])
      const unanswered = await rowsFor([row(id, { ...names('Small; Large; Huge'), ...en('Tea') })])
      expect(await save(await start([id]), unanswered)).toEqual([
        { kind: 'saved', itemId: id, written: ['description.en_US'] },
      ])
      expect(await own(options)).toEqual([null, null])
      const [small, large] = options as [string, string]
      const matched = [
        {
          language: 'en_US' as const,
          options: [
            { id: small, name: 2 },
            { id: large, name: null },
          ],
        },
      ]
      expect(await fill([row(id, names('Small; Large; Huge'), { matched })], [id])).toEqual([
        { kind: 'saved', itemId: id, written: ['options.en_US'] },
      ])
      expect(await own(options)).toEqual(['Huge', null])
    })

    it('a list older than the order of the options writes nothing without an answer', async () => {
      const { id, options } = await itemWith('О7', ['Малка', 'Голяма'])
      const [small, large] = options as [string, string]
      const printed = { optionsNow: 'Малка; Голяма' }
      const parent = { id: await groupOf(small) }
      await edit([{ op: 'moveNode', node: { id: small }, parent, sortKey: 'a9' }])
      const unanswered = await rowsFor([
        row(id, { ...names('Small; Large'), ...en('Tea') }, printed),
      ])
      expect(await save(await start([id]), unanswered)).toEqual([
        { kind: 'saved', itemId: id, written: ['description.en_US'] },
      ])
      expect(await own(options)).toEqual([null, null])
      const matched = [
        {
          language: 'en_US' as const,
          options: [
            { id: small, name: 0 },
            { id: large, name: 1 },
          ],
        },
      ]
      expect(await fill([row(id, names('Small; Large'), { ...printed, matched })], [id])).toEqual([
        { kind: 'saved', itemId: id, written: ['options.en_US'] },
      ])
      expect(await own(options)).toEqual(['Small', 'Large'])
    })

    it('an item with more options than one upload takes leaves out their names alone', async () => {
      const { id, options } = await itemWith('О8', ['Малка'])
      const group = await groupOf(options[0] as string)
      await byPos(
        Array.from({ length: FILL_LIMITS.options }, () => newId('nd')).map((option) => ({
          ...node(option, 'option', group),
          sortKey: 'end',
        })),
      )
      const tea = await newItem('О9')
      const rows = await rowsFor([
        row(id, { ...names('Small'), ...en('Tea') }),
        row(tea, en('Green tea')),
      ])
      // Nothing of them goes with the row, which the request's schema would refuse with its batch.
      expect(rows[0]).not.toHaveProperty('options')
      expect(await save(await start([id, tea]), rows)).toEqual([
        { kind: 'saved', itemId: id, written: ['description.en_US'] },
        { kind: 'saved', itemId: tea, written: ['description.en_US'] },
      ])
      expect(await own(options)).toEqual([null])
    })

    it('a row without what the preview showed of the options writes none of them', async () => {
      const { id, options } = await itemWith('О5', ['Малка'])
      const rows = (await rowsFor([row(id, names('Small'))])).map(({ options: _, ...rest }) => rest)
      expect(await save(await start([id]), rows)).toEqual([
        { kind: 'left_out', itemId: id, reason: 'changed_since' },
      ])
      expect(await own(options)).toEqual([null])
    })

    it('an item left as it is takes the rest of its row, whatever became of its options', async () => {
      const { id, options } = await itemWith('О6', ['Малка'])
      const cells = { ...names('Small; Large'), ...en('Tea') }
      const rows = await rowsFor([row(id, cells, { matched: 'leave' })])
      await byPos([fromPos(options[0] as string, 'name', { bg_BG: 'Мини' })])
      expect(await save(await start([id]), rows)).toEqual([
        { kind: 'saved', itemId: id, written: ['description.en_US'] },
      ])
      expect(await own(options)).toEqual([null])
    })
  })

  describe('new attributes (#1448)', () => {
    const upload = (
      name: string,
      { guestsSee = true, en }: { guestsSee?: boolean; en?: string } = {},
    ): FillAttribute => ({
      key: newAttributeKey(),
      label: { bg_BG: name, ...(en === undefined ? {} : { en_US: en }) },
      guestsSee,
    })
    const startWith = async (
      itemId: string,
      attributes: readonly FillAttribute[],
      { at = scope, allowed = may }: { at?: FillScope; allowed?: MayFill } = {},
    ) =>
      startFillRun(
        at,
        await menuOf(at),
        { itemIds: [itemId], actor, attributes, may: allowed, makeAttribute },
        seedAuthority(tenant, 'fill', { venueId: at.venueId }),
      )
    const made = async (itemId: string, attributes: readonly FillAttribute[]) => {
      const run = await startWith(itemId, attributes)
      if (!run.ok) throw new Error(run.error)
      return run
    }
    const listed = async (name: string) =>
      (await listAttributes(app, seedCan('menu.see', tenant, scope.venueId))).filter(
        ({ label }) => label.bg_BG === name,
      )
    const undo = (runId: string) =>
      undoEnrichmentRun(
        app,
        tenant,
        { venueId: scope.venueId, menuId: scope.menuId, runId, actor },
        seedAuthority(tenant, 'fill_undo', { venueId: scope.venueId }),
      )

    it('starts over 2,000 items and their sections, each kind up to its own limit', async () => {
      const ids = (count: number) => Array.from({ length: count }, () => newId('nd'))
      const startOver = async (items: number, sections: number) => {
        const [itemIds, sectionIds] = [ids(items), ids(sections)]
        const menu = {
          ...(await menuOf()),
          items: itemIds.map((id) => ({ id })),
          menuSections: sectionIds.map((id) => ({ id })),
        } as unknown as Awaited<ReturnType<typeof menuOf>>
        const all = [...itemIds, ...sectionIds]
        return startFillRun(
          scope,
          menu,
          { itemIds: all, actor, attributes: [], may, makeAttribute },
          seedAuthority(tenant, 'fill', { venueId: scope.venueId }),
        )
      }
      expect(await startOver(2000, 30)).toMatchObject({ ok: true })
      for (const [items, sections] of [
        [2001, 1],
        [1, 2001],
      ] as const) {
        expect(await startOver(items, sections)).toEqual({ ok: false, error: 'invalid_input' })
      }
    })

    it('is made when the upload starts, its values go in, and Undo leaves it empty', async () => {
      const item = await newItem('Н1')
      const grape = upload('Сорт', { en: 'Grape' })
      // The preview alone makes nothing.
      const shown = withNewAttributes(await menuOf(), [grape], may)
      if (!shown.ok) throw new Error(shown.error)
      const cells = { [`${grape.key}.bg_BG`]: 'Мавруд', [`${grape.key}.en_US`]: 'Mavrud' }
      const [asked] = await rowsFor([row(item, cells)], shown.menu)
      expect(asked?.loaded).toMatchObject({
        [grape.key]: { manual: null, override: null, till: null },
      })
      expect(await listed('Сорт')).toEqual([])

      const run = await made(item, [grape])
      const [answer] = run.attributes
      if (!answer || !asked) throw new Error('nothing made')
      expect(answer).toMatchObject({ asked: grape.key, made: true })
      expect(await listed('Сорт')).toMatchObject([
        { key: answer.key, label: grape.label, guestsSee: true },
      ])
      const sent = keyed(asked, () => answer.key)
      expect(await save(run.runId, [sent])).toEqual([
        {
          kind: 'saved',
          itemId: item,
          written: [`${answer.key}.bg_BG`, `${answer.key}.en_US`],
        },
      ])
      expect((await stored(item, answer.key))?.value).toEqual({
        bg_BG: 'Мавруд',
        en_US: 'Mavrud',
      })
      expect(await undo(run.runId)).toMatchObject({ restored: 1, left: [], emptied: [answer.key] })
      expect(await stored(item, answer.key)).toBeUndefined()
      expect(await listed('Сорт')).toHaveLength(1)
    })

    it('the same upload sent twice, one after the other and at once, makes one', async () => {
      const item = await newItem('Н2')
      const send = () => made(item, [upload('Реколта', { en: 'Vintage' })])
      const keys = (await Promise.all([send(), send(), send()])).map((run) => run.attributes[0])
      const again = (await send()).attributes[0]
      const ours = await listed('Реколта')
      expect(ours).toHaveLength(1)
      expect([...keys, again].map((one) => one?.key)).toEqual(Array(4).fill(ours[0]?.key))
      expect(keys.filter((one) => one?.made)).toHaveLength(1)
      expect(again?.made).toBe(false)
    })

    it('a name the venue has in any language is that one, and never another’s words', async () => {
      const item = await newItem('Н3')
      const [first] = (await made(item, [upload('Изба', { en: 'Winery' })])).attributes
      const [same] = (await made(item, [upload('winery')])).attributes
      expect(same).toMatchObject({ key: first?.key, made: false })
      // Meant for staff only, it never goes under one that guests see, or the other way round.
      expect(await startWith(item, [upload('Изба', { guestsSee: false })])).toEqual({
        ok: false,
        error: 'name_taken',
      })
      // Two of one upload that are by now one and the same.
      expect(await startWith(item, [upload('Изба'), upload('Winery')])).toEqual({
        ok: false,
        error: 'name_taken',
      })
      expect(await listed('Изба')).toHaveLength(1)
    })

    it('is refused without the permission, under a name of a price, and twice in one upload', async () => {
      const item = await newItem('Н4')
      const before = await owner.query(
        'select count(*)::int as n from restro.job_runs where tenant_id = $1',
        [tenant],
      )
      const allowed: MayFill = (asked) => asked !== 'new_attributes'
      expect(await startWith(item, [upload('Почва')], { allowed })).toEqual({
        ok: false,
        error: 'not_allowed',
      })
      for (const wrong of [
        [upload('Ед. цена')],
        [upload('Почва', { en: 'Price EUR' })],
        [upload('Почва'), upload('почва')],
        [upload('')],
        [upload('Щ'.repeat(41))],
      ]) {
        expect(await startWith(item, wrong)).toEqual({ ok: false, error: 'invalid_input' })
      }
      expect(await listed('Почва')).toEqual([])
      const after = await owner.query(
        'select count(*)::int as n from restro.job_runs where tenant_id = $1',
        [tenant],
      )
      expect(after.rows).toEqual(before.rows)
    })

    it('a batch that names one of another venue, or of no venue, writes the rest of its row', async () => {
      const item = await newItem('Н5')
      const theirs = await findOrCreateAttribute(app, seedAuthority(tenant), {
        venueId: otherVenue.venueId,
        label: { bg_BG: 'Чужд' },
        guestsSee: true,
      })
      if (!theirs.ok) throw new Error(theirs.reason)
      for (const key of [theirs.attribute.key, newAttributeKey()]) {
        const cells = { [`${key}.bg_BG`]: 'attack' }
        const [sent] = await rowsFor([row(item, cells)])
        expect(await save(await start([item]), [sent as FillSaveRow])).toEqual([
          { kind: 'unchanged', itemId: item, notAllowed: true },
        ])
        expect(await stored(item, key)).toBeUndefined()
      }
    })

    it('a batch writes no price under one, whatever its column was called', async () => {
      const item = await newItem('Н6')
      const [answer] = (await made(item, [upload('Чаша')])).attributes
      const cells = { [`${answer?.key}.bg_BG`]: '12,50 лв.', ...en('Ours') }
      const rows = await rowsFor([row(item, cells)])
      expect(await save(await start([item]), rows)).toEqual([
        { kind: 'saved', itemId: item, written: ['description.en_US'] },
      ])
      expect(await stored(item, answer?.key as AttributeKey)).toBeUndefined()
    })

    it('of one that only staff see neither the name, the values nor the key is ever published', async () => {
      const item = await newItem('Н7', { price: { amount_minor: 450, currency: 'EUR' } })
      const [grape, supplier] = [
        upload('Грозде', { en: 'Grapes' }),
        upload('Вносител', { en: 'Importer', guestsSee: false }),
      ]
      const run = await made(item, [grape, supplier])
      const keys = new Map(run.attributes.map((one) => [one.asked, one.key]))
      const cells = {
        [`${grape.key}.bg_BG`]: 'Памид',
        [`${supplier.key}.bg_BG`]: 'Фирма Измислена',
        [`${supplier.key}.en_US`]: 'Made Up Ltd',
      }
      const sent = keyed(
        row(item, cells, { loaded: {} }) as FillSaveRow,
        (key) => keys.get(key) as AttributeKey,
      )
      expect(await save(run.runId, await rowsFor([sent]))).toMatchObject([{ kind: 'saved' }])
      const published = await publishMenu(app, seedAuthority(tenant, 'publish'), {
        ...{ venueId: scope.venueId, menuId: scope.menuId },
        ...{ reason: 'manual', actor },
      })
      const { rows } = await owner.query<{ body: unknown }>(
        'select * from restro.snapshots where id = $1',
        [published.snapshot.id],
      )
      const file = JSON.stringify(rows)
      expect(file).toContain('Памид')
      expect(file).toContain('Грозде')
      const secret = ['Вносител', 'Importer', 'Фирма Измислена', 'Made Up Ltd']
      for (const text of [...secret, String(keys.get(supplier.key)).slice('attr_'.length)]) {
        expect(file, text).not.toContain(text)
      }
    })
  })

  it('a portion goes over the POS’s with its value as the basis, and comes back off', async () => {
    const item = await newItem('И1', { portion: ml(330) })
    const runId = await start([item])
    await save(runId, await rowsFor([row(item, { portion: '0.5 l' }, { replace: true })]))
    expect(await stored(item, 'portion', 'override')).toMatchObject({ basis: ml(330) })
    const { venueId, menuId } = scope
    expect(
      await undoEnrichmentRun(
        app,
        tenant,
        { venueId, menuId, runId, actor },
        seedAuthority(tenant, 'fill_undo', { venueId: venueId }),
      ),
    ).toMatchObject({
      restored: 1,
      left: [],
      next: null,
    })
    expect(await stored(item, 'portion', 'override')).toBeUndefined()
    // The menu is the one the preview began with, so the same row would do the same again.
    expect(previewRows(await menuOf(), [row(item, { portion: '0.5 l' })], may)).toMatchObject([
      { cells: [{ answer: 'kept', now: '330 ml' }] },
    ])
  })

  it('a text goes over the POS’s in the language it has one, and comes back off (#1381)', async () => {
    const item = await newItem('И3', { description: { bg_BG: 'От касата' } })
    const cells: FillRow = { 'description.bg_BG': 'Наше', ...en('Ours') }
    const runId = await start([item])
    expect(await save(runId, await rowsFor([row(item, cells, { replace: true })]))).toEqual([
      { kind: 'saved', itemId: item, written: ['description.bg_BG', 'description.en_US'] },
    ])
    expect(await stored(item, 'description', 'override')).toEqual({
      value: { bg_BG: 'Наше' },
      basis: { bg_BG: 'От касата' },
    })
    expect((await stored(item, 'description'))?.value).toEqual({ en_US: 'Ours' })

    const { venueId, menuId } = scope
    expect(
      await undoEnrichmentRun(
        app,
        tenant,
        { venueId, menuId, runId, actor },
        seedAuthority(tenant, 'fill_undo', { venueId: venueId }),
      ),
    ).toMatchObject({
      restored: 1,
      left: [],
    })
    expect(await stored(item, 'description', 'override')).toBeUndefined()
    expect(await stored(item, 'description')).toBeUndefined()
  })

  it('a text of a file stays when the POS sends its own, and the next file goes over it (#1381)', async () => {
    const item = await newItem('И4')
    await fill([row(item, en('Ours'))], [item])
    await byPos([fromPos(item, 'description', { en_US: 'From the POS' })])

    const shown = previewRows(await menuOf(), [row(item, en('Crisp'))], may)
    expect(shown).toMatchObject([{ cells: [{ answer: 'kept', now: 'Ours' }] }])

    const runId = await start([item])
    const [again] = await rowsFor([row(item, en('Crisp'), { replace: true })])
    expect(await save(runId, [again as FillSaveRow])).toEqual([
      { kind: 'saved', itemId: item, written: ['description.en_US'] },
    ])
    expect(await stored(item, 'description', 'override')).toEqual({
      value: { en_US: 'Crisp' },
      basis: { en_US: 'From the POS' },
    })
    // Undo brings back the first file's text, not the one of the POS.
    const { venueId, menuId } = scope
    await undoEnrichmentRun(
      app,
      tenant,
      { venueId, menuId, runId, actor },
      seedAuthority(tenant, 'fill_undo', { venueId: venueId }),
    )
    expect(previewRows(await menuOf(), [row(item, en('Crisp'))], may)).toMatchObject([
      { cells: [{ answer: 'kept', now: 'Ours' }] },
    ])
  })

  it('a row that says what the POS says gives it the language back, and names the cell once (#1381)', async () => {
    const item = await newItem('И5', { description: { bg_BG: 'От касата', en_US: 'From the POS' } })
    const ours = { bg_BG: 'Наше', en_US: 'Ours' }
    const basis = { bg_BG: 'От касата', en_US: 'From the POS' }
    await edit([
      set(item, 'description', { en_US: 'Before' }),
      set(item, 'description', ours, { layer: 'override', basis }),
    ])
    expect(await fill([row(item, en('From the POS'), { replace: true })], [item])).toEqual([
      { kind: 'saved', itemId: item, written: ['description.en_US'] },
    ])
    expect(await stored(item, 'description')).toBeUndefined()
    expect((await stored(item, 'description', 'override'))?.value).toEqual({ bg_BG: 'Наше' })
  })

  it('leaves an item’s name "changed in the POS" as it was (#1378)', async () => {
    const item = await newItem('И2')
    const name = { value: { bg_BG: 'Нашето име' }, basis: { bg_BG: 'И2' } }
    await edit([set(item, 'name', name.value, { layer: 'override', basis: name.basis })])
    await byPos([fromPos(item, 'name', { bg_BG: 'И2 от днес' })])

    expect(await fill([row(item, en('Bitter'))], [item])).toEqual([
      { kind: 'saved', itemId: item, written: ['description.en_US'] },
    ])
    expect((await stored(item, 'description'))?.value).toEqual({ en_US: 'Bitter' })
    expect(await stored(item, 'name', 'override')).toEqual(name)
  })

  it('writes a picture with its texts when it is ready, and none of the item when it is not', async () => {
    const [ready, waiting] = [newId('as'), newId('as')]
    for (const id of [ready, waiting]) {
      await owner.query(
        `insert into restro.assets
           (id, tenant_id, origin, status, checksum, storage_key, content_type, variants)
         values ($1, $2, 'upload', 'stored', $3, 'k', 'image/png', $4::jsonb)`,
        [id, tenant, 'c'.repeat(64), id === ready ? '{"thumb":320,"card":640,"full":800}' : null],
      )
    }
    const [a, b, c] = [await newItem('Й1'), await newItem('Й2'), await newItem('Й3')]
    // An item whose own picture has no phone sizes yet: a row without a picture asks nothing of it.
    const own = await newItem('Й4')
    await edit([set(own, 'image', { asset_id: waiting, alt: {}, focal: null })])
    expect(await fill([row(own, { 'alt.en_US': 'A cup', ...en('Text') })], [own])).toEqual([
      { kind: 'saved', itemId: own, written: ['description.en_US', 'alt.en_US'] },
    ])
    const cells: FillRow = { picture: 'made-up.png', 'alt.en_US': 'A glass', ...en('With it') }
    expect(
      await fill(
        [
          row(a, cells, { asset: ready }),
          row(b, cells, { asset: waiting }),
          // A picture on its own, dropped on an item.
          row(c, { picture: 'made-up.png' }, { asset: ready }),
        ],
        [a, b, c],
      ),
    ).toEqual([
      { kind: 'saved', itemId: a, written: ['description.en_US', 'picture', 'alt.en_US'] },
      { kind: 'left_out', itemId: b, reason: 'picture_not_ready' },
      { kind: 'saved', itemId: c, written: ['picture'] },
    ])
    expect((await stored(a, 'image'))?.value).toEqual({
      asset_id: ready,
      alt: { en_US: 'A glass' },
      focal: null,
    })
    expect(await stored(b, 'description')).toBeUndefined()
    // The file's name is nobody's business once the picture is on the item (D190).
    const { rows } = await owner.query(
      `select 1 from restro.events where tenant_id = $1 and new_value::text like '%made-up%'
       union all
       select 1 from restro.job_runs r where tenant_id = $1
         and to_jsonb(r)::text ~ 'made-up|With it|A glass'`,
      [tenant],
    )
    expect(rows).toEqual([])
  })

  it('gets its own Excel file back untouched and changes nothing, whatever it holds', async () => {
    const item = await newItem('Всичко', { portion: ml(330) }, otherVenue)
    const [group, small, large] = [newId('nd'), newId('nd'), newId('nd')]
    const at = { ...otherVenue }
    const both = (bg: string, en: string) => ({ bg_BG: bg, en_US: en })
    const attribute = async (bg: string, en: string, guestsSee: boolean) => {
      const made = await findOrCreateAttribute(app, seedAuthority(tenant), {
        venueId: at.venueId,
        label: both(bg, en),
        guestsSee,
      })
      if (!made.ok) throw new Error(made.error)
      return made.attribute.key
    }
    // What a spreadsheet could take for something else, or can't hold at all.
    const awkward = ['007', '1234567890123456789', '1/2', '01.02.2027', 'TRUE', '40%', '=1+1', '-5']
    const keys: AttributeKey[] = []
    for (const [place] of awkward.entries()) {
      keys.push(await attribute(`Поле ${place}`, `Field ${place}`, place % 2 === 0))
    }
    const made = await findOrCreateTags(app, seedAuthority(tenant), {
      venueId: at.venueId,
      names: ['Домашно', 'Ново'],
    })
    if (!made.ok) throw new Error(made.error)
    await byPos([
      { ...node(group, 'modifier_group', item), sortKey: 'end' },
      { ...node(small, 'option', group), sortKey: 'end' },
      { ...node(large, 'option', group), sortKey: 'end' },
      ...(
        [
          [group, 'option_group'],
          [small, 'option'],
          [large, 'option'],
        ] as const
      ).map(([id, externalType]) => ({
        op: 'linkSource',
        node: { id },
        link: { integration, externalType, externalId: `pos-${id}` },
      })),
      fromPos(group, 'name', { bg_BG: 'Размер' }),
      fromPos(small, 'name', { bg_BG: 'Малка' }),
      fromPos(large, 'name', { bg_BG: 'Голяма' }),
    ])
    await apply(
      app,
      tenant,
      manual([
        set(item, 'name', both(`${'Дълго име '.repeat(11)}край`, 'A _x0041_ name'), {
          layer: 'override',
          basis: { bg_BG: 'Всичко' },
        }),
        set(item, 'description', both('Два\nреда\u0001', '=HYPERLINK("x")')),
        set(item, 'abv', 4.8),
        set(item, 'image', { asset_id: newId('as'), alt: both('Чаша', 'A glass'), focal: null }),
        set(item, 'allergens', ['milk', 'sulphites']),
        set(item, 'dietary', ['vegan']),
        set(
          item,
          'tags',
          made.tags.map(({ id }) => id),
        ),
        ...keys.map((key, place) => set(item, key, both(awkward[place] ?? '', 'two\nlines'))),
        set(small, 'name', both('Малка 0,3 л', 'Small')),
        set(large, 'name', both('Голяма', 'Large')),
        set(sections.get(at.menuId) ?? '', 'title', both('Раздел', 'Section')),
        // The venue's own attributes are fields only for a writer who says which venue.
      ]),
      seedAuthority(tenant, 'edit', { venueId: at.venueId }),
      { atomic: true },
    )

    const menu = await menuOf(at)
    const list = fillListOf(menu)
    const columns = Object.keys(list.items.find((one) => one.code === item) ?? {})
    const filled = [
      ...['menu_name', 'description', 'alt', 'options'].flatMap((kind) => [
        `${kind}.bg_BG`,
        `${kind}.en_US`,
      ]),
      ...['abv', 'portion', 'allergens', 'labels'],
      ...keys.flatMap((key) => [`${key}.bg_BG`, `${key}.en_US`]),
    ]
    expect(columns).toEqual(expect.arrayContaining(filled))

    const blob = await writeFillExcel(list, {
      headings: {},
      unsorted: 'Несортирани',
      yes: 'да',
      no: 'не',
      staffOnly: 'Вижда го само персоналът',
      sheets: { items: 'Артикули', sections: 'Секции', help: 'Как се попълва' },
      help: ['Празна клетка не променя нищо.'],
    })
    const read = await readFillList(new Uint8Array(await blob.arrayBuffer()))
    if (!read.ok) throw new Error(read.reason)
    const rows = (['items', 'sections'] as const).flatMap((of) => {
      const table = read[of]
      if (table === undefined) throw new Error(`no ${of}`)
      const meant = suggestColumns(table.headings, menu.languages, of, undefined, list.attributes)
      return rowsOfTable(table, meant).map((cells) => ({ cells, replace: true }))
    })
    const answers = previewRows(menu, rows, may)
    const ofSection = answers.find(
      (answer) =>
        answer.kind !== 'left_out' &&
        answer.cells.some(({ cell }) => cell === 'section_name.en_US'),
    )
    expect(ofSection).toBeDefined()
    // Every filled cell of the item came back to be compared.
    const ofItem = answers.find((answer) => 'itemId' in answer && answer.itemId === item)
    expect(ofItem?.kind === 'matched' && ofItem.cells.map(({ cell }) => cell)).toEqual(
      expect.arrayContaining(filled),
    )
    for (const answer of answers) {
      expect(answer.kind).toBe('matched')
      if (answer.kind === 'left_out') continue
      expect(answer.cells.filter((cell) => cell.answer !== 'same')).toEqual([])
    }
  })
})
