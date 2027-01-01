// The Table manager's tag, link and Remove now against a real Postgres, as the restro_app role
// (#961; D194, D195): tagging Guest issues a code and shows a hidden table in one step, leaving
// Guest retires the code and queues its file's removal, Remove now archives exactly the gone
// tables it is sent, a gone table is in no row of the view, and the link keeps the code. The queue
// is a fake. Skipped without a database.
import { generateKeyPairSync } from 'node:crypto'
import { JOB_NAMES, newId } from '@restro/core'
import {
  createIntegration,
  mapBarsyVenue,
  upsertBarsyVenues,
  upsertPlaces,
} from '@restro/core/apply'
import { prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { roleRows } from '@restro/core/role-rows-testing'
import { seedAuthority, seedCan } from '@restro/core/seed-authority'
import { createPool, type DbPool, type Venue } from '@restro/db'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { SettingsScope } from '../settings/command'
import { appDatabaseUrl, hasDatabase, openOwnerPool, testSlug } from '../test-database'
import type { TablesReadScope, TablesServices } from './service'
import { loadTablesView } from './service'
import { linkTable, removeGone, type TagContext, tagTable } from './tagging'

const SEAL_PUBLIC_KEY = generateKeyPairSync('x25519')
  .publicKey.export({ type: 'spki', format: 'der' })
  .toString('base64url')

describe.skipIf(!hasDatabase)(
  'the Table manager’s tag, link and Remove now (as the restro_app role)',
  () => {
    const tenant = newId('tn')
    const userId = `us-tagging-${newId('jb').slice(3)}`
    let app: DbPool
    let owner: pg.Pool
    let venue: Venue
    let spy: { mockRestore: () => void }
    const sent: { name: string; data: Record<string, unknown> }[] = []
    /** The jobs queued inside a change's own transaction (`enqueueIn`). */
    const inTx: { name: string; data: Record<string, unknown> }[] = []
    let integrationId = ''
    const services: TablesServices = {
      enqueue: async (name, data) => {
        sent.push({ name, data: data as Record<string, unknown> })
        return 'job-1'
      },
      enqueueIn: async (queue, name, data) => {
        // A real queue executor of the change's transaction: the job rides in it.
        expect(typeof queue.executeSql).toBe('function')
        inTx.push({ name, data: data as Record<string, unknown> })
        return 'job-in-tx'
      },
      sealPublicKey: SEAL_PUBLIC_KEY,
    }
    /** table number → id */
    const ids = new Map<string, string>()

    /** The proofs of a person who may do everything here. */
    const proofs = () => ({
      see: seedCan('tables.see', tenant, venue.id),
      authority: seedAuthority(tenant),
    })
    const context = (): TagContext => {
      const scope: SettingsScope = {
        pool: app,
        tenantId: tenant,
        venueId: venue.id,
        userId,
        sessionId: 'session-tagging-test',
        signedInAt: new Date(),
        operator: false,
      }
      return { scope, ...proofs(), mayShow: true, trace: undefined }
    }
    const id = (number: string) => {
      const found = ids.get(number)
      if (found === undefined) throw new Error(`no table ${number}`)
      return found
    }
    const row = async (number: string) =>
      (
        await owner.query<{
          tag: string
          hidden: boolean
          is_new: boolean
          code: string | null
          archived: boolean
        }>(
          `select tag, hidden, is_new, qr_code_hash as code, archived_at is not null as archived
           from restro.tables where id = $1`,
          [id(number)],
        )
      ).rows[0]
    const gone = (...numbers: string[]) =>
      owner.query(`update restro.places set state = 'missing' where table_id = any($1)`, [
        numbers.map(id),
      ])
    const scope = (): TablesReadScope => ({
      pool: app,
      tenantId: tenant,
      see: proofs().see,
      venue: { id: venue.id, name: venue.name },
      held: ['tables.table_edit'],
    })

    beforeAll(async () => {
      spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      owner = openOwnerPool()
      app = createPool(appDatabaseUrl(), { applicationName: 'restro-web-tagging-tests' })
      await prepareTenant(app, { tenantId: tenant, name: 'Tagging club' })
      await owner.query(
        'insert into restro.auth_organization (id, name, slug) values ($1, $2, $3)',
        [tenant, 'Tagging club', testSlug('tagging-org')],
      )
      await owner.query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
        userId,
        'Tagging owner',
        `${userId}@example.test`,
      ])
      await owner.query(
        `insert into restro.auth_member (id, organization_id, user_id, role)
       values ($1, $2, $3, 'member')`,
        [`mb-${userId}`, tenant, userId],
      )
      await roleRows(owner, tenant).holdEverywhere(userId, 'owner')
      venue = await prepareVenue(app, tenant, {
        name: 'Tagging venue',
        slug: testSlug('tagging'),
      })
      integrationId = (
        await createIntegration(app, seedAuthority(tenant), { kind: 'barsy', host: 'tg.test' })
      ).id
      await upsertBarsyVenues(app, seedAuthority(tenant), integrationId, [
        { bid: 7, name: 'Barsy seven' },
      ])
      await mapBarsyVenue(app, seedAuthority(tenant), integrationId, 7, venue.id)
      await upsertPlaces(
        app,
        seedAuthority(tenant),
        integrationId,
        7,
        ['1', '2', '3', '4', '5', '6'].map((place) => ({
          placeId: place,
          placeNum: place,
          salonName: 'Main hall',
          // Table 4 is hidden by the POS (D95).
          isPublic: place !== '4',
        })),
        { pagesOk: [true] },
      )
      const { rows } = await owner.query<{ id: string; number: string }>(
        'select id, number from restro.tables where venue_id = $1',
        [venue.id],
      )
      for (const table of rows) ids.set(table.number, table.id)
    })

    afterAll(async () => {
      spy?.mockRestore()
      await app?.end()
      if (owner) {
        for (const table of [
          'log_entries',
          'role_assignments',
          'staff_members',
          'roles',
          'job_runs',
          'places',
          'tables',
          'areas',
          'venue_slug_history',
          'barsy_venues',
          'integrations',
          'venues',
        ]) {
          await owner.query(`delete from restro.${table} where tenant_id = $1`, [tenant])
        }
        await owner.query('delete from restro.tenants where id = $1', [tenant])
        await owner.query('delete from restro.auth_user where id = $1', [userId])
        await owner.query('delete from restro.auth_organization where id = $1', [tenant])
        await owner.end()
      }
    })

    it('starts every table Not assigned, with New, and a hidden POS table hidden', async () => {
      expect(await row('1')).toMatchObject({ tag: 'not_assigned', is_new: true, code: null })
      expect(await row('4')).toMatchObject({ tag: 'not_assigned', hidden: true })
    })

    it('tagging Guest gives the table its code, clears New and queues the files', async () => {
      sent.length = 0
      const result = await tagTable(context(), services, { tableId: id('1'), tag: 'guest' })
      expect(result).toEqual({ ok: true, queued: true })
      const after = await row('1')
      expect(after).toMatchObject({ tag: 'guest', is_new: false })
      expect(after?.code).toMatch(/^[0-9a-f]{64}$/)
      expect(sent.map((job) => job.name)).toEqual([JOB_NAMES.publishTableTokens])
    })

    it('tagging Guest shows a hidden table in the same step, and the code leads somewhere', async () => {
      expect((await row('4'))?.hidden).toBe(true)
      const result = await tagTable(context(), services, { tableId: id('4'), tag: 'guest' })
      expect(result.ok).toBe(true)
      expect(await row('4')).toMatchObject({ tag: 'guest', hidden: false })
    })

    it('leaves a hidden table hidden for somebody who may tag but not show it', async () => {
      await tagTable(context(), services, { tableId: id('4'), tag: 'not_assigned' })
      await owner.query('update restro.tables set hidden = true where id = $1', [id('4')])
      const tagger = { ...context(), mayShow: false }
      expect((await tagTable(tagger, services, { tableId: id('4'), tag: 'guest' })).ok).toBe(true)
      expect(await row('4')).toMatchObject({ tag: 'guest', hidden: true })
      await owner.query('update restro.tables set hidden = false where id = $1', [id('4')])
    })

    it('tagging a table Payment leaves its hidden flag alone and never gives it a code', async () => {
      await tagTable(context(), services, { tableId: id('5'), tag: 'payment' })
      expect(await row('5')).toMatchObject({ tag: 'payment', hidden: true, code: null })
    })

    it('the same tag again only clears New, and queues nothing', async () => {
      sent.length = 0
      expect((await row('2'))?.is_new).toBe(true)
      const result = await tagTable(context(), services, { tableId: id('2'), tag: 'not_assigned' })
      expect(result).toEqual({ ok: true, queued: true })
      expect(await row('2')).toMatchObject({ tag: 'not_assigned', is_new: false })
      expect(sent).toEqual([])
    })

    it('leaving Guest retires the code and queues its file’s removal', async () => {
      sent.length = 0
      const result = await tagTable(context(), services, { tableId: id('4'), tag: 'not_assigned' })
      expect(result.ok).toBe(true)
      expect((await row('4'))?.code).toBeNull()
      expect(sent).toHaveLength(1)
      expect(sent[0]?.data.retired).toHaveLength(1)
    })

    it('refuses a person who does not hold the right, and a stale sign-in', async () => {
      const stranger = { ...context(), scope: { ...context().scope, userId: 'us-nobody' } }
      const refused = await tagTable(stranger, services, { tableId: id('3'), tag: 'guest' })
      expect(refused.ok).toBe(false)
      const old = {
        ...context(),
        scope: { ...context().scope, signedInAt: new Date(Date.now() - 60 * 60_000) },
      }
      expect(await tagTable(old, services, { tableId: id('3'), tag: 'guest' })).toEqual({
        ok: false,
        error: 'sign_in_again',
      })
      expect((await row('3'))?.tag).toBe('not_assigned')
    })

    it('links a Guest table to a Not assigned table: the code stays, the other table goes', async () => {
      const before = await row('1')
      const result = await linkTable(context(), { tableId: id('1'), toTableId: id('3') })
      expect(result.ok).toBe(true)
      expect((await row('1'))?.code).toBe(before?.code)
      expect((await row('3'))?.archived).toBe(true)
    })

    it('refuses the link to a Guest table in words the screen knows', async () => {
      await tagTable(context(), services, { tableId: id('2'), tag: 'guest' })
      await tagTable(context(), services, { tableId: id('6'), tag: 'guest' })
      expect(await linkTable(context(), { tableId: id('2'), toTableId: id('6') })).toEqual({
        ok: false,
        error: 'table_tagged',
      })
    })

    it('never lists a gone table, counts it in the line, and counts only Guest tables', async () => {
      await gone('6')
      const read = await loadTablesView(scope(), 'http://localhost:3000')
      const listed = read.halls.flatMap((hall) => hall.tables).map((table) => table.id)
      expect(listed).not.toContain(id('6'))
      expect(read.tags?.goneIds).toEqual([id('6')])
      expect(read.guestTotal).toBe(
        read.halls.flatMap((hall) => hall.tables).filter((table) => table.tag === 'guest').length,
      )
      expect(read.held).toEqual(['tables.table_edit'])
    })

    it('Remove now archives the gone tables it is sent, and no other', async () => {
      sent.length = 0
      // Table 5 is Payment and listed, table 6 is Guest and gone, table 2 is Guest and listed.
      const result = await removeGone(context(), services, [id('6')])
      expect(result).toEqual({ ok: true, queued: true, archived: 1, left: 0 })
      expect((await row('6'))?.archived).toBe(true)
      expect((await row('2'))?.archived).toBe(false)
      expect((await row('5'))?.archived).toBe(false)
      // The archived table's code file is queued for removal.
      expect(sent.map((job) => job.name)).toEqual([JOB_NAMES.publishTableTokens])
      expect(sent[0]?.data.retired).toHaveLength(1)
    })

    it('does not reach a table that is listed, even if its id is sent', async () => {
      const result = await removeGone(context(), services, [id('2'), id('5')])
      expect(result).toEqual({ ok: true, queued: true, archived: 0, left: 0 })
      expect((await row('2'))?.archived).toBe(false)
    })

    it('queues the booking file in the same transaction when Remove now takes a zone’s last table, and not otherwise (D198)', async () => {
      // A second hall with one table; table 6 stays gone (not listed).
      const listed = ['1', '2', '3', '4', '5'].map((place) => ({
        placeId: place,
        placeNum: place,
        salonName: 'Main hall',
        isPublic: place !== '4',
      }))
      await upsertPlaces(
        app,
        seedAuthority(tenant),
        integrationId,
        7,
        [...listed, { placeId: '7', placeNum: '7', salonName: 'Garden', isPublic: true }],
        { pagesOk: [true] },
      )
      const { rows } = await owner.query<{ id: string }>(
        `select id from restro.tables where venue_id = $1 and number = '7'`,
        [venue.id],
      )
      ids.set('7', rows[0]?.id as string)

      // Main hall keeps live tables: its zone stays, and nothing is queued for the booking file.
      await gone('4')
      inTx.length = 0
      expect(await removeGone(context(), services, [id('4')])).toMatchObject({ archived: 1 })
      expect(inTx).toEqual([])

      // The Garden's only table goes: the zone goes with it, and the booking file follows.
      await gone('7')
      expect(await removeGone(context(), services, [id('7')])).toMatchObject({ archived: 1 })
      expect(inTx).toEqual([
        { name: JOB_NAMES.publishBooking, data: { tenantId: tenant, venueId: venue.id } },
      ])
      const { rows: garden } = await owner.query<{ archived: boolean }>(
        `select archived_at is not null as archived from restro.areas
          where venue_id = $1 and name = 'Garden'`,
        [venue.id],
      )
      expect(garden).toEqual([{ archived: true }])
    })
  },
)
