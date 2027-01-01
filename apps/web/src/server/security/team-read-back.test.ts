// Whatever an account of Restro's team saves reads back as saved (D211, #1226). `operator:<id>` is a
// new value in the menu's own records, so every kind of record that keeps it is written here by the
// action the screens call and read by the function the screens, the preview, the publish and the
// worker's job use: a reader that takes only a member's id would lose the design, the Style, the
// version or the Log line of the team, and an unreadable design stops every publish of the venue.
// What is stored, and that nothing is stored without it, is team-record.test.ts's.

import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { DEFAULT_DESIGN, JOB_PAYLOADS, styleValuesOf } from '@restro/core'
import { listSnapshots, publishMenu } from '@restro/core/apply'
import { seedAuthority, seedCan } from '@restro/core/seed-authority'
import type { DbPool } from '@restro/db'
import type pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { saveDesignAction, saveStyleAction } from '@/server/design/actions'
import { loadDesign } from '@/server/design/service'
import { loadSavedStyles, loadVenueStyles } from '@/server/design/styles'
import {
  finishFillRunAction,
  listFillRunsAction,
  saveFillRowsAction,
  startFillRunAction,
  undoFillRunAction,
} from '@/server/fill/actions'
import {
  loadItemHistoryAction,
  loadItemSheetAction,
  saveItemAction,
} from '@/server/item-sheet/actions'
import {
  previewDraftAction,
  publishNowAction,
  rejectHeldAction,
  rollbackAction,
} from '@/server/publish/actions'
import { loadVersioningView } from '@/server/publish/load'
import { addPersonAction } from '@/server/settings/staff-actions'
import { createAreaAction } from '@/server/tables/actions'
import { logAction } from '@/server/tonight/night-actions'

import { getPool } from '../db'
import { hasDatabase, openOwnerPool, useTestServerEnvironment } from '../test-database'
import { getVenue } from '../venues'
import { asked, seen } from './attack-session'
import { removeOrgs, type SeededOrg, type SeededVenue, seedOrg } from './tests/attack-world'

vi.mock('@/server/session', async () => (await import('./attack-session')).sessionModule)
vi.mock('next/cache', async () => (await import('./attack-session')).cacheModule)
vi.mock('next/headers', async () => (await import('./attack-session')).headersModule)
vi.mock('next-intl/server', async () => (await import('./attack-session')).intlModule)
vi.mock('@/server/jobs', async () => {
  const { jobsModule } = await import('./attack-session')
  return {
    ...jobsModule,
    enqueueJobIn: (_db: unknown, name: string, data: unknown) => jobsModule.enqueueJob(name, data),
  }
})
vi.mock('@/server/log', async () => (await import('./attack-session')).logModule)

const COLOURS = { primary: '#f5f1ea', secondary: '#e7e0d4', tertiary: '#e0a43a' }
const VALUES = structuredClone(DEFAULT_DESIGN.values)
VALUES.general.corners = 'extra'
const DESIGN = { ...DEFAULT_DESIGN, values: VALUES, colors: COLOURS }
const noStore = async () => ({ getUrl: async () => '' })

/** The item's Bulgarian name, saved as the item panel saves it. */
const saveName = (menu: { venueId: string; menuId: string }, itemId: string, text: string) =>
  saveItemAction({
    target: menu,
    itemId,
    input: { edits: [{ kind: 'text', fieldKey: 'name', locale: 'bg_BG', text }], loaded: {} },
  })

describe.skipIf(!hasDatabase)('what Restro’s team saves reads back as saved', () => {
  let owner: pg.Pool
  let app: DbPool
  let org: SeededOrg
  let one: SeededVenue
  let two: SeededVenue
  let team = ''
  let minutes = 0

  const venueOf = async (id: string) => {
    const venue = await getVenue(org.tenantId, id)
    if (!venue) throw new Error('no venue')
    return venue
  }
  const versionsOf = async (id: string) => {
    const venue = await venueOf(id)
    const view = await loadVersioningView({
      pool: app,
      can: seedCan('publish.see', org.tenantId, id),
      venue,
      venueName: venue.name,
      canPublish: true,
    } as Parameters<typeof loadVersioningView>[0])
    return view.menus.find((menu) => menu.live)
  }
  /** Runs the publish job the last action queued, as the worker reads it. */
  const runQueuedPublish = () => {
    const job = seen.jobs.findLast((queued) => queued.name === 'publish-menu')
    const { tenantId, ...input } = JOB_PAYLOADS['publish-menu'].parse(job?.data)
    expect(input.actor).toBe(team)
    return publish(tenantId, input)
  }
  const publish = (tenantId: string, input: Parameters<typeof publishMenu>[2]) => {
    minutes += 1
    return publishMenu(app, seedAuthority(tenantId, 'publish'), input, {
      now: new Date(Date.now() + minutes * 60_000),
    })
  }

  beforeAll(async () => {
    useTestServerEnvironment()
    process.env.SEAL_PUBLIC_KEY = generateKeyPairSync('x25519')
      .publicKey.export({ type: 'spki', format: 'der' })
      .toString('base64url')
    process.env.STAFF_PIN_PEPPER = randomBytes(32).toString('base64url')
    owner = openOwnerPool()
    app = getPool()
    org = await seedOrg(app, owner, 'BACK')
    ;[one, two] = org.venues as [SeededVenue, SeededVenue]
    team = `operator:${org.ownerId}`
    await owner.query("insert into restro.operators (user_id, granted_by) values ($1, 'test')", [
      org.ownerId,
    ])
  }, 60_000)

  beforeEach(() => {
    asked.person = {
      userId: org.ownerId,
      tenantId: org.tenantId,
      role: 'owner',
      sessionId: `s-${org.ownerId}`,
    }
    seen.reset()
  })

  afterAll(async () => {
    await owner?.query('delete from restro.operators where user_id = $1', [org.ownerId])
    await removeOrgs(owner, [org])
    await owner?.end()
  }, 60_000)

  it('a design: on the Design page, at the other venues, in the preview and in a publish', async () => {
    const saved = await saveDesignAction({ venueId: one.id, expectedRevision: 0, design: DESIGN })
    expect(saved).toMatchObject({ ok: true })

    const view = await loadDesign(app, org.tenantId, await venueOf(one.id), noStore, true)
    expect(view).toMatchObject({ revision: 1, design: DESIGN })
    // Not "your design needs saving again", which is what an unreadable one says.
    expect(view.repair).toBeUndefined()
    const others = await loadVenueStyles(app, org.tenantId, two.id)
    expect(others.find((venue) => venue.venueId === one.id)?.values.general.corners).toBe('extra')

    const preview = await previewDraftAction({ venueId: one.id, menuId: one.menu })
    if (!preview.ok) throw new Error(preview.error)
    expect(preview.snapshot.design).toEqual(VALUES)

    // The automatic publish after a sync, which nobody would see refused.
    const outcome = await publish(org.tenantId, {
      menuId: one.menu,
      venueId: one.id,
      reason: 'auto_sync',
      actor: 'system',
    })
    expect(outcome.status).toBe('published')
    // And the team's own next save finds the revision it left.
    expect(
      await saveDesignAction({ venueId: one.id, expectedRevision: 1, design: DEFAULT_DESIGN }),
    ).toMatchObject({ ok: true })
  })

  it('a Style of the organisation', async () => {
    const values = styleValuesOf(DEFAULT_DESIGN.values)
    const saved = await saveStyleAction({
      organizationId: org.tenantId,
      styleId: null,
      name: 'Team',
      style: 'basic',
      values,
    })
    if (!saved.ok) throw new Error(saved.error)
    expect(await loadSavedStyles(app, org.tenantId)).toContainEqual({
      id: saved.styleId,
      name: 'Team',
      style: 'basic',
      values,
    })
  })

  it('an item’s value and its history', async () => {
    const menu = { venueId: one.id, menuId: one.menu }
    const name = { bg_BG: 'Името от екипа' }
    expect(await saveName(menu, one.item, name.bg_BG)).toMatchObject({ ok: true })
    const sheet = await loadItemSheetAction({ target: menu, itemId: one.item })
    expect(sheet).toMatchObject({ title: name.bg_BG })
    const history = await loadItemHistoryAction({ target: menu, itemId: one.item })
    expect(history?.entries[0]).toMatchObject({
      fieldKey: 'name',
      newValue: name,
      actor: { kind: 'restro_team', name: null },
    })
  })

  it('an upload of “Fill in from a file”, in the list of uploads, and its Undo', async () => {
    const menu = { venueId: one.id, menuId: one.menu }
    const started = await startFillRunAction({ ...menu, itemIds: [one.item] })
    if (!started.ok) throw new Error(started.error)
    const run = { ...menu, runId: started.runId }
    const nothing = { manual: null, override: null, till: null }
    const row = {
      cells: { 'description.bg_BG': 'От файл' },
      itemId: one.item,
      replace: false,
      loaded: { description: nothing, portion: nothing, image: nothing },
    }
    expect(await saveFillRowsAction({ ...run, rows: [row] })).toMatchObject({
      ok: true,
      rows: [{ kind: 'saved' }],
    })
    expect(await finishFillRunAction(run)).toEqual({ ok: true })
    expect(await listFillRunsAction(menu)).toMatchObject({
      ok: true,
      runs: [{ runId: started.runId, by: null, byRestroTeam: true, items: 1 }],
    })
    expect(await undoFillRunAction(run)).toMatchObject({ ok: true, restored: 1 })
    // The item's history: the value put back, and before it the value the upload wrote.
    const entries = (await loadItemHistoryAction({ target: menu, itemId: one.item }))?.entries
    expect(entries?.slice(0, 2)).toMatchObject([
      { fieldKey: 'description', actor: { kind: 'restro_team', name: null } },
      { fieldKey: 'description', actor: { kind: 'restro_team', name: null } },
    ])
  })

  it('a publish, the return to an earlier version, and a held version turned down', async () => {
    // The seeded rows have no menu in them; the one waiting stays, to be turned down.
    expect(await rejectHeldAction({ venueId: two.id, snapshotId: two.heldSnapshot })).toMatchObject(
      { ok: true },
    )
    const { snapshots } = await listSnapshots(app, seedCan('publish.see', org.tenantId, two.id), {
      menuId: two.menu,
    })
    expect(snapshots.find((row) => row.id === two.heldSnapshot)).toMatchObject({
      status: 'rejected',
      decidedBy: team,
    })
    for (const table of ['publish_pointers', 'snapshots']) {
      await owner.query(`delete from restro.${table} where venue_id = $1`, [two.id])
    }

    expect(await publishNowAction({ venueId: two.id, menuId: two.menu })).toMatchObject({
      ok: true,
    })
    const first = await runQueuedPublish()
    expect(first.status).toBe('published')
    expect((await versionsOf(two.id))?.liveVersion?.actor).toEqual({ kind: 'restro_team' })

    const menu = { venueId: two.id, menuId: two.menu }
    expect(await saveName(menu, two.item, 'Второ име')).toMatchObject({ ok: true })
    expect(await publishNowAction({ venueId: two.id, menuId: two.menu })).toMatchObject({
      ok: true,
    })
    expect((await runQueuedPublish()).status).toBe('published')

    const earlier = (await versionsOf(two.id))?.entries.at(-1)
    expect(await rollbackAction({ venueId: two.id, snapshotId: earlier?.id ?? '' })).toMatchObject({
      ok: true,
    })
    const now = await versionsOf(two.id)
    expect(now?.liveVersion?.returned?.actor).toEqual({ kind: 'restro_team' })
    expect(now?.entries.map((entry) => entry.actor.kind)).toEqual(
      now?.entries.map(() => 'restro_team'),
    )
  })

  it('a line of the Log: a change that stores nobody, and an owner setting', async () => {
    expect(await createAreaAction({ venueId: one.id, name: 'By the team' })).toMatchObject({
      ok: true,
    })
    expect(
      await addPersonAction({ venueId: one.id, displayName: 'New waiter', roleId: one.role }),
    ).toMatchObject({ ok: true })
    const read = await logAction({ venueId: one.id, group: 'settings' })
    if (!read.ok) throw new Error('no log')
    const lines = read.log.rows.filter((line) => line.by.who.kind === 'restro_team')
    expect(lines.map((line) => line.kind).sort()).toEqual(
      expect.arrayContaining(['restro.changed', 'staff.changed']),
    )
    expect(lines.find((line) => line.kind === 'restro.changed')?.changed).toBe('areas')
    expect(JSON.stringify(read.log)).not.toContain(org.ownerId)
  })
})
