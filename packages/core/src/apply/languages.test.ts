// Integration tests on a real Postgres (as restro_app): the connector's language report is
// recorded on the venue and the venue's languages follow it (D77, adjustments L1, I3); a person
// adds, removes and switches languages and picks the main one, and Undo takes it back (D218).

import { createPool, type DbPool, venues, withTenant } from '@restro/db'
import { eq } from 'drizzle-orm'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { seedAuthority, seedCan } from '../access/seed-authority'

import type { ChangeSet } from '../change-set'
import { sha256Hex } from '../hash'
import { type NodeId, newId } from '../ids'
import {
  LANGUAGE_REPORT_KEY,
  type LanguageChange,
  type LanguageReport,
  type VenueLanguages,
} from '../languages'
import type { LocalizedText } from '../locales'
import { diffSnapshots } from '../snapshot/diff'
import type { MenuSnapshot } from '../snapshot/schema'
import { prepareMenu, prepareTenant, prepareVenue } from '../testing/prepare-venue'
import { apply } from './apply'
import {
  changeVenueLanguages,
  readLanguageList,
  readVenueLanguages,
  recordLanguageReport,
} from './languages'
import { setMenuRoute } from './menu-routes'
import { createMenu } from './menus'
import { ProvisionError } from './provision'
import { loadCurrentSnapshot, loadDraft, publishMenu } from './publish'
import { createArea } from './tables'
import { appDatabaseUrl, cleanUp, hasDatabase, openOwnerPool, testSlug } from './test-database'

describe.skipIf(!hasDatabase)('venue languages against Postgres (as the restro_app role)', () => {
  const tenant = newId('tn')
  /** The proof of the Languages page, for one venue. */
  const may = (id: string) => seedCan('venue.features', tenant, id)
  let app: DbPool
  let owner: pg.Pool
  let venueId: string

  const report: LanguageReport = {
    reported_at: '2026-10-12T20:00:00.000Z',
    offered: ['bg_BG', 'en_US', 'de_DE', 'ru_RU'],
    filled: { bg_BG: 50, en_US: 30, de_DE: 12, ru_RU: 1 },
    total: 50,
  }

  beforeAll(async () => {
    owner = openOwnerPool()
    app = createPool(appDatabaseUrl(), { applicationName: 'restro-core-languages-tests' })
    await prepareTenant(app, { tenantId: tenant, name: 'Languages test' })
    const venue = await prepareVenue(app, tenant, {
      name: 'Languages',
      slug: testSlug('languages'),
      defaultLocale: 'bg_BG',
      enabledLocales: ['bg_BG', 'en_US'],
    })
    venueId = venue.id
  })

  afterAll(async () => {
    await app?.end()
    if (owner) {
      await cleanUp(owner, [tenant])
      await owner.end()
    }
  })

  it('a venue without a report has its owner’s languages', async () => {
    const languages = await readVenueLanguages(app, may(venueId))
    expect(languages).toMatchObject({
      main: 'bg_BG',
      listed: ['bg_BG', 'en_US'],
      shown: ['bg_BG', 'en_US'],
      fromTill: [],
      coverage: null,
      report: null,
    })
  })

  it('the first report lists every language the till fills and switches on the well filled ones', async () => {
    // Another setting already there (written by the owner: this test is not about themes).
    await owner.query(
      `update restro.venues set settings = settings || '{"theme": {"brand": "#336699"}}'::jsonb where id = $1`,
      [venueId],
    )
    const languages = await recordLanguageReport(app, seedAuthority(tenant), venueId, report)
    expect(languages.listed).toEqual(['bg_BG', 'en_US', 'de_DE', 'ru_RU'])
    expect(languages.shown).toEqual(['bg_BG', 'en_US', 'de_DE'])
    expect(languages.fromTill).toEqual(['bg_BG', 'en_US', 'de_DE', 'ru_RU'])
    expect(languages.report).toEqual(report)
    const [row] = await withTenant(app, tenant, (tx) =>
      tx.select({ settings: venues.settings }).from(venues).where(eq(venues.id, venueId)),
    )
    expect(row?.settings).toMatchObject({
      theme: { brand: '#336699' },
      [LANGUAGE_REPORT_KEY]: report,
    })
    expect(await readVenueLanguages(app, may(venueId))).toEqual(languages)
  })

  it('the same read reported twice changes nothing', async () => {
    const before = await readVenueLanguages(app, may(venueId))
    expect(await recordLanguageReport(app, seedAuthority(tenant), venueId, report)).toEqual(before)
  })

  it('a newer report replaces the older one and moves no switch', async () => {
    const later = {
      ...report,
      reported_at: '2026-10-13T20:00:00.000Z',
      filled: { bg_BG: 50, ru_RU: 50 },
    }
    const languages = await recordLanguageReport(app, seedAuthority(tenant), venueId, later)
    expect(languages.report).toEqual(later)
    expect(languages.listed).toEqual(['bg_BG', 'en_US', 'de_DE', 'ru_RU'])
    expect(languages.shown).toEqual(['bg_BG', 'en_US', 'de_DE'])
    expect(languages.fromTill).toEqual(['bg_BG', 'en_US', 'de_DE', 'ru_RU'])
  })

  it('refuses a malformed report and a venue the tenant does not have', async () => {
    await expect(
      recordLanguageReport(app, seedAuthority(tenant), venueId, { ...report, total: -1 }),
    ).rejects.toMatchObject({ code: 'invalid_input' })
    await expect(
      recordLanguageReport(app, seedAuthority(tenant), newId('vn'), report),
    ).rejects.toMatchObject({
      code: 'venue_missing',
    })
    await expect(readVenueLanguages(app, may(newId('vn')))).rejects.toBeInstanceOf(ProvisionError)
  })
})

describe.skipIf(!hasDatabase)('changing a venue’s languages (as the restro_app role)', () => {
  const tenant = newId('tn')
  let app: DbPool
  let owner: pg.Pool

  beforeAll(async () => {
    owner = openOwnerPool()
    app = createPool(appDatabaseUrl(), { applicationName: 'restro-core-languages-tests' })
    await prepareTenant(app, { tenantId: tenant, name: 'Languages change test' })
  })

  afterAll(async () => {
    await app?.end()
    if (owner) {
      await cleanUp(owner, [tenant])
      await owner.end()
    }
  })

  /** A venue created in Bulgarian and English, made by hand until a test reports a POS read. */
  async function newVenue(): Promise<string> {
    const venue = await prepareVenue(app, tenant, {
      name: 'Languages',
      slug: testSlug('languages'),
      defaultLocale: 'bg_BG',
      enabledLocales: ['bg_BG', 'en_US'],
    })
    return venue.id
  }

  /** What a complete read of the POS reports: texts filled per language, out of 50. */
  const readOf = (filled: LanguageReport['filled']): LanguageReport => ({
    reported_at: '2026-12-26T20:00:00.000Z',
    offered: ['bg_BG', 'en_US', 'de_DE', 'ru_RU'],
    filled,
    total: 50,
  })

  const change = (venueId: string, step: LanguageChange) =>
    changeVenueLanguages(app, seedAuthority(tenant), { venueId, change: step })

  /** The languages as a person sees them in the settings. */
  const seen = ({ main, listed, shown, fromTill }: VenueLanguages) => ({
    main,
    listed,
    shown,
    fromTill,
  })
  const read = async (venueId: string) =>
    seen(await readVenueLanguages(app, seedCan('venue.features', tenant, venueId)))

  /** The whole venue row, to say that nothing at all was written. */
  const rowOf = async (venueId: string) => {
    const [row] = await withTenant(app, tenant, (tx) =>
      tx.select().from(venues).where(eq(venues.id, venueId)),
    )
    return row
  }

  it('adds a language off, switches it on and off, and removes it', async () => {
    const venueId = await newVenue()
    const added = await change(venueId, { kind: 'add', language: 'de_DE' })
    expect(seen(added.languages)).toEqual({
      main: 'bg_BG',
      listed: ['bg_BG', 'en_US', 'de_DE'],
      shown: ['bg_BG', 'en_US'],
      fromTill: [],
    })
    const on = await change(venueId, { kind: 'show', language: 'de_DE', shown: true })
    expect(on.languages.shown).toEqual(['bg_BG', 'en_US', 'de_DE'])
    const off = await change(venueId, { kind: 'show', language: 'en_US', shown: false })
    expect(off.languages.shown).toEqual(['bg_BG', 'de_DE'])
    expect(off.languages.listed).toEqual(['bg_BG', 'en_US', 'de_DE'])
    const removed = await change(venueId, { kind: 'remove', language: 'de_DE' })
    expect(removed.languages.listed).toEqual(['bg_BG', 'en_US'])
    expect(await read(venueId)).toEqual(seen(removed.languages))
  })

  it('every change has an Undo that returns the exact earlier state', async () => {
    const venueId = await newVenue()
    await recordLanguageReport(
      app,
      seedAuthority(tenant),
      venueId,
      readOf({ bg_BG: 50, de_DE: 2, ru_RU: 40 }),
    )
    await change(venueId, { kind: 'add', language: 'it_IT' })
    await change(venueId, { kind: 'show', language: 'it_IT', shown: true })
    const steps: LanguageChange[] = [
      { kind: 'add', language: 'fr_FR' },
      { kind: 'remove', language: 'it_IT' },
      { kind: 'show', language: 'de_DE', shown: true },
      { kind: 'show', language: 'ru_RU', shown: false },
      { kind: 'main', language: 'de_DE' },
      { kind: 'main', language: 'ru_RU' },
    ]
    for (const step of steps) {
      const before = await read(venueId)
      const { undo } = await change(venueId, step)
      expect(await read(venueId), step.kind).not.toEqual(before)
      if (undo === null) throw new Error(`${step.kind} has no Undo`)
      await change(venueId, undo)
      expect(await read(venueId), step.kind).toEqual(before)
    }
  })

  it('making a language the main one switches it on; the earlier one stays listed and on', async () => {
    const venueId = await newVenue()
    await change(venueId, { kind: 'add', language: 'de_DE' })
    const { languages } = await change(venueId, { kind: 'main', language: 'de_DE' })
    expect(seen(languages)).toEqual({
      main: 'de_DE',
      listed: ['de_DE', 'bg_BG', 'en_US'],
      shown: ['de_DE', 'bg_BG', 'en_US'],
      fromTill: [],
    })
  })

  it('keeps the language the venue was created with, from the first change of the main one on', async () => {
    const venueId = await newVenue()
    const home = async () => (await rowOf(venueId))?.settings.home_language
    await change(venueId, { kind: 'add', language: 'de_DE' })
    expect(await home()).toBeUndefined()
    const first = await change(venueId, { kind: 'main', language: 'en_US' })
    expect(await home()).toBe('bg_BG')
    await change(venueId, { kind: 'main', language: 'de_DE' })
    expect(await home()).toBe('bg_BG')
    await change(venueId, { kind: 'main', language: 'en_US' })
    const again = await change(venueId, { kind: 'main', language: 'bg_BG' })
    await change(venueId, again.undo!)
    expect((await rowOf(venueId))?.defaultLocale).toBe('en_US')
    expect(await home()).toBe('bg_BG')
    expect(first.undo).toEqual({ kind: 'undo_main', language: 'en_US' })
  })

  it('refuses what the list does not allow, and writes nothing', async () => {
    const venueId = await newVenue()
    await recordLanguageReport(
      app,
      seedAuthority(tenant),
      venueId,
      readOf({ bg_BG: 50, en_US: 50, de_DE: 1 }),
    )
    const before = await rowOf(venueId)
    const refusals: [LanguageChange, string][] = [
      // From the POS, also when a person had listed it first.
      [{ kind: 'remove', language: 'de_DE' }, 'from_till'],
      [{ kind: 'remove', language: 'en_US' }, 'from_till'],
      [{ kind: 'remove', language: 'bg_BG' }, 'is_main'],
      [{ kind: 'show', language: 'bg_BG', shown: false }, 'is_main'],
      [{ kind: 'show', language: 'tr_TR', shown: true }, 'not_listed'],
      [{ kind: 'main', language: 'tr_TR' }, 'not_listed'],
      [{ kind: 'undo_main', language: 'bg_BG' }, 'undo_gone'],
    ]
    for (const [step, code] of refusals) {
      await expect(change(venueId, step), step.kind).rejects.toMatchObject({ code })
    }
    expect(await rowOf(venueId)).toEqual(before)
  })

  it('refuses a language we do not support, a missing venue and a deleted one', async () => {
    const venueId = await newVenue()
    const add: LanguageChange = { kind: 'add', language: 'de_DE' }
    await expect(
      change(venueId, { kind: 'add', language: 'xx_XX' } as unknown as LanguageChange),
    ).rejects.toMatchObject({ code: 'invalid_input' })
    await expect(change(newId('vn'), add)).rejects.toMatchObject({ code: 'venue_missing' })
    await owner.query('update restro.venues set archived_at = now() where id = $1', [venueId])
    await expect(change(venueId, add)).rejects.toMatchObject({ code: 'venue_archived' })
  })

  it('what is already so writes nothing and has no Undo', async () => {
    const venueId = await newVenue()
    const before = await rowOf(venueId)
    const steps: LanguageChange[] = [
      { kind: 'add', language: 'en_US' },
      { kind: 'show', language: 'en_US', shown: true },
      { kind: 'main', language: 'bg_BG' },
      { kind: 'remove', language: 'tr_TR' },
    ]
    for (const step of steps) {
      const { undo } = await change(venueId, step)
      expect(undo, step.kind).toBeNull()
    }
    expect(await rowOf(venueId)).toEqual(before)
  })

  it('leaves the venue’s other settings alone', async () => {
    const venueId = await newVenue()
    await owner.query(
      `update restro.venues set settings = settings || '{"theme": {"brand": "#336699"}}'::jsonb where id = $1`,
      [venueId],
    )
    await change(venueId, { kind: 'add', language: 'de_DE' })
    expect((await rowOf(venueId))?.settings).toMatchObject({ theme: { brand: '#336699' } })
  })

  it('two people at the same moment lose neither change', async () => {
    const venueId = await newVenue()
    await Promise.all([
      change(venueId, { kind: 'add', language: 'de_DE' }),
      change(venueId, { kind: 'add', language: 'it_IT' }),
      change(venueId, { kind: 'show', language: 'en_US', shown: false }),
    ])
    expect(await read(venueId)).toEqual({
      main: 'bg_BG',
      listed: ['bg_BG', 'en_US', 'de_DE', 'it_IT'],
      shown: ['bg_BG'],
      fromTill: [],
    })
  })

  it('one makes a language the main one while another switches it off: one valid main, always on', async () => {
    const venueId = await newVenue()
    await Promise.allSettled([
      change(venueId, { kind: 'main', language: 'en_US' }),
      change(venueId, { kind: 'show', language: 'en_US', shown: false }),
      change(venueId, { kind: 'remove', language: 'en_US' }),
    ])
    const { main, listed, shown } = await read(venueId)
    expect(listed).toContain(main)
    expect(shown).toContain(main)
  })

  it('a person and a read of the POS at the same moment lose neither change', async () => {
    const venueId = await newVenue()
    await Promise.all([
      recordLanguageReport(
        app,
        seedAuthority(tenant),
        venueId,
        readOf({ bg_BG: 50, de_DE: 40, ru_RU: 1 }),
      ),
      change(venueId, { kind: 'show', language: 'en_US', shown: false }),
      change(venueId, { kind: 'add', language: 'it_IT' }),
      recordLanguageReport(
        app,
        seedAuthority(tenant),
        venueId,
        readOf({ bg_BG: 50, de_DE: 40, ru_RU: 1 }),
      ),
    ])
    expect(await read(venueId)).toEqual({
      main: 'bg_BG',
      listed: ['bg_BG', 'en_US', 'de_DE', 'it_IT', 'ru_RU'],
      shown: ['bg_BG', 'de_DE'],
      fromTill: ['bg_BG', 'de_DE', 'ru_RU'],
    })
  })

  it('a language switched off stays off after the next read, however well the POS fills it', async () => {
    const venueId = await newVenue()
    await recordLanguageReport(
      app,
      seedAuthority(tenant),
      venueId,
      readOf({ bg_BG: 50, de_DE: 40 }),
    )
    await change(venueId, { kind: 'show', language: 'de_DE', shown: false })
    await recordLanguageReport(
      app,
      seedAuthority(tenant),
      venueId,
      readOf({ bg_BG: 50, de_DE: 50 }),
    )
    expect((await read(venueId)).shown).toEqual(['bg_BG', 'en_US'])
  })

  describe('names in the language', () => {
    /** Puts a section with these items on a menu, every name in the languages given. */
    async function fill(
      menuId: string,
      title: LocalizedText,
      names: readonly LocalizedText[],
    ): Promise<{ section: NodeId; items: NodeId[] }> {
      const section = newId('nd')
      const items = names.map(() => newId('nd'))
      const manual = (id: string, fieldKey: string, value: unknown) => ({
        op: 'setField',
        node: { id },
        fieldKey,
        layer: 'manual',
        scope: 'master',
        value,
      })
      const result = await apply(
        app,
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
              parent: { id: menuId },
              status: 'active',
              sortKey: 'end',
            },
            manual(section, 'title', title),
            ...items.flatMap((id, index) => [
              { op: 'createNode', id, nodeType: 'item', parent: null, status: 'active' },
              manual(id, 'name', names[index]),
              manual(id, 'price', { amount_minor: 500, currency: 'EUR' }),
              { op: 'setPlacement', item: { id }, section: { id: section }, sortKey: 'end' },
            ]),
          ],
        } as unknown as ChangeSet,
        seedAuthority(tenant),
      )
      expect(result.rejected).toEqual([])
      return { section, items }
    }

    /** A venue whose menu has a section and two items, one of them only in Bulgarian. */
    async function venueWithMenu() {
      const venueId = await newVenue()
      const menu = await prepareMenu(app, tenant, venueId)
      const made = await fill(menu.id, { bg_BG: 'Коктейли', en_US: 'Cocktails' }, [
        { bg_BG: 'Негрони', en_US: 'Negroni' },
        { bg_BG: 'Домашна лимонада' },
      ])
      return { venueId, menuId: menu.id, ...made }
    }

    it('a language is refused as the main one with the number the screen shows', async () => {
      const { venueId } = await venueWithMenu()
      await change(venueId, { kind: 'add', language: 'de_DE' })
      const before = await rowOf(venueId)
      const list = await readLanguageList(app, seedCan('venue.features', tenant, venueId))
      expect(seen(list.languages)).toEqual(await read(venueId))
      expect(list.missing).toEqual({ bg_BG: 0, en_US: 1, de_DE: 3 })
      await expect(change(venueId, { kind: 'main', language: 'en_US' })).rejects.toMatchObject({
        code: 'names_missing',
        missing: 1,
      })
      await expect(change(venueId, { kind: 'main', language: 'de_DE' })).rejects.toMatchObject({
        code: 'names_missing',
        missing: 3,
      })
      expect(await rowOf(venueId)).toEqual(before)
    })

    it('missing names do not stop guests seeing a language; the answer says how many', async () => {
      const { venueId } = await venueWithMenu()
      const off = await change(venueId, { kind: 'show', language: 'en_US', shown: false })
      expect(off.missing).toBe(0)
      const on = await change(venueId, { kind: 'show', language: 'en_US', shown: true })
      expect(on.languages.shown).toEqual(['bg_BG', 'en_US'])
      expect(on.missing).toBe(1)
    })

    it('an item under the POS’s own internal name does not stop it (D75)', async () => {
      const { venueId, items } = await venueWithMenu()
      const lemonade = items[1] as NodeId
      const own = { tillOwnNames: async () => [lemonade] }
      // A person typed the lemonade's name here, so it still counts.
      expect(
        (await readLanguageList(app, seedCan('venue.features', tenant, venueId), own)).missing
          .en_US,
      ).toBe(1)
      // The same name as the POS sends it: nobody here has named the item.
      const [integration, record] = [newId('in'), newId('sr')]
      await owner.query(
        `insert into restro.integrations (id, tenant_id, kind, host) values ($1, $2, 'barsy', 'demo.example')`,
        [integration, tenant],
      )
      await owner.query(
        `insert into restro.source_records
           (id, tenant_id, integration_id, external_type, external_id, scope, content_hash, raw, payload)
         values ($1, $2, $3, 'article', '77', 'master', $4, '{}', '{}'::jsonb)`,
        [record, tenant, integration, sha256Hex(record)],
      )
      await owner.query(
        `update restro.field_values
           set layer = 'till', source = $2, source_record_id = $3, mapping_version = 1
         where node_id = $1 and field_key = 'name'`,
        [lemonade, `till:${integration}`, record],
      )
      expect(
        (await readLanguageList(app, seedCan('venue.features', tenant, venueId))).missing.en_US,
      ).toBe(1)
      expect(
        (await readLanguageList(app, seedCan('venue.features', tenant, venueId), own)).missing
          .en_US,
      ).toBe(0)
      const step: LanguageChange = { kind: 'main', language: 'en_US' }
      const { languages } = await changeVenueLanguages(
        app,
        seedAuthority(tenant),
        { venueId, change: step },
        own,
      )
      expect(languages.main).toBe('en_US')
    })

    it('counts every menu guests see, and no menu they do not', async () => {
      const { venueId } = await venueWithMenu()
      const second = await createMenu(app, seedAuthority(tenant), { venueId, name: 'Градина' })
      if (!second.ok) throw new Error(second.reason)
      const menuId = second.menu.id
      await fill(menuId, { bg_BG: 'Бира' }, [{ bg_BG: 'Наливна' }])
      const missing = async () =>
        (await readLanguageList(app, seedCan('venue.features', tenant, venueId))).missing.en_US
      expect(await missing()).toBe(1)
      await publishMenu(app, seedAuthority(tenant, 'publish'), {
        menuId,
        venueId,
        reason: 'manual',
        actor: 'user:us_test',
      })
      expect(await missing()).toBe(1)
      const area = await createArea(app, seedAuthority(tenant), venueId, 'Градина')
      if (!area.ok) throw new Error(area.reason)
      const areaId = area.area.id
      expect(
        await setMenuRoute(app, seedAuthority(tenant), { venueId, target: { areaId }, menuId }),
      ).toMatchObject({
        ok: true,
      })
      expect(await missing()).toBe(3)
    })

    it('Undo gives the earlier main language back even when a name is missing in it by then', async () => {
      const venueId = await newVenue()
      const menu = await prepareMenu(app, tenant, venueId)
      await fill(menu.id, { bg_BG: 'Коктейли', en_US: 'Cocktails' }, [
        { bg_BG: 'Негрони', en_US: 'Negroni' },
      ])
      const before = await read(venueId)
      const { undo } = await change(venueId, { kind: 'main', language: 'en_US' })
      await fill(menu.id, { en_US: 'Beer' }, [{ en_US: 'Draught' }])
      if (undo === null) throw new Error('no Undo')
      await change(venueId, undo)
      expect(await read(venueId)).toEqual(before)
    })

    describe('what guests read', () => {
      type Scope = { readonly venueId: string; readonly menuId: string }

      const published = async ({ venueId, menuId }: Scope): Promise<MenuSnapshot> => {
        const row = await loadCurrentSnapshot(app, seedCan('publish.see', tenant, venueId), menuId)
        if (row?.body == null) throw new Error('nothing published')
        return row.body
      }
      const publish = ({ venueId, menuId }: Scope, reason: 'manual' | 'auto_sync' = 'manual') =>
        publishMenu(app, seedAuthority(tenant, 'publish'), {
          venueId,
          menuId,
          reason,
          actor: 'user:us_test',
        })
      /** The changes the header says are waiting for Publish. */
      const waiting = async (scope: Scope) => {
        const draft = await loadDraft(
          app,
          seedCan('publish.see', tenant, scope.venueId),
          scope.menuId,
        )
        const live = await published(scope)
        return {
          total: diffSnapshots(live, draft.snapshot).total,
          same: live.snapshot.hash === draft.snapshot.snapshot.hash,
        }
      }

      it('a language switched off stays with guests until the menu is published', async () => {
        const { venueId, menuId } = await venueWithMenu()
        const scope = { venueId, menuId }
        await publish(scope)
        expect(await waiting(scope)).toEqual({ total: 0, same: true })

        const { undo } = await change(venueId, {
          kind: 'show',
          language: 'en_US',
          shown: false,
        })
        expect((await published(scope)).locales.available).toEqual(['bg_BG', 'en_US'])
        expect(await waiting(scope)).toEqual({ total: 1, same: false })

        // Undo leaves nothing to publish.
        if (undo === null) throw new Error('no Undo')
        await change(venueId, undo)
        expect(await waiting(scope)).toEqual({ total: 0, same: true })

        await change(venueId, { kind: 'show', language: 'en_US', shown: false })
        await publish(scope)
        const after = await published(scope)
        expect(after.locales).toEqual({ default: 'bg_BG', available: ['bg_BG'] })
        expect(JSON.stringify(after)).not.toContain('en_US')
        expect(JSON.stringify(after)).not.toContain('Negroni')
      })

      it('the automatic publish after a read of the POS carries the change too', async () => {
        const { venueId, menuId } = await venueWithMenu()
        const scope = { venueId, menuId }
        await publish(scope)
        await change(venueId, { kind: 'add', language: 'de_DE' })
        // On the list and off: nothing for guests, so nothing to publish.
        expect(await waiting(scope)).toEqual({ total: 0, same: true })
        await change(venueId, { kind: 'show', language: 'de_DE', shown: true })
        expect(await waiting(scope)).toEqual({ total: 1, same: false })
        await publish(scope, 'auto_sync')
        expect((await published(scope)).locales).toEqual({
          default: 'bg_BG',
          available: ['bg_BG', 'en_US', 'de_DE'],
        })
      })

      it('leaves no item or section out: a name in any language shows, one switched off included', async () => {
        const venueId = await newVenue()
        const { id: menuId } = await prepareMenu(app, tenant, venueId)
        const scope = { venueId, menuId }
        const { section, items } = await fill(menuId, { en_US: 'Cocktails' }, [
          { bg_BG: 'Негрони', en_US: 'Negroni' },
          { en_US: 'Lemonade' },
        ])
        await change(venueId, { kind: 'show', language: 'en_US', shown: false })
        await publish(scope)
        const file = await published(scope)
        expect(file.sections[section]?.title).toEqual({ en_US: 'Cocktails' })
        expect(items.map((id) => file.items[id]?.name)).toEqual([
          { bg_BG: 'Негрони' },
          { en_US: 'Lemonade' },
        ])
      })

      it('a venue from before the switches publishes the same menu, before and after its next read', async () => {
        const { venueId, menuId } = await venueWithMenu()
        const scope = { venueId, menuId }
        // Its last read, stored before the switches existed: German well filled, Russian barely.
        const old = {
          ...readOf({ bg_BG: 50, en_US: 30, de_DE: 12, ru_RU: 1 }),
          reported_at: '2026-12-01T20:00:00.000Z',
        }
        await owner.query(
          `update restro.venues set settings = settings || jsonb_build_object('languages_report', $2::jsonb) where id = $1`,
          [venueId, JSON.stringify(old)],
        )
        await publish(scope)
        expect((await published(scope)).locales.available).toEqual(['bg_BG', 'en_US', 'de_DE'])

        // The next read finds German below the 20% and Russian above it: guests' languages stay.
        await recordLanguageReport(
          app,
          seedAuthority(tenant),
          venueId,
          readOf({ bg_BG: 50, de_DE: 2, ru_RU: 40 }),
        )
        expect(await waiting(scope)).toEqual({ total: 0, same: true })
      })
    })
  })
})
