// A text typed by staff stays when the POS sends its own (#1381), against Postgres as the
// restro_app role: for every text the POS owns and staff can translate, ours is shown per language
// and the node is marked; a language nobody typed follows the POS; "keep ours" and "take the
// POS's" settle one language without touching the others; a read that did not bring a text, and
// losing the POS link, change nothing guests read.

import { createPool, type DbPool, events, fieldValues, withTenant } from '@restro/db'
import { withTenantWrite } from '@restro/db/write'
import { and, asc, eq, sql } from 'drizzle-orm'
import type pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { seedAuthority, seedCan } from '../access/seed-authority'

import { type ChangeSet, ChangeSetSchema } from '../change-set'
import { sha256Hex } from '../hash'
import { type NodeId, newId } from '../ids'
import type { LocalizedText } from '../locales'
import { resolve } from '../resolve'
import { VENUE_MENU_TEMPLATE } from '../templates/venue-menu'
import { prepareMenu, prepareTenant, prepareVenue } from '../testing/prepare-venue'
import { apply } from './apply'
import { findOrCreateAttribute, listAttributes } from './attributes'
import { loadMenuDocument } from './load-document'
import type { ProvisionedMenu } from './provision'
import { appDatabaseUrl, cleanUp, hasDatabase, openOwnerPool, testSlug } from './test-database'

type Kind = 'item' | 'section' | 'modifier_group' | 'option'

describe.skipIf(!hasDatabase)('a text typed by staff stays (as the restro_app role)', () => {
  const tenant = newId('tn')
  const integration = newId('in')
  const staff = 'user:us_waiter'
  const pos = `till:${integration}`
  const TYPES: Record<Kind, string> = {
    item: 'article',
    section: 'category',
    modifier_group: 'supplement_group',
    option: 'supplement',
  }
  let app: DbPool
  let owner: pg.Pool
  let venueId: string
  let menu: ProvisionedMenu
  /** Fresh, POS-linked nodes for each test. */
  let ids: Record<Kind, string>
  let records: Record<Kind, string>

  async function run(source: string, ops: unknown[]) {
    const changeSet = ChangeSetSchema.parse({
      id: newId('cs'),
      source,
      jobId: newId('jb'),
      actor: source === 'manual' ? staff : `integration:${integration}`,
      observedAt: new Date().toISOString(),
      ops,
    }) as ChangeSet
    const result = await apply(app, tenant, changeSet, seedAuthority(tenant))
    expect(result.rejected).toEqual([])
    return result
  }
  const link = (kind: Kind) => ({ integration, externalType: TYPES[kind], externalId: ids[kind] })
  const posText = (kind: Kind, fieldKey: string, value: LocalizedText) => ({
    op: 'setField',
    node: { link: link(kind) },
    fieldKey,
    layer: 'till',
    scope: 'master',
    value,
    sourceRecordId: records[kind],
    mappingVersion: 1,
  })
  /** A read of the POS that brings one text. */
  const read = (kind: Kind, fieldKey: string, value: LocalizedText) =>
    run(pos, [posText(kind, fieldKey, value)])
  const ours = (kind: Kind, fieldKey: string, layer: string, value: unknown, extra = {}) => ({
    op: 'setField',
    node: { id: ids[kind] },
    fieldKey,
    layer,
    scope: 'master',
    value,
    ...extra,
  })
  /** What staff type for a language the POS does not hold. */
  const type = (kind: Kind, fieldKey: string, value: LocalizedText) =>
    run('manual', [ours(kind, fieldKey, 'manual', value)])

  async function resolvedNode(kind: Kind) {
    const resolved = resolve(VENUE_MENU_TEMPLATE, await loadMenuDocument(app, tenant, menu.id), {
      venueScope: `venue:${venueId}`,
      locales: ['bg_BG', 'en_US', 'de_DE'],
      now: new Date().toISOString(),
    })
    const id = ids[kind] as NodeId
    const node = {
      item: resolved.items[id],
      section: resolved.sections.find((section) => section.id === id),
      modifier_group: resolved.modifierGroups[id],
      option: resolved.options[id],
    }[kind]
    if (!node) throw new Error(`${kind} is not in the resolved menu`)
    return node
  }
  /** What guests read of a field, and whether the field is marked. */
  async function shown(kind: Kind, fieldKey: string) {
    const node = await resolvedNode(kind)
    return {
      text: node.fields[fieldKey]?.value as LocalizedText | null,
      marked: node.issues.some(
        (issue) => issue.code === 'stale_override' && issue.fieldKey === fieldKey,
      ),
    }
  }
  /** The languages of ours whose original changed since they were written (D24). */
  const toReview = async (kind: Kind, fieldKey: string) =>
    (await resolvedNode(kind)).issues.flatMap((issue) =>
      issue.code === 'translation_review' && issue.fieldKey === fieldKey ? [issue.locale] : [],
    )
  const rowsOf = (kind: Kind, fieldKey: string) =>
    withTenant(app, tenant, (tx) =>
      tx
        .select()
        .from(fieldValues)
        .where(and(eq(fieldValues.nodeId, ids[kind]), eq(fieldValues.fieldKey, fieldKey)))
        .orderBy(asc(fieldValues.layer)),
    )
  const eventsOf = (kind: Kind, fieldKey: string) =>
    withTenant(app, tenant, (tx) =>
      tx
        .select()
        .from(events)
        .where(and(eq(events.nodeId, ids[kind]), eq(events.fieldKey, fieldKey)))
        .orderBy(asc(events.seq)),
    )

  beforeAll(async () => {
    owner = openOwnerPool()
    app = createPool(appDatabaseUrl(), { applicationName: 'restro-core-staff-texts-tests' })
    await prepareTenant(app, { tenantId: tenant, name: 'Staff texts test club' })
    venueId = (
      await prepareVenue(app, tenant, {
        name: 'Main',
        slug: testSlug('staff-texts'),
        defaultLocale: 'bg_BG',
        enabledLocales: ['bg_BG', 'en_US', 'de_DE'],
      })
    ).id
    menu = await prepareMenu(app, tenant, venueId)
    await withTenantWrite(app, tenant, (tx) =>
      tx.execute(sql`
        insert into restro.integrations (id, tenant_id, kind, host)
        values (${integration}, ${tenant}, 'barsy', 'demo.example')`),
    )
  })

  afterAll(async () => {
    if (owner) await cleanUp(owner, [tenant])
    await owner?.end()
    await app?.end()
  })

  beforeEach(async () => {
    ids = {
      item: newId('nd'),
      section: newId('nd'),
      modifier_group: newId('nd'),
      option: newId('nd'),
    }
    records = {
      item: newId('sr'),
      section: newId('sr'),
      modifier_group: newId('sr'),
      option: newId('sr'),
    }
    const kinds = Object.keys(TYPES) as Kind[]
    await withTenantWrite(app, tenant, async (tx) => {
      for (const kind of kinds) {
        await tx.execute(sql`
          insert into restro.source_records
            (id, tenant_id, integration_id, external_type, external_id, scope, content_hash, raw,
             payload)
          values (${records[kind]}, ${tenant}, ${integration}, ${TYPES[kind]}, ${ids[kind]},
                  'master', ${sha256Hex(records[kind])}, '{}', '{}'::jsonb)`)
      }
    })
    const node = (kind: Kind, parent: string | null) => [
      {
        op: 'createNode',
        id: ids[kind],
        nodeType: kind,
        parent: parent === null ? null : { id: parent },
        status: 'active',
      },
      { op: 'linkSource', node: { id: ids[kind] }, link: link(kind) },
    ]
    await run(pos, [
      ...node('section', menu.id),
      ...node('item', null),
      ...node('modifier_group', ids.item),
      ...node('option', ids.modifier_group),
      { op: 'setPlacement', item: { id: ids.item }, section: { id: ids.section }, sortKey: 'end' },
      posText('section', 'title', { bg_BG: 'Супи' }),
      posText('item', 'name', { bg_BG: 'Супа' }),
      posText('modifier_group', 'name', { bg_BG: 'Добавки' }),
      posText('option', 'name', { bg_BG: 'Крутони' }),
    ])
  })

  it.each([
    ['item', 'name'],
    ['item', 'description'],
    ['section', 'title'],
    ['section', 'description'],
    ['modifier_group', 'name'],
    ['option', 'name'],
  ] as const)('%s %s: a read that brings its own text leaves ours, marked', async (kind, key) => {
    await read(kind, key, { bg_BG: 'От ПОС' })
    await type(kind, key, { de_DE: 'Unser Text' })
    expect(await shown(kind, key)).toEqual({
      text: { bg_BG: 'От ПОС', de_DE: 'Unser Text' },
      marked: false,
    })

    await read(kind, key, { bg_BG: 'От ПОС', de_DE: 'Kassentext', en_US: 'POS text' })
    expect(await shown(kind, key)).toEqual({
      text: { bg_BG: 'От ПОС', de_DE: 'Unser Text', en_US: 'POS text' },
      marked: true,
    })
    // A read never writes into our layer.
    const manual = (await rowsOf(kind, key)).find((row) => row.layer === 'manual')
    expect(manual).toMatchObject({ value: { de_DE: 'Unser Text' }, actor: staff })
  })

  it('a language nobody typed takes the POS’s text and follows its changes', async () => {
    await type('item', 'name', { de_DE: 'Tagessuppe' })
    await read('item', 'name', { bg_BG: 'Супа', de_DE: 'Suppe', en_US: 'Soup' })
    await read('item', 'name', { bg_BG: 'Супа', de_DE: 'Suppe', en_US: 'Soup of the day' })
    expect((await shown('item', 'name')).text).toEqual({
      bg_BG: 'Супа',
      de_DE: 'Tagessuppe',
      en_US: 'Soup of the day',
    })
  })

  it('keeping ours in one language clears the mark until the POS changes that language', async () => {
    await type('item', 'name', { de_DE: 'Tagessuppe', en_US: 'Our soup' })
    const both = { bg_BG: 'Супа', de_DE: 'Suppe', en_US: 'Soup' }
    await read('item', 'name', both)
    const keep = (text: LocalizedText, locale: string, basis: LocalizedText) =>
      run('manual', [ours('item', 'name', 'override', text, { basis, basisLocales: [locale] })])

    await keep({ de_DE: 'Tagessuppe' }, 'de_DE', both)
    // The English text is still waiting for a person.
    expect((await shown('item', 'name')).marked).toBe(true)
    await keep({ de_DE: 'Tagessuppe', en_US: 'Our soup' }, 'en_US', both)
    const kept = { bg_BG: 'Супа', de_DE: 'Tagessuppe', en_US: 'Our soup' }
    expect(await shown('item', 'name')).toEqual({ text: kept, marked: false })
    expect((await eventsOf('item', 'name')).at(-1)).toMatchObject({
      layer: 'override',
      actor: staff,
    })

    // The same read again, and one that changes a language ours does not cover: no new mark.
    await read('item', 'name', both)
    expect((await shown('item', 'name')).marked).toBe(false)
    await read('item', 'name', { ...both, bg_BG: 'Супа на деня' })
    expect(await shown('item', 'name')).toEqual({
      text: { ...kept, bg_BG: 'Супа на деня' },
      marked: false,
    })
    // The POS changes its German text again.
    await read('item', 'name', { ...both, bg_BG: 'Супа на деня', de_DE: 'Suppe des Tages' })
    expect(await shown('item', 'name')).toEqual({
      text: { ...kept, bg_BG: 'Супа на деня' },
      marked: true,
    })
  })

  it('taking the POS’s text in one language leaves the review flag of another (D24)', async () => {
    await type('item', 'name', { de_DE: 'Tagessuppe', en_US: 'Our soup' })
    await read('item', 'name', { bg_BG: 'Супа на деня', de_DE: 'Suppe' })
    expect((await shown('item', 'name')).marked).toBe(true)
    expect(await toReview('item', 'name')).toEqual(['en_US'])

    // German is the POS's again; nobody has looked at the English text.
    await type('item', 'name', { en_US: 'Our soup' })
    expect(await shown('item', 'name')).toEqual({
      text: { bg_BG: 'Супа на деня', de_DE: 'Suppe', en_US: 'Our soup' },
      marked: false,
    })
    expect(await toReview('item', 'name')).toEqual(['en_US'])
    expect((await eventsOf('item', 'name')).at(-1)).toMatchObject({
      layer: 'manual',
      actor: staff,
      oldValue: { de_DE: 'Tagessuppe', en_US: 'Our soup' },
      newValue: { en_US: 'Our soup' },
    })
    // Typing the English text is looking at it.
    await type('item', 'name', { en_US: 'Our soup of the day' })
    expect(await toReview('item', 'name')).toEqual([])
  })

  it('a read that did not bring the text neither raises nor clears a mark (rule 6)', async () => {
    await type('item', 'name', { de_DE: 'Tagessuppe' })
    await read('section', 'title', { bg_BG: 'Супи', de_DE: 'Suppen' })
    expect((await shown('item', 'name')).marked).toBe(false)
    await read('item', 'name', { bg_BG: 'Супа', de_DE: 'Suppe' })
    await read('section', 'title', { bg_BG: 'Супи', de_DE: 'Unsere Suppen' })
    expect(await shown('item', 'name')).toEqual({
      text: { bg_BG: 'Супа', de_DE: 'Tagessuppe' },
      marked: true,
    })
  })

  it('no read of the POS touches an attribute or its value (#1447)', async () => {
    const edit = seedAuthority(tenant, 'edit', { venueId })
    const label = { bg_BG: 'Регион' }
    const made = await findOrCreateAttribute(app, edit, { venueId, label, guestsSee: true })
    if (!made.ok) throw new Error(made.reason)
    const { key } = made.attribute
    const value = { bg_BG: 'Мелник', en_US: 'Melnik' }
    const typed = ChangeSetSchema.parse({
      ...{ id: newId('cs'), source: 'manual', jobId: newId('jb'), actor: staff },
      ...{ observedAt: new Date().toISOString(), ops: [ours('item', key, 'manual', value)] },
    }) as ChangeSet
    expect((await apply(app, tenant, typed, edit)).rejected).toEqual([])

    await read('item', 'name', { bg_BG: 'Нова супа', en_US: 'New soup' })
    await read('item', 'description', { bg_BG: 'От ПОС' })
    await run(pos, [
      { op: 'setNodeStatus', node: { link: link('item') }, status: 'hidden' },
      { op: 'setNodeStatus', node: { link: link('item') }, status: 'active' },
    ])
    expect(await rowsOf('item', key)).toMatchObject([{ layer: 'manual', value, actor: staff }])
    expect(await listAttributes(app, seedCan('menu.see', tenant, venueId))).toEqual([
      made.attribute,
    ])
  })

  it('an item that loses its POS link reads the same in every language', async () => {
    await type('item', 'name', { de_DE: 'Tagessuppe', en_US: 'Our soup' })
    await read('item', 'name', { bg_BG: 'Супа', de_DE: 'Suppe', en_US: 'Soup' })
    await type('item', 'description', { de_DE: 'Mit Brot' })
    await read('item', 'description', { bg_BG: 'С хляб', de_DE: 'Brot' })
    await run('manual', [
      ours('item', 'name', 'override', { en_US: 'House soup' }, { basis: { en_US: 'Soup' } }),
    ])
    const name = (await shown('item', 'name')).text
    const description = (await shown('item', 'description')).text
    expect(name).toEqual({ bg_BG: 'Супа', de_DE: 'Tagessuppe', en_US: 'House soup' })
    expect(description).toEqual({ bg_BG: 'С хляб', de_DE: 'Mit Brot' })

    await run('manual', [{ op: 'unlinkSource', node: { id: ids.item }, link: link('item') }])
    expect((await rowsOf('item', 'name')).map((row) => row.layer)).toEqual(['manual', 'override'])
    expect((await shown('item', 'name')).text).toEqual(name)
    expect((await shown('item', 'description')).text).toEqual(description)
  })

  it('a language leaves an override whose POS text is gone, and the reference stays (#1165)', async () => {
    const soup = { bg_BG: 'Супа', de_DE: 'Suppe', en_US: 'Soup' }
    await read('item', 'name', soup)
    const both = { de_DE: 'Tagessuppe', en_US: 'House soup' }
    await run('manual', [ours('item', 'name', 'override', both, { basis: soup })])
    await run(pos, [
      {
        op: 'clearField',
        node: { link: link('item') },
        fieldKey: 'name',
        layer: 'till',
        scope: 'master',
      },
    ])

    const save = (basisLocales: string[]) =>
      apply(
        app,
        tenant,
        ChangeSetSchema.parse({
          id: newId('cs'),
          source: 'manual',
          jobId: newId('jb'),
          actor: staff,
          observedAt: new Date().toISOString(),
          ops: [
            ours(
              'item',
              'name',
              'override',
              { de_DE: 'Tagessuppe' },
              {
                basis: {},
                basisLocales,
                expected: both,
              },
            ),
          ],
        }) as ChangeSet,
        seedAuthority(tenant),
      )
    // A save that says it saw the POS's German text is still checked against the POS's value.
    expect((await save(['de_DE'])).rejected).toMatchObject([{ code: 'stale_value' }])
    expect((await save([])).rejected).toEqual([])
    const override = (await rowsOf('item', 'name')).find((row) => row.layer === 'override')
    expect(override).toMatchObject({ value: { de_DE: 'Tagessuppe' }, basis: soup })
  })
})
