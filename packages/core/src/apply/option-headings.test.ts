// The venue's translations of the POS's headings of options (#1447), against Postgres as the
// restro_app role: who may write which language, other venues and organisations, what guests read,
// and what the POS changing its words does.

import { createPool, type DbPool } from '@restro/db'
import { withTenantWrite } from '@restro/db/write'
import { sql } from 'drizzle-orm'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { seedAuthority, seedCan } from '../access/seed-authority'
import { type ChangeSet, ChangeSetSchema } from '../change-set'
import { sha256Hex } from '../hash'
import { newId } from '../ids'
import type { LocalizedText } from '../locales'
import { diffSnapshots } from '../snapshot/diff'
import { prepareMenu, prepareTenant, prepareVenue } from '../testing/prepare-venue'
import { apply } from './apply'
import { loadDraftStamp } from './draft-stamp'
import { listOptionHeadings, translateHeading } from './option-headings'
import { loadCurrentSnapshot, loadDraft, publishMenu } from './publish'
import { appDatabaseUrl, cleanUp, hasDatabase, openOwnerPool, testSlug } from './test-database'

const BREAD = 'Избери си хляб'

describe.skipIf(!hasDatabase)(
  'headings of options against Postgres (as the restro_app role)',
  () => {
    const tenant = newId('tn')
    const otherTenant = newId('tn')
    const integration = newId('in')
    const record = newId('sr')
    const actor = 'user:us_test' as const
    const section = newId('nd')
    const loose = newId('nd')
    let app: DbPool
    let owner: pg.Pool
    let venue: string
    let secondVenue: string
    let otherVenue: string
    let menu: string

    const edit = (venueId = venue, tenantId = tenant) =>
      seedAuthority(tenantId, 'edit', { venueId: venueId as `vn_${string}` })
    const translate = (words: string, texts: unknown, venueId = venue, tenantId = tenant) =>
      translateHeading(app, edit(venueId, tenantId), { venueId, words, texts })
    const list = (venueId = venue, tenantId = tenant) =>
      listOptionHeadings(app, seedCan('menu.see', tenantId, venueId))
    const write = async (source: string, ops: unknown[]) => {
      const changeSet = ChangeSetSchema.parse({
        ...{ id: newId('cs'), source, jobId: newId('jb') },
        actor: source === 'manual' ? actor : `integration:${integration}`,
        observedAt: new Date().toISOString(),
        ops,
      }) as ChangeSet
      expect((await apply(app, tenant, changeSet, seedAuthority(tenant))).rejected).toEqual([])
    }
    const till = `till:${integration}`
    const TYPES: Readonly<Record<string, string>> = {
      section: 'category',
      item: 'article',
      modifier_group: 'supplement_group',
      option: 'supplement',
    }
    const typeOf = new Map<string, string>()
    const node = (id: string) => ({
      link: { integration, externalType: typeOf.get(id), externalId: `pos-${id}` },
    })
    const made = (id: string, nodeType: string, parent: string | null) => {
      typeOf.set(id, TYPES[nodeType] ?? '')
      const under = parent === null ? null : { id: parent }
      return [
        { op: 'createNode', id, nodeType, status: 'active', parent: under },
        { op: 'linkSource', node: { id }, link: node(id).link },
      ]
    }
    const posText = (id: string, fieldKey: string, value: unknown, scope = 'master') => ({
      ...{ op: 'setField', node: node(id), fieldKey, layer: 'till', scope, value },
      ...{ sourceRecordId: record, mappingVersion: 1 },
    })
    const manual = (id: string, fieldKey: string, value: unknown) => ({
      ...{ op: 'setField', node: { id }, fieldKey, layer: 'manual', scope: 'master', value },
    })
    /** An item as the POS sends it, with one group of options under this heading. */
    const withGroup = async (
      name: string,
      heading: string,
      { placed = true, item = newId('nd') } = {},
    ) => {
      const [group, option] = [newId('nd'), newId('nd')]
      await write(till, [
        ...made(item, 'item', null),
        ...made(group, 'modifier_group', item),
        ...made(option, 'option', group),
        posText(item, 'name', { bg_BG: name }),
        posText(item, 'price', { amount_minor: 500, currency: 'EUR' }, `venue:${venue}`),
        posText(group, 'name', { bg_BG: heading }),
        posText(group, 'min', 0),
        posText(group, 'max', 1),
        posText(option, 'name', { bg_BG: 'Ръжен' }),
        ...(placed
          ? [{ op: 'setPlacement', item: { id: item }, section: { id: section }, sortKey: 'end' }]
          : []),
      ])
      await write('manual', [manual(item, 'allergens', [])])
      return group
    }
    const publish = async () => {
      const by = seedAuthority(tenant, 'publish', { venueId: venue as `vn_${string}` })
      const input = { menuId: menu, venueId: venue, reason: 'manual', actor } as const
      return (await publishMenu(app, by, input)).status
    }
    const live = async () => {
      const snapshot = await loadCurrentSnapshot(app, seedCan('publish.see', tenant, venue), menu)
      if (snapshot?.body == null) throw new Error('nothing is published')
      return snapshot.body
    }
    const nameOf = async (group: string): Promise<LocalizedText | undefined> =>
      (await live()).modifier_groups[group as `nd_${string}`]?.name

    let first: string
    let second: string

    beforeAll(async () => {
      owner = openOwnerPool()
      app = createPool(appDatabaseUrl(), { applicationName: 'restro-core-option-headings-tests' })
      await prepareTenant(app, { tenantId: tenant, name: 'Headings club' })
      await prepareTenant(app, { tenantId: otherTenant, name: 'Another club' })
      const prepare = async (tenantId: string, name: string) =>
        (
          await prepareVenue(app, tenantId, {
            ...{ name, slug: testSlug(name), defaultLocale: 'bg_BG' },
            enabledLocales: ['bg_BG', 'en_US', 'de_DE'],
          })
        ).id
      venue = await prepare(tenant, 'headings-main')
      secondVenue = await prepare(tenant, 'headings-second')
      otherVenue = await prepare(otherTenant, 'headings-other')
      menu = (await prepareMenu(app, tenant, venue)).id
      await prepareMenu(app, tenant, secondVenue)
      await prepareMenu(app, otherTenant, otherVenue)
      await withTenantWrite(app, tenant, async (tx) => {
        await tx.execute(sql`
        insert into restro.integrations (id, tenant_id, kind, host)
        values (${integration}, ${tenant}, 'barsy', 'demo.example')`)
        await tx.execute(sql`
        insert into restro.source_records
          (id, tenant_id, integration_id, external_type, external_id, scope, content_hash, raw,
           payload)
        values (${record}, ${tenant}, ${integration}, 'test', 'all', 'master',
                ${sha256Hex(record)}, '{}', '{}'::jsonb)`)
      })
      await write(till, [
        ...made(section, 'section', menu),
        posText(section, 'title', { bg_BG: 'Бургери' }),
      ])
      first = await withGroup('Първи', BREAD)
      second = await withGroup('Втори', BREAD)
      await withGroup('Несортиран', 'Само несортиран', { placed: false, item: loose })
    }, 60_000)

    afterAll(async () => {
      if (owner) await cleanUp(owner, [tenant, otherTenant])
      await owner?.end()
      await app?.end()
    })

    it('translates a heading once for every item that has it, later ones too', async () => {
      expect(await translate(BREAD, { en_US: ' Choose your bread ' })).toEqual({
        ok: true,
        heading: { words: BREAD, label: { en_US: 'Choose your bread' } },
      })
      await publish()
      const name = { bg_BG: BREAD, en_US: 'Choose your bread' }
      expect(await nameOf(first)).toEqual(name)
      expect(await nameOf(second)).toEqual(name)
      const third = await withGroup('Трети', BREAD)
      await publish()
      expect(await nameOf(third)).toEqual(name)
    })

    it('changes nothing of an item but the heading, and waits for a publish', async () => {
      const before = await live()
      const can = seedCan('publish.see', tenant, venue)
      const stamp = await loadDraftStamp(app, can, menu)
      await translate(BREAD, { de_DE: 'Brot wählen' })
      expect((await loadDraftStamp(app, can, menu)).inputs).not.toBe(stamp.inputs)
      expect((await live()).modifier_groups).toEqual(before.modifier_groups)
      const { snapshot } = await loadDraft(app, can, menu)
      expect(diffSnapshots(before, snapshot).otherChanged).toHaveLength(3)
      // What an order is made of: the options with their names and prices.
      expect(snapshot.options).toEqual(before.options)
      expect(await publish()).toBe('published')
      expect((await nameOf(first))?.de_DE).toBe('Brot wählen')
    })

    it('a name the group itself has in a language comes first, in that language only', async () => {
      await write('manual', [manual(second, 'name', { en_US: 'Bread' })])
      await publish()
      expect(await nameOf(second)).toEqual({ bg_BG: BREAD, en_US: 'Bread', de_DE: 'Brot wählen' })
      expect((await nameOf(first))?.en_US).toBe('Choose your bread')
    })

    it('takes a translation away, and puts it back', async () => {
      expect(await translate(BREAD, { de_DE: '' })).toMatchObject({
        heading: { label: { en_US: 'Choose your bread' } },
      })
      await publish()
      expect(await nameOf(first)).not.toHaveProperty('de_DE')
      await translate(BREAD, { en_US: '' })
      expect(await list()).toEqual([{ words: BREAD, label: {} }])
      await translate(BREAD, { en_US: 'Choose your bread' })
      expect(await list()).toEqual([{ words: BREAD, label: { en_US: 'Choose your bread' } }])
    })

    it('words the POS changes are another heading, and the old words keep their translation', async () => {
      await write(till, [posText(first, 'name', { bg_BG: 'Хляб по избор' })])
      await publish()
      expect(await nameOf(first)).toEqual({ bg_BG: 'Хляб по избор' })
      await write(till, [posText(first, 'name', { bg_BG: BREAD })])
      await publish()
      expect((await nameOf(first))?.en_US).toBe('Choose your bread')
    })

    it('a translation like a POS id stops no publish; the same text elsewhere does', async () => {
      // The id the POS knows the section by.
      const id = `pos-${section}`
      await translate(BREAD, { en_US: id })
      expect(await publish()).toBe('published')
      expect((await nameOf(first))?.en_US).toBe(id)
      await write('manual', [manual(section, 'title', { en_US: id })])
      await expect(publish()).rejects.toMatchObject({ code: 'unsafe_snapshot' })
      await write('manual', [manual(section, 'title', { en_US: 'Burgers' })])
      await translate(BREAD, { en_US: 'Choose your bread' })
      expect(await publish()).toBe('published')
    })

    it('a common heading reads in the guest’s language by itself, and nothing else of the item changes (#1446)', async () => {
      const shape = async () => {
        const { items, options, modifier_groups } = await live()
        const groups = Object.entries(modifier_groups).map(([id, { name: _, ...rest }]) => [
          id,
          rest,
        ])
        return { items, options, groups }
      }
      const size = await withGroup('Картофи', 'Не е в списъка')
      await publish()
      const before = await shape()
      expect(await nameOf(size)).toEqual({ bg_BG: 'Не е в списъка' })
      await write(till, [posText(size, 'name', { bg_BG: 'РАЗМЕР' })])
      await publish()
      expect(await nameOf(size)).toEqual({ bg_BG: 'РАЗМЕР', en_US: 'Size', de_DE: 'Größe' })
      // What the guest chooses from, what it costs and what an order carries: ids, limits, prices.
      expect(await shape()).toEqual(before)

      await translate('РАЗМЕР', { en_US: 'How big?' })
      await publish()
      expect(await nameOf(size)).toEqual({ bg_BG: 'РАЗМЕР', en_US: 'How big?', de_DE: 'Größe' })
      await translate('РАЗМЕР', { en_US: '' })
    })

    it('Restro’s own word for a heading stops no publish where the POS once said the same (#1446)', async () => {
      const [size, other] = [await withGroup('Салата', 'Размер'), await withGroup('Торта', 'Парче')]
      // The POS's English word is kept beside ours, which replaced it; then the POS drops it.
      await write(till, [posText(other, 'name', { bg_BG: 'Парче', en_US: 'Size' })])
      await write('manual', [
        {
          ...{ op: 'setField', node: { id: other }, fieldKey: 'name', layer: 'override' },
          ...{
            scope: 'master',
            value: { en_US: 'Slice' },
            basis: { bg_BG: 'Парче', en_US: 'Size' },
          },
        },
      ])
      await write(till, [posText(other, 'name', { bg_BG: 'Парче' })])
      expect(await publish()).toBe('published')
      expect((await nameOf(size))?.en_US).toBe('Size')
      expect((await nameOf(other))?.en_US).toBe('Slice')
    })

    it('a heading only an unsorted item has can be translated', async () => {
      expect(await translate('Само несортиран', { en_US: 'Unsorted only' })).toMatchObject({
        ok: true,
      })
    })

    it('refuses words no group has from the POS, a language not listed, and a bad text', async () => {
      const by = newId('nd')
      await write('manual', [
        {
          ...{ op: 'createNode', id: by, nodeType: 'modifier_group', status: 'active' },
          parent: { id: loose },
        },
        manual(by, 'name', { bg_BG: 'Наша група' }),
      ])
      const before = await list()
      const error = async (words: string, texts: unknown) => {
        const result = await translate(words, texts)
        return result.ok ? null : result.error
      }
      expect(await error('Наша група', { en_US: 'Ours' })).toBe('unknown_heading')
      expect(await error(BREAD, { fr_FR: 'Pain' })).toMatch(/language_not_enabled|invalid_input/)
      expect(await error(BREAD, { ro_RO: 'Pâine' })).toBe('language_not_enabled')
      expect(await error(BREAD, {})).toBe('invalid_input')
      expect(await error('', { en_US: 'x' })).toBe('invalid_input')
      expect(await error(BREAD, { en_US: 'x'.repeat(501) })).toBe('invalid_input')
      expect(await list()).toEqual(before)
    })

    it('belongs to one venue: the same words elsewhere are not translated, nor written there', async () => {
      expect(await list(secondVenue)).toEqual([])
      expect(await translate(BREAD, { en_US: 'x' }, secondVenue)).toMatchObject({
        error: 'unknown_heading',
      })
      expect(await list(otherVenue, otherTenant)).toEqual([])
      expect(await translate(BREAD, { en_US: 'x' }, venue, otherTenant)).toMatchObject({
        error: 'unknown_venue',
      })
    })
  },
)
