// A venue's attributes against Postgres as the restro_app role (#1447): the list's writers and who
// may use them, the values on items, other venues and organisations, and what a published file says.

import { createPool, type DbPool } from '@restro/db'
import { withTenantWrite } from '@restro/db/write'
import { sql } from 'drizzle-orm'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { seedAuthority, seedCan } from '../access/seed-authority'
import { type Attribute, isPublishedAttribute, newAttributeKey, withoutPlace } from '../attributes'
import type { ChangeSet } from '../change-set'
import { newId } from '../ids'
import type { LanguageChange } from '../languages'
import type { LocalizedText } from '../locales'
import { diffSnapshots } from '../snapshot/diff'
import { prepareMenu, prepareTenant, prepareVenue } from '../testing/prepare-venue'
import { apply } from './apply'
import { findOrCreateAttribute, listAttributes, moveAttribute, updateAttribute } from './attributes'
import { attributesWaiting } from './attributes-waiting'
import { loadDraftStamp } from './draft-stamp'
import { changeVenueLanguages } from './languages'
import { loadMenuDocument } from './load-document'
import { importMenu } from './menus'
import {
  loadCurrentSnapshot,
  loadDraft,
  loadLiveOverlay,
  loadSnapshotToServe,
  publishMenu,
  rollbackTo,
} from './publish'
import { createTag } from './tags'
import { appDatabaseUrl, cleanUp, hasDatabase, openOwnerPool, testSlug } from './test-database'

describe.skipIf(!hasDatabase)('attributes against Postgres (as the restro_app role)', () => {
  const tenant = newId('tn')
  const otherTenant = newId('tn')
  let app: DbPool
  let owner: pg.Pool
  let venue: string
  let secondVenue: string
  let otherVenue: string
  let menu: string
  let secondMenu: string
  const section = newId('nd')
  const wine = newId('nd')
  const beer = newId('nd')
  const integration = newId('in')
  const actor = 'user:us_test' as const

  const edit = (venueId = venue, tenantId = tenant) =>
    seedAuthority(tenantId, 'edit', { venueId: venueId as `vn_${string}` })
  const make = async (
    label: LocalizedText,
    { guestsSee = true, venueId = venue, tenantId = tenant } = {},
  ): Promise<Attribute> => {
    const made = await findOrCreateAttribute(app, edit(venueId, tenantId), {
      venueId,
      label,
      guestsSee,
    })
    if (!made.ok) throw new Error(made.reason)
    return made.attribute
  }
  const list = (venueId = venue, tenantId = tenant) =>
    listAttributes(app, seedCan('menu.see', tenantId, venueId))
  const names = async () => (await list()).map(({ label }) => label.bg_BG)
  const changeSet = (ops: unknown[]): ChangeSet =>
    ({
      id: newId('cs'),
      source: 'manual',
      jobId: newId('jb'),
      actor,
      observedAt: new Date().toISOString(),
      ops,
    }) as ChangeSet
  const manual = (node: string, fieldKey: string, value: unknown) => ({
    op: 'setField',
    node: { id: node },
    fieldKey,
    layer: 'manual',
    scope: 'master',
    value,
  })
  const clear = (node: string, fieldKey: string) => ({
    op: 'clearField',
    node: { id: node },
    fieldKey,
    layer: 'manual',
    scope: 'master',
  })
  const write = (ops: unknown[], venueId = venue, tenantId = tenant) =>
    apply(app, tenantId, changeSet(ops), edit(venueId, tenantId))
  const stored = async (fieldKey: string) => {
    const { rows } = await owner.query<{ node_id: string; value: unknown }>(
      'select node_id, value from restro.field_values where field_key = $1',
      [fieldKey],
    )
    return rows
  }
  const publish = async () => {
    const result = await publishMenu(
      app,
      seedAuthority(tenant, 'publish', { venueId: venue as `vn_${string}` }),
      { menuId: menu, venueId: venue, reason: 'manual', actor },
    )
    return { result, snapshot: await live() }
  }
  const live = async () =>
    (await loadCurrentSnapshot(app, seedCan('publish.see', tenant, venue), menu))?.body ?? null

  beforeAll(async () => {
    owner = openOwnerPool()
    app = createPool(appDatabaseUrl(), { applicationName: 'restro-core-attributes-tests' })
    await prepareTenant(app, { tenantId: tenant, name: 'Attributes club' })
    await prepareTenant(app, { tenantId: otherTenant, name: 'Another club' })
    const prepare = async (tenantId: string, name: string) =>
      (await prepareVenue(app, tenantId, { name, slug: testSlug(name) })).id
    venue = await prepare(tenant, 'main')
    secondVenue = await prepare(tenant, 'second')
    otherVenue = await prepare(otherTenant, 'other')
    menu = (await prepareMenu(app, tenant, venue)).id
    secondMenu = (await prepareMenu(app, tenant, secondVenue)).id
    const result = await apply(
      app,
      tenant,
      changeSet([
        {
          op: 'createNode',
          id: section,
          nodeType: 'section',
          parent: { id: menu },
          status: 'active',
          sortKey: 'end',
        },
        manual(section, 'title', { bg_BG: 'Вина', en_US: 'Wines' }),
        ...[wine, beer].flatMap((id, index) => [
          { op: 'createNode', id, nodeType: 'item', parent: null, status: 'active' },
          manual(id, 'name', { bg_BG: `Напитка ${index}`, en_US: `Drink ${index}` }),
          manual(id, 'price', { amount_minor: 500, currency: 'EUR' }),
          manual(id, 'allergens', []),
          { op: 'setPlacement', item: { id }, section: { id: section }, sortKey: 'end' },
        ]),
      ]),
      seedAuthority(tenant),
    )
    expect(result.rejected).toEqual([])
  }, 60_000)

  afterAll(async () => {
    if (owner) await cleanUp(owner, [tenant, otherTenant])
    await owner?.end()
    await app?.end()
  })

  let region: Attribute
  let supplier: Attribute
  let grape: Attribute

  describe('the list', () => {
    it('makes attributes in order, and finds one again by its name in any language', async () => {
      region = await make({ bg_BG: 'Регион', en_US: 'Region' })
      supplier = await make({ bg_BG: 'Доставчик', en_US: 'Supplier' }, { guestsSee: false })
      grape = await make({ bg_BG: 'Сорт' })
      expect(await names()).toEqual(['Регион', 'Доставчик', 'Сорт'])
      const again = await findOrCreateAttribute(app, edit(), {
        venueId: venue,
        label: { bg_BG: ' region ' },
        guestsSee: false,
      })
      // What it finds stays as it was, who sees it included.
      expect(again).toEqual({ ok: true, attribute: region, made: false })
    })

    it('makes one attribute when the same upload is sent many times at once', async () => {
      const results = await Promise.all(
        Array.from({ length: 6 }, () =>
          findOrCreateAttribute(app, edit(), {
            venueId: venue,
            label: { bg_BG: 'Реколта' },
            guestsSee: true,
          }),
        ),
      )
      const keys = new Set(results.map((result) => (result.ok ? result.attribute.key : null)))
      expect(keys.size).toBe(1)
      expect(results.filter((result) => result.ok && result.made)).toHaveLength(1)
      expect((await names()).filter((name) => name === 'Реколта')).toHaveLength(1)
    })

    it('renames, translates and says who sees it, under the same key', async () => {
      const renamed = await updateAttribute(app, edit(), {
        venueId: venue,
        key: grape.key,
        label: { bg_BG: 'Сорт грозде', en_US: 'Grape' },
      })
      expect(renamed).toMatchObject({
        ok: true,
        attribute: {
          key: grape.key,
          label: { bg_BG: 'Сорт грозде', en_US: 'Grape' },
          guestsSee: true,
        },
      })
      const hidden = await updateAttribute(app, edit(), {
        venueId: venue,
        key: grape.key,
        guestsSee: false,
      })
      expect(hidden).toMatchObject({
        ok: true,
        attribute: { label: { bg_BG: 'Сорт грозде', en_US: 'Grape' }, guestsSee: false },
      })
      await updateAttribute(app, edit(), { venueId: venue, key: grape.key, guestsSee: true })
    })

    it('names two people give in two languages at once both stay, and an empty one goes', async () => {
      const name = (label: LocalizedText | Record<string, string>) =>
        updateAttribute(app, edit(), { venueId: venue, key: region.key, label })
      const nameNow = async () => (await list()).find(({ key }) => key === region.key)?.label
      await Promise.all([name({ bg_BG: 'Район' }), name({ en_US: 'Area' })])
      expect(await nameNow()).toEqual({ bg_BG: 'Район', en_US: 'Area' })
      await name({ bg_BG: 'Регион', en_US: '' })
      expect(await nameNow()).toEqual({ bg_BG: 'Регион' })
      await name({ en_US: 'Region' })
      expect(await name({ bg_BG: '' })).toMatchObject({ error: 'default_language_missing' })
      expect(await name({ de_DE: 'Region' })).toMatchObject({ error: 'language_not_enabled' })
      expect(await nameNow()).toEqual(region.label)
    })

    it('keeps the name in a language taken off the venue’s list, and can be renamed without it', async () => {
      const languages = (change: LanguageChange) =>
        changeVenueLanguages(app, seedAuthority(tenant), { venueId: venue, change })
      const name = (label: LocalizedText) =>
        updateAttribute(app, edit(), { venueId: venue, key: region.key, label })
      await languages({ kind: 'add', language: 'fr_FR' })
      expect((await name({ fr_FR: 'Région' })).ok).toBe(true)
      await languages({ kind: 'remove', language: 'fr_FR' })
      expect(await name({ bg_BG: 'Област' })).toMatchObject({
        ok: true,
        attribute: { label: { bg_BG: 'Област', en_US: 'Region', fr_FR: 'Région' } },
      })
      expect((await name({ bg_BG: 'Регион' })).ok).toBe(true)
      await owner.query('update restro.attributes set label = $1 where key = $2', [
        JSON.stringify(region.label),
        region.key,
      ])
    })

    it('can’t be given the name of another one, in any language', async () => {
      for (const label of [{ bg_BG: ' сорт  ГРОЗДЕ ' }, { en_US: 'Grape' }, { en_US: 'Реколта' }]) {
        expect(
          await updateAttribute(app, edit(), { venueId: venue, key: region.key, label }),
        ).toMatchObject({ ok: false, error: 'name_taken' })
      }
      // Its own name again, in other letters, is a rename like any other.
      const own = (bg_BG: string) =>
        updateAttribute(app, edit(), { venueId: venue, key: region.key, label: { bg_BG } })
      expect((await own('РЕГИОН')).ok).toBe(true)
      expect((await own('Регион')).ok).toBe(true)
    })

    it('moves one, and refuses a place that is not there', async () => {
      const move = (position: unknown, key: string = grape.key) =>
        moveAttribute(app, edit(), { venueId: venue, key, position })
      expect((await move({ before: region.key })).ok).toBe(true)
      expect(await names()).toEqual(['Сорт грозде', 'Регион', 'Доставчик', 'Реколта'])
      expect((await move('end')).ok).toBe(true)
      expect(await names()).toEqual(['Регион', 'Доставчик', 'Реколта', 'Сорт грозде'])
      expect(await move({ before: newAttributeKey() })).toMatchObject({
        error: 'unknown_attribute',
      })
      expect(await move('end', newAttributeKey())).toMatchObject({ error: 'unknown_attribute' })
      expect(await move('middle')).toMatchObject({ error: 'invalid_input' })
    })

    it('refuses a name without the main language, in one the venue lacks, or too long', async () => {
      const asked = (label: unknown) =>
        findOrCreateAttribute(app, edit(), { venueId: venue, label, guestsSee: true })
      expect(await asked({ en_US: 'Body' })).toMatchObject({ error: 'default_language_missing' })
      expect(await asked({ bg_BG: 'Тяло', de_DE: 'Körper' })).toMatchObject({
        error: 'language_not_enabled',
      })
      expect(await asked({ bg_BG: 'x'.repeat(41) })).toMatchObject({ error: 'invalid_input' })
      expect(await list()).toHaveLength(4)
    })

    it('refuses a name that says it is a price, in any of its languages (D220)', async () => {
      const asked = (label: LocalizedText) =>
        findOrCreateAttribute(app, edit(), { venueId: venue, label, guestsSee: false })
      for (const label of [
        { bg_BG: 'Ед. цена' },
        { bg_BG: 'Бутилка', en_US: 'Price EUR' },
        { bg_BG: 'Чаша €' },
      ]) {
        expect(await asked(label)).toMatchObject({ ok: false, error: 'price_name' })
      }
      expect(await list()).toHaveLength(4)
    })

    it('says "the menus changed" once for a change, and not for one that changes nothing', async () => {
      const traced: unknown[] = []
      const trace = async (_tx: unknown, change: unknown) => void traced.push(change)
      const same = { venueId: venue, key: region.key, label: region.label, guestsSee: true }
      await updateAttribute(app, edit(), same, trace)
      expect(traced).toEqual([])
      await updateAttribute(app, edit(), { ...same, guestsSee: false }, trace)
      await updateAttribute(app, edit(), same, trace)
      expect(traced).toEqual([
        { venueId: venue, what: 'menus' },
        { venueId: venue, what: 'menus' },
      ])
    })
  })

  describe('another venue and another organisation', () => {
    it('a name made at two venues gives two attributes, each with its own key', async () => {
      const here = await list()
      const there = await make({ bg_BG: 'Регион' }, { venueId: secondVenue })
      expect(here.map(({ key }) => key)).not.toContain(there.key)
      expect(await list()).toEqual(here)
      expect(await list(secondVenue)).toEqual([there])
    })

    it('two organisations may hold one key, each its own; one organisation holds it once', async () => {
      const copyTo = (tenantId: string, venueId: string) =>
        withTenantWrite(app, tenantId, (tx) =>
          tx.execute(sql`insert into restro.attributes
            (key, tenant_id, venue_id, label, guests_see, sort_key)
            values (${region.key}, ${tenantId}, ${venueId}, '{"bg_BG": "Чужд"}', true, 'a0')`),
        )
      await copyTo(otherTenant, otherVenue)
      await expect(copyTo(tenant, secondVenue)).rejects.toMatchObject({
        cause: { constraint: 'attributes_pkey' },
      })
      const ours = (await list()).find(({ key }) => key === region.key)
      expect(ours?.label).toEqual({ bg_BG: 'Регион', en_US: 'Region' })
      const [theirs] = await list(otherVenue, otherTenant)
      expect(theirs).toMatchObject({ key: region.key, label: { bg_BG: 'Чужд' } })
      // Renaming one leaves the other as it is.
      await updateAttribute(app, edit(otherVenue, otherTenant), {
        venueId: otherVenue,
        key: region.key,
        label: { bg_BG: 'Още по-чужд' },
      })
      expect((await list()).find(({ key }) => key === region.key)).toEqual(ours)
    })

    it('nobody reads or changes an attribute through another venue', async () => {
      for (const venueId of [secondVenue, otherVenue]) {
        const changed = await updateAttribute(app, edit(venueId), {
          venueId,
          key: supplier.key,
          guestsSee: true,
        })
        expect(changed.ok).toBe(false)
      }
      expect(await list(otherVenue, tenant)).toEqual([])
      expect((await list()).find(({ key }) => key === supplier.key)).toEqual(supplier)
    })
  })

  describe('a value on an item', () => {
    it('is kept for an attribute of this venue, and refused for every other', async () => {
      const [theirs] = await list(secondVenue)
      const foreign = await make(
        { bg_BG: 'Само тяхно' },
        { venueId: otherVenue, tenantId: otherTenant },
      )
      const result = await write([
        manual(wine, region.key, { bg_BG: 'Мелник', en_US: 'Melnik' }),
        manual(wine, theirs?.key ?? '', { bg_BG: 'а' }),
        manual(wine, foreign.key, { bg_BG: 'б' }),
        manual(wine, newAttributeKey(), { bg_BG: 'в' }),
        manual(section, region.key, { bg_BG: 'г' }),
        manual(wine, region.key, { bg_BG: 'x'.repeat(201) }),
      ])
      expect(result.applied).toBe(1)
      expect(result.rejected.map(({ code }) => code)).toEqual([
        'unknown_field',
        'unknown_field',
        'unknown_field',
        'unknown_field',
        'V1',
      ])
      expect(await stored(region.key)).toEqual([
        { node_id: wine, value: { bg_BG: 'Мелник', en_US: 'Melnik' } },
      ])
      expect(await stored(foreign.key)).toEqual([])
    })

    it('cannot be taken away through another venue, or written by nobody’s', async () => {
      const through = await write([clear(wine, region.key)], secondVenue)
      expect(through.rejected.map(({ code }) => code)).toEqual(['unknown_field'])
      const nowhere = await apply(
        app,
        tenant,
        changeSet([manual(wine, region.key, { bg_BG: 'Друго' })]),
        seedAuthority(tenant),
      )
      expect(nowhere.rejected.map(({ code }) => code)).toEqual(['unknown_field'])
      expect(await stored(region.key)).toHaveLength(1)
    })

    it('is undone the way any other is: the old value back, or none', async () => {
      const before = { bg_BG: 'Мелник', en_US: 'Melnik' }
      await write([
        { ...manual(wine, region.key, { bg_BG: 'Сливен' }), expected: before },
        manual(beer, region.key, { bg_BG: 'Русе' }),
      ])
      await write([
        { ...manual(wine, region.key, before), expected: { bg_BG: 'Сливен' } },
        { ...clear(beer, region.key), expected: { bg_BG: 'Русе' } },
      ])
      expect(await stored(region.key)).toEqual([{ node_id: wine, value: before }])
    })
  })

  describe('the published file', () => {
    it('has the attributes guests see in the venue’s order, and nothing of the others', async () => {
      const secret = 'Складът на Ивайло'
      const tag = await createTag(app, edit(), { venueId: venue, label: { bg_BG: 'Избрано' } })
      expect(tag.ok).toBe(true)
      const result = await write([
        manual(wine, grape.key, { bg_BG: 'Мавруд', en_US: 'Mavrud' }),
        manual(wine, supplier.key, { bg_BG: secret, en_US: 'Ivaylo warehouse' }),
        // A staff-only value may say what a tag is called; that is no reason to stop the menu.
        manual(beer, supplier.key, { bg_BG: 'Избрано' }),
      ])
      expect(result.rejected).toEqual([])
      const { result: published, snapshot } = await publish()
      expect(published.status).toBe('published')
      const types = Object.entries(snapshot?.field_types ?? {}).filter(([key]) =>
        isPublishedAttribute(key),
      )
      // Grape was moved to the end; the unused "Реколта" between them is not in the file.
      expect(types.map(([key]) => withoutPlace(key))).toEqual([region.key, grape.key])
      expect(types.map(([, type]) => type.label)).toEqual([
        { bg_BG: 'Регион', en_US: 'Region' },
        { bg_BG: 'Сорт грозде', en_US: 'Grape' },
      ])

      const overlay = await loadLiveOverlay(app, tenant, { menuId: menu, venueId: venue })
      const { rows } = await owner.query<{ body: string }>(
        'select body::text from restro.snapshots where tenant_id = $1',
        [tenant],
      )
      const bytes = [
        ...rows.map(({ body }) => body),
        JSON.stringify(snapshot),
        JSON.stringify(overlay),
      ]
      expect(bytes.length).toBeGreaterThan(2)
      for (const text of bytes) {
        for (const hidden of [secret, 'Ivaylo', 'Доставчик', 'Supplier', supplier.key.slice(5)]) {
          expect(text).not.toContain(hidden)
        }
      }
    })

    it('a staff-only change publishes nothing new; letting guests see it does, at the next publish', async () => {
      await write([manual(beer, supplier.key, { bg_BG: 'Друг доставчик' })])
      expect((await publish()).result.status).toBe('unchanged')
      await updateAttribute(app, edit(), { venueId: venue, key: supplier.key, guestsSee: true })
      expect(JSON.stringify(await live())).not.toContain('Друг доставчик')
      const { result, snapshot } = await publish()
      expect(result.status).toBe('published')
      expect(JSON.stringify(snapshot)).toContain('Друг доставчик')
      await updateAttribute(app, edit(), { venueId: venue, key: supplier.key, guestsSee: false })
      expect(JSON.stringify((await publish()).snapshot)).not.toContain('Друг доставчик')
    })

    it('a change of the list moves the draft’s stamp, and a move is a change outside the items', async () => {
      const can = seedCan('publish.see', tenant, venue)
      const before = await loadDraftStamp(app, can, menu)
      await moveAttribute(app, edit(), {
        venueId: venue,
        key: grape.key,
        position: { before: region.key },
      })
      expect((await loadDraftStamp(app, can, menu)).inputs).not.toBe(before.inputs)
      const { snapshot } = await loadDraft(app, can, menu)
      const diff = diffSnapshots(await live(), snapshot)
      expect(diff).toMatchObject({ otherChanged: [], areas: ['tags'], total: 1 })
    })

    it('leaves out a name and a value in a language guests do not see', async () => {
      const languages = (change: LanguageChange) =>
        changeVenueLanguages(app, seedAuthority(tenant), { venueId: venue, change })
      await languages({ kind: 'add', language: 'de_DE' })
      const body = await make({ bg_BG: 'Тяло', de_DE: 'Körper' })
      await write([manual(wine, body.key, { bg_BG: 'Плътно', de_DE: 'Voll' })])
      const text = JSON.stringify((await publish()).snapshot)
      expect(text).toContain('Плътно')
      expect(text).not.toContain('Körper')
      expect(text).not.toContain('Voll')
      await languages({ kind: 'show', language: 'de_DE', shown: true })
      expect(JSON.stringify((await publish()).snapshot)).toMatch(/Körper.*Voll|Voll.*Körper/)
    })
  })

  it('knows which attributes guests start or stop seeing with the next publish', async () => {
    const waiting = async () => [
      ...(await attributesWaiting(app, seedCan('menu.see', tenant, venue))),
    ]
    const show = (key: string, guestsSee: boolean) =>
      updateAttribute(app, edit(), { venueId: venue, key, guestsSee })
    await publish()
    expect(await waiting()).toEqual([])
    await show(region.key, false)
    await show(supplier.key, true)
    expect((await waiting()).sort()).toEqual([region.key, supplier.key].sort())
    await show(supplier.key, false)
    await publish()
    expect(await waiting()).toEqual([])
    // One no item has: a publish changes nothing for guests, whoever sees it.
    const unused = await make({ bg_BG: 'Никъде' })
    expect(await waiting()).toEqual([])
    await show(unused.key, false)
    // A menu that can't be published as it is still loses what staff alone see now.
    await show(region.key, true)
    await publish()
    await show(region.key, false)
    const visible = (value: boolean) =>
      write([wine, beer].map((node) => manual(node, 'visible', value)))
    await visible(false)
    await expect(publish()).rejects.toMatchObject({ code: 'no_visible_items' })
    expect(await waiting()).toEqual([region.key])
    await write([wine, beer].map((node) => clear(node, 'visible')))
    await show(region.key, true)
    expect(await waiting()).toEqual([])
    expect([...(await attributesWaiting(app, seedCan('menu.see', tenant, secondVenue)))]).toEqual(
      [],
    )
  })

  describe('going back to an older version', () => {
    const goBack = (snapshotId: string) =>
      rollbackTo(app, edit(), { menuId: menu, venueId: venue, snapshotId, actor })
    const show = (guestsSee: boolean) =>
      updateAttribute(app, edit(), { venueId: venue, key: supplier.key, guestsSee })
    /** What the worker writes to the store for guests, as text. */
    const served = async () =>
      JSON.stringify(
        (await loadSnapshotToServe(app, tenant, { menuId: menu, venueId: venue }))?.body,
      )
    const versions = async () =>
      (
        await owner.query<{ id: string; reason: string; restores: string | null; body: string }>(
          `select id, reason, restores_snapshot_id as restores, body::text from restro.snapshots
            where menu_id = $1 and venue_id = $2 order by version desc`,
          [menu, venue],
        )
      ).rows
    const secret = 'Друг доставчик'

    it('serves it without an attribute only staff see now, and leaves the older file as it was', async () => {
      await show(true)
      const older = (await publish()).result.snapshot
      expect(await served()).toContain(secret)
      await show(false)
      await publish()
      const before = (await versions()).length

      const result = await goBack(older.id)
      expect(result.status).toBe('rolled_back')
      const text = await served()
      for (const hidden of [secret, 'Доставчик', 'Supplier', supplier.key.slice(5)]) {
        expect(text).not.toContain(hidden)
      }
      // The rest of the older file is there, and the attributes guests see with it.
      expect(text).toContain('Плътно')
      expect(JSON.parse(text).snapshot).toMatchObject({
        id: result.snapshot.id,
        version: older.version + 2,
      })

      // Two rows: the version guests have now, and the record of going back to it.
      const [record, copy, ...rest] = await versions()
      expect(rest).toHaveLength(before)
      expect(record).toMatchObject({ reason: 'rollback', restores: copy?.id, body: null })
      expect(copy).toMatchObject({ id: result.snapshot.id, reason: 'manual' })
      expect(rest.find(({ id }) => id === older.id)?.body).toContain(secret)

      // Asked again, guests already have it.
      expect((await goBack(older.id)).status).toBe('unchanged')
      expect(await versions()).toHaveLength(before + 2)
    })

    it('serves the older file itself once guests may see all of it again', async () => {
      const older = (await versions()).find(({ body }) => body?.includes(secret))
      await show(true)
      expect((await goBack(older?.id ?? '')).snapshot.id).toBe(older?.id)
      expect(await served()).toContain(secret)
      await show(false)
      expect((await publish()).result.status).toBe('published')
    })
  })

  it('a text like a POS id stops no publish where guests see it typed, and does everywhere else', async () => {
    const vintage = (await list()).find(({ label }) => label.bg_BG === 'Реколта')?.key ?? ''
    await owner.query(
      `insert into restro.integrations (id, tenant_id, kind, host) values ($1, $2, 'barsy', 'ids.test')`,
      [integration, tenant],
    )
    await owner.query(
      `insert into restro.source_links (tenant_id, node_id, integration_id, external_type, external_id)
       values ($1, $2, $3, 'category', '2019')`,
      [tenant, section, integration],
    )
    await write([
      manual(wine, vintage, { bg_BG: '2019' }),
      // Staff alone see this one; the file's own keys say the same.
      manual(beer, supplier.key, { bg_BG: 'name', en_US: 'full' }),
    ])
    const { result, snapshot } = await publish()
    expect(result.status).toBe('published')
    expect(JSON.stringify(snapshot)).toContain('"2019"')
    await write([manual(wine, 'description', { bg_BG: '2019' })])
    await expect(publish()).rejects.toMatchObject({ code: 'unsafe_snapshot' })
    await write([clear(wine, 'description')])
  })

  it('a copy of the menu into another venue leaves the values out, as it does the tags', async () => {
    const imported = await importMenu(
      app,
      tenant,
      { fromVenueId: venue, fromMenuId: menu, toVenueId: secondVenue, name: 'Copied', actor },
      seedAuthority(tenant, 'copy', {
        venueId: secondVenue as `vn_${string}`,
        fromVenueId: venue as `vn_${string}`,
      }),
    )
    expect(imported.ok).toBe(true)
    if (!imported.ok) return
    expect(imported.result.rejected).toEqual([])
    const copy = await loadMenuDocument(app, tenant, imported.menu.id)
    expect(copy.nodes.filter((node) => node.type === 'item')).toHaveLength(2)
    expect(copy.values.filter((value) => value.fieldKey.startsWith('attr_'))).toEqual([])
    expect(secondMenu).not.toBe(imported.menu.id)
  })
})
