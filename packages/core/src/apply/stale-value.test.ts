// A save that is based on a value someone else has since changed (#829, T52): a field write may
// carry `expected`, the slot's value as the editor loaded it (null = none), and apply() refuses
// it with `stale_value`, handing back the stored value, when the slot holds something else. A
// write without `expected` behaves as before; writes to different fields never block each
// other. As the restro_app role on a real Postgres; skipped without a database.

import { createPool, type DbPool, events, fieldValues, withTenant } from '@restro/db'
import { withTenantWrite } from '@restro/db/write'
import { asc, eq, sql } from 'drizzle-orm'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { seedAuthority } from '../access/seed-authority'

import type { ChangeSet } from '../change-set'
import { sha256Hex } from '../hash'
import { type NodeId, newId } from '../ids'
import { prepareTenant, prepareVenue } from '../testing/prepare-venue'
import { apply } from './apply'
import { appDatabaseUrl, cleanUp, hasDatabase, openOwnerPool, testSlug } from './test-database'

describe.skipIf(!hasDatabase)('a save based on a value changed since (as restro_app)', () => {
  const tenant = newId('tn')
  const integration = newId('in')
  const EXTERNAL_ID = 'ext82900'
  let app: DbPool
  let owner: pg.Pool
  let record: string

  const changeSet = (source: string, ops: unknown[]): ChangeSet =>
    ({
      id: newId('cs'),
      source,
      jobId: newId('jb'),
      actor: source === 'manual' ? 'user:us_test' : `integration:${integration}`,
      observedAt: new Date().toISOString(),
      ops,
    }) as ChangeSet
  const save = (ops: unknown[]) =>
    apply(app, tenant, changeSet('manual', ops), seedAuthority(tenant))
  const set = (node: NodeId, fieldKey: string, value: unknown, extra: object = {}) => ({
    op: 'setField',
    node: { id: node },
    fieldKey,
    layer: 'manual',
    scope: 'master',
    value,
    ...extra,
  })
  const link = { integration, externalType: 'article', externalId: EXTERNAL_ID }

  const valuesOf = (node: string) =>
    withTenant(app, tenant, (tx) =>
      tx
        .select()
        .from(fieldValues)
        .where(eq(fieldValues.nodeId, node))
        .orderBy(asc(fieldValues.fieldKey), asc(fieldValues.layer), asc(fieldValues.scope)),
    )
  const stored = async (node: string, fieldKey: string, layer = 'manual') =>
    (await valuesOf(node)).find((row) => row.fieldKey === fieldKey && row.layer === layer)
  const eventsOf = (node: string) =>
    withTenant(app, tenant, (tx) =>
      tx.select().from(events).where(eq(events.nodeId, node)).orderBy(asc(events.seq)),
    )

  /** A fresh hand-made item, so each test owns its slots. */
  async function newItem(): Promise<NodeId> {
    const id = newId('nd')
    const result = await save([
      { op: 'createNode', id, nodeType: 'item', parent: null, status: 'active' },
    ])
    expect(result.rejected).toEqual([])
    return id
  }

  beforeAll(async () => {
    owner = openOwnerPool()
    app = createPool(appDatabaseUrl(), { applicationName: 'restro-core-stale-value-tests' })
    await prepareTenant(app, { tenantId: tenant, name: 'Stale save club' })
    await prepareVenue(app, tenant, { name: 'Main', slug: testSlug('stale') })
    await withTenantWrite(app, tenant, (tx) =>
      tx.execute(sql`
        insert into restro.integrations (id, tenant_id, kind, host)
        values (${integration}, ${tenant}, 'barsy', 'stale.example')`),
    )
    record = newId('sr')
    await withTenantWrite(app, tenant, (tx) =>
      tx.execute(sql`
        insert into restro.source_records
          (id, tenant_id, integration_id, external_type, external_id, scope, content_hash, raw,
           payload)
        values (${record}, ${tenant}, ${integration}, 'article', ${EXTERNAL_ID}, 'master',
                ${sha256Hex(record)}, '{}', '{}'::jsonb)`),
    )
  })

  afterAll(async () => {
    await app?.end()
    if (owner) {
      await cleanUp(owner, [tenant])
      await owner.end()
    }
  })

  it('refuses a stale save with stale_value, returns the stored value and writes nothing', async () => {
    const item = await newItem()
    expect((await save([set(item, 'abv', 12)])).applied).toBe(1)
    // Both editors loaded 12. The first saves 14; the second, still on 12, saves 16.
    expect((await save([set(item, 'abv', 14, { expected: 12 })])).applied).toBe(1)
    const rowBefore = await stored(item, 'abv')
    const eventsBefore = await eventsOf(item)

    const second = await save([set(item, 'abv', 16, { expected: 12 })])

    expect(second).toMatchObject({ applied: 0, eventsWritten: 0 })
    expect(second.rejected).toEqual([
      expect.objectContaining({
        opIndex: 0,
        code: 'stale_value',
        fieldKey: 'abv',
        storedValue: 14,
      }),
    ])
    expect(await stored(item, 'abv')).toEqual(rowBefore)
    expect(await eventsOf(item)).toEqual(eventsBefore)
  })

  it('writes when expected matches the stored value', async () => {
    const item = await newItem()
    await save([set(item, 'abv', 12)])
    const result = await save([set(item, 'abv', 14, { expected: 12 })])
    expect(result).toMatchObject({ applied: 1, rejected: [] })
    expect((await stored(item, 'abv'))?.value).toBe(14)
  })

  it('writes expected null against an empty slot, refuses it against a filled one', async () => {
    const item = await newItem()
    expect(await save([set(item, 'abv', 12, { expected: null })])).toMatchObject({
      applied: 1,
      rejected: [],
    })
    const late = await save([set(item, 'abv', 20, { expected: null })])
    expect(late.rejected).toEqual([
      expect.objectContaining({ code: 'stale_value', storedValue: 12 }),
    ])
    expect((await stored(item, 'abv'))?.value).toBe(12)
  })

  it('refuses a save that expected a value when the slot was emptied meanwhile', async () => {
    const item = await newItem()
    await save([set(item, 'abv', 12)])
    await save([
      { op: 'clearField', node: { id: item }, fieldKey: 'abv', layer: 'manual', scope: 'master' },
    ])
    const result = await save([set(item, 'abv', 14, { expected: 12 })])
    expect(result.rejected).toEqual([
      expect.objectContaining({ code: 'stale_value', storedValue: null }),
    ])
    expect(await stored(item, 'abv')).toBeUndefined()
  })

  it('leaves a write without expected exactly as before (last write wins)', async () => {
    const item = await newItem()
    await save([set(item, 'abv', 12)])
    await save([set(item, 'abv', 14)])
    expect(await save([set(item, 'abv', 16)])).toMatchObject({ applied: 1, rejected: [] })
    expect((await stored(item, 'abv'))?.value).toBe(16)
  })

  it('writes two saves to different fields of one item, each with its own expected', async () => {
    const item = await newItem()
    await save([set(item, 'abv', 12), set(item, 'internal_note', 'old note')])
    // Both editors loaded the same item; one saves the ABV, the other the note.
    const first = await save([set(item, 'abv', 14, { expected: 12 })])
    const second = await save([set(item, 'internal_note', 'new note', { expected: 'old note' })])
    expect(first).toMatchObject({ applied: 1, rejected: [] })
    expect(second).toMatchObject({ applied: 1, rejected: [] })
    expect((await stored(item, 'abv'))?.value).toBe(14)
    expect((await stored(item, 'internal_note'))?.value).toBe('new note')
  })

  it('refuses a stale translation save and returns every language as stored', async () => {
    const item = await newItem()
    const loaded = { bg_BG: 'Мохито', en_US: 'Mojito' }
    await save([set(item, 'name', loaded)])
    // One editor adds German; another, still on what it loaded, adds English changes.
    const german = { ...loaded, de_DE: 'Mojito (DE)' }
    expect((await save([set(item, 'name', german, { expected: loaded })])).applied).toBe(1)
    const result = await save([
      set(item, 'name', { ...loaded, en_US: 'Mojito, house' }, { expected: loaded }),
    ])
    expect(result.rejected).toEqual([
      expect.objectContaining({ code: 'stale_value', fieldKey: 'name', storedValue: german }),
    ])
    expect((await stored(item, 'name'))?.value).toEqual(german)
  })

  it('matches expected by the field type’s hash, not by its spelling', async () => {
    const item = await newItem()
    await save([set(item, 'dietary', ['vegan', 'vegetarian'])])
    const result = await save([
      set(item, 'dietary', ['vegan'], { expected: ['vegetarian', 'vegan'] }),
    ])
    expect(result).toMatchObject({ applied: 1, rejected: [] })
  })

  it('refuses a stale clear and keeps the value', async () => {
    const item = await newItem()
    await save([set(item, 'abv', 12)])
    await save([set(item, 'abv', 14)])
    const result = await save([
      {
        op: 'clearField',
        node: { id: item },
        fieldKey: 'abv',
        layer: 'manual',
        scope: 'master',
        expected: 12,
      },
    ])
    expect(result.rejected).toEqual([
      expect.objectContaining({ code: 'stale_value', storedValue: 14 }),
    ])
    expect((await stored(item, 'abv'))?.value).toBe(14)
  })

  it('refuses an override that another person changed in between', async () => {
    const item = newId('nd')
    const till = (fieldKey: string, value: unknown) => ({
      op: 'setField',
      node: { link },
      fieldKey,
      layer: 'till',
      scope: 'master',
      value,
      sourceRecordId: record,
      mappingVersion: 1,
    })
    const pulled = await apply(
      app,
      tenant,
      changeSet(`till:${integration}`, [
        { op: 'createNode', id: item, nodeType: 'item', parent: null, status: 'active' },
        { op: 'linkSource', node: { id: item }, link },
        till('name', { bg_BG: 'Негрони', en_US: 'Negroni' }),
      ]),
      seedAuthority(tenant),
    )
    expect(pulled.rejected).toEqual([])
    const basis = { bg_BG: 'Негрони', en_US: 'Negroni' }
    const override = (value: unknown, expected: unknown) => ({
      op: 'setField',
      node: { id: item },
      fieldKey: 'name',
      layer: 'override',
      scope: 'master',
      value,
      basis,
      expected,
    })
    const mine = { bg_BG: 'Негрони', en_US: 'Negroni, ours' }
    expect((await save([override(mine, null)])).applied).toBe(1)
    const theirs = await save([override({ bg_BG: 'Негрони', en_US: 'House Negroni' }, null)])
    expect(theirs.rejected).toEqual([
      expect.objectContaining({ code: 'stale_value', storedValue: mine }),
    ])
    expect((await stored(item, 'name', 'override'))?.value).toEqual(mine)
  })

  // An override's basis is the till's value the editor showed (#1165). With `expected`, apply()
  // also refuses it when the till has moved since, so no basis the person never saw is stored.
  describe('an override based on a till value that has moved since (#1165)', () => {
    const NAME = { bg_BG: 'Негрони', en_US: 'Negroni' }
    const MOVED = { bg_BG: 'Негрони', en_US: 'Negroni Sbagliato' }
    const OURS = { bg_BG: 'Негрони', en_US: 'Negroni, ours' }

    const pull = (ops: unknown[]) =>
      apply(app, tenant, changeSet(`till:${integration}`, ops), seedAuthority(tenant))
    const tillName = (item: NodeId, value: unknown) => ({
      op: 'setField',
      node: { id: item },
      fieldKey: 'name',
      layer: 'till',
      scope: 'master',
      value,
      sourceRecordId: record,
      mappingVersion: 1,
    })
    const override = (item: NodeId, fieldKey: string, value: unknown, extra: object) => ({
      op: 'setField',
      node: { id: item },
      fieldKey,
      layer: 'override',
      scope: 'master',
      value,
      ...extra,
    })

    /** A fresh item linked to the till, whose till name is NAME. */
    async function linkedItem(): Promise<NodeId> {
      const id = newId('nd')
      const result = await pull([
        { op: 'createNode', id, nodeType: 'item', parent: null, status: 'active' },
        {
          op: 'linkSource',
          node: { id },
          link: { integration, externalType: 'article', externalId: id },
        },
        tillName(id, NAME),
      ])
      expect(result.rejected).toEqual([])
      return id
    }

    it('refuses an override whose basis is no longer the till’s value and stores nothing', async () => {
      const item = await linkedItem()
      // The sheet loaded NAME; then a sync moved the till.
      expect((await pull([tillName(item, MOVED)])).applied).toBe(1)
      const eventsBefore = await eventsOf(item)

      const result = await save([override(item, 'name', OURS, { basis: NAME, expected: null })])

      expect(result).toMatchObject({ applied: 0, eventsWritten: 0 })
      expect(result.rejected).toEqual([
        expect.objectContaining({ code: 'stale_value', fieldKey: 'name', storedValue: null }),
      ])
      expect(await stored(item, 'name', 'override')).toBeUndefined()
      expect(await eventsOf(item)).toEqual(eventsBefore)
    })

    it('applies the override when the till is unchanged and stores its basis', async () => {
      const item = await linkedItem()
      const result = await save([override(item, 'name', OURS, { basis: NAME, expected: null })])
      expect(result).toMatchObject({ applied: 1, rejected: [] })
      const row = await stored(item, 'name', 'override')
      expect(row?.value).toEqual(OURS)
      expect(row?.basis).toEqual(NAME)
    })

    it('leaves an override without expected as before: its basis is not checked', async () => {
      const item = await linkedItem()
      await pull([tillName(item, MOVED)])
      const result = await save([override(item, 'name', OURS, { basis: NAME })])
      expect(result).toMatchObject({ applied: 1, rejected: [] })
      expect((await stored(item, 'name', 'override'))?.basis).toEqual(NAME)
    })

    it('stores no row for an override that is both stale and invalid, and says it is invalid', async () => {
      const item = await linkedItem()
      await pull([tillName(item, MOVED)])
      // An invalid value is normally kept with its reason (V1) in an empty slot; not when stale.
      const result = await save([override(item, 'name', 42, { basis: NAME, expected: null })])
      expect(result.rejected).toEqual([expect.objectContaining({ code: 'V1' })])
      expect(await stored(item, 'name', 'override')).toBeUndefined()
    })

    it('stores no row for a manual write that is both stale and invalid', async () => {
      const item = await newItem()
      // The editor loaded 12; someone cleared it; the editor now sends an out-of-range value.
      const result = await save([set(item, 'abv', 150, { expected: 12 })])
      expect(result.rejected).toEqual([expect.objectContaining({ code: 'V1' })])
      expect(await stored(item, 'abv')).toBeUndefined()
    })

    it('shows the layer refusal, not stale_value, for a write the layer rules refuse', async () => {
      const item = await linkedItem()
      // The internal note is ours (builder-owned): no override, whatever the editor loaded.
      const result = await save([
        override(item, 'internal_note', 'Bitter', { basis: 'Old', expected: 'Someone else’s' }),
      ])
      expect(result.rejected).toEqual([expect.objectContaining({ code: 'layer_not_allowed' })])
      expect(await stored(item, 'internal_note', 'override')).toBeUndefined()
    })

    // A save may name the languages the person changed (`basisLocales`, #1378): the others keep the
    // reference they had. The check above stays as it is: `basis` is still the till's whole value
    // the person saw.
    describe('a save that names the languages it changed (#1378)', () => {
      const MINE = { bg_BG: 'Негрони, наше', en_US: 'Negroni, ours' }

      /** OURS over NAME, as the first save stored it. */
      async function overriddenItem(): Promise<NodeId> {
        const item = await linkedItem()
        const result = await save([override(item, 'name', OURS, { basis: NAME, expected: null })])
        expect(result.rejected).toEqual([])
        return item
      }

      it('is refused all the same when the till moved after it was loaded, whichever it names', async () => {
        const item = await overriddenItem()
        // The sheet loaded NAME; then a sync moved the English name.
        await pull([tillName(item, MOVED)])
        const rowBefore = await stored(item, 'name', 'override')
        const eventsBefore = await eventsOf(item)

        for (const basisLocales of [['bg_BG'], ['en_US'], []]) {
          const result = await save([
            override(item, 'name', MINE, { basis: NAME, basisLocales, expected: OURS }),
          ])
          expect(result, basisLocales.join()).toMatchObject({ applied: 0, eventsWritten: 0 })
          expect(result.rejected, basisLocales.join()).toEqual([
            expect.objectContaining({ code: 'stale_value', fieldKey: 'name', storedValue: OURS }),
          ])
        }
        expect(await stored(item, 'name', 'override')).toEqual(rowBefore)
        expect(await eventsOf(item)).toEqual(eventsBefore)
      })

      it('is accepted over the till’s value of today; a language left alone keeps its reference', async () => {
        const item = await overriddenItem()
        await pull([tillName(item, { bg_BG: 'Негрони Сбалято', en_US: 'Negroni Sbagliato' })])
        const basis = { bg_BG: 'Негрони Сбалято', en_US: 'Negroni Sbagliato' }

        const bulgarian = await save([
          override(item, 'name', MINE, { basis, basisLocales: ['bg_BG'], expected: OURS }),
        ])
        expect(bulgarian).toMatchObject({ applied: 1, rejected: [] })
        expect(await stored(item, 'name', 'override')).toMatchObject({
          value: MINE,
          basis: { bg_BG: 'Негрони Сбалято', en_US: 'Negroni' },
        })

        const both = { ...MINE, en_US: 'House Negroni' }
        const english = await save([
          override(item, 'name', both, { basis, basisLocales: ['en_US'], expected: MINE }),
        ])
        expect(english).toMatchObject({ applied: 1, rejected: [] })
        expect(await stored(item, 'name', 'override')).toMatchObject({ value: both, basis })
      })

      it('writes nothing when neither the text nor the reference it leaves would change', async () => {
        const item = await overriddenItem()
        await pull([tillName(item, MOVED)])
        const eventsBefore = await eventsOf(item)
        // Nothing looked at, or a language the till has never held.
        for (const basisLocales of [[], ['de_DE']]) {
          const result = await save([
            override(item, 'name', OURS, { basis: MOVED, basisLocales, expected: OURS }),
          ])
          expect(result, basisLocales.join()).toMatchObject({ applied: 0, rejected: [] })
        }
        expect((await stored(item, 'name', 'override'))?.basis).toEqual(NAME)
        expect(await eventsOf(item)).toEqual(eventsBefore)
      })

      it('gives up one language after the till lost its whole text, and keeps the reference', async () => {
        const item = await overriddenItem()
        const node = { id: item }
        const lost = { op: 'clearField', node, fieldKey: 'name', layer: 'till', scope: 'master' }
        expect((await pull([lost])).applied).toBe(1)
        const left = { en_US: OURS.en_US }

        // Nothing of the till's to compare with: a save that would store a reference is refused.
        const named = await save([
          override(item, 'name', left, { basis: NAME, basisLocales: ['bg_BG'], expected: OURS }),
        ])
        expect(named.rejected).toEqual([expect.objectContaining({ code: 'stale_value' })])

        const unnamed = await save([
          override(item, 'name', left, { basis: NAME, basisLocales: [], expected: OURS }),
        ])
        expect(unnamed).toMatchObject({ applied: 1, rejected: [] })
        expect(await stored(item, 'name', 'override')).toMatchObject({ value: left, basis: NAME })
      })

      it('moves the reference alone when the same text is kept over a language named', async () => {
        const item = await overriddenItem()
        await pull([tillName(item, MOVED)])
        const result = await save([
          override(item, 'name', OURS, { basis: MOVED, basisLocales: ['en_US'], expected: OURS }),
        ])
        expect(result).toMatchObject({ applied: 1, rejected: [] })
        expect(await stored(item, 'name', 'override')).toMatchObject({ value: OURS, basis: MOVED })
      })

      it('records the whole value for a first override, and when it names no languages at all', async () => {
        const first = await linkedItem()
        await save([
          override(first, 'name', OURS, { basis: NAME, basisLocales: ['en_US'], expected: null }),
        ])
        expect((await stored(first, 'name', 'override'))?.basis).toEqual(NAME)

        // "Keep ours" sends no list: every language is settled at once.
        const kept = await overriddenItem()
        await pull([tillName(kept, MOVED)])
        const result = await save([override(kept, 'name', OURS, { basis: MOVED })])
        expect(result).toMatchObject({ applied: 1, rejected: [] })
        expect((await stored(kept, 'name', 'override'))?.basis).toEqual(MOVED)
      })
    })
  })
})
