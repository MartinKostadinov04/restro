// Save and Undo of "Fill in from a file" (D208) against Postgres as the restro_app role: what one
// run writes, what a closed run refuses, what Undo puts back and leaves alone, and the races between
// them. Everything here is made up (D190).

import { createPool, type DbPool, events, fieldValues, jobRuns, withTenant } from '@restro/db'
import { and, asc, eq } from 'drizzle-orm'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { seedAuthority, seedCan } from '../access/seed-authority'

import { newAttributeKey } from '../attributes'
import type { ChangeSet, ClearField, FieldWrite } from '../change-set'
import { type NodeId, newId } from '../ids'
import { itemOptions } from '../item-options'
import { CHANGE_LOG_DAYS } from '../purge'
import { untilWaitingBehind } from '../testing/lock-waits'
import { prepareMenu, prepareTenant, prepareVenue } from '../testing/prepare-venue'
import { apply } from './apply'
import { findOrCreateAttribute } from './attributes'
import {
  ENRICHMENT_UNDO_BATCH,
  type EnrichmentHeld,
  type EnrichmentPlanner,
  type EnrichmentUndoBatch,
  finishEnrichmentRun,
  listEnrichmentRuns,
  startEnrichmentRun,
  undoEnrichmentRun,
  writeEnrichment,
} from './enrichment-runs'
import { failStuckJobRuns, JOB_RUN_STUCK_AFTER_MS } from './job-runs'
import { appDatabaseUrl, cleanUp, hasDatabase, openOwnerPool, testSlug } from './test-database'

const ml = (value: number) => ({ value, unit: 'ml' })
const DAY_MS = 24 * 60 * 60 * 1000

describe.skipIf(!hasDatabase)('filling in from a file: a run and its Undo (as restro_app)', () => {
  const tenant = newId('tn')
  const otherTenant = newId('tn')
  const integration = newId('in')
  const record = newId('sr')
  const actor = 'user:us_filler' as const
  let app: DbPool
  let owner: pg.Pool
  let scope: { venueId: string; menuId: string }
  let secondVenue: { venueId: string; menuId: string }

  const edit = async (ops: unknown[], source = 'manual') => {
    const by = source === 'manual' ? 'user:us_somebody' : `integration:${integration}`
    const changeSet = {
      id: newId('cs'),
      source,
      jobId: newId('jb'),
      actor: by,
      observedAt: new Date().toISOString(),
      ops,
    } as ChangeSet
    await apply(app, tenant, changeSet, seedAuthority(tenant), { atomic: true })
  }
  const byPos = (ops: unknown[]) => edit(ops, `till:${integration}`)
  const set = (item: string, fieldKey: string, value: unknown, more: object = {}): FieldWrite =>
    ({
      op: 'setField',
      node: { id: item },
      fieldKey,
      layer: 'manual',
      scope: 'master',
      value,
      ...more,
    }) as FieldWrite
  const clear = (item: string, fieldKey: string, layer = 'manual'): ClearField =>
    ({ op: 'clearField', node: { id: item }, fieldKey, layer, scope: 'master' }) as ClearField
  const over = (basis: unknown) => ({ layer: 'override', basis })
  const fromPos = (item: string, fieldKey: string, value: unknown) =>
    set(item, fieldKey, value, { layer: 'till', sourceRecordId: record, mappingVersion: 1 })

  /** An item made by hand, with what `ops` give it. */
  async function newItem(ops: (id: string) => unknown[] = () => []): Promise<NodeId> {
    const id = newId('nd')
    const node = { op: 'createNode', id, nodeType: 'item', parent: null, status: 'active' }
    await edit([node, ...ops(id)])
    return id
  }
  const newItems = async (count: number) => {
    const items: NodeId[] = []
    for (let i = 0; i < count; i += 1) items.push(await newItem())
    return items
  }
  /** An item of the POS with a portion of 330 ml. */
  async function newPosItem(): Promise<NodeId> {
    const id = newId('nd')
    const link = { integration, externalType: 'article', externalId: `pos-${id}` }
    await byPos([
      { op: 'createNode', id, nodeType: 'item', parent: null, status: 'active' },
      { op: 'linkSource', node: { id }, link },
      fromPos(id, 'portion', ml(330)),
    ])
    return id
  }

  const start = async (itemIds: readonly string[], more: object = {}) => {
    const run = await startEnrichmentRun(
      app,
      tenant,
      { ...scope, itemIds, actor, ...more },
      seedAuthority(tenant, 'fill', { venueId: scope.venueId }),
    )
    if (!run.ok) throw new Error(run.reason)
    return run.runId
  }
  const write = async (
    runId: string,
    itemId: NodeId,
    plan: EnrichmentPlanner | (FieldWrite | ClearField)[],
    at = scope,
  ) => {
    const planner = typeof plan === 'function' ? plan : () => plan
    const answer = await writeEnrichment(
      app,
      tenant,
      { ...at, runId, itemId, actor },
      seedAuthority(tenant, 'fill', { venueId: at.venueId }),
      planner,
    )
    return answer.ok ? answer.outcome : answer.error
  }
  const text = (itemId: string, en: string) => [set(itemId, 'description', { en_US: en })]
  const undo = (runId: string, more: object = {}) =>
    undoEnrichmentRun(
      app,
      tenant,
      { ...scope, runId, actor: 'user:us_undoer', ...more },
      seedAuthority(tenant, 'fill_undo', { venueId: scope.venueId }),
    )
  /** Calls Undo until it has finished, as the page does. */
  const undoAll = async (runId: string) => {
    const batches: EnrichmentUndoBatch[] = []
    let from: number | null = 0
    while (from !== null) {
      const batch = await undo(runId, { from })
      if (!batch.ok) throw new Error(batch.error)
      batches.push(batch)
      from = batch.next
    }
    return {
      restored: batches.reduce((sum, batch) => sum + batch.restored, 0),
      left: batches.flatMap((batch) => batch.left),
    }
  }

  const stored = async (itemId: string, fieldKey: string, layer = 'manual') => {
    const [row] = await withTenant(app, tenant, (tx) =>
      tx
        .select()
        .from(fieldValues)
        .where(
          and(
            eq(fieldValues.nodeId, itemId),
            eq(fieldValues.fieldKey, fieldKey),
            eq(fieldValues.layer, layer),
          ),
        ),
    )
    return row
  }
  const description = async (itemId: string) => (await stored(itemId, 'description'))?.value
  const eventsOf = (itemId: string) =>
    withTenant(app, tenant, (tx) =>
      tx.select().from(events).where(eq(events.nodeId, itemId)).orderBy(asc(events.seq)),
    )
  const runRow = async (id: string) => {
    const [row] = await withTenant(app, tenant, (tx) =>
      tx.select().from(jobRuns).where(eq(jobRuns.id, id)),
    )
    if (row === undefined) throw new Error('no such run')
    return row
  }
  const left = (reason: string) => ({ kind: 'left_out', reason })

  beforeAll(async () => {
    owner = openOwnerPool()
    app = createPool(appDatabaseUrl(), { applicationName: 'restro-core-enrichment-tests' })
    await prepareTenant(app, { tenantId: tenant, name: 'Fill run club' })
    await prepareTenant(app, { tenantId: otherTenant, name: 'Another club' })
    const venueAt = async (name: string) => {
      const venue = await prepareVenue(app, tenant, { name, slug: testSlug('fill-run') })
      return { venueId: venue.id, menuId: (await prepareMenu(app, tenant, venue.id)).id }
    }
    scope = await venueAt('Main')
    secondVenue = await venueAt('Second')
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
      await cleanUp(owner, [tenant, otherTenant])
      await owner.end()
    }
  }, 60_000)

  describe('Save', () => {
    it('writes an item under the run, by the person, and says what changed', async () => {
      const item = await newItem((id) => [set(id, 'description', { bg_BG: 'Старо' })])
      const runId = await start([item])
      const after = { bg_BG: 'Старо', en_US: 'New' }
      expect(await write(runId, item, [set(item, 'description', after)])).toEqual({
        kind: 'saved',
        changes: [
          { nodeId: item, fieldKey: 'description', oldValue: { bg_BG: 'Старо' }, newValue: after },
        ],
      })
      expect((await eventsOf(item)).at(-1)).toMatchObject({ source: 'manual', actor, jobId: runId })
      expect(await stored(item, 'description')).toMatchObject({ value: after, jobId: runId })
    })

    it('hands the planner what the item holds now, its POS values and links included', async () => {
      const item = await newPosItem()
      const runId = await start([item])
      let held: Parameters<EnrichmentPlanner>[0] | undefined
      await write(runId, item, (now) => {
        held = now
        return []
      })
      expect(held?.values).toMatchObject([
        { nodeId: item, fieldKey: 'portion', layer: 'till', scope: 'master', value: ml(330) },
      ])
      expect(held?.links).toMatchObject([{ nodeId: item, source: `till:${integration}` }])
      expect(JSON.stringify(held)).not.toContain('pos-')
    })

    it('a batch sent again answers as saved and writes nothing', async () => {
      const item = await newItem()
      const runId = await start([item])
      const first = await write(runId, item, text(item, 'Once'))
      expect(first).toMatchObject({ kind: 'saved' })
      // Someone changed it since: the answer is still what this run wrote, and theirs stays.
      await edit(text(item, 'Theirs'))
      const before = await eventsOf(item)
      expect(await write(runId, item, text(item, 'Once'))).toEqual(first)
      expect(await eventsOf(item)).toEqual(before)
      expect(await description(item)).toEqual({ en_US: 'Theirs' })
    })

    it('one batch sent three times at once writes once', async () => {
      const item = await newItem()
      const runId = await start([item])
      const send = () => write(runId, item, text(item, 'Together'))
      for (const answer of await Promise.all([send(), send(), send()])) {
        expect(answer).toMatchObject({ kind: 'saved' })
      }
      expect((await eventsOf(item)).filter((event) => event.jobId === runId)).toHaveLength(1)
    })

    it('writes nothing when the planner finds the item changed, or nothing to do', async () => {
      const item = await newItem()
      const runId = await start([item])
      const before = await eventsOf(item)
      expect(await write(runId, item, () => null)).toEqual(left('changed_since'))
      expect(await write(runId, item, [])).toEqual({ kind: 'unchanged' })
      expect(await write(runId, item, [clear(item, 'description')])).toEqual({ kind: 'unchanged' })
      expect(await eventsOf(item)).toEqual(before)
    })

    it('leaves the whole item out when one of its values is stale or refused', async () => {
      const item = await newItem((id) => [set(id, 'portion', ml(100))])
      const runId = await start([item])
      const stale = set(item, 'portion', ml(200), { expected: ml(50) })
      const wrong = set(item, 'portion', ml(200), over(ml(100)))
      expect(await write(runId, item, [...text(item, 'A'), stale])).toEqual(left('changed_since'))
      expect(await write(runId, item, [...text(item, 'A'), wrong])).toEqual(left('refused'))
      expect(await stored(item, 'description')).toBeUndefined()
      expect((await stored(item, 'portion'))?.value).toEqual(ml(100))
    })

    it('a text the database cannot hold leaves out its own item, and fails nothing', async () => {
      const item = await newItem()
      const runId = await start([item])
      for (const broken of ['a NUL \u0000', 'half a pair \ud83c']) {
        expect(await write(runId, item, text(item, broken))).toEqual(left('refused'))
      }
      expect(await stored(item, 'description')).toBeUndefined()
      expect(await write(runId, item, text(item, 'Whole'))).toMatchObject({ kind: 'saved' })
    })

    it('refuses an item the run was not opened for, and one deleted since', async () => {
      const [item, other] = [await newItem(), await newItem()]
      const runId = await start([item])
      expect(await write(runId, other, text(other, 'A'))).toEqual(left('not_in_run'))
      await edit([{ op: 'setNodeStatus', node: { id: item }, status: 'archived' }])
      expect(await write(runId, item, text(item, 'A'))).toEqual(left('item_gone'))
      expect(await stored(item, 'description')).toBeUndefined()
      expect(await stored(other, 'description')).toBeUndefined()
    })

    it('a planned write on another item is a fault, not a write', async () => {
      const [item, other] = [await newItem(), await newItem()]
      const runId = await start([item, other])
      await expect(write(runId, item, text(other, 'A'))).rejects.toThrow('another one')
      expect(await stored(other, 'description')).toBeUndefined()
    })

    it('a run closed by finish or by the sweep takes nothing more and keeps its item ids', async () => {
      const item = await newItem()
      const finished = await start([item])
      const finish = (runId: string) =>
        finishEnrichmentRun(
          app,
          tenant,
          { ...scope, runId, actor },
          seedAuthority(tenant, 'fill', { venueId: scope.venueId }),
        )
      expect(await finish(finished)).toEqual({ ok: true })
      const stuck = await start([item], {
        now: new Date(Date.now() - JOB_RUN_STUCK_AFTER_MS - 1000),
      })
      await failStuckJobRuns(app, seedAuthority(tenant, 'upkeep'))
      for (const [runId, status] of [
        [finished, 'completed'],
        [stuck, 'failed'],
      ] as const) {
        expect(await write(runId, item, text(item, 'Late'))).toEqual(left('run_closed'))
        const row = await runRow(runId)
        const enrichment = { menu_id: scope.menuId, item_ids: [item] }
        expect(row).toMatchObject({ status, details: { venue_id: scope.venueId, enrichment } })
        expect(row.finishedAt).not.toBeNull()
        // Closing it once more, after a lost answer, changes nothing.
        expect(await finish(runId)).toEqual({ ok: true })
        expect(await runRow(runId)).toEqual(row)
      }
      expect(await stored(item, 'description')).toBeUndefined()
    })

    it('knows a run by its own venue and menu only, and an Undo is no upload', async () => {
      const item = await newItem()
      const runId = await start([item])
      const refusal = { ok: false, error: 'unknown_run' }
      for (const at of [
        secondVenue,
        { venueId: scope.venueId, menuId: secondVenue.menuId },
        { venueId: secondVenue.venueId, menuId: scope.menuId },
      ]) {
        expect(await write(runId, item, text(item, 'A'), at)).toBe('unknown_run')
        expect(
          await finishEnrichmentRun(
            app,
            tenant,
            { ...at, runId, actor },
            seedAuthority(tenant, 'fill', { venueId: at.venueId }),
          ),
        ).toMatchObject(refusal)
        expect(await undo(runId, at)).toMatchObject(refusal)
      }
      expect(await write(newId('jb'), item, text(item, 'A'))).toBe('unknown_run')
      expect((await runRow(runId)).status).toBe('running')
      expect(await write(runId, item, text(item, 'A'))).toMatchObject({ kind: 'saved' })
      await undoAll(runId)
      const undoId = (await eventsOf(item)).at(-1)?.jobId ?? ''
      expect(undoId).not.toBe(runId)
      expect(await undo(undoId)).toMatchObject(refusal)
      // Another organisation does not see the venue, let alone the run.
      expect(
        await undoEnrichmentRun(
          app,
          otherTenant,
          { ...scope, runId, actor },
          seedAuthority(otherTenant, 'fill_undo', { venueId: scope.venueId }),
        ),
      ).toMatchObject({
        error: 'unknown_venue',
      })
    })

    it('opens no run over nothing, too much, or what is no item id', async () => {
      const ids = Array.from({ length: 4001 }, () => newId('nd'))
      for (const itemIds of [[], ids, [newId('as')]]) {
        expect(
          await startEnrichmentRun(
            app,
            tenant,
            { ...scope, itemIds, actor },
            seedAuthority(tenant, 'fill', { venueId: scope.venueId }),
          ),
        ).toMatchObject({
          ok: false,
          error: 'invalid_input',
        })
      }
    })
  })

  describe('sections', () => {
    it('names a section beside an item, lists the two apart and puts both back', async () => {
      const section = newId('nd')
      const title = { bg_BG: 'Вина' }
      const parent = { id: scope.menuId }
      const node = { op: 'createNode', id: section, nodeType: 'section', parent, status: 'active' }
      await edit([node, set(section, 'title', title)])
      const item = await newItem()
      const runId = await start([section, item])
      const both = { ...title, en_US: 'Filled wine' }
      expect(await write(runId, section, [set(section, 'title', both)])).toMatchObject({
        kind: 'saved',
      })
      await write(runId, item, text(item, 'Filled'))
      const can = seedCan('menu.fill_from_file', tenant, scope.venueId)
      const list = await listEnrichmentRuns(app, can, scope.menuId)
      expect(list.find((run) => run.runId === runId)).toMatchObject({ items: 1, sections: 1 })
      expect(await undo(runId)).toMatchObject({ restored: 1, restoredSections: 1, left: [] })
      expect((await stored(section, 'title'))?.value).toEqual(title)
    })

    it('takes no menu, option or anything else for an item', async () => {
      const runId = await start([scope.menuId])
      const ops = [set(scope.menuId, 'title', { bg_BG: 'Друго' })]
      expect(await write(runId, scope.menuId as NodeId, ops)).toEqual(left('item_gone'))
    })
  })

  describe('the names of an item’s options (#1446)', () => {
    const names = (bg: string) => ({ bg_BG: bg })
    /** An item of the POS with a group for each list of names. */
    async function withOptions(...groups: readonly (readonly string[])[]) {
      const item = await newPosItem()
      const options: NodeId[] = []
      const ops: unknown[] = []
      const add = (nodeType: string, parent: string, name: string) => {
        const id = newId('nd')
        const externalType = nodeType === 'option' ? 'option' : 'option_group'
        const link = { integration, externalType, externalId: `pos-${id}` }
        ops.push(
          { op: 'createNode', id, nodeType, parent: { id: parent }, status: 'active' },
          { op: 'linkSource', node: { id }, link },
          fromPos(id, 'name', names(name)),
        )
        return id
      }
      for (const group of groups) {
        const groupId = add('modifier_group', item, 'Размер')
        for (const name of group) options.push(add('option', groupId, name))
      }
      await byPos(ops)
      return { item, options: options as [NodeId, ...NodeId[]] }
    }
    const english = (id: string, en: string) => set(id, 'name', { en_US: en })

    it('hands the planner the options in the POS’s order, with their names and links', async () => {
      const { item, options } = await withOptions(['Малка', 'Голяма'], ['Лед'])
      let seen: EnrichmentHeld | undefined
      const runId = await start([item])
      await write(runId, item, (held) => {
        seen = held
        return []
      })
      if (seen === undefined) throw new Error('not planned')
      expect(
        itemOptions(seen)
          .get(item)
          ?.map(({ id }) => id),
      ).toEqual(options)
      expect(seen.values.find((one) => one.nodeId === options[1])?.value).toEqual(names('Голяма'))
      expect(seen.links.filter((one) => one.nodeId === options[2])).toHaveLength(1)
    })

    it('are written on the options beside the item’s own fields, listed as one item, and undone', async () => {
      const { item, options } = await withOptions(['Малка', 'Голяма'])
      const [small, large] = options as [NodeId, NodeId]
      await edit([english(small, 'Little')])
      const runId = await start([item])
      const ops = [
        ...text(item, 'Filled'),
        set(small, 'name', { en_US: 'Small' }, { expected: { en_US: 'Little' } }),
        english(large, 'Large'),
      ]
      const saved = await write(runId, item, ops)
      expect(saved).toMatchObject({
        kind: 'saved',
        changes: [
          { nodeId: item, fieldKey: 'description' },
          { nodeId: small, fieldKey: 'name', newValue: { en_US: 'Small' } },
          { nodeId: large, fieldKey: 'name', newValue: { en_US: 'Large' } },
        ],
      })
      // Sent again, the batch answers the same and writes nothing.
      expect(await write(runId, item, [english(small, 'Twice')])).toEqual(saved)
      expect((await stored(small, 'name'))?.value).toEqual({ en_US: 'Small' })
      expect((await stored(small, 'name', 'till'))?.value).toEqual(names('Малка'))

      const can = seedCan('menu.fill_from_file', tenant, scope.venueId)
      const listed = async () =>
        (await listEnrichmentRuns(app, can, scope.menuId)).find((run) => run.runId === runId)
      expect(await listed()).toMatchObject({ items: 1, sections: 0, undone: false })
      expect(await undoAll(runId)).toEqual({ restored: 1, left: [] })
      expect((await stored(small, 'name'))?.value).toEqual({ en_US: 'Little' })
      expect(await stored(large, 'name')).toBeUndefined()
      expect(await description(item)).toBeUndefined()
      expect(await listed()).toMatchObject({ undone: true })
    })

    it('an upload of option names alone is listed, as the one item it is about', async () => {
      const { item, options } = await withOptions(['Малка', 'Голяма'])
      const runId = await start([item])
      await write(
        runId,
        item,
        options.map((id) => english(id, 'Filled')),
      )
      const can = seedCan('menu.fill_from_file', tenant, scope.venueId)
      const list = await listEnrichmentRuns(app, can, scope.menuId)
      expect(list.find((run) => run.runId === runId)).toMatchObject({ items: 1, sections: 0 })
    })

    it('Undo keeps the name somebody gave one of them since, and puts the others back', async () => {
      const { item, options } = await withOptions(['Малка', 'Голяма'])
      const [small, large] = options as [NodeId, NodeId]
      const runId = await start([item])
      await write(runId, item, [english(small, 'Small'), english(large, 'Large')])
      await edit([english(small, 'Theirs')])
      expect(await undoAll(runId)).toEqual({
        restored: 1,
        left: [{ itemId: item, fieldKey: 'name', reason: 'changed_since' }],
      })
      expect((await stored(small, 'name'))?.value).toEqual({ en_US: 'Theirs' })
      expect(await stored(large, 'name')).toBeUndefined()
    })

    it('a name over the POS’s goes, and the POS’s shows again', async () => {
      const { item, options } = await withOptions(['Малка'])
      const [small] = options
      const runId = await start([item])
      await write(runId, item, [set(small, 'name', names('Малка 0,3 л'), over(names('Малка')))])
      expect((await stored(small, 'name', 'override'))?.value).toEqual(names('Малка 0,3 л'))
      expect(await undoAll(runId)).toEqual({ restored: 1, left: [] })
      expect(await stored(small, 'name', 'override')).toBeUndefined()
    })

    it('an option of another item, and anything of an option but its name, are never written', async () => {
      const { item, options } = await withOptions(['Малка'])
      const other = await withOptions(['Голяма'])
      const runId = await start([item, options[0]])
      await expect(write(runId, item, [english(other.options[0], 'Filled')])).rejects.toThrow()
      const price = { amount_minor: 100, currency: 'EUR' }
      expect(await write(runId, item, [set(options[0], 'price_delta', price)])).toEqual(
        left('refused'),
      )
      // A row is about an item or a section, never about an option.
      expect(await write(runId, options[0], [english(options[0], 'Filled')])).toEqual(
        left('item_gone'),
      )
      expect(await stored(options[0], 'name')).toBeUndefined()
    })
  })

  describe('the picture check', () => {
    const variants = { thumb: 320, card: 640, full: 800 }
    async function asset(status: string, sizes: object | null, tenantId = tenant) {
      const id = newId('as')
      await owner.query(
        `insert into restro.assets
           (id, tenant_id, origin, status, checksum, storage_key, content_type, variants)
         values ($1, $2, 'upload', $3, $4, 'k', 'image/png', $5::jsonb)`,
        [id, tenantId, status, 'b'.repeat(64), sizes && JSON.stringify(sizes)],
      )
      return id
    }
    const picture = (item: string, assetId: string) =>
      set(item, 'image', { asset_id: assetId, alt: {}, focal: null })

    it('writes a picture that is stored with its phone sizes', async () => {
      const item = await newItem()
      const runId = await start([item])
      const ready = await asset('stored', variants)
      expect(await write(runId, item, [picture(item, ready)])).toMatchObject({ kind: 'saved' })
      expect((await stored(item, 'image'))?.value).toMatchObject({ asset_id: ready })
    })

    it('asks nothing of the picture the item has: a new text on it is saved', async () => {
      const own = await asset('stored', null)
      const item = await newItem((id) => [picture(id, own)])
      const runId = await start([item])
      const named = { asset_id: own, alt: { en_US: 'A glass' }, focal: null }
      const ops = [...text(item, 'Filled'), set(item, 'image', named)]
      expect(await write(runId, item, ops)).toMatchObject({ kind: 'saved' })
      expect((await stored(item, 'image'))?.value).toEqual(named)
      expect(await description(item)).toEqual({ en_US: 'Filled' })
    })

    it('writes nothing of the item, its texts included, for any other', async () => {
      const item = await newItem()
      const runId = await start([item])
      const notReady = {
        'of another organisation': await asset('stored', variants, otherTenant),
        'not stored': await asset('pending', variants),
        failed: await asset('failed', variants),
        'without phone sizes': await asset('stored', null),
        'with sizes that read as none': await asset('stored', { thumb: 320 }),
        'not there at all': newId('as'),
      }
      for (const [which, id] of Object.entries(notReady)) {
        const ops = [...text(item, 'With a picture'), picture(item, id)]
        expect(await write(runId, item, ops), which).toEqual(left('picture_not_ready'))
      }
      expect(await stored(item, 'description')).toBeUndefined()
      expect(await stored(item, 'image')).toBeUndefined()
    })
  })

  describe('Undo', () => {
    it('puts back every language, clears what was not there, and is a run of its own', async () => {
      const before = { bg_BG: 'Преди', en_US: 'Before' }
      const had = await newItem((id) => [set(id, 'description', before)])
      const empty = await newItem()
      const runId = await start([had, empty])
      await write(runId, had, [set(had, 'description', { ...before, en_US: 'After' })])
      await write(runId, empty, [...text(empty, 'After'), set(empty, 'portion', ml(40))])
      // The tab was closed: the run is still open, and Undo closes it.
      expect(await undoAll(runId)).toEqual({ restored: 2, left: [] })
      expect((await runRow(runId)).status).toBe('completed')
      expect(await description(had)).toEqual(before)
      expect(await stored(empty, 'description')).toBeUndefined()
      expect(await stored(empty, 'portion')).toBeUndefined()

      const last = (await eventsOf(had)).at(-1)
      expect(last).toMatchObject({ actor: 'user:us_undoer', source: 'manual' })
      expect(last?.jobId).not.toBe(runId)
      expect(await runRow(last?.jobId ?? '')).toMatchObject({
        kind: 'enrichment_undo',
        status: 'completed',
        details: { venue_id: scope.venueId, enrichment: { undoes: runId } },
      })
      // One change set for the item with two values.
      const back = (await eventsOf(empty)).filter((event) => event.jobId === last?.jobId)
      expect(back).toHaveLength(2)
      expect(new Set(back.map((event) => event.changeSetId)).size).toBe(1)
    })

    it('leaves a value someone changed since, says so, and puts the item’s others back', async () => {
      const item = await newItem((id) => [set(id, 'portion', ml(100))])
      const runId = await start([item])
      await write(runId, item, [...text(item, 'Ours'), set(item, 'portion', ml(200))])
      await edit(text(item, 'Theirs'))
      expect(await undoAll(runId)).toEqual({
        restored: 1,
        left: [{ itemId: item, fieldKey: 'description', reason: 'changed_since' }],
      })
      expect(await description(item)).toEqual({ en_US: 'Theirs' })
      expect((await stored(item, 'portion'))?.value).toEqual(ml(100))
    })

    it('two uploads taken back, the later one first, end in what was there before both', async () => {
      const item = await newItem((id) => text(id, 'First'))
      const [one, two] = [await start([item]), await start([item])]
      await write(one, item, text(item, 'A'))
      await write(two, item, text(item, 'B'))
      expect(await undoAll(two)).toEqual({ restored: 1, left: [] })
      expect(await description(item)).toEqual({ en_US: 'A' })
      expect(await undoAll(one)).toEqual({ restored: 1, left: [] })
      expect(await description(item)).toEqual({ en_US: 'First' })
    })

    it('leaves what a later upload wrote while that one stands', async () => {
      const item = await newItem((id) => text(id, 'First'))
      const [one, two] = [await start([item]), await start([item])]
      await write(one, item, text(item, 'A'))
      await write(two, item, text(item, 'B'))
      expect((await undoAll(one)).left).toMatchObject([{ reason: 'changed_since' }])
      expect(await description(item)).toEqual({ en_US: 'B' })
    })

    it('takes back a value changed and changed back: what it holds counts, not who wrote it', async () => {
      const item = await newItem((id) => text(id, 'First'))
      const runId = await start([item])
      await write(runId, item, [...text(item, 'Ours'), set(item, 'portion', ml(40))])
      await edit([...text(item, 'Between'), clear(item, 'portion')])
      await edit([...text(item, 'Ours'), set(item, 'portion', ml(40))])
      expect(await undoAll(runId)).toEqual({ restored: 1, left: [] })
      expect(await description(item)).toEqual({ en_US: 'First' })
      expect(await stored(item, 'portion')).toBeUndefined()
    })

    it('puts our value back over the POS’s value of today; with none today, leaves it', async () => {
      const [item, gone] = [await newPosItem(), await newPosItem()]
      const runId = await start([item, gone])
      for (const id of [item, gone]) {
        await edit([set(id, 'portion', ml(500), over(ml(330)))])
        const cleared = await write(runId, id, [clear(id, 'portion', 'override')])
        expect(cleared).toMatchObject({ kind: 'saved' })
      }
      await byPos([fromPos(item, 'portion', ml(400)), clear(gone, 'portion', 'till')])
      expect(await undoAll(runId)).toEqual({
        restored: 1,
        left: [{ itemId: gone, fieldKey: 'portion', reason: 'no_till_value' }],
      })
      const back = { value: ml(500), basis: ml(400) }
      expect(await stored(item, 'portion', 'override')).toMatchObject(back)
      expect(await stored(gone, 'portion', 'override')).toBeUndefined()
    })

    it('a text that left the override goes back beside it when the POS has none today', async () => {
      const item = await newPosItem()
      const pos = { bg_BG: 'ДЖИН 50', en_US: 'GIN 50' }
      await byPos([fromPos(item, 'name', pos)])
      await edit([set(item, 'name', { bg_BG: 'Джин', en_US: 'Gin' }, over(pos))])
      await byPos([clear(item, 'name', 'till')])
      const runId = await start([item])
      const kept = { ...over(pos), basisLocales: [] }
      await write(runId, item, [
        set(item, 'name', { bg_BG: 'Джин' }, kept),
        set(item, 'name', { en_US: 'Dry gin' }),
      ])
      expect(await undoAll(runId)).toEqual({ restored: 1, left: [] })
      expect((await stored(item, 'name', 'override'))?.value).toEqual({ bg_BG: 'Джин' })
      expect((await stored(item, 'name'))?.value).toEqual({ en_US: 'Gin' })
    })

    it('allergens that left the override go back beside it when the POS has none today', async () => {
      const ours = ['milk', 'nuts']
      /** Ours over the POS's, which then sends none: the upload puts its own in their place. */
      const replaced = async () => {
        const item = await newPosItem()
        await byPos([fromPos(item, 'allergens', ['milk'])])
        await edit([set(item, 'allergens', ours, over(['milk']))])
        await byPos([clear(item, 'allergens', 'till')])
        const runId = await start([item])
        await write(runId, item, [
          clear(item, 'allergens', 'override'),
          set(item, 'allergens', ['gluten']),
        ])
        return { item, runId }
      }
      const { item, runId } = await replaced()
      expect(await undoAll(runId)).toEqual({ restored: 1, left: [] })
      // No upload taken back may leave an item without the allergens it showed.
      expect((await stored(item, 'allergens'))?.value).toEqual(ours)

      const edited = await replaced()
      await edit([set(edited.item, 'allergens', ['fish'])])
      expect((await undoAll(edited.runId)).left).toEqual([
        { itemId: edited.item, fieldKey: 'allergens', reason: 'changed_since' },
      ])
      expect((await stored(edited.item, 'allergens'))?.value).toEqual(['fish'])
    })

    it('keeps what somebody wrote since in a text the upload only uncovered', async () => {
      const pos = { bg_BG: 'ДЖИН 50', en_US: 'GIN 50' }
      /** The upload takes ours off; the text beneath it is already what the file says. */
      const uncovered = async () => {
        const item = await newPosItem()
        await byPos([fromPos(item, 'name', pos)])
        await edit([
          set(item, 'name', { en_US: 'Dry gin' }),
          set(item, 'name', { en_US: 'Gin' }, over(pos)),
        ])
        await byPos([clear(item, 'name', 'till')])
        const runId = await start([item])
        await write(runId, item, [clear(item, 'name', 'override')])
        return { item, runId }
      }
      const edited = await uncovered()
      await edit([set(edited.item, 'name', { en_US: 'Theirs' })])
      expect(await undoAll(edited.runId)).toEqual({
        restored: 0,
        left: [{ itemId: edited.item, fieldKey: 'name', reason: 'changed_since' }],
      })
      expect((await stored(edited.item, 'name'))?.value).toEqual({ en_US: 'Theirs' })

      const untouched = await uncovered()
      expect(await undoAll(untouched.runId)).toEqual({ restored: 1, left: [] })
      expect((await stored(untouched.item, 'name'))?.value).toEqual({ en_US: 'Gin' })
    })

    it('keeps what somebody wrote since in a section’s name the upload only uncovered', async () => {
      const uncovered = async () => {
        const section = newId('nd')
        const link = { integration, externalType: 'category', externalId: `pos-${section}` }
        const parent = { id: scope.menuId }
        const node = {
          op: 'createNode',
          id: section,
          nodeType: 'section',
          parent,
          status: 'active',
        }
        const pos = { bg_BG: 'ВИНА', en_US: 'WINES' }
        await byPos([
          node,
          { op: 'linkSource', node: { id: section }, link },
          fromPos(section, 'title', pos),
        ])
        await edit([
          set(section, 'title', { en_US: 'Our wines' }),
          set(section, 'title', { en_US: 'Wine' }, over(pos)),
        ])
        await byPos([clear(section, 'title', 'till')])
        const runId = await start([section])
        expect(await write(runId, section, [clear(section, 'title', 'override')])).toMatchObject({
          kind: 'saved',
        })
        return { section, runId }
      }
      const edited = await uncovered()
      await edit([set(edited.section, 'title', { en_US: 'Theirs' })])
      expect(await undo(edited.runId)).toMatchObject({
        restoredSections: 0,
        left: [{ itemId: edited.section, fieldKey: 'title', reason: 'changed_since' }],
      })
      expect((await stored(edited.section, 'title'))?.value).toEqual({ en_US: 'Theirs' })

      const untouched = await uncovered()
      expect(await undo(untouched.runId)).toMatchObject({ restoredSections: 1, left: [] })
      expect((await stored(untouched.section, 'title'))?.value).toEqual({ en_US: 'Wine' })
    })

    it('hides no POS change nobody has looked at: ours goes back over the value it was made over (#1378)', async () => {
      const item = await newPosItem()
      await edit([set(item, 'portion', ml(500), over(ml(330)))])
      const runId = await start([item])
      await write(runId, item, [set(item, 'portion', ml(250), over(ml(330)))])
      // The POS moves after the upload: ours is now "changed in the POS".
      await byPos([fromPos(item, 'portion', ml(400))])
      expect(await undoAll(runId)).toEqual({ restored: 1, left: [] })
      // Still over 330 while the POS holds 400, so the item is still marked.
      const back = { value: ml(500), basis: ml(330) }
      expect(await stored(item, 'portion', 'override')).toMatchObject(back)
      expect((await stored(item, 'portion', 'till'))?.value).toEqual(ml(400))
    })

    it('a value changed since is that, whether or not the POS has one today', async () => {
      const item = await newPosItem()
      const runId = await start([item])
      await edit([set(item, 'portion', ml(500), over(ml(330)))])
      await write(runId, item, [clear(item, 'portion', 'override')])
      await edit([set(item, 'portion', ml(250), over(ml(330)))])
      await byPos([clear(item, 'portion', 'till')])
      expect((await undoAll(runId)).left).toEqual([
        { itemId: item, fieldKey: 'portion', reason: 'changed_since' },
      ])
    })

    it('one cut short goes on where it stopped, and lists nothing wrongly', async () => {
      const items = await newItems(ENRICHMENT_UNDO_BATCH + 3)
      const runId = await start(items)
      for (const item of items) await write(runId, item, text(item, 'Filled'))
      const [first, second, last] = [items[0], items[1], items.at(-1)] as [NodeId, NodeId, NodeId]
      await edit(text(second, 'Theirs'))
      expect(await undo(runId)).toMatchObject({
        restored: ENRICHMENT_UNDO_BATCH - 1,
        next: ENRICHMENT_UNDO_BATCH,
      })
      // Between the tries: a person writes on an item that was put back, and the sweep fails the
      // Undo that was left open.
      await edit(text(first, 'Written after'))
      await owner.query(
        `update restro.job_runs set started_at = now() - interval '3 hours'
         where kind = 'enrichment_undo' and details #>> '{enrichment,undoes}' = $1`,
        [runId],
      )
      expect(await failStuckJobRuns(app, seedAuthority(tenant, 'upkeep'))).toBeGreaterThan(0)
      expect(await undoAll(runId)).toEqual({
        restored: items.length - 1,
        left: [{ itemId: second, fieldKey: 'description', reason: 'changed_since' }],
      })
      expect(await description(first)).toEqual({ en_US: 'Written after' })
      expect(await stored(last, 'description')).toBeUndefined()
      expect(await undo(runId)).toMatchObject({ ok: false, error: 'already_undone' })
    }, 60_000)

    it('cannot finish past items it did not look at', async () => {
      const items = await newItems(ENRICHMENT_UNDO_BATCH + 1)
      const runId = await start(items)
      const first = items[0] as NodeId
      await write(runId, first, text(first, 'Filled'))
      const from = ENRICHMENT_UNDO_BATCH
      expect(await undo(runId, { from })).toMatchObject({ restored: 1, next: from })
      expect(await stored(first, 'description')).toBeUndefined()
      expect(await undo(runId, { from })).toMatchObject({ next: null })
    }, 60_000)

    it('is offered for 60 days, one day less than the history is kept', async () => {
      const item = await newItem()
      const runId = await start([item])
      await write(runId, item, text(item, 'Old'))
      const inDays = (days: number) => ({ now: new Date(Date.now() + days * DAY_MS) })
      expect(await undo(runId, inDays(CHANGE_LOG_DAYS - 1))).toMatchObject({ error: 'too_old' })
      expect(await description(item)).toEqual({ en_US: 'Old' })
      expect(await undo(runId, inDays(CHANGE_LOG_DAYS - 1.1))).toMatchObject({ restored: 1 })
    })
  })

  describe('at the same time', () => {
    /** Runs `first`, then `second`, both made to wait on the document lock in that order. */
    async function queued<A, B>(first: () => Promise<A>, second: () => Promise<B>) {
      const holder = await owner.connect()
      const key = `restro:document:${tenant}`
      const { rows } = await holder.query<{ pid: number }>('select pg_backend_pid() as pid')
      const until = async (count: number) => {
        for (let i = 0; i < 400; i += 1) {
          const waits = await holder.query<{ count: number }>(
            `select count(*)::int as count from pg_locks held
             join pg_locks waits using (locktype, classid, objid, objsubid)
             where held.locktype = 'advisory' and held.pid = $1 and not waits.granted`,
            [rows[0]?.pid],
          )
          if ((waits.rows[0]?.count ?? 0) >= count) return
          await new Promise((resolve) => setTimeout(resolve, 25))
        }
        throw new Error('nothing waited for the document lock')
      }
      try {
        await holder.query('select pg_advisory_lock(hashtextextended($1, 0))', [key])
        const a = first()
        await until(1)
        const b = second()
        await until(2)
        await holder.query('select pg_advisory_unlock(hashtextextended($1, 0))', [key])
        return { first: await a, second: await b }
      } finally {
        // Ends the session, and the lock with it if a step above failed.
        holder.release(true)
      }
    }

    it('a batch in flight before Undo is taken back; one after it writes nothing', async () => {
      const [item, later] = [await newItem(), await newItem()]
      const before = await start([item])
      const one = await queued(
        () => write(before, item, text(item, 'In flight')),
        () => undo(before),
      )
      expect(one.first).toMatchObject({ kind: 'saved' })
      expect(one.second).toMatchObject({ restored: 1, left: [], next: null })
      expect(await stored(item, 'description')).toBeUndefined()

      const after = await start([later])
      const two = await queued(
        () => undo(after),
        () => write(after, later, text(later, 'Too late')),
      )
      expect(two.first).toMatchObject({ restored: 0, next: null })
      expect(two.second).toEqual(left('run_closed'))
      expect(await stored(later, 'description')).toBeUndefined()
    }, 30_000)

    it('a batch the sweep is closing the run of waits for it, and writes nothing', async () => {
      const item = await newItem()
      const runId = await start([item])
      const sweep = await owner.connect()
      try {
        // The sweep's own statement, held open: it takes no document lock.
        await sweep.query('begin')
        await sweep.query(
          `update restro.job_runs set status = 'failed', finished_at = now() where id = $1`,
          [runId],
        )
        let done = false
        const batch = write(runId, item, text(item, 'Swept')).finally(() => {
          done = true
        })
        await untilWaitingBehind(owner, sweep, 1)
        expect(done).toBe(false)
        await sweep.query('commit')
        expect(await batch).toEqual(left('run_closed'))
      } finally {
        sweep.release(true)
      }
      expect(await stored(item, 'description')).toBeUndefined()
    }, 30_000)

    it('two uploads of one item: the second plans over what the first wrote', async () => {
      const item = await newItem()
      const [a, b] = [await start([item]), await start([item])]
      const onlyEmpty =
        (en: string): EnrichmentPlanner =>
        (held) =>
          held.values.length === 0 ? text(item, en) : null
      const answers = await queued(
        () => write(a, item, onlyEmpty('A')),
        () => write(b, item, onlyEmpty('B')),
      )
      expect(answers.first).toMatchObject({ kind: 'saved' })
      expect(answers.second).toEqual(left('changed_since'))
      expect(await description(item)).toEqual({ en_US: 'A' })
    }, 30_000)

    it('two Undos of one upload are one', async () => {
      const item = await newItem()
      const runId = await start([item])
      await write(runId, item, text(item, 'Filled'))
      const answers = await queued(
        () => undo(runId),
        () => undo(runId),
      )
      expect(answers.first).toMatchObject({ restored: 1, left: [] })
      // The second joins the first, or finds it finished.
      expect(answers.second).toMatchObject(
        answers.second.ok ? { restored: 1, left: [] } : { error: 'already_undone' },
      )
      const { rows } = await owner.query(
        `select 1 from restro.job_runs where details #>> '{enrichment,undoes}' = $1`,
        [runId],
      )
      expect(rows).toHaveLength(1)
      expect((await eventsOf(item)).filter((event) => event.op === 'clearField')).toHaveLength(1)
    }, 30_000)
  })

  describe('the list', () => {
    it('has the menu’s uploads that wrote something, newest first, with who and how many', async () => {
      const menu = secondVenue
      const items = await newItems(2)
      const [one, two] = items as [NodeId, NodeId]
      const open = (daysAgo: number) =>
        start(items, { ...menu, now: new Date(Date.now() - daysAgo * DAY_MS) })
      const [old, first, second] = [await open(61), await open(3), await open(2)]
      // Opened, and nothing written.
      await open(1)
      await write(old, one, text(one, 'Old'), menu)
      await write(first, one, text(one, 'First'), menu)
      await write(first, two, text(two, 'First'), menu)
      await write(second, one, text(one, 'Second'), menu)
      await undo(second, menu)
      const list = await listEnrichmentRuns(
        app,
        seedCan('menu.fill_from_file', tenant, menu.venueId),
        menu.menuId,
      )
      expect(list).toEqual([
        { runId: second, startedAt: expect.any(Date), actor, items: 1, sections: 0, undone: true },
        { runId: first, startedAt: expect.any(Date), actor, items: 2, sections: 0, undone: false },
      ])
      expect(
        await listEnrichmentRuns(
          app,
          seedCan('menu.fill_from_file', otherTenant, menu.venueId),
          menu.menuId,
        ),
      ).toEqual([])
    })

    it('an upload whose Undo stopped halfway is not shown as undone', async () => {
      const items = await newItems(ENRICHMENT_UNDO_BATCH + 1)
      const runId = await start(items)
      const [first, last] = [items[0], items.at(-1)] as [NodeId, NodeId]
      await write(runId, first, text(first, 'Filled'))
      await write(runId, last, text(last, 'Filled'))
      const undone = async () => {
        const list = await listEnrichmentRuns(
          app,
          seedCan('menu.fill_from_file', tenant, scope.venueId),
          scope.menuId,
        )
        return list.find((run) => run.runId === runId)?.undone
      }
      const half = await undo(runId)
      expect(half).toMatchObject({ next: ENRICHMENT_UNDO_BATCH })
      expect(await undone()).toBe(false)
      expect(await undo(runId, { from: ENRICHMENT_UNDO_BATCH })).toMatchObject({ next: null })
      expect(await undone()).toBe(true)
    }, 60_000)

    it('holds 20 at most', async () => {
      const item = await newItem()
      for (let i = 0; i < 21; i += 1) {
        await write(await start([item]), item, text(item, `Text ${i}`))
      }
      expect(
        await listEnrichmentRuns(
          app,
          seedCan('menu.fill_from_file', tenant, scope.venueId),
          scope.menuId,
        ),
      ).toHaveLength(20)
    }, 60_000)
  })

  describe('a venue’s own attribute (#1448)', () => {
    const attribute = async (name: string, at = scope) => {
      const made = await findOrCreateAttribute(
        app,
        seedAuthority(tenant, 'edit', { venueId: at.venueId }),
        { venueId: at.venueId, label: { bg_BG: name }, guestsSee: true },
      )
      if (!made.ok) throw new Error(made.reason)
      return made.attribute.key
    }
    const undoFully = async (runId: string) => {
      let batch = await undo(runId)
      const emptied: string[] = []
      for (;;) {
        if (!batch.ok) throw new Error(batch.error)
        emptied.push(...batch.emptied)
        if (batch.next === null) return { emptied, left: batch.left }
        batch = await undo(runId, { from: batch.next })
      }
    }

    it('is written under the run, and one Undo takes the values back and names what is empty', async () => {
      const [region, grape] = [await attribute('Регион'), await attribute('Сорт')]
      const [one, two] = [await newItem(), await newItem()]
      const byHand = { bg_BG: 'Мелник' }
      await apply(
        app,
        tenant,
        {
          id: newId('cs'),
          source: 'manual',
          jobId: newId('jb'),
          actor: 'user:us_somebody',
          observedAt: new Date().toISOString(),
          ops: [set(two, grape, byHand)],
        } as ChangeSet,
        seedAuthority(tenant, 'edit', { venueId: scope.venueId }),
      )
      const runId = await start([one, two])
      const text = { bg_BG: 'Долината', en_US: 'The valley' }
      expect(await write(runId, one, [set(one, region, text)])).toMatchObject({ kind: 'saved' })
      expect(
        await write(runId, two, [set(two, grape, { bg_BG: 'Мавруд' }, { expected: byHand })]),
      ).toMatchObject({ kind: 'saved' })
      expect((await stored(one, region))?.value).toEqual(text)

      const undone = await undoFully(runId)
      expect(undone).toEqual({ emptied: [region], left: [] })
      expect(await stored(one, region)).toBeUndefined()
      expect((await stored(two, grape))?.value).toEqual(byHand)
      // The name stays.
      const { rows } = await owner.query('select 1 from restro.attributes where key = any($1)', [
        [region, grape],
      ])
      expect(rows).toHaveLength(2)
    })

    it('Undo keeps a text somebody changed since, language by language, and then it is not empty', async () => {
      const region = await attribute('Произход')
      const item = await newItem()
      const runId = await start([item])
      await write(runId, item, [set(item, region, { bg_BG: 'Наш', en_US: 'Ours' })])
      await apply(
        app,
        tenant,
        {
          id: newId('cs'),
          source: 'manual',
          jobId: newId('jb'),
          actor: 'user:us_somebody',
          observedAt: new Date().toISOString(),
          ops: [set(item, region, { bg_BG: 'Наш', en_US: 'Theirs' })],
        } as ChangeSet,
        seedAuthority(tenant, 'edit', { venueId: scope.venueId }),
      )
      const { emptied, left: kept } = await undoFully(runId)
      expect(emptied).toEqual([])
      expect(kept).toEqual([{ itemId: item, fieldKey: region, reason: 'changed_since' }])
      expect((await stored(item, region))?.value).toMatchObject({ en_US: 'Theirs' })
    })

    it('one of another venue, or of none, is refused', async () => {
      const item = await newItem()
      const runId = await start([item])
      const second = await attribute('Втори обект', secondVenue)
      for (const key of [second, newAttributeKey()]) {
        expect(await write(runId, item, [set(item, key, { bg_BG: 'А' })])).toEqual(left('refused'))
        expect(await stored(item, key)).toBeUndefined()
      }
    })
  })

  it('a run holds ids and counts only, whatever was written under it (D190)', async () => {
    const { rows } = await owner.query<{ row: string }>(
      'select to_jsonb(r)::text as row from restro.job_runs r where tenant_id = $1',
      [tenant],
    )
    expect(rows.length).toBeGreaterThan(20)
    for (const { row } of rows) {
      expect(row).not.toMatch(/Filled|Ours|Theirs|After|Before|Преди|Text|In flight|pos-/)
    }
  })
})
