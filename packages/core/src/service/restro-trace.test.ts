// The trace of Restro's team (D211, #1226) on Postgres: every writer that takes one calls it once,
// inside its own transaction, with what it changed; a trace that fails rolls the change back; a
// call that changes nothing records nothing. Then what `restroTrace` writes: the line's kind, part,
// actor, service day and 18 months, in one venue's Log or in every live venue's. Skipped without a
// database.

import { generateKeyPairSync } from 'node:crypto'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { seedAuthority } from '../access/seed-authority'

import {
  archiveTag,
  archiveVenue,
  CHANGED_PARTS,
  type ChangeTrace,
  createArea,
  createIntegration,
  createMenu,
  createTable,
  createTag,
  deleteArea,
  deleteMenu,
  deleteTable,
  findOrCreateAttribute,
  importMenu,
  issueAllTableTokens,
  issueTableToken,
  moveArea,
  moveAttribute,
  moveMenu,
  moveTable,
  moveTag,
  provisionVenue,
  recordOrganizationSlug,
  removeIntegration,
  renameArea,
  renameMenu,
  renameTenant,
  renameVenue,
  renameVenueSlug,
  restoreMenu,
  restoreTag,
  restoreVenue,
  retireTableToken,
  setAreaHidden,
  setGuestFeatures,
  setLiveMenu,
  setMenuRoute,
  setModules,
  setOpenedModules,
  setOrganizationSystems,
  setTableHidden,
  setTableName,
  setTableNumber,
  setVenueAutoPublishPaused,
  setVenuePublishRules,
  setVenueSyncSettings,
  type TracedChange,
  translateHeading,
  unpublishVenue,
  updateAttribute,
  updateIntegration,
  updateTag,
} from '../apply'
import { hasDatabase, testSlug } from '../apply/test-database'
import { newId } from '../ids'
import { serviceDate } from '../service-day'
import {
  prepareDeletedVenue,
  prepareMenu,
  preparePosHeading,
  prepareVenue,
} from '../testing/prepare-venue'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { LOG_KIND_GROUP } from './log-view'
import { recordTeamEntry, restroTrace } from './restro-trace'

const { publicKey } = generateKeyPairSync('x25519')
const FAILS: ChangeTrace = async () => {
  throw new Error('the record could not be written')
}
/** Everything the writers below touch, and the Log. */
const WRITTEN = [
  'areas',
  'attributes',
  'integrations',
  'log_entries',
  'menu_routes',
  'menus',
  'nodes',
  'events',
  'option_headings',
  'organization_slug_history',
  'tables',
  'tags',
  'venue_slug_history',
  'venues',
]

describe.skipIf(!hasDatabase)('what Restro’s team changed (as the restro_app role)', () => {
  let world: ServiceWorld
  let owner: pg.Pool
  let teamId = ''

  beforeAll(async () => {
    world = await openServiceWorld('restro-trace')
    owner = world.owner
    teamId = await world.addUser('owner')
  }, 60_000)

  afterAll(async () => {
    await world?.close()
  })

  /** A hash of the organisation's rows in every table above. */
  const fingerprint = async () => {
    const parts: string[] = []
    for (const table of WRITTEN) {
      const column = table === 'organization_slug_history' ? 'organization_id' : 'tenant_id'
      const { rows } = await owner.query<{ hash: string }>(
        `select md5(coalesce(string_agg(t::text, '|' order by t::text), '')) as hash
           from restro.${table} t where ${column} = $1`,
        [world.tenantId],
      )
      parts.push(`${table} ${rows[0]?.hash}`)
    }
    const { rows } = await owner.query<{ row: string }>(
      'select t::text as row from restro.tenants t where id = $1',
      [world.tenantId],
    )
    return [...parts, `tenants ${rows[0]?.row}`]
  }

  /**
   * Makes the change with a trace that fails (nothing may be saved), then for real; answers what
   * the trace was told and the writer's answer.
   */
  async function change<T>(run: (trace: ChangeTrace) => Promise<T>) {
    const before = await fingerprint()
    await expect(run(FAILS)).rejects.toThrow('the record could not be written')
    expect(await fingerprint()).toEqual(before)
    const told: TracedChange[] = []
    const answer = await run(async (_tx, one) => {
      told.push(one)
    })
    expect(await fingerprint()).not.toEqual(before)
    return { told, answer }
  }

  /** The same call again: it changes nothing, so it records nothing. */
  async function silent(run: (trace: ChangeTrace) => Promise<unknown>) {
    const told: TracedChange[] = []
    await run(async (_tx, one) => {
      told.push(one)
    })
    expect(told).toEqual([])
  }

  const made = <T extends { readonly ok: boolean }>(answer: T): Extract<T, { ok: true }> => {
    if (!answer.ok) throw new Error(JSON.stringify(answer))
    return answer as Extract<T, { ok: true }>
  }

  it('records each menu, tag, attribute and menu choice with its venue', async () => {
    const { app, tenantId, venueId } = world
    const menus = [{ venueId, what: 'menus' }]
    const first = await change((t) =>
      createMenu(app, seedAuthority(tenantId), { venueId, name: 'One' }, t),
    )
    const second = await change((t) =>
      createMenu(app, seedAuthority(tenantId), { venueId, name: 'Two' }, t),
    )
    const one = made(first.answer).menu.id
    const two = made(second.answer).menu.id
    expect([first.told, second.told]).toEqual([menus, menus])

    const rename = (t: ChangeTrace) =>
      renameMenu(app, seedAuthority(tenantId), { venueId, menuId: one, name: 'New name' }, t)
    expect((await change(rename)).told).toEqual(menus)
    const move = (t: ChangeTrace) =>
      moveMenu(app, seedAuthority(tenantId), { venueId, menuId: one, position: 'end' }, t)
    expect((await change(move)).told).toEqual(menus)
    const live = (t: ChangeTrace) =>
      setLiveMenu(app, seedAuthority(tenantId), { venueId, menuId: two }, t)
    expect((await change(live)).told).toEqual(menus)
    await silent(live)
    const remove = (t: ChangeTrace) =>
      deleteMenu(app, seedAuthority(tenantId), { venueId, menuId: one }, t)
    expect((await change(remove)).told).toEqual(menus)
    // Refused: the live menu.
    await silent((t) => deleteMenu(app, seedAuthority(tenantId), { venueId, menuId: two }, t))
    const restore = (t: ChangeTrace) =>
      restoreMenu(app, seedAuthority(tenantId), { venueId, menuId: one }, t)
    expect((await change(restore)).told).toEqual(menus)

    const tag = newId('tg')
    const create = (t: ChangeTrace) =>
      createTag(app, seedAuthority(tenantId), { venueId, id: tag, label: { bg_BG: 'Ново' } }, t)
    expect((await change(create)).told).toEqual(menus)
    await silent(create)
    const update = (t: ChangeTrace) =>
      updateTag(app, seedAuthority(tenantId), { venueId, id: tag, label: { bg_BG: 'Старо' } }, t)
    expect((await change(update)).told).toEqual(menus)
    await silent(update)
    made(await createTag(app, seedAuthority(tenantId), { venueId, label: { bg_BG: 'Друго' } }))
    expect(
      (
        await change((t) =>
          moveTag(app, seedAuthority(tenantId), { venueId, id: tag, position: 'end' }, t),
        )
      ).told,
    ).toEqual(menus)
    const archive = (t: ChangeTrace) =>
      archiveTag(app, seedAuthority(tenantId), { venueId, id: tag }, t)
    expect((await change(archive)).told).toEqual(menus)
    await silent(archive)
    expect(
      (await change((t) => restoreTag(app, seedAuthority(tenantId), { venueId, id: tag }, t))).told,
    ).toEqual(menus)

    const attribute = (t: ChangeTrace) =>
      findOrCreateAttribute(
        app,
        seedAuthority(tenantId),
        { venueId, label: { bg_BG: 'Регион' }, guestsSee: true },
        t,
      )
    const makes = await change(attribute)
    expect(makes.told).toEqual(menus)
    await silent(attribute)
    const { key } = made(makes.answer).attribute
    const staffOnly = (t: ChangeTrace) =>
      updateAttribute(app, seedAuthority(tenantId), { venueId, key, guestsSee: false }, t)
    expect((await change(staffOnly)).told).toEqual(menus)
    await silent(staffOnly)
    const after = { venueId, label: { bg_BG: 'Друг' }, guestsSee: true }
    made(await findOrCreateAttribute(app, seedAuthority(tenantId), after))
    const last = (t: ChangeTrace) =>
      moveAttribute(app, seedAuthority(tenantId), { venueId, key, position: 'end' }, t)
    expect((await change(last)).told).toEqual(menus)

    const words = 'Избери си хляб'
    const { id: menuId } = await prepareMenu(app, tenantId, venueId)
    await preparePosHeading(app, tenantId, { menuId, words })
    const heading = (t: ChangeTrace) =>
      translateHeading(
        app,
        seedAuthority(tenantId),
        { venueId, words, texts: { en_US: 'Bread' } },
        t,
      )
    expect((await change(heading)).told).toEqual(menus)
    await silent(heading)

    // Which menu a table or an area shows is said under the table or the area.
    const tableId = world.tables[0] as string
    expect(
      (
        await change((t) =>
          setMenuRoute(
            app,
            seedAuthority(tenantId),
            { venueId, target: { tableId }, menuId: one },
            t,
          ),
        )
      ).told,
    ).toEqual([{ venueId, what: 'tables' }])
  })

  it('records each table and area with its venue', async () => {
    const { app, tenantId, venueId } = world
    const tables = [{ venueId, what: 'tables' }]
    const areas = [{ venueId, what: 'areas' }]
    const area = await change((t) =>
      createArea(app, seedAuthority(tenantId), venueId, 'Terrace', t),
    )
    expect(area.told).toEqual(areas)
    const areaId = made(area.answer).area.id
    const rename = (t: ChangeTrace) =>
      renameArea(app, seedAuthority(tenantId), areaId, 'Garden', undefined, t)
    expect((await change(rename)).told).toEqual(areas)
    await silent(rename)
    expect(
      (await change((t) => moveArea(app, seedAuthority(tenantId), areaId, null, undefined, t)))
        .told,
    ).toEqual(areas)
    const hide = (t: ChangeTrace) =>
      setAreaHidden(app, seedAuthority(tenantId), areaId, true, undefined, t)
    expect((await change(hide)).told).toEqual(areas)
    await silent(hide)
    made(await setAreaHidden(app, seedAuthority(tenantId), areaId, false))

    const table = await change((t) =>
      createTable(app, seedAuthority(tenantId), { areaId, name: null, number: '40' }, t),
    )
    expect(table.told).toEqual(tables)
    const tableId = made(table.answer).table.id
    const steps: ((t: ChangeTrace) => Promise<unknown>)[] = [
      (t) => setTableName(app, seedAuthority(tenantId), tableId, 'Corner', t),
      (t) => setTableNumber(app, seedAuthority(tenantId), tableId, '41', t),
      (t) => issueTableToken(app, seedAuthority(tenantId), tableId, publicKey, t),
      (t) => retireTableToken(app, seedAuthority(tenantId), tableId, t),
      (t) => issueAllTableTokens(app, seedAuthority(tenantId), venueId, publicKey, t),
      (t) => setTableHidden(app, seedAuthority(tenantId), tableId, true, undefined, t),
    ]
    for (const step of steps) expect((await change(step)).told).toEqual(tables)
    await silent((t) => setTableHidden(app, seedAuthority(tenantId), tableId, true, undefined, t))
    await silent((t) => issueAllTableTokens(app, seedAuthority(tenantId), venueId, publicKey, t))
    const { rows } = await owner.query<{ area_id: string }>(
      'select area_id from restro.tables where id = $1',
      [world.tables[0]],
    )
    const hall = rows[0]?.area_id as string
    expect(
      (
        await change((t) =>
          moveTable(
            app,
            seedAuthority(tenantId),
            { tableId, areaId: hall, after: null },
            undefined,
            t,
          ),
        )
      ).told,
    ).toEqual(tables)
    expect(
      (await change((t) => deleteTable(app, seedAuthority(tenantId), tableId, undefined, t))).told,
    ).toEqual(tables)
    expect(
      (await change((t) => deleteArea(app, seedAuthority(tenantId), areaId, undefined, t))).told,
    ).toEqual(areas)
  })

  it('records the venue’s settings, each under its own part, and only the part that changed', async () => {
    const { app, tenantId, venueId } = world
    const steps: [TracedChange['what'], (t: ChangeTrace) => Promise<unknown>][] = [
      [
        'features',
        (t) => setGuestFeatures(app, seedAuthority(tenantId), { venueId, features: null }, t),
      ],
      [
        'modules',
        (t) =>
          setOpenedModules(
            app,
            seedAuthority(tenantId),
            { venueId, opened: { song_requests: true } },
            t,
          ),
      ],
      [
        'modules',
        (t) =>
          setModules(
            app,
            seedAuthority(tenantId),
            { venueId, modules: { song_requests: true } },
            t,
          ),
      ],
      [
        'publish',
        (t) =>
          setVenuePublishRules(
            app,
            seedAuthority(tenantId),
            { venueId, rules: { after_sync: 'manual' } },
            t,
          ),
      ],
      [
        'sync',
        (t) =>
          setVenueSyncSettings(
            app,
            seedAuthority(tenantId),
            { venueId, sync: { mode: 'manual', incremental_minutes: 5, full_pull_time: '05:00' } },
            t,
          ),
      ],
    ]
    for (const [what, step] of steps) {
      expect((await change(step)).told).toEqual([{ venueId, what }])
      await silent(step)
    }
    expect(
      (
        await change((t) =>
          setVenueAutoPublishPaused(app, seedAuthority(tenantId), venueId, true, t),
        )
      ).told,
    ).toEqual([{ venueId, what: 'publish' }])
  })

  it('records the organisation and its systems with no venue: they are every venue’s', async () => {
    const { app, tenantId } = world
    const system = [{ venueId: null, what: 'system' }]
    const organization = [{ venueId: null, what: 'organization' }]
    expect(
      (await change((t) => setOrganizationSystems(app, seedAuthority(tenantId), ['sim'], t))).told,
    ).toEqual(system)
    const input = { kind: 'sim', host: `${testSlug('trace')}.example.test` } as const
    const added = await change((t) => createIntegration(app, seedAuthority(tenantId), input, t))
    expect(added.told).toEqual(system)
    await silent((t) => createIntegration(app, seedAuthority(tenantId), input, t))
    const { id } = added.answer
    expect(
      (await change((t) => updateIntegration(app, seedAuthority(tenantId), id, { name: 'Bar' }, t)))
        .told,
    ).toEqual(system)
    expect(
      (await change((t) => removeIntegration(app, seedAuthority(tenantId), id, t))).told,
    ).toEqual(system)

    expect(
      (await change((t) => renameTenant(app, seedAuthority(tenantId), 'New name', t))).told,
    ).toEqual(organization)
    const authority = seedAuthority(tenantId)
    const slug = testSlug('old')
    expect((await change((t) => recordOrganizationSlug(app, authority, slug, t))).told).toEqual(
      organization,
    )
  })

  it('records a venue made, renamed, taken offline, deleted and brought back', async () => {
    const { app, tenantId } = world
    const input = { name: 'Second', slug: testSlug('trace') }
    const added = await change((t) => provisionVenue(app, seedAuthority(tenantId), input, t))
    const venueId = added.answer.id
    const venue = [{ venueId, what: 'venue' }]
    expect(added.told).toEqual([{ venueId, what: 'venue_created' }])
    const checks = { openCardPayment: async () => null }
    const rename = (t: ChangeTrace) =>
      renameVenue(app, seedAuthority(tenantId), venueId, 'Renamed', t)
    expect((await change(rename)).told).toEqual(venue)
    await silent(rename)
    const slug = testSlug('trace')
    expect(
      (await change((t) => renameVenueSlug(app, seedAuthority(tenantId), venueId, slug, t))).told,
    ).toEqual(venue)
    const offline = (t: ChangeTrace) => unpublishVenue(app, seedAuthority(tenantId), venueId, t)
    expect((await change(offline)).told).toEqual(venue)
    await silent(offline)

    // An import is a change of the venue that gets the menu.
    const from = await createMenu(app, seedAuthority(tenantId), {
      venueId: world.venueId,
      name: 'Source',
    })
    const imported = await change((trace) =>
      importMenu(
        app,
        tenantId,
        {
          fromVenueId: world.venueId,
          fromMenuId: made(from).menu.id,
          toVenueId: venueId,
          actor: `operator:${teamId}`,
        },
        seedAuthority(tenantId, 'copy', { venueId: venueId, fromVenueId: world.venueId }),
        { trace },
      ),
    )
    expect(imported.told).toEqual([{ venueId, what: 'menus' }])

    const remove = (t: ChangeTrace) =>
      archiveVenue(app, seedAuthority(tenantId), venueId, checks, t)
    expect((await change(remove)).told).toEqual([{ venueId, what: 'venue_deleted' }])
    const restore = (t: ChangeTrace) => restoreVenue(app, seedAuthority(tenantId), venueId, t)
    expect((await change(restore)).told).toEqual([{ venueId, what: 'venue_restored' }])
    await silent(restore)
  })

  describe('the lines it writes', () => {
    const lines = async (jobId: string) =>
      (
        await owner.query(
          `select venue_id, kind, reason, retention, service_date::text as day, source, actor, via, details
             from restro.log_entries where job_id = $1 order by seq`,
          [jobId],
        )
      ).rows

    it('one in the venue’s Log: the part, the account, the service day and 18 months', async () => {
      const jobId = newId('jb')
      // 03:00 in Sofia is still the night before.
      const now = new Date('2026-12-05T01:00:00Z')
      const trace = restroTrace({ userId: teamId, sessionId: 'sess-team', jobId, now })
      made(
        await createArea(
          world.app,
          seedAuthority(world.tenantId),
          world.venueId,
          'By the team',
          trace,
        ),
      )
      expect(await lines(jobId)).toEqual([
        {
          venue_id: world.venueId,
          kind: 'restro.changed',
          reason: 'areas',
          retention: 'record',
          day: '2026-12-04',
          source: 'restro',
          actor: `operator:${teamId}`,
          via: null,
          details: {},
        },
      ])
    })

    it('one in every venue’s Log for a change of the organisation, but a deleted venue’s', async () => {
      const { app, tenantId } = world
      const checks = { openCardPayment: async () => null }
      const gone = await prepareVenue(app, tenantId, { name: 'Gone', slug: testSlug('trace') })
      await prepareDeletedVenue(app, tenantId, gone.id, checks)
      const jobId = newId('jb')
      await renameTenant(
        app,
        seedAuthority(tenantId),
        'Renamed',
        restroTrace({ userId: teamId, sessionId: 'sess-team', jobId }),
      )
      const { rows } = await owner.query<{ id: string }>(
        'select id from restro.venues where tenant_id = $1 and archived_at is null order by id collate "C"',
        [tenantId],
      )
      const written = await lines(jobId)
      expect(written.map((line) => line.venue_id).sort()).toEqual(rows.map((row) => row.id).sort())
      expect(written.length).toBeGreaterThan(1)
      for (const line of written) {
        expect(line).toMatchObject({ kind: 'restro.changed', reason: 'organization' })
      }
    })

    describe('for the team entering the organisation', () => {
      const enter = async (userId: string, sessionId = 'sess-team') => {
        const jobId = newId('jb')
        const { app, tenantId } = world
        return {
          entered: await recordTeamEntry(app, { tenantId, userId, sessionId, jobId }),
          jobId,
        }
      }
      const granted = async (revoked: boolean) => {
        const userId = await world.addUser('waiter')
        await owner.query(
          `insert into restro.operators (user_id, granted_by, revoked_at)
           values ($1, 'test', case when $2 then now() else null end)`,
          [userId, revoked],
        )
        return userId
      }

      it('one in every live venue’s Log', async () => {
        const userId = await granted(false)
        const { entered, jobId } = await enter(userId)
        expect(entered).toBe(true)
        const { rows } = await owner.query<{ id: string }>(
          'select id from restro.venues where tenant_id = $1 and archived_at is null',
          [world.tenantId],
        )
        const written = await lines(jobId)
        expect(written.map((line) => line.venue_id).sort()).toEqual(
          rows.map((row) => row.id).sort(),
        )
        expect(written.length).toBeGreaterThan(1)
        for (const line of written) {
          expect(line).toMatchObject({
            kind: 'restro.entered',
            reason: null,
            retention: 'record',
            actor: `operator:${userId}`,
            via: null,
          })
        }
      })

      it('none, and no entry, without a live grant or on a shared device', async () => {
        const nobody = await enter(await world.addUser('owner'))
        const revoked = await enter(await granted(true))
        const userId = await granted(false)
        await owner.query(
          `insert into restro.shared_devices
             (id, tenant_id, venue_id, name, session_id, source, actor, job_id)
           values ($1, $2, $3, 'Bar tablet', 'sess-entry-bar', 'restro', 'system', 'test-seed')`,
          [newId('dv'), world.tenantId, world.venueId],
        )
        const shared = await enter(userId, 'sess-entry-bar')
        for (const refused of [nobody, revoked, shared]) {
          expect(refused.entered).toBe(false)
          expect(await lines(refused.jobId)).toEqual([])
        }
      })
    })

    it('a venue made, deleted and brought back, in its own Log', async () => {
      const { app, tenantId } = world
      const checks = { openCardPayment: async () => null }
      const jobId = newId('jb')
      const trace = restroTrace({ userId: teamId, sessionId: 'sess-team', jobId })
      const input = { name: 'Off', slug: testSlug('trace') }
      const venue = await provisionVenue(app, seedAuthority(tenantId), input, trace)
      await archiveVenue(app, seedAuthority(tenantId), venue.id, checks, trace)
      await restoreVenue(app, seedAuthority(tenantId), venue.id, trace)
      const day = serviceDate(new Date(), venue.timezone, venue.serviceDayEndsAt)
      expect(await lines(jobId)).toMatchObject([
        {
          venue_id: venue.id,
          kind: 'restro.venue_created',
          reason: null,
          retention: 'record',
          day,
        },
        {
          venue_id: venue.id,
          kind: 'restro.venue_deleted',
          reason: null,
          retention: 'record',
          day,
        },
        {
          venue_id: venue.id,
          kind: 'restro.venue_restored',
          reason: null,
          retention: 'record',
          day,
        },
      ])
    })

    it('a new venue’s line is saved with the venue or not at all', async () => {
      const { app, tenantId } = world
      const jobId = newId('jb')
      const trace = restroTrace({ userId: teamId, sessionId: 'sess-team', jobId })
      const slug = testSlug('trace')
      let venueId = ''
      const made = provisionVenue(
        app,
        seedAuthority(tenantId),
        { name: 'Lost', slug },
        async (tx, one) => {
          await trace(tx, one)
          venueId = one.venueId ?? ''
          throw new Error('after the line was written')
        },
      )
      await expect(made).rejects.toThrow('after the line was written')
      expect(venueId).not.toBe('')
      expect(await lines(jobId)).toEqual([])
      const { rows } = await owner.query('select 1 from restro.venues where id = $1', [venueId])
      expect(rows).toEqual([])
    })
  })
})

describe('the team’s kinds in the Log', () => {
  it('are under Settings and staff', () => {
    expect([
      LOG_KIND_GROUP['restro.entered'],
      LOG_KIND_GROUP['restro.changed'],
      LOG_KIND_GROUP['restro.venue_created'],
      LOG_KIND_GROUP['restro.venue_deleted'],
      LOG_KIND_GROUP['restro.venue_restored'],
    ]).toEqual(['settings', 'settings', 'settings', 'settings', 'settings'])
  })

  it('have a word for every part a writer names', () => {
    expect(new Set(CHANGED_PARTS).size).toBe(10)
  })
})
