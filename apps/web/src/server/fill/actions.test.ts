// Who may ask for the list, the preview, Save and Undo of "Fill in from a file" (D208), on a real
// Postgres as restro_app, through the real actions: whoever holds the permission for it. Another
// organisation's owner and the shared tablet are attacked with every action (`../security`).
import { JOB_NAMES, newAttributeKey, newId } from '@restro/core'
import { roleRows } from '@restro/core/role-rows-testing'
import { DEFAULT_ROLE_PERMISSIONS } from '@restro/core/service'
import type pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getPool } from '../db'
import { asked, seen } from '../security/attack-session'
import { removeOrgs, type SeededOrg, seedOrg } from '../security/tests/attack-world'
import { hasDatabase, openOwnerPool, useTestServerEnvironment } from '../test-database'
import {
  finishFillRunAction,
  listFillRunsAction,
  loadFillListAction,
  previewFillAction,
  saveFillRowsAction,
  startFillRunAction,
  storedFillPicturesAction,
  undoFillRunAction,
} from './actions'

vi.mock('@/server/session', async () => (await import('../security/attack-session')).sessionModule)
vi.mock('next/cache', async () => (await import('../security/attack-session')).cacheModule)
vi.mock('next/headers', async () => (await import('../security/attack-session')).headersModule)
vi.mock('next-intl/server', async () => (await import('../security/attack-session')).intlModule)
vi.mock('@/server/jobs', async () => (await import('../security/attack-session')).jobsModule)
vi.mock('@/server/log', async () => (await import('../security/attack-session')).logModule)

describe.skipIf(!hasDatabase)('fill in from a file, who may ask (as restro_app)', () => {
  let owner: pg.Pool
  let org: SeededOrg

  const as = (role: 'owner' | 'admin' | 'member', sessionId?: string) => {
    const userId = { owner: org.ownerId, admin: org.adminId, member: org.memberId }[role]
    asked.person = {
      userId,
      tenantId: org.tenantId,
      role,
      sessionId: sessionId ?? `s-${userId}`,
    }
  }
  const target = (menu = org.venues[0].menu) => ({ venueId: org.venues[0].id, menuId: menu })
  const preview = (over: object = {}) => ({
    ...target(),
    rows: [{ cells: { code: org.venues[0].item, 'description.en_US': 'Made up' }, replace: false }],
    ...over,
  })
  const nothing = { manual: null, override: null, till: null }
  const saveRow = (over: object = {}) => ({
    cells: { 'description.en_US': 'Made up' },
    itemId: org.venues[0].item,
    replace: false,
    loaded: { description: nothing, portion: nothing, image: nothing },
    ...over,
  })
  const start = async (menu?: string) => {
    const run = await startFillRunAction({ ...target(menu), itemIds: [org.venues[0].item] })
    if (!run.ok) throw new Error(run.error)
    return run.runId
  }
  const eventCount = async () => {
    const { rows } = await owner.query<{ count: number }>(
      'select count(*)::int as count from restro.events where tenant_id = $1',
      [org.tenantId],
    )
    return rows[0]?.count
  }

  beforeAll(async () => {
    useTestServerEnvironment()
    owner = openOwnerPool()
    org = await seedOrg(getPool(), owner, 'FILL')
    // The member is a manager of the venue: they open its Studio, and do not edit its menu.
    await owner.query('update restro.staff_members set user_id = $2 where id = $1', [
      org.venues[0].staff,
      org.memberId,
    ])
    await roleRows(owner, org.tenantId).setPermissions(
      org.venues[0].role,
      DEFAULT_ROLE_PERMISSIONS.manager,
    )
  }, 60_000)

  beforeEach(() => seen.reset())

  afterAll(async () => {
    await removeOrgs(owner, [org])
    await owner?.end()
  }, 60_000)

  it('an owner and an admin get the list and the preview', async () => {
    for (const role of ['owner', 'admin'] as const) {
      as(role)
      expect(await loadFillListAction(target())).toMatchObject({
        ok: true,
        list: {
          items: [
            { code: org.venues[0].item, name: 'FILL item', price: '4,50\u00a0€' },
            // The POS's item with the heading, in another menu of the venue.
            { pos_name: 'Бургер' },
          ],
        },
      })
      expect(await previewFillAction(preview())).toMatchObject({
        ok: true,
        rows: [{ kind: 'matched', cells: [{ cell: 'description.en_US', answer: 'new' }] }],
      })
    }
  }, 30_000)

  it('a member who manages the venue, and the shared tablet, are refused', async () => {
    const refusal = { ok: false, error: 'not_allowed' }
    as('member')
    expect(await loadFillListAction(target())).toEqual(refusal)
    expect(await previewFillAction(preview())).toEqual(refusal)
    as('owner', org.venues[0].deviceSession)
    expect(await loadFillListAction(target())).toEqual(refusal)
    expect(await previewFillAction(preview())).toEqual(refusal)
  }, 30_000)

  it('a member and the shared tablet can neither save nor undo, on an open run too', async () => {
    as('owner')
    const run = { ...target(), runId: await start() }
    const before = await eventCount()
    const refusal = { ok: false, error: 'not_allowed' }
    const itemIds = [org.venues[0].item]
    for (const who of ['member', 'tablet']) {
      if (who === 'member') as('member')
      else as('owner', org.venues[0].deviceSession)
      expect(await startFillRunAction({ ...target(), itemIds })).toEqual(refusal)
      expect(await saveFillRowsAction({ ...run, rows: [saveRow()] })).toEqual(refusal)
      expect(await undoFillRunAction(run)).toEqual(refusal)
      expect(await finishFillRunAction(run)).toEqual(refusal)
      expect(await listFillRunsAction(target())).toEqual(refusal)
    }
    expect(await eventCount()).toBe(before)
    as('owner')
    expect(await finishFillRunAction(run)).toEqual({ ok: true })
  }, 30_000)

  it('saves, lists it with who and how many, and takes it back, once', async () => {
    as('admin')
    const { item } = org.venues[0]
    const run = { ...target(), runId: await start() }
    expect(await saveFillRowsAction({ ...run, rows: [saveRow()] })).toEqual({
      ok: true,
      rows: [{ kind: 'saved', itemId: item, written: ['description.en_US'] }],
    })
    expect(await finishFillRunAction(run)).toEqual({ ok: true })
    const listed = {
      runId: run.runId,
      at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
      by: 'FILL admin',
      byRestroTeam: false,
      items: 1,
      sections: 0,
      undone: false,
    }
    as('owner')
    expect(await listFillRunsAction(target())).toEqual({ ok: true, runs: [listed] })
    expect(await undoFillRunAction(run)).toEqual({
      ok: true,
      restored: 1,
      restoredSections: 0,
      left: [],
      emptied: [],
      next: null,
    })
    expect(await undoFillRunAction(run)).toEqual({ ok: false, error: 'already_undone' })
    expect(await listFillRunsAction(target())).toEqual({
      ok: true,
      runs: [{ ...listed, undone: true }],
    })
  }, 30_000)

  it('somebody who may only fill in and translate writes translations, whatever they send', async () => {
    const { item, role } = org.venues[0]
    const { rows: kept } = await owner.query(
      'select kind, permissions from restro.roles where id = $1',
      [role],
    )
    const give = (permissions: readonly string[], kind: string | null) =>
      owner.query('update restro.roles set permissions = $2, kind = $3 where id = $1', [
        role,
        permissions,
        kind,
      ])
    await give(['tonight.see', 'menu.see', 'menu.fill_from_file', 'menu.item_translate'], null)
    try {
      as('member')
      const cells = { 'menu_name.bg_BG': 'Друго', 'menu_name.en_US': 'Made up', abv: '40' }
      const asked = preview({ rows: [{ cells, itemId: item, replace: true }] })
      const shown = await previewFillAction(asked)
      expect(shown).toMatchObject({
        ok: true,
        rows: [
          {
            cells: [
              { cell: 'menu_name.en_US', answer: 'new' },
              { cell: 'menu_name.bg_BG', answer: 'unusable', reason: 'not_allowed' },
              { cell: 'abv', answer: 'unusable', reason: 'not_allowed' },
            ],
          },
        ],
      })
      if (!shown.ok || shown.rows[0]?.kind === 'left_out') throw new Error('no preview')
      const rows = [{ cells, itemId: item, replace: true, loaded: shown.rows[0]?.loaded }]
      const run = { ...target(), runId: await start() }
      expect(await saveFillRowsAction({ ...run, rows })).toEqual({
        ok: true,
        rows: [{ kind: 'saved', itemId: item, written: ['menu_name.en_US'], notAllowed: true }],
      })
      expect(await undoFillRunAction(run)).toMatchObject({ ok: true, restored: 1, left: [] })
    } finally {
      await give(kept[0].permissions, kept[0].kind)
    }
  }, 30_000)

  it('a new tag asks who is asking, and words of allergens nobody settled are refused', async () => {
    const { id, item, role } = org.venues[0]
    const { rows: kept } = await owner.query(
      'select kind, permissions from restro.roles where id = $1',
      [role],
    )
    const give = (permissions: readonly string[], kind: string | null) =>
      owner.query('update restro.roles set permissions = $2, kind = $3 where id = $1', [
        role,
        permissions,
        kind,
      ])
    const tagger = ['tonight.see', 'menu.see', 'menu.fill_from_file', 'menu.item_tags']
    const made = async (name: string) =>
      (
        await owner.query(
          'select id from restro.tags where venue_id = $1 and label::text like $2',
          [id, `%${name}%`],
        )
      ).rowCount
    const upload = async (cells: object, settled?: object[]) => {
      const row = { cells, itemId: item, replace: true, ...(settled ? { settled } : {}) }
      const shown = await previewFillAction(preview({ rows: [row] }))
      if (!shown.ok || shown.rows[0]?.kind === 'left_out') return { shown }
      const run = { ...target(), runId: await start() }
      const rows = [{ ...row, loaded: shown.rows[0]?.loaded }]
      const saved = await saveFillRowsAction({ ...run, rows })
      await undoFillRunAction(run)
      return { shown, saved }
    }
    try {
      as('member')
      await give(tagger, null)
      const refused = await upload({ labels: 'Made up' })
      expect(refused.shown).toMatchObject({
        rows: [{ cells: [{ cell: 'labels', answer: 'unusable', reason: 'new_tags_not_allowed' }] }],
      })
      expect(refused.saved).toMatchObject({ rows: [{ kind: 'unchanged', notAllowed: true }] })
      expect(await made('Made up')).toBe(0)
      await give([...tagger, 'menu.tags_edit'], null)
      expect((await upload({ labels: 'Made up' })).saved).toMatchObject({
        rows: [{ kind: 'saved', written: ['labels'] }],
      })
      expect(await made('Made up')).toBe(1)
    } finally {
      await give(kept[0].permissions, kept[0].kind)
    }
    as('owner')
    const invalid = { ok: false, error: 'invalid' }
    expect((await upload({ allergens: 'plate' })).shown).toEqual(invalid)
    const run = { ...target(), runId: await start() }
    const sent = saveRow({ cells: { allergens: 'plate' }, loaded: { allergens: nothing } })
    expect(await saveFillRowsAction({ ...run, rows: [sent] })).toEqual(invalid)
    const answered = [{ words: 'plate', allergens: ['milk'] }]
    expect((await upload({ allergens: 'plate' }, answered)).saved).toMatchObject({
      rows: [{ kind: 'saved', written: ['allergens'] }],
    })
  }, 30_000)

  it('a new attribute asks who is asking; one that is there takes its texts without (#1448)', async () => {
    const { id, item, role } = org.venues[0]
    const { rows: kept } = await owner.query(
      'select kind, permissions from restro.roles where id = $1',
      [role],
    )
    const give = (permissions: readonly string[], kind: string | null) =>
      owner.query('update restro.roles set permissions = $2, kind = $3 where id = $1', [
        role,
        permissions,
        kind,
      ])
    const made = async () =>
      (
        await owner.query<{ key: string; guests_see: boolean }>(
          `select key, guests_see from restro.attributes where venue_id = $1 and label::text like '%Made up grape%'`,
          [id],
        )
      ).rows
    const grape = {
      key: newAttributeKey(),
      label: { bg_BG: 'Made up grape' },
      guestsSee: false,
    }
    const upload = (key: string) => ({
      cells: { [`${key}.bg_BG`]: 'Мавруд', [`${key}.en_US`]: 'Mavrud' },
      itemId: item,
      replace: true,
    })
    const words = ['menu.item_text', 'menu.item_translate']
    const filler = ['tonight.see', 'menu.see', 'menu.fill_from_file', ...words]
    const refused = { ok: false, error: 'not_allowed' }
    const asking = { ...target(), itemIds: [item], attributes: [grape] }
    try {
      as('member')
      await give(filler, null)
      expect(
        await previewFillAction(preview({ rows: [upload(grape.key)], attributes: [grape] })),
      ).toEqual(refused)
      expect(await startFillRunAction(asking)).toEqual(refused)
      expect(await made()).toEqual([])

      await give([...filler, 'menu.attributes_edit'], null)
      expect(
        await previewFillAction(preview({ rows: [upload(grape.key)], attributes: [grape] })),
      ).toMatchObject({ ok: true, rows: [{ cells: [{ answer: 'new' }, { answer: 'new' }] }] })
      // The preview makes nothing.
      expect(await made()).toEqual([])
      const started = await startFillRunAction(asking)
      if (!started.ok) throw new Error(started.error)
      const [one] = await made()
      expect(one).toMatchObject({ guests_see: false })
      expect(started.attributes).toEqual([{ asked: grape.key, key: one?.key, made: true }])
      expect(await startFillRunAction(asking)).toMatchObject({
        attributes: [{ key: one?.key, made: false }],
      })
      expect(await made()).toHaveLength(1)

      // The list knows it now, and the texts go in without the permission for attributes.
      await give(filler, null)
      const key = String(one?.key)
      expect(await loadFillListAction(target())).toMatchObject({
        list: { attributes: expect.arrayContaining([{ ...grape, key }]) },
      })
      const shown = await previewFillAction(preview({ rows: [upload(key)] }))
      if (!shown.ok || shown.rows[0]?.kind === 'left_out') throw new Error('no preview')
      const run = { ...target(), runId: await start() }
      const rows = [{ ...upload(key), loaded: shown.rows[0]?.loaded }]
      expect(await saveFillRowsAction({ ...run, rows })).toEqual({
        ok: true,
        rows: [{ kind: 'saved', itemId: item, written: [`${key}.bg_BG`, `${key}.en_US`] }],
      })
      expect(await undoFillRunAction(run)).toMatchObject({
        ok: true,
        restored: 1,
        emptied: ['Made up grape'],
      })
      expect(await made()).toHaveLength(1)
    } finally {
      await give(kept[0].permissions, kept[0].kind)
    }
    as('owner')
    for (const wrong of [
      { ...grape, label: { bg_BG: 'Ед. цена' } },
      { ...grape, label: { bg_BG: '  ' } },
      { ...grape, label: {} },
      { ...grape, key: 'description' },
      { key: grape.key, label: grape.label },
    ]) {
      const invalid = { ok: false, error: expect.stringMatching(/^invalid/) }
      expect(await startFillRunAction({ ...asking, attributes: [wrong] })).toEqual(invalid)
      expect(await previewFillAction(preview({ attributes: [wrong] }))).toEqual(invalid)
    }
  }, 60_000)

  it('a batch after Undo, or for another venue’s run, writes nothing', async () => {
    as('owner')
    const [mine, theirs] = org.venues
    const run = { ...target(), runId: await start() }
    expect(await undoFillRunAction(run)).toMatchObject({ ok: true, restored: 0 })
    const before = await eventCount()
    expect(await saveFillRowsAction({ ...run, rows: [saveRow()] })).toEqual({
      ok: true,
      rows: [{ kind: 'left_out', itemId: mine.item, reason: 'run_closed' }],
    })
    // The second venue's run is open, and the row is this venue's own item.
    expect(
      await saveFillRowsAction({ ...target(), runId: theirs.fillRun, rows: [saveRow()] }),
    ).toEqual({ ok: false, error: 'not_found' })
    expect(await eventCount()).toBe(before)
  }, 30_000)

  it('says by name which item Undo left as someone changed it', async () => {
    as('owner')
    const { item } = org.venues[0]
    const save = async (rows: object[]) => {
      const run = { ...target(), runId: await start() }
      expect(await saveFillRowsAction({ ...run, rows })).toMatchObject({
        rows: [{ kind: 'saved' }],
      })
      return run
    }
    const first = await save([saveRow({ cells: { portion: '100 ml' } })])
    const held = { ...nothing, manual: { value: 100, unit: 'ml' } }
    const loaded = { description: nothing, portion: held, image: nothing }
    await save([saveRow({ cells: { portion: '200 ml' }, replace: true, loaded })])
    expect(await undoFillRunAction(first)).toEqual({
      ok: true,
      restored: 0,
      restoredSections: 0,
      left: [{ itemId: item, fieldKey: 'portion', reason: 'changed_since', name: 'FILL item' }],
      emptied: [],
      next: null,
    })
  }, 30_000)

  it('Save takes up to 25 rows, each with what the preview showed and no picture still going up', async () => {
    as('owner')
    const run = { ...target(), runId: await start() }
    const before = await eventCount()
    const { loaded: _, ...unseen } = saveRow()
    for (const wrong of [
      { rows: Array(26).fill(saveRow()) },
      { rows: [] },
      { rows: [unseen] },
      { rows: [saveRow({ asset: 'pending' })] },
      { rows: [saveRow({ itemId: 'x' })] },
      { rows: [saveRow({ writes: [] })] },
      { rows: [saveRow({ cells: { visible: 'true' } })] },
      { runId: 'x' },
      { actor: 'user:us_x' },
    ]) {
      expect(
        await saveFillRowsAction({ ...run, rows: [saveRow()], ...wrong }),
        JSON.stringify(wrong).slice(0, 80),
      ).toEqual({ ok: false, error: 'invalid' })
    }
    expect(await undoFillRunAction({ ...run, from: -1 })).toEqual({ ok: false, error: 'invalid' })
    // A text Postgres cannot hold leaves its row out, and no log line has it.
    const broken = saveRow({ cells: { 'description.bg_BG': 'Broken \u0000 text' } })
    expect(await saveFillRowsAction({ ...run, rows: [broken] })).toMatchObject({
      ok: true,
      rows: [{ kind: 'left_out', reason: 'refused' }],
    })
    expect([...seen.errors, ...seen.warnings]).toEqual([])
    expect(await eventCount()).toBe(before)
  }, 30_000)

  it('the menu of another venue is not found, in the same organisation too', async () => {
    as('owner')
    const refusal = { ok: false, error: 'not_found' }
    const elsewhere = target(org.venues[1].menu)
    expect(await startFillRunAction({ ...elsewhere, itemIds: [org.venues[1].item] })).toEqual(
      refusal,
    )
    expect(await listFillRunsAction(elsewhere)).toEqual(refusal)
    expect(await loadFillListAction(target(org.venues[1].menu))).toEqual(refusal)
    expect(await previewFillAction(preview(target(org.venues[1].menu)))).toEqual(refusal)
  }, 30_000)

  it('says which pictures this organisation has stored, and queues missing phone sizes', async () => {
    const other = await seedOrg(getPool(), owner, 'FILLB')
    try {
      const [made, unmade, theirs] = [newId('as'), newId('as'), newId('as')]
      const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((one) => one.repeat(64))
      for (const [id, tenantId, checksum, variants] of [
        [made, org.tenantId, a, '{"thumb":320,"card":640,"full":800}'],
        [unmade, org.tenantId, b, null],
        [theirs, other.tenantId, c, '{"thumb":320,"card":640,"full":800}'],
      ]) {
        await owner.query(
          `insert into restro.assets
             (id, tenant_id, origin, status, checksum, storage_key, content_type, variants)
           values ($1, $2, 'upload', 'stored', $3, $4, 'image/png', $5::jsonb)`,
          [id, tenantId, checksum, `fill/${id}`, variants],
        )
      }
      const ask = (queue: boolean, checksums = [a, b, c, d]) =>
        storedFillPicturesAction({ venueId: org.venues[0].id, checksums, queue })
      const stored = [
        { checksum: a, assetId: made, ready: true },
        { checksum: b, assetId: unmade, ready: false },
      ]
      as('owner')
      expect(await ask(false)).toEqual({ ok: true, stored: expect.arrayContaining(stored) })
      expect(await ask(false, [c, d] as string[])).toEqual({ ok: true, stored: [] })
      expect(seen.jobs).toEqual([])
      expect(await ask(true)).toMatchObject({ ok: true })
      expect(seen.jobs).toEqual([
        { name: JOB_NAMES.assetVariants, data: { tenantId: org.tenantId, assetId: unmade } },
      ])
      expect(await ask(false, ['not a checksum'])).toEqual({ ok: false, error: 'invalid' })
      expect(await ask(false, Array(501).fill(a))).toEqual({ ok: false, error: 'invalid' })

      const refusal = { ok: false, error: 'not_allowed' }
      as('member')
      expect(await ask(true)).toEqual(refusal)
      as('owner', org.venues[0].deviceSession)
      expect(await ask(true)).toEqual(refusal)
      expect(seen.jobs).toHaveLength(1)
    } finally {
      await removeOrgs(owner, [other])
    }
  }, 60_000)

  it('takes up to 100 rows, each with the list’s own cells', async () => {
    as('owner')
    const row = { cells: { name: 'x' }, replace: false }
    expect(await previewFillAction(preview({ rows: Array(100).fill(row) }))).toMatchObject({
      ok: true,
    })
    for (const wrong of [
      { rows: Array(101).fill(row) },
      { rows: [] },
      { rows: [{ ...row, cells: { visible: 'true' } }] },
      { rows: [{ ...row, settled: [{ words: 'x', allergens: ['water'] }] }] },
      { rows: [{ ...row, asset: 'https://pictures.example/1.png' }] },
      { rows: [{ ...row, writes: [] }] },
      { rows: [{ cells: { name: 'x' } }] },
      { rows: [{ ...row, replace: 'yes' }] },
      { replace: true },
      { venueId: 'x' },
    ]) {
      expect(await previewFillAction(preview(wrong)), JSON.stringify(wrong).slice(0, 80)).toEqual({
        ok: false,
        error: 'invalid',
      })
    }
    expect(seen.errors).toEqual([])
  }, 30_000)
})
