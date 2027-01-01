// The item sheet's reads and saves against a real Postgres, as the restro_app role: where each
// kind of edit lands (manual, override with a basis, per-language translation), what is locked,
// revert / keep / take barsy's, the picture, the history and tenant isolation (brief S2-06b).

import type { AssetStore } from '@restro/assets'
import { type ChangeSet, type LanguageChange, newId } from '@restro/core'
import {
  apply,
  archiveTag,
  changeVenueLanguages,
  createMenu,
  createTag,
  deleteMenu,
  findOrCreateAttribute,
  type ProvisionedMenu,
} from '@restro/core/apply'
import { prepareMenu, prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { seedAuthority, seedCan } from '@restro/core/seed-authority'
import { createPool, type DbPool, events, fieldValues, withTenant } from '@restro/db'
import { and, asc, eq } from 'drizzle-orm'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { makePng } from '../../../../../packages/assets/src/test-images'
import { storeImage } from '../assets/upload'
import { appDatabaseUrl, hasDatabase, openOwnerPool, testSlug } from '../test-database'
import { tillLabelOfKind } from '../till-label'
import {
  loadHistory,
  loadItemSheet,
  type SheetScope,
  type SheetServices,
  saveItem,
  undoItemSave,
} from './service'
import {
  confirmTranslation,
  keepOverride,
  revertField,
  saveField,
  saveTranslation,
} from './test-saves'
import type { ItemSheetData, SaveItemInput, SheetField, SheetResult } from './types'

// Whether pay-first can take effect at the venue (paying and a POS that opens a bill) is core's
// own test (pay-first-route.test.ts); here, only that the sheet follows its answer.
const payFirst = vi.hoisted(() => ({ possible: false }))
vi.mock('@restro/core/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@restro/core/service')>()),
  payFirstPossibleAt: async () => payFirst.possible,
}))

class MemoryStore implements AssetStore {
  readonly objects = new Map<string, Uint8Array>()
  async put(key: string, bytes: Uint8Array) {
    this.objects.set(key, bytes)
  }
  async getUrl(key: string, ttl: number) {
    return `memory://${key}?ttl=${ttl}`
  }
  async get(key: string) {
    return this.objects.get(key) ?? null
  }
  async delete(key: string) {
    this.objects.delete(key)
  }
}

const eur = (amountMinor: number) => ({ amount_minor: amountMinor, currency: 'EUR' })

describe.skipIf(!hasDatabase)('the item sheet against Postgres (as the restro_app role)', () => {
  const tenant = newId('tn')
  const otherTenant = newId('tn')
  const integration = newId('in')
  const userId = 'usertest0123456789abcdefghijklmn'
  let app: DbPool
  let owner: pg.Pool
  let venueId: string
  let otherVenueId: string
  let menu: ProvisionedMenu
  let record: string
  const store = new MemoryStore()
  const services: SheetServices = {
    store,
    userNames: async (ids) => new Map(ids.map((id) => [id, 'Anna Test'])),
  }
  const actor = { userId, account: `user:${userId}` as const, authority: seedAuthority(tenant) }

  const section = newId('nd')
  const linked = newId('nd')
  const handMade = newId('nd')
  const busy = newId('nd')
  const pictured = newId('nd')

  const scopeOf = (itemId: string, overrides: Partial<SheetScope> = {}): SheetScope => ({
    pool: app,
    tenantId: tenant,
    venueId,
    itemId,
    see: seedCan('menu.see', overrides.tenantId ?? tenant, overrides.venueId ?? venueId),
    ...overrides,
  })
  const sheet = async (itemId: string): Promise<ItemSheetData> => {
    const data = await loadItemSheet(scopeOf(itemId), services)
    if (!data) throw new Error('sheet not found')
    return data
  }
  const field = (data: ItemSheetData, key: string): SheetField => {
    const found = data.fields.find((candidate) => candidate.key === key)
    if (!found) throw new Error(`no field ${key}`)
    return found
  }
  const okData = (result: SheetResult): ItemSheetData => {
    if (!result.ok) throw new Error(`save failed: ${result.error} ${result.detail ?? ''}`)
    return result.data
  }
  const storedRow = async (nodeId: string, fieldKey: string, layer: string) =>
    (
      await withTenant(app, tenant, (tx) =>
        tx
          .select()
          .from(fieldValues)
          .where(
            and(
              eq(fieldValues.nodeId, nodeId),
              eq(fieldValues.fieldKey, fieldKey),
              eq(fieldValues.layer, layer),
            ),
          ),
      )
    )[0]

  function changeSet(source: string, ops: unknown[]): ChangeSet {
    return {
      id: newId('cs'),
      source,
      jobId: newId('jb'),
      actor: source === 'manual' ? 'user:us_test' : `integration:${integration}`,
      observedAt: new Date().toISOString(),
      ops,
    } as ChangeSet
  }
  const tillField = (fieldKey: string, value: unknown, scope = 'master') => ({
    op: 'setField',
    node: { link: { integration, externalType: 'article', externalId: 'article-1' } },
    fieldKey,
    layer: 'till',
    scope,
    value,
    sourceRecordId: record,
    mappingVersion: 1,
  })
  /** What a later pull of the article does: barsy's own values change. */
  const barsyChanges = (fieldKey: string, value: unknown) =>
    apply(
      app,
      tenant,
      changeSet(`till:${integration}`, [tillField(fieldKey, value)]),
      seedAuthority(tenant),
    )

  beforeAll(async () => {
    owner = openOwnerPool()
    app = createPool(appDatabaseUrl(), { applicationName: 'restro-web-item-sheet-tests' })
    await prepareTenant(app, { tenantId: tenant, name: 'Item sheet test club' })
    await prepareTenant(app, { tenantId: otherTenant, name: 'Another club' })
    venueId = (await prepareVenue(app, tenant, { name: 'Main', slug: testSlug('main') })).id
    otherVenueId = (await prepareVenue(app, otherTenant, { name: 'Other', slug: testSlug('main') }))
      .id
    await owner.query(
      `insert into restro.integrations (id, tenant_id, kind, host) values ($1, $2, 'barsy', 'demo.example')`,
      [integration, tenant],
    )
    menu = await prepareMenu(app, tenant, venueId)
    record = newId('sr')
    await owner.query(
      `insert into restro.source_records
         (id, tenant_id, integration_id, external_type, external_id, scope, content_hash, raw, payload)
       values ($1, $2, $3, 'article', 'article-1', 'master', $4, '{}', '{}'::jsonb)`,
      [record, tenant, integration, 'a'.repeat(64)],
    )
    await apply(
      app,
      tenant,
      changeSet(`till:${integration}`, [
        {
          op: 'createNode',
          id: section,
          nodeType: 'section',
          parent: { id: menu.id },
          status: 'active',
        },
        { op: 'createNode', id: linked, nodeType: 'item', parent: null, status: 'active' },
        {
          op: 'linkSource',
          node: { id: linked },
          link: { integration, externalType: 'article', externalId: 'article-1' },
        },
        tillField('name', { bg_BG: 'Негрони' }),
        tillField('price', eur(1250), `venue:${venueId}`),
        tillField('for_sale', true, `venue:${venueId}`),
        tillField('visible', true),
        tillField('allergens', ['gluten']),
        tillField('portion', { value: 80, unit: 'ml' }),
        { op: 'setPlacement', item: { id: linked }, section: { id: section }, sortKey: 'end' },
        { op: 'createNode', id: handMade, nodeType: 'item', parent: null, status: 'active' },
        { op: 'createNode', id: busy, nodeType: 'item', parent: null, status: 'active' },
        { op: 'createNode', id: pictured, nodeType: 'item', parent: null, status: 'active' },
      ]),
      seedAuthority(tenant),
    )
  })

  afterAll(async () => {
    await app?.end()
    if (owner) {
      const tenants = [tenant, otherTenant]
      for (const table of [
        'events',
        'field_values',
        'placement_removals',
        'placements',
        'source_links',
        'menus',
        'nodes',
        'attributes',
        'source_records',
        'assets',
        'integrations',
        'tags',
        'venues',
      ]) {
        await owner.query(`delete from restro.${table} where tenant_id = any($1)`, [tenants])
      }
      await owner.query('delete from restro.tenants where id = any($1)', [tenants])
      await owner.end()
    }
  })

  describe('reading', () => {
    it("shows every item field in template order with the resolver's provenance", async () => {
      const data = await sheet(linked)
      // No paying here: the payment mode could not take effect, so it is left out (D122 §8).
      expect(data.fields.map((f) => f.key)).toEqual([
        'name',
        'description',
        'price',
        'image',
        'allergens',
        'dietary',
        'portion',
        'abv',
        'tags',
        'availability',
        'internal_note',
        'order_mode',
        'for_sale',
        'visible',
      ])
      expect(data).toMatchObject({
        title: 'Негрони',
        linkedToTill: true,
        tillLabel: tillLabelOfKind('barsy'),
        linkState: 'active',
        defaultLocale: 'bg_BG',
        enabledLocales: ['bg_BG', 'en_US'],
        currency: 'EUR',
        timezone: 'Europe/Sofia',
        image: null,
      })
      expect(field(data, 'name')).toMatchObject({ provenance: 'till', access: { kind: 'edit' } })
      expect(field(data, 'description')).toMatchObject({ provenance: 'none', value: null })
      expect(field(data, 'order_mode')).toMatchObject({ provenance: 'none', value: 'orderable' })
    })

    it('shows the payment mode, after the order mode, where pay-first can take effect (#113)', async () => {
      payFirst.possible = true
      try {
        const keys = (await sheet(linked)).fields.map((f) => f.key)
        expect(keys).toContain('payment_mode')
        expect(keys.indexOf('payment_mode')).toBeGreaterThan(keys.indexOf('order_mode'))
        // The venue's item default, for "Same as the venue" (#218): on the bill until it's set.
        expect((await sheet(linked)).payFirstDefault).toBe('on_bill')
      } finally {
        payFirst.possible = false
      }
    })

    it('locks the price of a linked item: "Change this in barsy"', async () => {
      const price = field(await sheet(linked), 'price')
      expect(price).toMatchObject({
        provenance: 'locked',
        value: eur(1250),
        access: { kind: 'readonly', reason: 'locked_to_till' },
      })
    })

    it('does not edit the flags from here, and points the image at the Media tab', async () => {
      const data = await sheet(linked)
      expect(field(data, 'visible').access).toEqual({ kind: 'readonly', reason: 'composer_toggle' })
      expect(field(data, 'for_sale').access).toEqual({
        kind: 'readonly',
        reason: 'sold_out_control',
      })
      expect(field(data, 'image').access).toEqual({ kind: 'media' })
    })

    it("lists the resolver's issues for the item, with the missing English name among them", async () => {
      const issues = (await sheet(linked)).issues
      expect(issues).toContainEqual({
        code: 'V7',
        severity: 'warning',
        fieldKey: 'name',
        locale: 'en_US',
      })
    })

    it('works with every listed language, and warns only about the ones guests see (D218)', async () => {
      const change = (change: LanguageChange) =>
        changeVenueLanguages(app, seedAuthority(tenant), { venueId, change })
      await change({ kind: 'add', language: 'de_DE' })
      await change({ kind: 'show', language: 'en_US', shown: false })
      try {
        const data = await sheet(linked)
        expect(data.enabledLocales).toEqual(['bg_BG', 'en_US', 'de_DE'])
        const names = data.translations.find((row) => row.fieldKey === 'name')
        expect(names?.cells.de_DE).toMatchObject({ text: null, editable: true })
        expect(data.issues.filter((issue) => issue.code === 'V7')).toEqual([])
        // A translation can be finished before guests see it.
        okData(
          await saveTranslation(scopeOf(linked), services, actor, {
            fieldKey: 'name',
            locale: 'de_DE',
            text: 'Negroni',
          }),
        )
        okData(
          await saveTranslation(scopeOf(linked), services, actor, {
            fieldKey: 'name',
            locale: 'de_DE',
            text: null,
          }),
        )
      } finally {
        await change({ kind: 'remove', language: 'de_DE' })
        await change({ kind: 'show', language: 'en_US', shown: true })
      }
    })

    it("builds the translation grid: barsy's language is read-only, the missing one editable", async () => {
      const row = (await sheet(linked)).translations.find((r) => r.fieldKey === 'name')
      expect(row?.cells.bg_BG).toMatchObject({
        text: 'Негрони',
        provenance: 'till',
        editable: false,
        missing: false,
        ourText: null,
      })
      expect(row?.cells.en_US).toMatchObject({
        text: null,
        provenance: 'none',
        editable: true,
        missing: true,
        review: false,
      })
      const description = (await sheet(linked)).translations.find(
        (r) => r.fieldKey === 'description',
      )
      expect(description?.cells.bg_BG?.editable).toBe(true)
    })

    it('opens an item that no section places, and a hand-made one', async () => {
      const data = await sheet(handMade)
      expect(data).toMatchObject({
        linkedToTill: false,
        tillLabel: '',
        linkState: 'none',
        visible: false,
      })
      expect(data.issues.map((issue) => issue.code)).toContain('V3')
    })

    it('answers null for an item, a venue or a tenant that is not there', async () => {
      expect(await loadItemSheet(scopeOf(newId('nd')), services)).toBeNull()
      expect(await loadItemSheet(scopeOf(section), services)).toBeNull()
      expect(await loadItemSheet(scopeOf(linked, { venueId: otherVenueId }), services)).toBeNull()
      expect(await loadItemSheet(scopeOf(linked, { venueId: 'vn_nope' }), services)).toBeNull()
      expect(
        await loadItemSheet(
          scopeOf(linked, { tenantId: otherTenant, venueId: otherVenueId }),
          services,
        ),
      ).toBeNull()
    })

    it('answers null when the proof is of another venue or another organisation', async () => {
      const sibling = (await prepareVenue(app, tenant, { name: 'Two', slug: testSlug('two') })).id
      const see = seedCan('menu.see', tenant, venueId)
      for (const at of [{ venueId: sibling }, { tenantId: otherTenant, venueId: otherVenueId }]) {
        expect(await loadItemSheet(scopeOf(linked, { ...at, see }), services)).toBeNull()
      }
    })
  })

  describe('saving', () => {
    it('writes a builder-owned field to the manual layer: the badge becomes "Owned here"', async () => {
      const data = okData(
        await saveField(scopeOf(linked), services, actor, {
          fieldKey: 'description',
          value: { bg_BG: 'Горчив и свеж' },
        }),
      )
      expect(field(data, 'description')).toMatchObject({
        provenance: 'owned',
        layer: 'manual',
        value: { bg_BG: 'Горчив и свеж' },
        canRevert: false,
      })
      const row = await storedRow(linked, 'description', 'manual')
      expect(row).toMatchObject({ source: 'manual', actor: `user:${userId}`, valid: true })
      expect(row?.jobId).toMatch(/^jb_/)
    })

    it('saves tags as ids of the venue’s tags in the manual layer, and refuses any other (S3-06)', async () => {
      const made = await createTag(app, seedAuthority(tenant), {
        venueId,
        label: { bg_BG: 'Фирмено' },
      })
      const archived = await createTag(app, seedAuthority(tenant), {
        venueId,
        label: { bg_BG: 'Старо' },
      })
      if (!made.ok || !archived.ok) throw new Error('the tags were not created')
      await archiveTag(app, seedAuthority(tenant), { venueId, id: archived.tag.id })

      const data = okData(
        await saveField(scopeOf(handMade), services, actor, {
          fieldKey: 'tags',
          value: [made.tag.id],
        }),
      )
      expect(field(data, 'tags')).toMatchObject({
        provenance: 'owned',
        layer: 'manual',
        value: [made.tag.id],
      })
      expect((await storedRow(handMade, 'tags', 'manual'))?.value).toEqual([made.tag.id])

      // Free text, an unknown id and an archived tag are refused by apply(): nothing is saved.
      for (const value of [['signature'], [newId('tg')], [made.tag.id, archived.tag.id]]) {
        const result = await saveField(scopeOf(handMade), services, actor, {
          fieldKey: 'tags',
          value,
        })
        expect(result).toMatchObject({ ok: false, error: 'refused', detail: 'unknown_tag' })
      }
      expect((await storedRow(handMade, 'tags', 'manual'))?.value).toEqual([made.tag.id])

      // Taking the last tag off clears the value.
      const cleared = okData(
        await saveField(scopeOf(handMade), services, actor, { fieldKey: 'tags', value: null }),
      )
      expect(field(cleared, 'tags')).toMatchObject({ provenance: 'none', value: null })
      expect(await storedRow(handMade, 'tags', 'manual')).toBeUndefined()
    })

    it("an override of a barsy-owned field keeps barsy's value as its basis; revert removes it", async () => {
      const overridden = okData(
        await saveField(scopeOf(linked), services, actor, {
          fieldKey: 'allergens',
          value: ['gluten', 'milk'],
        }),
      )
      expect(field(overridden, 'allergens')).toMatchObject({
        provenance: 'overridden',
        layer: 'override',
        value: ['gluten', 'milk'],
        canRevert: true,
        canKeep: false,
        tillValue: ['gluten'],
      })
      expect((await storedRow(linked, 'allergens', 'override'))?.basis).toEqual(['gluten'])
      // Our own layer was not touched.
      expect(await storedRow(linked, 'allergens', 'manual')).toBeUndefined()

      const reverted = okData(
        await revertField(scopeOf(linked), services, actor, { fieldKey: 'allergens' }),
      )
      expect(field(reverted, 'allergens')).toMatchObject({
        provenance: 'till',
        value: ['gluten'],
        canRevert: false,
      })
      expect(await storedRow(linked, 'allergens', 'override')).toBeUndefined()
      // Reverting again has nothing to revert.
      expect(
        await revertField(scopeOf(linked), services, actor, { fieldKey: 'allergens' }),
      ).toEqual({
        ok: false,
        error: 'nothing_to_revert',
      })
    })

    it("a stale override can be kept (new basis) or replaced by barsy's value", async () => {
      await saveField(scopeOf(linked), services, actor, {
        fieldKey: 'portion',
        value: { value: 90, unit: 'ml' },
      })
      expect(field(await sheet(linked), 'portion').provenance).toBe('overridden')

      await barsyChanges('portion', { value: 100, unit: 'ml' })
      const stale = field(await sheet(linked), 'portion')
      expect(stale).toMatchObject({
        provenance: 'stale',
        value: { value: 90, unit: 'ml' },
        canKeep: true,
        canRevert: true,
        tillValue: { value: 100, unit: 'ml' },
      })
      expect((await sheet(linked)).issues).toContainEqual(
        expect.objectContaining({ code: 'stale_override', fieldKey: 'portion' }),
      )

      const kept = okData(
        await keepOverride(scopeOf(linked), services, actor, { fieldKey: 'portion' }),
      )
      expect(field(kept, 'portion')).toMatchObject({
        provenance: 'overridden',
        value: { value: 90, unit: 'ml' },
      })
      expect((await storedRow(linked, 'portion', 'override'))?.basis).toEqual({
        value: 100,
        unit: 'ml',
      })

      await barsyChanges('portion', { value: 110, unit: 'ml' })
      expect(field(await sheet(linked), 'portion').provenance).toBe('stale')
      const taken = okData(
        await revertField(scopeOf(linked), services, actor, { fieldKey: 'portion' }),
      )
      expect(field(taken, 'portion')).toMatchObject({
        provenance: 'till',
        value: { value: 110, unit: 'ml' },
      })
    })

    it('refuses the price of a linked item and changes nothing', async () => {
      const before = await loadHistory(scopeOf(linked), services)
      expect(
        await saveField(scopeOf(linked), services, actor, { fieldKey: 'price', value: eur(999) }),
      ).toEqual({ ok: false, error: 'locked' })
      expect(await storedRow(linked, 'price', 'manual')).toBeUndefined()
      expect(await storedRow(linked, 'price', 'override')).toBeUndefined()
      expect((await loadHistory(scopeOf(linked), services)).entries).toHaveLength(
        before.entries.length,
      )
    })

    it('refuses what is not edited from the sheet (the flags), and a photo that is none', async () => {
      for (const fieldKey of ['visible', 'for_sale']) {
        expect(
          await saveField(scopeOf(linked), services, actor, { fieldKey, value: false }),
        ).toEqual({ ok: false, error: 'read_only' })
      }
      expect(
        await saveField(scopeOf(linked), services, actor, { fieldKey: 'image', value: false }),
      ).toEqual({ ok: false, error: 'invalid_value' })
    })

    it('refuses a value of the wrong shape without keeping a rejected row', async () => {
      expect(
        await saveField(scopeOf(linked), services, actor, { fieldKey: 'abv', value: 'strong' }),
      ).toEqual({ ok: false, error: 'invalid_value' })
      expect(
        await saveField(scopeOf(linked), services, actor, { fieldKey: 'abv', value: 140 }),
      ).toEqual({ ok: false, error: 'invalid_value' })
      expect(
        await saveField(scopeOf(linked), services, actor, {
          fieldKey: 'allergens',
          value: ['gluten', 'kryptonite'],
        }),
      ).toEqual({ ok: false, error: 'invalid_value' })
      expect(await storedRow(linked, 'abv', 'manual')).toBeUndefined()
      expect(
        await saveField(scopeOf(linked), services, actor, { fieldKey: 'nope', value: 1 }),
      ).toEqual({ ok: false, error: 'not_found' })
    })

    it('clearing a value removes it', async () => {
      okData(await saveField(scopeOf(linked), services, actor, { fieldKey: 'abv', value: 24 }))
      const data = okData(
        await saveField(scopeOf(linked), services, actor, { fieldKey: 'abv', value: null }),
      )
      expect(field(data, 'abv')).toMatchObject({ provenance: 'none', value: null })
      expect(await storedRow(linked, 'abv', 'manual')).toBeUndefined()
    })

    it('a hand-made item takes a manual price', async () => {
      const data = okData(
        await saveField(scopeOf(handMade), services, actor, {
          fieldKey: 'price',
          value: eur(900),
        }),
      )
      expect(field(data, 'price')).toMatchObject({
        provenance: 'owned',
        value: eur(900),
        access: { kind: 'edit' },
      })
    })

    it('refuses a save based on a value someone changed since the sheet loaded (#829)', async () => {
      const scope = scopeOf(handMade)
      okData(await saveField(scope, services, actor, { fieldKey: 'abv', value: 12 }))
      const opened = await sheet(handMade)
      const abv = field(opened, 'abv').loaded
      const description = field(opened, 'description').loaded
      expect(abv).toEqual({ manual: 12, override: null, till: null })
      // Someone else saves both fields from their own sheet, opened at the same time.
      okData(await saveField(scope, services, actor, { fieldKey: 'abv', value: 14, loaded: abv }))
      okData(
        await saveTranslation(scope, services, actor, {
          fieldKey: 'description',
          locale: 'en_US',
          text: 'Theirs',
          loaded: description,
        }),
      )
      // This sheet's saves, based on what it loaded, are refused and change nothing.
      expect(
        await saveField(scope, services, actor, { fieldKey: 'abv', value: 30, loaded: abv }),
      ).toEqual({ ok: false, error: 'stale_value' })
      expect(
        await saveTranslation(scope, services, actor, {
          fieldKey: 'description',
          locale: 'en_US',
          text: 'Mine',
          loaded: description,
        }),
      ).toEqual({ ok: false, error: 'stale_value' })
      expect((await storedRow(handMade, 'abv', 'manual'))?.value).toBe(14)
      expect((await storedRow(handMade, 'description', 'manual'))?.value).toEqual({
        en_US: 'Theirs',
      })
      // Reloaded, the sheet's next save is based on the current value and goes in.
      const again = field(await sheet(handMade), 'abv').loaded
      okData(await saveField(scope, services, actor, { fieldKey: 'abv', value: 30, loaded: again }))
      expect((await storedRow(handMade, 'abv', 'manual'))?.value).toBe(30)
    })

    it('refuses a save over a till value that moved since the sheet loaded, and stores nothing (#1165)', async () => {
      const item = newId('nd')
      const tillPortion = (value: number) => ({
        op: 'setField',
        node: { id: item },
        fieldKey: 'portion',
        layer: 'till',
        scope: 'master',
        value: { value, unit: 'ml' },
        sourceRecordId: record,
        mappingVersion: 1,
      })
      const sync = (value: number) =>
        apply(
          app,
          tenant,
          changeSet(`till:${integration}`, [tillPortion(value)]),
          seedAuthority(tenant),
        )
      await apply(
        app,
        tenant,
        changeSet(`till:${integration}`, [
          { op: 'createNode', id: item, nodeType: 'item', parent: null, status: 'active' },
          {
            op: 'linkSource',
            node: { id: item },
            link: { integration, externalType: 'article', externalId: item },
          },
          tillPortion(80),
        ]),
        seedAuthority(tenant),
      )
      const scope = scopeOf(item)
      const loaded = field(await sheet(item), 'portion').loaded
      expect(loaded).toEqual({ manual: null, override: null, till: { value: 80, unit: 'ml' } })
      // A sync moves the till's portion while the sheet is open on 80 ml.
      await sync(100)
      const ours = { value: 50, unit: 'ml' }
      expect(
        await saveField(scope, services, actor, { fieldKey: 'portion', value: ours, loaded }),
      ).toEqual({ ok: false, error: 'stale_value' })
      expect(await storedRow(item, 'portion', 'override')).toBeUndefined()

      // Reloaded, the save goes in over the till's value the sheet now shows.
      const again = field(await sheet(item), 'portion').loaded
      okData(
        await saveField(scope, services, actor, {
          fieldKey: 'portion',
          value: ours,
          loaded: again,
        }),
      )
      expect(await storedRow(item, 'portion', 'override')).toMatchObject({
        value: ours,
        basis: { value: 100, unit: 'ml' },
      })

      // Clearing our override from a sheet that showed an older till value is refused too.
      const withOurs = field(await sheet(item), 'portion').loaded
      await sync(110)
      expect(
        await saveField(scope, services, actor, {
          fieldKey: 'portion',
          value: null,
          loaded: withOurs,
        }),
      ).toEqual({ ok: false, error: 'stale_value' })
      expect((await storedRow(item, 'portion', 'override'))?.value).toEqual(ours)
    })
  })

  describe('display name and translations (D24)', () => {
    it('a new language is a manual translation, not an override', async () => {
      const data = okData(
        await saveTranslation(scopeOf(linked), services, actor, {
          fieldKey: 'name',
          locale: 'en_US',
          text: 'Negroni',
        }),
      )
      const row = data.translations.find((r) => r.fieldKey === 'name')
      expect(row?.cells.en_US).toMatchObject({
        text: 'Negroni',
        provenance: 'owned',
        ourText: 'Negroni',
        editable: true,
        missing: false,
      })
      expect(row?.cells.bg_BG?.provenance).toBe('till')
      expect((await storedRow(linked, 'name', 'manual'))?.value).toEqual({ en_US: 'Negroni' })
      expect(await storedRow(linked, 'name', 'override')).toBeUndefined()
    })

    it('refuses a language the venue has not enabled, and a field that is not text', async () => {
      expect(
        await saveTranslation(scopeOf(linked), services, actor, {
          fieldKey: 'name',
          locale: 'de_DE',
          text: 'Negroni',
        }),
      ).toEqual({ ok: false, error: 'invalid_value' })
      expect(
        await saveTranslation(scopeOf(linked), services, actor, {
          fieldKey: 'abv',
          locale: 'en_US',
          text: 'x',
        }),
      ).toEqual({ ok: false, error: 'read_only' })
    })

    it("flags our translation for review once barsy's name changes after it (D24), and it stays live", async () => {
      await barsyChanges('name', { bg_BG: 'Негрони Бианко' })
      const data = await sheet(linked)
      const cell = data.translations.find((r) => r.fieldKey === 'name')?.cells.en_US
      expect(cell).toMatchObject({ text: 'Negroni', review: true })
      expect(data.issues).toContainEqual(
        expect.objectContaining({ code: 'translation_review', fieldKey: 'name', locale: 'en_US' }),
      )
      // Saving the translation again (changed) clears the flag.
      const edited = okData(
        await saveTranslation(scopeOf(linked), services, actor, {
          fieldKey: 'name',
          locale: 'en_US',
          text: 'Negroni Bianco',
        }),
      )
      expect(edited.translations.find((r) => r.fieldKey === 'name')?.cells.en_US?.review).toBe(
        false,
      )
    })

    it("the Details editor splits one edit: barsy's language overridden, a new one manual; revert keeps ours", async () => {
      const data = okData(
        await saveField(scopeOf(linked), services, actor, {
          fieldKey: 'name',
          value: { bg_BG: 'Негрони Класик', en_US: 'Negroni Classic' },
        }),
      )
      expect(field(data, 'name')).toMatchObject({
        provenance: 'overridden',
        value: { bg_BG: 'Негрони Класик', en_US: 'Negroni Classic' },
        localeProvenance: { bg_BG: 'overridden', en_US: 'owned' },
        canRevert: true,
      })
      expect(await storedRow(linked, 'name', 'override')).toMatchObject({
        value: { bg_BG: 'Негрони Класик' },
        basis: { bg_BG: 'Негрони Бианко' },
      })
      expect((await storedRow(linked, 'name', 'manual'))?.value).toEqual({
        en_US: 'Negroni Classic',
      })

      const reverted = okData(
        await revertField(scopeOf(linked), services, actor, { fieldKey: 'name' }),
      )
      expect(field(reverted, 'name')).toMatchObject({
        provenance: 'till',
        value: { bg_BG: 'Негрони Бианко', en_US: 'Negroni Classic' },
      })
    })

    describe('the mark "changed in the POS" stays until each changed language is edited (#1378)', () => {
      const POS = { bg_BG: 'Негрони', en_US: 'Negroni' }
      const OURS = { bg_BG: 'Негрони Класик', en_US: 'Negroni Classic' }
      const MOVED = { bg_BG: 'Негрони', en_US: 'Negroni Sbagliato' }

      const posName = (item: string, value: unknown) => ({
        op: 'setField',
        node: { id: item },
        fieldKey: 'name',
        layer: 'till',
        scope: 'master',
        value,
        sourceRecordId: record,
        mappingVersion: 1,
      })
      const pull = async (ops: unknown[]) => {
        const result = await apply(
          app,
          tenant,
          changeSet(`till:${integration}`, ops),
          seedAuthority(tenant),
        )
        expect(result.rejected).toEqual([])
      }
      /** Saves the name as the panel does: every language it shows, over what it loaded. */
      const saveName = async (item: string, change: object) => {
        const shown = field(await sheet(item), 'name')
        const value = { ...(shown.value as object), ...change }
        return okData(
          await saveField(scopeOf(item), services, actor, {
            fieldKey: 'name',
            value,
            loaded: shown.loaded,
          }),
        )
      }
      const marked = (data: ItemSheetData) =>
        data.issues.some((issue) => issue.code === 'stale_override' && issue.fieldKey === 'name')

      /** An item of the POS renamed by us in both languages; then the POS changes its name. */
      async function renamedItem(posNow: object = MOVED): Promise<string> {
        const item = newId('nd')
        const link = { integration, externalType: 'article', externalId: item }
        await pull([
          { op: 'createNode', id: item, nodeType: 'item', parent: null, status: 'active' },
          { op: 'linkSource', node: { id: item }, link },
          posName(item, POS),
        ])
        expect(marked(await saveName(item, OURS))).toBe(false)
        await pull([posName(item, posNow)])
        expect(marked(await sheet(item))).toBe(true)
        return item
      }

      it('saving the other language keeps the mark; saving the changed one ends it', async () => {
        const item = await renamedItem()

        const other = await saveName(item, { bg_BG: 'Негрони на бара' })
        expect(field(other, 'name')).toMatchObject({
          value: { bg_BG: 'Негрони на бара', en_US: 'Negroni Classic' },
          provenance: 'stale',
          canKeep: true,
        })
        expect(marked(other)).toBe(true)

        const changed = await saveName(item, { en_US: 'House Sbagliato' })
        expect(field(changed, 'name').provenance).toBe('overridden')
        expect(marked(changed)).toBe(false)
      })

      it('with both languages changed in the POS, the mark goes with the second one edited', async () => {
        const item = await renamedItem({ bg_BG: 'Негрони Сбалято', en_US: 'Negroni Sbagliato' })
        expect(marked(await saveName(item, { en_US: 'House Sbagliato' }))).toBe(true)
        expect(marked(await saveName(item, { bg_BG: 'Нашето Сбалято' }))).toBe(false)
      })

      it('saving a language the POS does not hold keeps the mark', async () => {
        const item = await renamedItem()
        const data = await saveName(item, { de_DE: 'Negroni (DE)' })
        expect((await storedRow(item, 'name', 'manual'))?.value).toEqual({ de_DE: 'Negroni (DE)' })
        expect(marked(data)).toBe(true)
      })

      it('"Keep ours" and "take the POS\'s" settle every language at once', async () => {
        const kept = await renamedItem({ bg_BG: 'Негрони Сбалято', en_US: 'Negroni Sbagliato' })
        const afterKeep = okData(
          await keepOverride(scopeOf(kept), services, actor, { fieldKey: 'name' }),
        )
        expect(field(afterKeep, 'name').value).toEqual(OURS)
        expect(marked(afterKeep)).toBe(false)

        const taken = await renamedItem()
        const afterTake = okData(
          await revertField(scopeOf(taken), services, actor, { fieldKey: 'name' }),
        )
        expect(field(afterTake, 'name').value).toEqual(MOVED)
        expect(marked(afterTake)).toBe(false)
      })

      // #1369 review: the confirmation goes first and apply() takes only the text as stored.
      it.each([
        ['one translation', [['en_US', 'House Negroni']]],
        [
          'two translations',
          [
            ['en_US', 'House Negroni'],
            ['de_DE', 'Hausnegroni'],
          ],
        ],
      ] as const)('confirms %s and types another language in one Save', async (_, confirmed) => {
        const language = (kind: 'add' | 'remove', code: 'de_DE' | 'ru_RU') =>
          changeVenueLanguages(app, seedAuthority(tenant), {
            venueId,
            change: { kind, language: code },
          })
        await language('add', 'de_DE')
        await language('add', 'ru_RU')
        try {
          const item = newId('nd')
          const link = { integration, externalType: 'article', externalId: item }
          await pull([
            { op: 'createNode', id: item, nodeType: 'item', parent: null, status: 'active' },
            { op: 'linkSource', node: { id: item }, link },
            posName(item, { bg_BG: POS.bg_BG }),
          ])
          await saveName(item, { en_US: 'House Negroni', de_DE: 'Hausnegroni' })
          await pull([posName(item, { bg_BG: 'Негрони Сбалято' })])
          const review = (data: ItemSheetData) => {
            const cells = data.translations.find((row) => row.fieldKey === 'name')?.cells
            return confirmed.map(([locale]) => cells?.[locale]?.review)
          }
          const shown = await sheet(item)
          expect(review(shown)).toEqual(confirmed.map(() => true))
          const name = { fieldKey: 'name' } as const
          const saved = okData(
            await saveItem(scopeOf(item), services, actor, {
              edits: [
                ...confirmed.map(([locale, text]) => ({
                  ...name,
                  kind: 'confirm' as const,
                  locale,
                  text,
                })),
                { ...name, kind: 'text', locale: 'ru_RU', text: 'Негрони дома' },
              ],
              loaded: { name: field(shown, 'name').loaded! },
            }),
          )
          expect(review(saved)).toEqual(confirmed.map(() => false))
          expect((await storedRow(item, 'name', 'manual'))?.value).toEqual({
            en_US: 'House Negroni',
            de_DE: 'Hausnegroni',
            ru_RU: 'Негрони дома',
          })
        } finally {
          await language('remove', 'de_DE')
          await language('remove', 'ru_RU')
        }
      })

      describe.each([
        {
          fieldKey: 'name',
          pos: { bg_BG: 'Негрони' },
          ours: { bg_BG: 'Наш' },
          next: { bg_BG: 'Нов' },
        },
        {
          fieldKey: 'portion',
          pos: { value: 80, unit: 'ml' },
          ours: { value: 50, unit: 'ml' },
          next: { value: 60, unit: 'ml' },
        },
      ])('Undo after the POS emptied $fieldKey', ({ fieldKey, pos, ours, next }) => {
        it.each([
          ["taking the POS's", { fieldKey, kind: 'take' as const }],
          ['changing ours', { fieldKey, kind: 'value' as const, value: next }],
        ])('gives ours and its earlier reference back after %s', async (_, edit) => {
          const item = newId('nd')
          const link = { integration, externalType: 'article', externalId: item }
          const till = { ...posName(item, pos), fieldKey }
          await pull([
            { op: 'createNode', id: item, nodeType: 'item', parent: null, status: 'active' },
            { op: 'linkSource', node: { id: item }, link },
            till,
          ])
          okData(await saveField(scopeOf(item), services, actor, { fieldKey, value: ours }))
          await pull([
            { op: 'clearField', node: { id: item }, fieldKey, layer: 'till', scope: 'master' },
          ])
          const saved = await saveItem(scopeOf(item), services, actor, {
            edits: [edit],
            loaded: { [fieldKey]: field(await sheet(item), fieldKey).loaded! },
          })
          if (!saved.ok) throw new Error(saved.error)
          const undone = await undoItemSave(scopeOf(item), services, actor, saved.undo ?? [])
          okData(undone)
          expect(await storedRow(item, fieldKey, 'override')).toMatchObject({
            value: ours,
            basis: pos,
          })
        })
      })

      it('saving the description leaves the mark on the name', async () => {
        const item = await renamedItem()
        const data = okData(
          await saveField(scopeOf(item), services, actor, {
            fieldKey: 'description',
            value: { en_US: 'Bitter' },
            loaded: field(await sheet(item), 'description').loaded,
          }),
        )
        // The POS holds no description here, so ours is written over nothing.
        expect((await storedRow(item, 'description', 'manual'))?.value).toEqual({ en_US: 'Bitter' })
        expect(await storedRow(item, 'description', 'override')).toBeUndefined()
        expect(marked(data)).toBe(true)
      })

      describe('one language: a text staff typed stays when the POS sends its own (#1381)', () => {
        const SENT = { ...POS, en_US: 'Negroni (POS)' }
        const english = (data: ItemSheetData) =>
          field(data, 'name').overTill?.find((text) => text.locale === 'en_US')
        const cell = (data: ItemSheetData, locale: 'bg_BG' | 'en_US' = 'en_US') =>
          data.translations.find((row) => row.fieldKey === 'name')?.cells[locale]
        const loaded = (data: ItemSheetData) => field(data, 'name').loaded

        /** A name the POS holds in Bulgarian, English typed by staff; then the POS sends English. */
        async function translatedItem(change: object = { en_US: 'House Negroni' }) {
          const item = newId('nd')
          const link = { integration, externalType: 'article', externalId: item }
          await pull([
            { op: 'createNode', id: item, nodeType: 'item', parent: null, status: 'active' },
            { op: 'linkSource', node: { id: item }, link },
            posName(item, { bg_BG: POS.bg_BG }),
          ])
          expect(marked(await saveName(item, change))).toBe(false)
          await pull([posName(item, SENT)])
          return item
        }

        it('ours still shows, marked, with the text of the POS beside it', async () => {
          const data = await sheet(await translatedItem())
          expect(field(data, 'name')).toMatchObject({
            value: { bg_BG: POS.bg_BG, en_US: 'House Negroni' },
            localeProvenance: { bg_BG: 'till', en_US: 'stale' },
            canRevert: true,
            canKeep: true,
          })
          expect(field(data, 'name').overTill).toEqual([
            { locale: 'en_US', tillText: 'Negroni (POS)', stale: true, canKeep: true },
          ])
          expect(marked(data)).toBe(true)
          // The grid edits the text that shows; the language the POS alone holds stays read-only.
          expect(cell(data)).toMatchObject({ ourText: 'House Negroni', editable: true })
          expect(cell(data, 'bg_BG')).toMatchObject({ ourText: null, editable: false })
        })

        it('keep ours: the mark goes and stays away until the POS changes that text again', async () => {
          const item = await translatedItem({ bg_BG: 'Негрони Класик', en_US: 'House Negroni' })
          const kept = okData(
            await keepOverride(scopeOf(item), services, actor, {
              fieldKey: 'name',
              locale: 'en_US',
              loaded: loaded(await sheet(item)),
            }),
          )
          expect(marked(kept)).toBe(false)
          expect(field(kept, 'name').value).toEqual({
            bg_BG: 'Негрони Класик',
            en_US: 'House Negroni',
          })
          expect(english(kept)).toMatchObject({ tillText: 'Negroni (POS)', stale: false })
          const page = await loadHistory(scopeOf(item), {
            ...services,
            userNames: async (ids) => new Map(ids.map((id) => [id, 'Мария'])),
          })
          expect(page.entries[0]).toMatchObject({
            fieldKey: 'name',
            layer: 'override',
            actor: { kind: 'user', name: 'Мария' },
          })

          await pull([posName(item, SENT)])
          expect(marked(await sheet(item))).toBe(false)
          await pull([posName(item, { ...SENT, en_US: 'Negroni (POS, new)' })])
          const again = await sheet(item)
          expect(marked(again)).toBe(true)
          expect(field(again, 'name').value).toMatchObject({ en_US: 'House Negroni' })
        })

        it("take the POS's: that language follows the POS from then on, the others stay ours", async () => {
          const item = await translatedItem({ bg_BG: 'Негрони Класик', en_US: 'House Negroni' })
          const taken = okData(
            await revertField(scopeOf(item), services, actor, {
              fieldKey: 'name',
              locale: 'en_US',
              loaded: loaded(await sheet(item)),
            }),
          )
          expect(marked(taken)).toBe(false)
          expect(field(taken, 'name').value).toEqual({
            bg_BG: 'Негрони Класик',
            en_US: 'Negroni (POS)',
          })
          expect(await storedRow(item, 'name', 'manual')).toBeUndefined()

          await pull([posName(item, { ...SENT, en_US: 'Negroni (POS, new)' })])
          const next = await sheet(item)
          expect(field(next, 'name').value).toMatchObject({ en_US: 'Negroni (POS, new)' })
          expect(marked(next)).toBe(false)
        })

        it('refuses to keep or take over a text of the POS the person has not seen', async () => {
          const item = await translatedItem()
          const seen = { fieldKey: 'name', locale: 'en_US', loaded: loaded(await sheet(item)) }
          await pull([posName(item, { ...SENT, en_US: 'Negroni (POS, new)' })])
          for (const answer of [keepOverride, revertField]) {
            expect(await answer(scopeOf(item), services, actor, seen)).toEqual({
              ok: false,
              error: 'stale_value',
            })
          }
          expect(field(await sheet(item), 'name').value).toMatchObject({ en_US: 'House Negroni' })
          expect(
            await keepOverride(scopeOf(item), services, actor, { fieldKey: 'name', locale: 'xx' }),
          ).toEqual({ ok: false, error: 'invalid_value' })
        })

        it('lists and settles a language the venue has switched off, or its mark could never go', async () => {
          const item = await translatedItem({ de_DE: 'Hausnegroni' })
          await pull([posName(item, { ...SENT, de_DE: 'Negroni (Kasse)' })])
          const data = await sheet(item)
          expect(field(data, 'name').overTill).toEqual([
            { locale: 'de_DE', tillText: 'Negroni (Kasse)', stale: true, canKeep: true },
          ])
          expect(marked(data)).toBe(true)
          const kept = okData(
            await keepOverride(scopeOf(item), services, actor, {
              fieldKey: 'name',
              locale: 'de_DE',
            }),
          )
          expect(marked(kept)).toBe(false)
        })

        it('in the grid: a new text goes over the one of the POS, an emptied one gives it back', async () => {
          const item = await translatedItem()
          const type = async (text: string | null) =>
            okData(
              await saveTranslation(scopeOf(item), services, actor, {
                fieldKey: 'name',
                locale: 'en_US',
                text,
                loaded: loaded(await sheet(item)),
              }),
            )
          const typed = await type('Our Negroni')
          expect(cell(typed)).toMatchObject({ text: 'Our Negroni', ourText: 'Our Negroni' })
          expect(marked(typed)).toBe(false)
          const emptied = await type(null)
          expect(cell(emptied)).toMatchObject({
            text: 'Negroni (POS)',
            provenance: 'till',
            ourText: null,
            editable: false,
          })
        })

        it('saving without touching a language writes nothing, and changes no mark', async () => {
          const item = await translatedItem()
          const before = await sheet(item)
          const after = await saveName(item, {})
          expect(after.revision).toBe(before.revision)
          expect(loaded(after)).toEqual(loaded(before))
          expect(marked(after)).toBe(true)
        })

        it('a description of ours is marked and settled the same way', async () => {
          const item = await translatedItem()
          const input = { fieldKey: 'description', locale: 'en_US' }
          await saveTranslation(scopeOf(item), services, actor, { ...input, text: 'Bitter' })
          await pull([{ ...posName(item, { en_US: 'Bitter (POS)' }), fieldKey: 'description' }])
          const description = async () => field(await sheet(item), 'description')
          expect(await description()).toMatchObject({
            value: { en_US: 'Bitter' },
            provenance: 'stale',
            overTill: [{ locale: 'en_US', tillText: 'Bitter (POS)', stale: true, canKeep: true }],
          })
          okData(await keepOverride(scopeOf(item), services, actor, input))
          expect(await description()).toMatchObject({ provenance: 'overridden', canKeep: false })
          okData(await revertField(scopeOf(item), services, actor, input))
          expect(await description()).toMatchObject({
            value: { en_US: 'Bitter (POS)' },
            provenance: 'till',
            overTill: [],
          })
        })

        it('after the POS lost the whole name, one language can still be given up', async () => {
          const item = await renamedItem()
          await pull([
            {
              op: 'clearField',
              node: { id: item },
              fieldKey: 'name',
              layer: 'till',
              scope: 'master',
            },
          ])
          const data = okData(
            await revertField(scopeOf(item), services, actor, {
              fieldKey: 'name',
              locale: 'en_US',
              loaded: loaded(await sheet(item)),
            }),
          )
          expect(field(data, 'name').value).toEqual({ bg_BG: OURS.bg_BG })
          expect(await storedRow(item, 'name', 'override')).toMatchObject({ basis: POS })
        })

        it('an item that lost its POS link keeps its names, and a name typed then shows', async () => {
          const item = await renamedItem()
          const before = field(await sheet(item), 'name').value
          const link = { integration, externalType: 'article', externalId: item }
          const unlinked = await apply(
            app,
            tenant,
            changeSet('manual', [{ op: 'unlinkSource', node: { id: item }, link }]),
            seedAuthority(tenant),
          )
          expect(unlinked.rejected).toEqual([])
          expect(field(await sheet(item), 'name').value).toEqual(before)
          const saved = await saveName(item, { en_US: 'House Negroni' })
          expect(field(saved, 'name').value).toEqual({
            ...(before as object),
            en_US: 'House Negroni',
          })
        })
      })
    })
  })

  describe('the picture, saved with the rest (#1371)', () => {
    type Picture = {
      asset_id: string
      alt: Record<string, string>
      focal: { x: number; y: number } | null
    }
    const upload = async (tenantId: `tn_${string}` = tenant, width = 64) =>
      (
        await storeImage({
          pool: app,
          tenantId,
          actor: 'system',
          authority: seedAuthority(tenantId),
          store,
          bytes: makePng(width, 48),
        })
      ).assetId
    const picture = (asset_id: string, extra: Partial<Picture> = {}): Picture => ({
      asset_id,
      alt: {},
      focal: null,
      ...extra,
    })
    /** One Save as the panel sends it: each field with the layers the panel loaded. */
    const send = async (itemId: string, edits: SaveItemInput['edits'], scope = scopeOf(itemId)) => {
      const data = await sheet(itemId)
      return saveItem(scope, services, actor, {
        edits,
        loaded: Object.fromEntries(
          edits.map(({ fieldKey }) => [fieldKey, field(data, fieldKey).loaded]),
        ),
      })
    }
    const image = (value: unknown) => ({ kind: 'value', fieldKey: 'image', value }) as const
    const undoOf = (result: SheetResult) => {
      if (!result.ok || !result.undo) throw new Error('nothing to undo')
      return result.undo
    }
    /** What our two layers hold for the three fields one Save touches. */
    const ours = async (itemId: string) => {
      const held: Record<string, unknown> = {}
      for (const key of ['image', 'name', 'description']) {
        for (const layer of ['manual', 'override']) {
          const row = await storedRow(itemId, key, layer)
          held[`${key}.${layer}`] = row ? { value: row.value, basis: row.basis } : 'nothing'
        }
      }
      return held
    }

    it('saves photo, description, focus and name as one change, and one Undo takes it all back', async () => {
      const first = await upload()
      const second = await upload()
      okData(await send(handMade, [image(picture(first, { alt: { en_US: 'Old glass' } }))]))
      const before = await ours(handMade)

      const result = await send(handMade, [
        { kind: 'text', fieldKey: 'name', locale: 'en_US', text: 'Spritz' },
        { kind: 'text', fieldKey: 'description', locale: 'en_US', text: 'Bitter and long' },
        image(
          picture(second, {
            alt: { bg_BG: ' Чаша ', en_US: 'A glass', de_DE: '   ' },
            focal: { x: 0.25, y: 0.75 },
          }),
        ),
      ])
      const data = okData(result)
      expect(data.image).toMatchObject({
        assetId: second,
        alt: { bg_BG: 'Чаша', en_US: 'A glass' },
        focal: { x: 0.25, y: 0.75 },
        canRemove: true,
      })
      expect(JSON.stringify((await storedRow(handMade, 'image', 'manual'))?.value)).not.toContain(
        'memory://',
      )

      okData(await undoItemSave(scopeOf(handMade), services, actor, undoOf(result)))
      expect(await ours(handMade)).toEqual(before)
    })

    it('claims an old photo it puts on an item, so the nightly cleanup keeps it (#830)', async () => {
      const assetId = await upload()
      const client = await owner.connect()
      try {
        // Past the trigger that keeps `updated_at` current.
        await client.query('begin')
        await client.query('set local session_replication_role = replica')
        await client.query(
          "update restro.assets set updated_at = now() - interval '100 days' where id = $1",
          [assetId],
        )
        await client.query('commit')
      } finally {
        client.release()
      }

      okData(await send(handMade, [image(picture(assetId))]))

      const { rows } = await owner.query(
        "select updated_at > now() - interval '1 hour' as renewed from restro.assets where id = $1",
        [assetId],
      )
      expect(rows).toEqual([{ renewed: true }])
    })

    it('Undo of a first photo leaves nothing where there was nothing', async () => {
      const before = await ours(pictured)
      const result = await send(pictured, [
        image(picture(await upload(), { alt: { bg_BG: 'Чаша' } })),
        { kind: 'text', fieldKey: 'description', locale: 'bg_BG', text: 'Горчиво' },
      ])
      okData(result)
      okData(await undoItemSave(scopeOf(pictured), services, actor, undoOf(result)))
      expect(await ours(pictured)).toEqual(before)
    })

    it('removing takes the photo off, and Undo brings back the same photo, description and focus', async () => {
      const assetId = await upload()
      const stored = picture(assetId, { alt: { bg_BG: 'Чаша' }, focal: { x: 0.1, y: 0.2 } })
      okData(await send(pictured, [image(stored)]))

      const removed = await send(pictured, [image(null)])
      expect(okData(removed).image).toBeNull()
      expect(await storedRow(pictured, 'image', 'manual')).toBeUndefined()

      const back = okData(await undoItemSave(scopeOf(pictured), services, actor, undoOf(removed)))
      expect(back.image).toMatchObject({ assetId, alt: stored.alt, focal: stored.focal })
    })

    it.each([
      ['an asset that does not exist', async () => picture(newId('as')), 'asset_not_found'],
      ["another tenant's asset", async () => picture(await upload(otherTenant)), 'asset_not_found'],
      [
        'a focus outside the picture',
        async () => picture(await upload(), { focal: { x: 1.5, y: 0 } }),
        'invalid_value',
      ],
      [
        'a description that is too long',
        async () => picture(await upload(), { alt: { bg_BG: 'а'.repeat(301) } }),
        'invalid_value',
      ],
    ] as const)('refuses %s, and writes nothing of the Save', async (_, value, error) => {
      const before = await ours(handMade)
      const result = await send(handMade, [
        { kind: 'text', fieldKey: 'name', locale: 'en_US', text: 'Never written' },
        image(await value()),
      ])
      expect(result).toMatchObject({ ok: false, error, fieldKey: 'image' })
      expect(await ours(handMade)).toEqual(before)
    })

    it('refuses a photo somebody else changed since the panel loaded it', async () => {
      const loaded = field(await sheet(handMade), 'image').loaded
      okData(await send(handMade, [image(picture(await upload()))]))
      const result = await saveItem(scopeOf(handMade), services, actor, {
        edits: [image(picture(await upload()))],
        loaded: { image: loaded },
      })
      expect(result).toMatchObject({ ok: false, error: 'stale_value' })
    })

    it('Undo only puts back the photo the Save replaced, never one the browser chooses', async () => {
      const result = await send(handMade, [image(picture(await upload()))])
      const [step] = undoOf(result)
      if (!step) throw new Error('no step')
      const current = await storedRow(handMade, 'image', 'manual')
      const chosen = picture(await upload(), { alt: { bg_BG: 'чужда' } })
      for (const forged of [
        { ...step, before: chosen },
        { ...step, after: chosen },
        { ...step, layer: 'override' as const },
      ]) {
        expect(await undoItemSave(scopeOf(handMade), services, actor, [forged])).toMatchObject({
          ok: false,
        })
      }
      expect((await storedRow(handMade, 'image', 'manual'))?.value).toEqual(current?.value)
    })

    it("goes over the POS's photo, and removing ours shows the POS's again", async () => {
      const till = await upload(tenant, 32)
      const mine = await upload()
      const pulled = await barsyChanges('image', picture(till))
      expect(pulled.rejected).toEqual([])
      expect((await sheet(linked)).image).toMatchObject({ assetId: till, canRemove: false })

      const data = okData(await send(linked, [image(picture(mine))]))
      expect(data.image).toMatchObject({
        assetId: mine,
        canRemove: true,
        under: { assetId: till, width: 32 },
      })
      expect(okData(await send(linked, [image(null)])).image).toMatchObject({
        assetId: till,
        canRemove: false,
      })
      expect(await storedRow(linked, 'image', 'till')).toBeDefined()
    })
  })

  describe('the venue’s attributes (#1447)', () => {
    const attribute = async (
      label: Record<string, string>,
      { guestsSee = true, of = tenant as `tn_${string}`, at = venueId } = {},
    ) => {
      const made = await findOrCreateAttribute(app, seedAuthority(of), {
        venueId: at,
        label,
        guestsSee,
      })
      if (!made.ok) throw new Error(made.reason)
      return made.attribute.key
    }
    const text = (fieldKey: string, locale: 'bg_BG' | 'en_US', value: string | null) =>
      ({ kind: 'text', fieldKey, locale, text: value }) as const
    /** Like the app's: what a person may write is always of one venue. */
    const here = () => ({ ...actor, authority: seedAuthority(tenant, 'edit', { venueId }) })
    const save = (edits: SaveItemInput['edits']) =>
      saveItem(scopeOf(handMade), services, here(), { edits, loaded: {} })

    it('are fields of every item, a text in each is saved by hand, and Undo takes it back', async () => {
      const country = await attribute({ bg_BG: 'Държава', en_US: 'Country' })
      const data = await sheet(handMade)
      expect(data.attributes.map(({ key }) => key)).toContain(country)
      expect(field(data, country)).toMatchObject({ value: null, access: { kind: 'edit' } })

      const result = await save([text(country, 'bg_BG', 'Италия')])
      expect(field(okData(result), country)).toMatchObject({
        value: { bg_BG: 'Италия' },
        provenance: 'owned',
      })
      expect((await storedRow(handMade, country, 'manual'))?.value).toEqual({ bg_BG: 'Италия' })
      // Missing in another language is said under the attribute, not among the item's own issues.
      expect(okData(result).issues.filter((issue) => issue.fieldKey === country)).toEqual([])

      const history = await loadHistory(scopeOf(handMade), services)
      expect(history?.entries[0]).toMatchObject({ fieldKey: country })

      if (!result.ok || !result.undo) throw new Error('nothing to undo')
      okData(await undoItemSave(scopeOf(handMade), services, here(), result.undo))
      expect(await storedRow(handMade, country, 'manual')).toBeUndefined()
    })

    it('lack no language while only staff see them', async () => {
      const supplier = await attribute({ bg_BG: 'Доставчик' }, { guestsSee: false })
      const data = okData(await save([text(supplier, 'bg_BG', 'Пример')]))
      expect(data.attributes.find(({ key }) => key === supplier)).toEqual({
        key: supplier,
        guestsSee: false,
        unnamedIn: [],
      })
      const row = data.translations.find(({ fieldKey }) => fieldKey === supplier)
      expect(Object.values(row?.cells ?? {}).map((cell) => cell?.missing)).not.toContain(true)
    })

    it('of another venue or organisation take no text here', async () => {
      const second = (await prepareVenue(app, tenant, { name: 'Two', slug: testSlug('two') })).id
      const theirs = [
        await attribute({ bg_BG: 'Държава' }, { at: second }),
        await attribute({ bg_BG: 'Държава' }, { of: otherTenant, at: otherVenueId }),
      ]
      for (const key of theirs) {
        expect(await save([text(key, 'bg_BG', 'Италия')])).toMatchObject({ ok: false })
        expect(await storedRow(handMade, key, 'manual')).toBeUndefined()
        expect((await sheet(handMade)).attributes.map((one) => one.key)).not.toContain(key)
      }
    })

    it('each venue’s history of an item they share has its own attributes, by their names', async () => {
      const second = (await prepareVenue(app, tenant, { name: 'Three', slug: testSlug('three') }))
        .id
      const ours = await attribute({ bg_BG: 'Бележка' }, { guestsSee: false })
      const theirs = await attribute({ bg_BG: 'Бележка' }, { guestsSee: false, at: second })
      const written: [string, string, string][] = [
        [venueId, ours, 'Наша бележка'],
        [second, theirs, 'Бележка на другия обект'],
      ]
      for (const [at, fieldKey, value] of written) {
        const set = { op: 'setField', layer: 'manual', scope: 'master', value: { bg_BG: value } }
        const result = await apply(
          app,
          tenant,
          changeSet('manual', [{ ...set, node: { id: handMade }, fieldKey }]),
          seedAuthority(tenant, 'edit', { venueId: at as typeof venueId & `vn_${string}` }),
        )
        expect(result.rejected).toEqual([])
      }
      const historyAt = async (at: string) =>
        (await loadHistory(scopeOf(handMade, { venueId: at }), services)).entries
      for (const [at, fieldKey, value] of written) {
        const entries = await historyAt(at)
        expect(entries[0]).toMatchObject({
          fieldKey,
          newValue: { bg_BG: value },
          definition: { label: { bg_BG: 'Бележка' } },
        })
        const [other] = written.filter(([venue]) => venue !== at)
        expect(JSON.stringify(entries)).not.toContain(other?.[1])
        expect(JSON.stringify(entries)).not.toContain(other?.[2])
      }
    })
  })

  describe('history', () => {
    it("lists the item's events newest first with who, what and old to new", async () => {
      const page = await loadHistory(scopeOf(linked), services)
      expect(page.entries.length).toBeGreaterThan(5)
      const seqs = page.entries.map((entry) => entry.seq)
      expect([...seqs].sort((a, b) => b - a)).toEqual(seqs)
      const description = page.entries.find((entry) => entry.fieldKey === 'description')
      expect(description).toMatchObject({
        kind: 'set',
        oldValue: null,
        newValue: { bg_BG: 'Горчив и свеж' },
        layer: 'manual',
        scope: 'master',
        source: 'manual',
        actor: { kind: 'user', name: 'Anna Test' },
        definition: expect.objectContaining({ key: 'description' }),
      })
      // A revert shows as the override being cleared, a barsy pull as a barsy change.
      expect(page.entries).toContainEqual(
        expect.objectContaining({ fieldKey: 'allergens', layer: 'override', kind: 'cleared' }),
      )
      expect(page.entries).toContainEqual(
        expect.objectContaining({
          fieldKey: 'portion',
          layer: 'till',
          kind: 'changed',
          actor: { kind: 'integration', name: null },
        }),
      )
    })

    it('pages: 20 at a time, the cursor is the last seq seen, the last page has none', async () => {
      for (let abv = 1; abv <= 25; abv++) {
        okData(await saveField(scopeOf(busy), services, actor, { fieldKey: 'abv', value: abv }))
      }
      const first = await loadHistory(scopeOf(busy), services)
      expect(first.entries).toHaveLength(20)
      expect(first.entries[0]).toMatchObject({ kind: 'changed', oldValue: 24, newValue: 25 })
      expect(first.nextBefore).toBe(first.entries.at(-1)?.seq)
      const second = await loadHistory(scopeOf(busy), services, first.nextBefore ?? undefined)
      expect(second.nextBefore).toBeNull()
      // Older than the 25 saves: the item's own creation (structural events, S2-06a).
      const fieldEntries = second.entries.filter((entry) => entry.kind !== 'structure')
      expect(fieldEntries).toHaveLength(5)
      expect(fieldEntries.at(-1)).toMatchObject({ kind: 'set', oldValue: null, newValue: 1 })
      expect(second.entries.filter((entry) => entry.kind === 'structure')).toContainEqual(
        expect.objectContaining({ op: 'createNode' }),
      )
    })

    it('says Restro’s team changed it, and not who (D211)', async () => {
      const team = { ...actor, account: `operator:${actor.userId}` as const }
      okData(await saveField(scopeOf(busy), services, team, { fieldKey: 'abv', value: 0.5 }))
      const page = await loadHistory(scopeOf(busy), services)
      expect(page.entries[0]).toMatchObject({
        fieldKey: 'abv',
        actor: { kind: 'restro_team', name: null },
      })
      expect(JSON.stringify(page.entries[0])).not.toContain(actor.userId)
    })

    it("shows nothing of another tenant's item", async () => {
      const page = await loadHistory(scopeOf(linked, { tenantId: otherTenant }), services)
      expect(page.entries).toEqual([])
    })
  })

  describe('the menu the composer has open (brief S6)', () => {
    it('reads the item in the menu named, a second menu of the venue too; never one not in use', async () => {
      const second = await createMenu(app, seedAuthority(tenant), { venueId, name: 'Brunch' })
      if (!second.ok) throw new Error(second.reason)
      const brunch = newId('nd')
      const pancake = newId('nd')
      const manual = (node: string, fieldKey: string, value: unknown) => ({
        op: 'setField',
        node: { id: node },
        fieldKey,
        layer: 'manual',
        scope: 'master',
        value,
      })
      const result = await apply(
        app,
        tenant,
        changeSet('manual', [
          {
            op: 'createNode',
            id: brunch,
            nodeType: 'section',
            parent: { id: second.menu.id },
            status: 'active',
          },
          manual(brunch, 'title', { bg_BG: 'Брънч' }),
          { op: 'createNode', id: pancake, nodeType: 'item', parent: null, status: 'active' },
          manual(pancake, 'name', { bg_BG: 'Палачинка' }),
          { op: 'setPlacement', item: { id: pancake }, section: { id: brunch }, sortKey: 'end' },
        ]),
        seedAuthority(tenant),
      )
      expect(result.rejected).toEqual([])

      const data = await loadItemSheet(scopeOf(pancake, { menuId: second.menu.id }), services)
      expect(data?.title).toBe('Палачинка')
      // Read in its own menu, the item is placed there: not a loose item.
      expect(data?.issues.map((issue) => issue.code)).not.toContain('unplaced_item')
      // No menu named: the venue's live menu, as before.
      expect((await loadItemSheet(scopeOf(linked), services))?.linkedToTill).toBe(true)
      // A menu that is not one of the venue's menus in use finds nothing.
      expect(await loadItemSheet(scopeOf(pancake, { menuId: newId('nd') }), services)).toBeNull()
      expect(
        (await deleteMenu(app, seedAuthority(tenant), { venueId, menuId: second.menu.id })).ok,
      ).toBe(true)
      expect(await loadItemSheet(scopeOf(pancake, { menuId: second.menu.id }), services)).toBeNull()
    })
  })

  // Last: it changes the till's name and adds events the history page above counts.
  describe('confirming a translation flagged for review (#828)', () => {
    it('confirms a flagged translation as it is: the flag clears and the text stays (#828)', async () => {
      // Not flagged yet: a confirmation is refused and nothing is written.
      okData(
        await saveTranslation(scopeOf(linked), services, actor, {
          fieldKey: 'name',
          locale: 'en_US',
          text: 'Negroni Bianco',
        }),
      )
      expect(
        await confirmTranslation(scopeOf(linked), services, actor, {
          fieldKey: 'name',
          locale: 'en_US',
          text: 'Negroni Bianco',
        }),
      ).toMatchObject({ ok: false, error: 'refused', detail: 'not_flagged' })

      await barsyChanges('name', { bg_BG: 'Негрони Бианко Класик' })
      const flagged = await sheet(linked)
      expect(flagged.translations.find((r) => r.fieldKey === 'name')?.cells.en_US?.review).toBe(
        true,
      )
      // Text that is not the stored one is refused, not saved.
      expect(
        await confirmTranslation(scopeOf(linked), services, actor, {
          fieldKey: 'name',
          locale: 'en_US',
          text: 'Something else',
        }),
      ).toMatchObject({ ok: false, error: 'refused', detail: 'not_flagged' })
      expect(
        await confirmTranslation(scopeOf(linked), services, actor, {
          fieldKey: 'name',
          locale: 'de_DE',
          text: 'Negroni Bianco',
        }),
      ).toEqual({ ok: false, error: 'invalid_value' })

      const confirmed = okData(
        await confirmTranslation(scopeOf(linked), services, actor, {
          fieldKey: 'name',
          locale: 'en_US',
          text: 'Negroni Bianco',
        }),
      )
      const cell = confirmed.translations.find((r) => r.fieldKey === 'name')?.cells.en_US
      expect(cell).toMatchObject({ text: 'Negroni Bianco', review: false })
      expect(confirmed.issues).not.toContainEqual(
        expect.objectContaining({ code: 'translation_review', fieldKey: 'name', locale: 'en_US' }),
      )
      expect((await storedRow(linked, 'name', 'manual'))?.value).toEqual({
        en_US: 'Negroni Bianco',
      })

      // History words it as a confirmation; the save before it stays a first value.
      const names = (await loadHistory(scopeOf(linked), services)).entries.filter(
        (entry) => entry.fieldKey === 'name' && entry.layer === 'manual',
      )
      expect(names[0]).toMatchObject({
        kind: 'confirmed',
        oldValue: { en_US: 'Negroni Bianco' },
        newValue: { en_US: 'Negroni Bianco' },
      })
      expect(names.slice(1).map((entry) => entry.kind)).not.toContain('confirmed')
    })
    describe('one Save of several fields (#1369)', () => {
      const item = newId('nd')
      const save = (input: SaveItemInput) => saveItem(scopeOf(item), services, actor, input)
      const loadedNow = async (...keys: string[]) => {
        const data = await sheet(item)
        return Object.fromEntries(keys.map((key) => [key, field(data, key).loaded]))
      }
      const eventsOf = async () =>
        (
          await withTenant(app, tenant, (tx) =>
            tx.select().from(events).where(eq(events.nodeId, item)).orderBy(asc(events.seq)),
          )
        ).filter((event) => event.fieldKey !== null)
      const changeSetsOf = (rows: Awaited<ReturnType<typeof eventsOf>>) =>
        new Set(rows.map((row) => row.changeSetId))
      const stored = async (fieldKey: string, layer: string) =>
        (await storedRow(item, fieldKey, layer))?.value ?? null

      beforeAll(async () => {
        await apply(
          app,
          tenant,
          changeSet('manual', [
            { op: 'createNode', id: item, nodeType: 'item', parent: null, status: 'active' },
            { op: 'setPlacement', item: { id: item }, section: { id: section }, sortKey: 'end' },
            {
              op: 'setField',
              node: { id: item },
              fieldKey: 'name',
              layer: 'manual',
              scope: 'master',
              value: { bg_BG: 'Спритц' },
            },
          ]),
          seedAuthority(tenant),
        )
      })

      it('is one change set with one line per field, and one Undo takes all of it back', async () => {
        const seen = (await eventsOf()).length
        const result = await save({
          edits: [
            { kind: 'text', fieldKey: 'name', locale: 'bg_BG', text: 'Аперол Спритц' },
            { kind: 'text', fieldKey: 'description', locale: 'bg_BG', text: 'Горчив' },
            { kind: 'value', fieldKey: 'allergens', value: ['sulphites'] },
            { kind: 'value', fieldKey: 'abv', value: 11 },
          ],
          loaded: await loadedNow('name', 'description', 'allergens', 'abv'),
        })
        if (!result.ok) throw new Error(result.error)
        const written = (await eventsOf()).slice(seen)
        expect(written).toHaveLength(4)
        expect(changeSetsOf(written).size).toBe(1)

        const undone = await undoItemSave(scopeOf(item), services, actor, result.undo ?? [])
        expect(undone.ok).toBe(true)
        expect(await stored('name', 'manual')).toEqual({ bg_BG: 'Спритц' })
        expect(await stored('description', 'manual')).toBeNull()
        expect(await stored('allergens', 'manual')).toBeNull()
        expect(await stored('abv', 'manual')).toBeNull()
        const back = (await eventsOf()).slice(seen + 4)
        expect(back).toHaveLength(4)
        expect(changeSetsOf(back).size).toBe(1)
      })

      it('writes nothing at all when one field is refused, and says which', async () => {
        const loaded = await loadedNow('name', 'abv')
        const seen = (await eventsOf()).length
        expect(
          await save({
            edits: [
              { kind: 'text', fieldKey: 'name', locale: 'bg_BG', text: 'Друго' },
              { kind: 'value', fieldKey: 'abv', value: 140 },
            ],
            loaded,
          }),
        ).toEqual({ ok: false, error: 'invalid_value', fieldKey: 'abv' })
        expect((await eventsOf()).length).toBe(seen)
      })

      it('writes nothing when somebody changed one of its fields since the panel loaded it', async () => {
        const loaded = await loadedNow('name', 'abv')
        okData(await saveField(scopeOf(item), services, actor, { fieldKey: 'abv', value: 9 }))
        const result = await save({
          edits: [
            { kind: 'text', fieldKey: 'name', locale: 'bg_BG', text: 'Друго' },
            { kind: 'value', fieldKey: 'abv', value: 12 },
          ],
          loaded,
        })
        expect(result).toMatchObject({ ok: false, error: 'stale_value', fieldKey: 'abv' })
        expect(await stored('name', 'manual')).toEqual({ bg_BG: 'Спритц' })
        expect(await stored('abv', 'manual')).toBe(9)
      })

      it('sends only what was changed, so a change made elsewhere to another field stays', async () => {
        const loaded = await loadedNow('name')
        okData(await saveField(scopeOf(item), services, actor, { fieldKey: 'abv', value: 10 }))
        const result = await save({
          edits: [{ kind: 'text', fieldKey: 'name', locale: 'en_US', text: 'Spritz' }],
          loaded,
        })
        expect(result.ok).toBe(true)
        expect(await stored('abv', 'manual')).toBe(10)
        expect(await stored('name', 'manual')).toEqual({ bg_BG: 'Спритц', en_US: 'Spritz' })
      })

      it('Undo does not take back over a later change', async () => {
        const result = await save({
          edits: [{ kind: 'value', fieldKey: 'abv', value: 15 }],
          loaded: await loadedNow('abv'),
        })
        if (!result.ok) throw new Error(result.error)
        okData(await saveField(scopeOf(item), services, actor, { fieldKey: 'abv', value: 16 }))
        expect(await undoItemSave(scopeOf(item), services, actor, result.undo ?? [])).toMatchObject(
          { ok: false, error: 'stale_value' },
        )
        expect(await stored('abv', 'manual')).toBe(16)
      })
    })

    it('Undo of keeping ours brings back the older reference, so it is flagged again (#1369)', async () => {
      const ours = { value: 250, unit: 'ml' }
      okData(
        await saveField(scopeOf(linked), services, actor, { fieldKey: 'portion', value: ours }),
      )
      await barsyChanges('portion', { value: 330, unit: 'ml' })
      const flagged = field(await sheet(linked), 'portion')
      expect(flagged.provenance).toBe('stale')
      const kept = await saveItem(scopeOf(linked), services, actor, {
        edits: [{ kind: 'keep', fieldKey: 'portion' }],
        loaded: { portion: flagged.loaded },
      })
      if (!kept.ok) throw new Error(kept.error)
      expect(field(kept.data, 'portion').provenance).toBe('overridden')
      const undone = okData(await undoItemSave(scopeOf(linked), services, actor, kept.undo ?? []))
      expect(field(undone, 'portion')).toMatchObject({ provenance: 'stale', value: ours })
    })
  })

  describe('choosing how an item is ordered while that setting hides it (#1370)', () => {
    const manual = (node: string, fieldKey: string, value: unknown) => ({
      op: 'setField',
      node: { id: node },
      fieldKey,
      layer: 'manual',
      scope: 'master',
      value,
    })
    async function itemWith(values: Readonly<Record<string, unknown>>) {
      const id = newId('nd')
      await apply(
        app,
        tenant,
        changeSet('manual', [
          { op: 'createNode', id, nodeType: 'item', parent: null, status: 'active' },
          ...Object.entries({ name: { bg_BG: 'Мохито' }, ...values }).map(([key, value]) =>
            manual(id, key, value),
          ),
        ]),
        seedAuthority(tenant),
      )
      return id
    }
    const stored = async (id: string) => ({
      order_mode: (await storedRow(id, 'order_mode', 'manual'))?.value,
      visible: (await storedRow(id, 'visible', 'manual'))?.value,
    })
    const chosen = async (id: string, value: string) => {
      const saved = await saveItem(scopeOf(id), services, actor, {
        edits: [{ kind: 'value', fieldKey: 'order_mode', value }],
      })
      if (!saved.ok) throw new Error(saved.error)
      return saved
    }
    const undone = async (id: string, steps: Awaited<ReturnType<typeof chosen>>['undo']) =>
      okData(await undoItemSave(scopeOf(id), services, actor, steps ?? []))

    it.each(['ask_waiter', 'orderable'])(
      'keeps it off under the switch’s own hide when %s is chosen; Undo takes both back',
      async (choice) => {
        const id = await itemWith({ order_mode: 'hidden' })
        const saved = await chosen(id, choice)
        expect(await stored(id)).toEqual({ order_mode: choice, visible: false })
        await undone(id, saved.undo)
        expect(await stored(id)).toEqual({ order_mode: 'hidden', visible: undefined })
      },
    )

    it('leaves a hide the switch had put, also after Undo', async () => {
      const id = await itemWith({ order_mode: 'hidden', visible: false })
      const saved = await chosen(id, 'ask_waiter')
      expect(await stored(id)).toEqual({ order_mode: 'ask_waiter', visible: false })
      await undone(id, saved.undo)
      expect(await stored(id)).toEqual({ order_mode: 'hidden', visible: false })
    })

    it('adds no hide to an item the setting does not hide', async () => {
      const id = await itemWith({})
      await chosen(id, 'ask_waiter')
      expect(await stored(id)).toEqual({ order_mode: 'ask_waiter', visible: undefined })
    })

    it('takes back no other flag as an Undo of that hide', async () => {
      const id = await itemWith({ visible: false })
      const answer = await undoItemSave(scopeOf(id), services, actor, [
        { fieldKey: 'visible', layer: 'manual', before: true, beforeBasis: null, after: false },
      ])
      expect(answer).toMatchObject({ ok: false, error: 'read_only' })
      expect(await stored(id)).toMatchObject({ visible: false })
    })
  })
})
