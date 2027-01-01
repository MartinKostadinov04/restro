// Rename, delete and restore a venue (CF-18, D76) against a real Postgres, as the restro_app role:
// what the server actions write, who may call them (owners delete and restore, owners and admins
// rename), every refusal, the jobs they queue, and that the reads of the admin leave a deleted
// venue out. The session and the job queue are the only fakes: they say which organisation and
// role is asking, and record the jobs that would be queued. The roles are real rows, because core
// reads them again (D212).

import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { JOB_NAMES, newId } from '@restro/core'
import {
  createIntegration,
  issueTableToken,
  listVenueTables,
  mapBarsyVenue,
  upsertBarsyVenues,
  upsertPlaces,
} from '@restro/core/apply'
import { prepareMenu, prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { seedAuthority, seedCan } from '@restro/core/seed-authority'

import type pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getPool } from './db'
import { hasDatabase, openOwnerPool, testSlug, useTestServerEnvironment } from './test-database'
import { addPeople, removePeople } from './tests/people'
import { getVenue, getVenueInAnyState, listArchivedVenues, listVenues } from './venues'
import {
  deleteVenueAction,
  renameVenueAction,
  renameVenueSlugAction,
  restoreVenueAction,
  unpublishVenueAction,
} from './venues-actions'

/** The worker's public seal key a new table code is sealed with (#70). */
const { publicKey } = generateKeyPairSync('x25519')

const asked = vi.hoisted(() => ({
  tenantId: '',
  role: 'owner',
  signedInAt: undefined as Date | undefined,
  people: new Map<string, string>() as ReadonlyMap<string, string>,
}))
const revalidated = vi.hoisted(() => [] as string[])
const queue = vi.hoisted(() => ({
  jobs: [] as { name: string; data: Record<string, unknown> }[],
  failing: false,
}))

vi.mock('@/server/session', () => ({
  requireTenant: async () => ({
    sessionId: 'session-personal',
    signedInAt: asked.signedInAt ?? new Date(),
    user: { id: asked.people.get(asked.role), name: 'Tester', email: 'tester@example.test' },
    organizations: [],
    organization: { id: asked.tenantId, name: 'CF-18 club', slug: 'cf18-club', role: asked.role },
  }),
}))
vi.mock('next/cache', () => ({ revalidatePath: (path: string) => revalidated.push(path) }))
vi.mock('./jobs', () => ({
  enqueueJob: async (name: string, data: Record<string, unknown>) => {
    if (queue.failing) throw new Error('the queue is down')
    queue.jobs.push({ name, data })
    return 'job-1'
  },
}))

describe.skipIf(!hasDatabase)('rename, delete and restore a venue (as the restro_app role)', () => {
  const tenant = newId('tn')
  const otherTenant = newId('tn')
  let owner: pg.Pool
  let integrationId: string
  let bid = 4000

  const rowOf = async (venueId: string) =>
    (
      await owner.query<{ name: string; archived_at: Date | null; updated_at: Date }>(
        'select name, archived_at, updated_at from restro.venues where id = $1',
        [venueId],
      )
    ).rows[0]
  const linkedBid = async (venueId: string) =>
    (
      await owner.query<{ bid: number }>(
        'select bid from restro.barsy_venues where venue_id = $1',
        [venueId],
      )
    ).rows[0]?.bid
  /** A venue of `tenantId` with its menu, made the way the app makes it. */
  const makeVenue = async (tenantId: string, name = 'Club Neon') => {
    const venue = await prepareVenue(getPool(), tenantId, { name, slug: testSlug('cf18') })
    const menu = await prepareMenu(getPool(), tenantId, venue.id)
    return { venue, menu }
  }
  /** A venue linked to a till venue with two tables that have codes. */
  async function tillVenueWithCodes() {
    const made = await makeVenue(tenant, 'Till Club')
    bid += 1
    await upsertBarsyVenues(getPool(), seedAuthority(tenant), integrationId, [
      { bid, name: `Till ${bid}` },
    ])
    expect(
      await mapBarsyVenue(getPool(), seedAuthority(tenant), integrationId, bid, made.venue.id),
    ).toMatchObject({ ok: true })
    await upsertPlaces(
      getPool(),
      seedAuthority(tenant),
      integrationId,
      bid,
      [
        { placeId: `t${bid}a`, placeNum: '1', salonName: 'Hall', isPublic: true },
        { placeId: `t${bid}b`, placeNum: '2', salonName: 'Hall', isPublic: true },
      ],
      { pagesOk: [true] },
    )
    const codes: string[] = []
    for (const table of await listVenueTables(
      getPool(),
      seedCan('tables.see', tenant, made.venue.id),
    )) {
      const issued = await issueTableToken(getPool(), seedAuthority(tenant), table.id, publicKey)
      if (!issued.ok) throw new Error(issued.reason)
      // A code's file is named after its hash, which is what a retired list carries (#70).
      codes.push(issued.table.codeHash ?? '')
    }
    return { ...made, bid, codes }
  }

  beforeAll(async () => {
    useTestServerEnvironment()
    owner = openOwnerPool()
    await prepareTenant(getPool(), { tenantId: tenant, name: 'CF-18 club' })
    asked.people = await addPeople(owner, tenant)
    await prepareTenant(getPool(), { tenantId: otherTenant, name: 'Another club' })
    integrationId = (
      await createIntegration(getPool(), seedAuthority(tenant), {
        kind: 'barsy',
        host: 'cf18-web.test',
      })
    ).id
    asked.tenantId = tenant
  })

  beforeEach(() => {
    asked.role = 'owner'
    asked.tenantId = tenant
    revalidated.length = 0
    queue.jobs.length = 0
    queue.failing = false
  })

  afterAll(async () => {
    if (owner) {
      await removePeople(owner, tenant)
      const tenants = [tenant, otherTenant]
      for (const table of [
        'places',
        'barsy_venues',
        'integrations',
        'menu_routes',
        'tables',
        'areas',
        'menus',
        'nodes',
        'venues',
      ]) {
        await owner.query(`delete from restro.${table} where tenant_id = any($1)`, [tenants])
      }
      await owner.query('delete from restro.tenants where id = any($1)', [tenants])
      await owner.end()
    }
    await getPool().end()
  })

  describe('renameVenueAction', () => {
    it('renames for an owner, trimmed, and revalidates the layout so the sidebar follows', async () => {
      const { venue } = await makeVenue(tenant, 'Old name')
      expect(await renameVenueAction({ venueId: venue.id, name: '  New name  ' })).toEqual({
        ok: true,
        name: 'New name',
        changed: true,
      })
      expect((await rowOf(venue.id))?.name).toBe('New name')
      expect(revalidated).toEqual(['/'])
      // Nothing is queued: the name reaches guests with the next publish.
      expect(queue.jobs).toEqual([])
    })

    it('lets an admin, and a person with several roles that include one, rename', async () => {
      const { venue } = await makeVenue(tenant)
      for (const [role, name] of [
        ['admin', 'By an admin'],
        ['member,owner', 'By a owner member'],
      ] as const) {
        asked.role = role
        expect(await renameVenueAction({ venueId: venue.id, name })).toMatchObject({ ok: true })
        expect((await rowOf(venue.id))?.name).toBe(name)
      }
    })

    it('says "unchanged" for the name it already has, and writes nothing', async () => {
      const { venue } = await makeVenue(tenant, 'Same')
      const before = await rowOf(venue.id)
      expect(await renameVenueAction({ venueId: venue.id, name: 'Same' })).toEqual({
        ok: true,
        name: 'Same',
        changed: false,
      })
      expect((await rowOf(venue.id))?.updated_at).toEqual(before?.updated_at)
    })

    it('refuses a plain member and writes nothing', async () => {
      const { venue } = await makeVenue(tenant, 'Members cannot')
      asked.role = 'member'
      expect(await renameVenueAction({ venueId: venue.id, name: 'Changed' })).toEqual({
        ok: false,
        error: 'not_allowed',
      })
      expect((await rowOf(venue.id))?.name).toBe('Members cannot')
      expect(revalidated).toEqual([])
    })

    it("refuses another organisation's venue as invalid, and a deleted one as deleted", async () => {
      const theirs = await makeVenue(otherTenant, 'Theirs')
      expect(await renameVenueAction({ venueId: theirs.venue.id, name: 'Mine now' })).toEqual({
        ok: false,
        error: 'invalid',
      })
      expect((await rowOf(theirs.venue.id))?.name).toBe('Theirs')

      const mine = await makeVenue(tenant, 'Soon gone')
      await owner.query('update restro.venues set archived_at = now() where id = $1', [
        mine.venue.id,
      ])
      expect(await renameVenueAction({ venueId: mine.venue.id, name: 'Too late' })).toEqual({
        ok: false,
        error: 'venue_archived',
      })
      expect((await rowOf(mine.venue.id))?.name).toBe('Soon gone')
    })

    it('refuses bad input as invalid and writes nothing', async () => {
      const { venue } = await makeVenue(tenant, 'Keeps its name')
      const bad: unknown[] = [
        { venueId: venue.id, name: '' },
        { venueId: venue.id, name: '    ' },
        { venueId: venue.id, name: 'x'.repeat(121) },
        { venueId: venue.id, name: 5 },
        { venueId: venue.id },
        { name: 'No venue' },
        { venueId: 'nd_0123456789ABCDEFGHIJKL', name: 'Fine' },
        { venueId: venue.id, name: 'Fine', slug: 'extra' },
        null,
        'name',
      ]
      for (const input of bad) {
        expect(await renameVenueAction(input), JSON.stringify(input)).toEqual({
          ok: false,
          error: 'invalid',
        })
      }
      expect((await rowOf(venue.id))?.name).toBe('Keeps its name')
      // 120 characters is fine.
      expect(await renameVenueAction({ venueId: venue.id, name: 'y'.repeat(120) })).toMatchObject({
        ok: true,
      })
    })
  })

  describe('renameVenueSlugAction on a deleted venue', () => {
    it('answers that the address could not be changed, not that it is unusable', async () => {
      const { venue } = await makeVenue(tenant, 'Gone address')
      await owner.query('update restro.venues set archived_at = now() where id = $1', [venue.id])
      expect(await renameVenueSlugAction({ venueId: venue.id, slug: 'new-address' })).toEqual({
        ok: false,
        error: 'failed',
      })
    })
  })

  describe('deleteVenueAction', () => {
    it('archives the venue for an owner who typed its name, releases the till, and queues the withdrawals', async () => {
      const { venue, menu, bid: till, codes } = await tillVenueWithCodes()
      const result = await deleteVenueAction({ venueId: venue.id, confirmName: 'Till Club' })
      expect(result).toEqual({ ok: true, filesQueued: true })

      expect((await rowOf(venue.id))?.archived_at).toBeInstanceOf(Date)
      expect(await linkedBid(venue.id)).toBeUndefined()
      // The till venue itself is still there, free for another venue.
      const free = await owner.query(
        'select bid from restro.barsy_venues where integration_id = $1 and bid = $2 and venue_id is null',
        [integrationId, till],
      )
      expect(free.rowCount).toBe(1)

      expect(queue.jobs).toEqual([
        {
          name: JOB_NAMES.publishFiles,
          data: { tenantId: tenant, menuId: menu.id, venueId: venue.id },
        },
        {
          name: JOB_NAMES.publishTableTokens,
          data: { tenantId: tenant, venueId: venue.id, retired: [...codes].sort() },
        },
        // The song queue file holds guests' names: it goes too (#1111).
        {
          name: JOB_NAMES.publishSongQueue,
          data: { tenantId: tenant, venueId: venue.id },
        },
      ])
      expect(revalidated).toEqual(['/'])
      // Not erased: the venue, its menu and the codes are still in the database.
      expect(
        (await owner.query('select id from restro.menus where venue_id = $1', [venue.id])).rowCount,
      ).toBe(1)
      const stored = await owner.query<{ qr_code_hash: string }>(
        'select qr_code_hash from restro.tables where venue_id = $1',
        [venue.id],
      )
      expect(stored.rows.map((row) => row.qr_code_hash).sort()).toEqual([...codes].sort())
    })

    it('trims what was typed, and queues one token job even for a venue without table codes', async () => {
      const { venue } = await makeVenue(tenant, 'Plain Club')
      expect(
        await deleteVenueAction({ venueId: venue.id, confirmName: '  Plain Club \n' }),
      ).toEqual({
        ok: true,
        filesQueued: true,
      })
      expect(queue.jobs.map((job) => job.name)).toEqual([
        JOB_NAMES.publishFiles,
        JOB_NAMES.publishTableTokens,
        JOB_NAMES.publishSongQueue,
      ])
      expect(queue.jobs[1]?.data.retired).toEqual([])
    })

    describe('while card money is open (#1290)', () => {
      const SEED = ['restro', 'system', 'test-seed']
      const NIGHT = '2030-01-05'

      /** A venue with a table named `table` (a number, or a name of its own), a booking and a song. */
      async function openVenue(name: string, table: { number?: string; name?: string } = {}) {
        const { venue } = await makeVenue(tenant, name)
        const area = newId('ar')
        const tableId = newId('tb')
        const sitting = newId('st')
        const booking = newId('rv')
        const price = newId('pl')
        const song = newId('sq')
        const at = [tenant, venue.id]
        await owner.query(
          "insert into restro.areas (id, tenant_id, venue_id, name, sort_key) values ($1, $2, $3, 'Hall', 'a0')",
          [area, ...at],
        )
        await owner.query(
          `insert into restro.tables (id, tenant_id, venue_id, area_id, number, name, sort_key)
           values ($1, $2, $3, $4, $5, $6, 'a0')`,
          [tableId, ...at, area, table.number ?? null, table.name ?? null],
        )
        await owner.query(
          `insert into restro.sittings
             (id, tenant_id, venue_id, table_id, service_date, opened_how, source, actor, job_id)
           values ($1, $2, $3, $4, $5, 'one', $6, $7, $8)`,
          [sitting, ...at, tableId, NIGHT, ...SEED],
        )
        await owner.query(
          `insert into restro.reservations
             (id, tenant_id, venue_id, service_date, starts_at, kind, status, party_size, party_label,
              source, actor, job_id)
           values ($1, $2, $3, $4, '2030-01-05T20:00:00Z', 'booking', 'requested', 4, 'Maria', $5, $6, $7)`,
          [booking, ...at, NIGHT, ...SEED],
        )
        await owner.query(
          `insert into restro.song_prices
             (id, tenant_id, venue_id, request_minor, greeting_minor, currency, source, actor, job_id)
           values ($1, $2, $3, 500, 300, 'EUR', $4, $5, $6)`,
          [price, ...at, ...SEED],
        )
        await owner.query(
          `insert into restro.song_requests
             (id, tenant_id, venue_id, service_date, kind, greeting_text, guest_session_hash, status,
              is_free, amount_minor, price_id, currency, supporters, asked_at, release_by, source,
              actor, job_id)
           values ($1, $2, $3, $4, 'greeting', 'Hello', $5, 'waiting', false, 300, $6, 'EUR', 1, now(),
                   now() + interval '1 hour', $7, $8, $9)`,
          [song, ...at, NIGHT, 'b'.repeat(64), price, ...SEED],
        )
        /** A payment as stored; one that has ended carries when, and a captured one its amount. */
        const pay = async (kind: 'on_bill' | 'prepayment' | 'song_request', state: string) => {
          const id = newId('py')
          const ended = ['captured', 'released', 'unconfirmed', 'outcome_unknown'].includes(state)
          const onTable = kind === 'on_bill'
          await owner.query(
            `insert into restro.payments
               (id, tenant_id, venue_id, service_date, kind, state, table_id, sitting_id,
                reservation_id, song_request_id, handle_hash, amount_minor, tip_minor, captured_minor,
                currency, provider_kind, settled_at, source, actor, job_id)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 3000, 0, $12, 'EUR', 'sim-pay', $13,
                     $14, $15, $16)`,
            [
              id,
              ...at,
              NIGHT,
              kind,
              state,
              onTable ? tableId : null,
              onTable ? sitting : null,
              kind === 'prepayment' ? booking : null,
              kind === 'song_request' ? song : null,
              randomUUID().replaceAll('-', '').repeat(2),
              state === 'captured' ? 3000 : null,
              ended ? new Date() : null,
              ...SEED,
            ],
          )
          return id
        }
        /** Restro's own refund of a dish on `paymentId`, on its way unless `ended` says otherwise. */
        const refund = async (paymentId: string, ended?: 'failed' | 'confirmed') =>
          owner.query(
            `insert into restro.payment_refunds
               (id, tenant_id, venue_id, payment_id, origin, line_position, amount_minor, service_date,
                failed_at, confirmed_at, provider_refund_ref, source, actor, job_id)
             values ($1, $2, $3, $4, 'line', 1, 500, $5, $6, $7, $8, $9, $10, $11)`,
            [
              newId('rf'),
              ...at,
              paymentId,
              NIGHT,
              ended === 'failed' ? new Date() : null,
              ended === 'confirmed' ? new Date() : null,
              ended === 'confirmed' ? `re_${randomUUID().replaceAll('-', '')}` : null,
              ...SEED,
            ],
          )
        const settle = (paymentId: string) =>
          owner.query(
            "update restro.payments set state = 'released', settled_at = now() where id = $1",
            [paymentId],
          )
        return { venueId: venue.id, name, pay, refund, settle }
      }
      type OpenVenue = Awaited<ReturnType<typeof openVenue>>
      const remove = (venue: OpenVenue) =>
        deleteVenueAction({ venueId: venue.venueId, confirmName: venue.name })
      const refusedFor = async (venue: OpenVenue, open: Record<string, unknown>) => {
        expect(await remove(venue)).toEqual({ ok: false, error: 'card_payment_open', open })
        expect((await rowOf(venue.venueId))?.archived_at).toBeNull()
        expect(queue.jobs).toEqual([])
      }

      afterAll(async () => {
        for (const table of [
          'payment_refunds',
          'payments',
          'song_requests',
          'song_prices',
          'reservations',
          'sittings',
        ]) {
          await owner.query(`delete from restro.${table} where tenant_id = $1`, [tenant])
        }
      })

      it('refuses for a payment held at a table, and names the table by its number or its name', async () => {
        const numbered = await openVenue('Held Table', { number: '7' })
        await numbered.pay('on_bill', 'held')
        await refusedFor(numbered, { what: 'table', label: '7', numbered: true, releasing: false })
        const named = await openVenue('Held Booth', { number: '8', name: 'Booth' })
        await named.pay('on_bill', 'checked')
        await refusedFor(named, {
          what: 'table',
          label: 'Booth',
          numbered: false,
          releasing: false,
        })
      })

      it('refuses for a song’s payment being let go', async () => {
        const venue = await openVenue('Song Club', { number: '1' })
        await venue.pay('song_request', 'cancelling')
        await refusedFor(venue, { what: 'song_request' })
      })

      it('refuses a venue whose booking still holds a prepayment, and deletes nothing (#582)', async () => {
        const venue = await openVenue('Holds Money', { number: '1' })
        await venue.pay('prepayment', 'held')
        await refusedFor(venue, { what: 'prepayment' })
      })

      it('refuses for a refund still to be sent or read back', async () => {
        const venue = await openVenue('Refunding', { number: '1' })
        await venue.refund(await venue.pay('on_bill', 'captured'))
        await refusedFor(venue, { what: 'refund' })
      })

      it('refuses for a payment not confirmed in time, whose card may still be charged', async () => {
        const venue = await openVenue('Unconfirmed', { number: '3' })
        await venue.pay('on_bill', 'unconfirmed')
        await refusedFor(venue, { what: 'table', label: '3', numbered: true, releasing: false })
      })

      it('names one open thing: the table first, then the booking, the song and the refund', async () => {
        const venue = await openVenue('All At Once', { number: '5' })
        await venue.refund(await venue.pay('on_bill', 'captured'))
        const song = await venue.pay('song_request', 'held')
        const booking = await venue.pay('prepayment', 'held')
        const table = await venue.pay('on_bill', 'held')
        await refusedFor(venue, { what: 'table', label: '5', numbered: true, releasing: false })
        await venue.settle(table)
        await refusedFor(venue, { what: 'prepayment' })
        await venue.settle(booking)
        await refusedFor(venue, { what: 'song_request' })
        await venue.settle(song)
        await refusedFor(venue, { what: 'refund' })
      })

      it('deletes a venue whose payments have all ended, one nobody knows the end of included', async () => {
        const venue = await openVenue('Settled Club', { number: '1' })
        await venue.pay('on_bill', 'outcome_unknown')
        await venue.pay('song_request', 'released')
        // A prepayment closed as unresolved is not waited for (D136).
        await venue.pay('prepayment', 'unconfirmed')
        const paid = await venue.pay('on_bill', 'captured')
        await venue.refund(paid, 'failed')
        await venue.refund(paid, 'confirmed')
        expect(await remove(venue)).toEqual({ ok: true, filesQueued: true })
        expect((await rowOf(venue.venueId))?.archived_at).not.toBeNull()
      })

      it('is not held up by another venue’s open payment', async () => {
        const other = await openVenue('Next Door', { number: '1' })
        await other.pay('on_bill', 'held')
        const venue = await openVenue('Quiet Club', { number: '1' })
        expect(await remove(venue)).toEqual({ ok: true, filesQueued: true })
      })
    })

    it('refuses a wrong name (also a different case or part of it), and deletes nothing', async () => {
      const { venue } = await makeVenue(tenant, 'Exact Name')
      for (const confirmName of [
        '',
        'exact name',
        'Exact',
        'Exact Name!',
        'Other',
        'Exact  Name',
      ]) {
        expect(
          await deleteVenueAction({ venueId: venue.id, confirmName }),
          JSON.stringify(confirmName),
        ).toEqual({ ok: false, error: 'name_mismatch' })
      }
      expect((await rowOf(venue.id))?.archived_at).toBeNull()
      expect(queue.jobs).toEqual([])
      expect(revalidated).toEqual([])
    })

    it('asks for the password again 15 minutes after it was typed (D122 §7): rename, delete and unpublish move nothing', async () => {
      const { venue } = await makeVenue(tenant, 'Stale sign-in')
      asked.signedInAt = new Date(Date.now() - 16 * 60_000)
      try {
        const again = { ok: false, error: 'sign_in_again' }
        expect(await renameVenueAction({ venueId: venue.id, name: 'Renamed' })).toEqual(again)
        expect(
          await deleteVenueAction({ venueId: venue.id, confirmName: 'Stale sign-in' }),
        ).toEqual(again)
        expect(await unpublishVenueAction({ venueId: venue.id })).toEqual(again)
      } finally {
        asked.signedInAt = undefined
      }
      const after = await rowOf(venue.id)
      expect(after?.name).toBe('Stale sign-in')
      expect(after?.archived_at).toBeNull()
      expect(queue.jobs).toEqual([])
      expect(revalidated).toEqual([])
    })

    it('refuses an admin and a member, and deletes nothing', async () => {
      const { venue } = await makeVenue(tenant, 'Owners only')
      for (const role of ['admin', 'member', 'member,admin']) {
        asked.role = role
        expect(
          await deleteVenueAction({ venueId: venue.id, confirmName: 'Owners only' }),
          role,
        ).toEqual({ ok: false, error: 'not_allowed' })
      }
      expect((await rowOf(venue.id))?.archived_at).toBeNull()
      expect(queue.jobs).toEqual([])
    })

    it('lets a person with several roles that include owner delete', async () => {
      const { venue } = await makeVenue(tenant, 'Several roles')
      asked.role = 'member,owner'
      expect(
        await deleteVenueAction({ venueId: venue.id, confirmName: 'Several roles' }),
      ).toMatchObject({ ok: true })
    })

    it("refuses another organisation's venue as invalid, and a deleted one as deleted", async () => {
      const theirs = await makeVenue(otherTenant, 'Not yours')
      expect(
        await deleteVenueAction({ venueId: theirs.venue.id, confirmName: 'Not yours' }),
      ).toEqual({ ok: false, error: 'invalid' })
      expect((await rowOf(theirs.venue.id))?.archived_at).toBeNull()

      const { venue } = await makeVenue(tenant, 'Twice')
      expect(await deleteVenueAction({ venueId: venue.id, confirmName: 'Twice' })).toMatchObject({
        ok: true,
      })
      queue.jobs.length = 0
      expect(await deleteVenueAction({ venueId: venue.id, confirmName: 'Twice' })).toEqual({
        ok: false,
        error: 'venue_archived',
      })
      expect(queue.jobs).toEqual([])
    })

    it('refuses bad input as invalid', async () => {
      const { venue } = await makeVenue(tenant, 'Bad input')
      const bad: unknown[] = [
        { venueId: venue.id },
        { confirmName: 'Bad input' },
        { venueId: venue.id, confirmName: 5 },
        { venueId: 'not-an-id', confirmName: 'Bad input' },
        { venueId: venue.id, confirmName: 'Bad input', force: true },
        null,
      ]
      for (const input of bad) {
        expect(await deleteVenueAction(input), JSON.stringify(input)).toEqual({
          ok: false,
          error: 'invalid',
        })
      }
      expect((await rowOf(venue.id))?.archived_at).toBeNull()
    })

    it('deletes the venue even when the queue is down, and says the files are late', async () => {
      const { venue } = await makeVenue(tenant, 'Queue down')
      queue.failing = true
      expect(await deleteVenueAction({ venueId: venue.id, confirmName: 'Queue down' })).toEqual({
        ok: true,
        filesQueued: false,
      })
      expect((await rowOf(venue.id))?.archived_at).toBeInstanceOf(Date)
    })

    it('splits the table codes into batches the job accepts', async () => {
      // 501 codes kept as before #70 (in plain beside the hash): each has two file names, its hash
      // and itself, so 1,002 names in three jobs. Made straight in the database.
      const { venue } = await makeVenue(tenant, 'Many tables')
      bid += 1
      await upsertBarsyVenues(getPool(), seedAuthority(tenant), integrationId, [
        { bid, name: `Many ${bid}` },
      ])
      await mapBarsyVenue(getPool(), seedAuthority(tenant), integrationId, bid, venue.id)
      const area = `ar_many${randomUUID().replaceAll('-', '').slice(0, 15)}`
      await owner.query(
        `insert into restro.areas (id, tenant_id, venue_id, name, sort_key)
         values ($1, $2, $3, 'Hall', 'a0')`,
        [area, tenant, venue.id],
      )
      await owner.query(
        `insert into restro.tables
           (id, tenant_id, venue_id, area_id, number, sort_key, qr_token, qr_code_hash)
         select 'tb_many' || lpad(n::text, 15, '0'), $1, $2, $3, n::text, 'a' || lpad(n::text, 3, '0'),
                code, encode(sha256(convert_to(code, 'UTF8')), 'hex')
         from generate_series(1, 501) as n, lateral (select $4 || lpad(n::text, 8, '0') as code) c`,
        [tenant, venue.id, area, randomUUID().replaceAll('-', '').slice(0, 14)],
      )
      expect(
        await deleteVenueAction({ venueId: venue.id, confirmName: 'Many tables' }),
      ).toMatchObject({ ok: true, filesQueued: true })
      const tokenJobs = queue.jobs.filter((job) => job.name === JOB_NAMES.publishTableTokens)
      expect(tokenJobs.map((job) => (job.data.retired as string[]).length)).toEqual([500, 500, 2])
    })
  })

  describe('restoreVenueAction', () => {
    it('restores a deleted venue for an owner, with its till linked again, and queues nothing', async () => {
      const { venue, bid: till, codes } = await tillVenueWithCodes()
      await deleteVenueAction({ venueId: venue.id, confirmName: 'Till Club' })
      queue.jobs.length = 0
      revalidated.length = 0

      expect(await restoreVenueAction({ venueId: venue.id })).toEqual({
        ok: true,
        name: 'Till Club',
        relinked: true,
      })
      expect((await rowOf(venue.id))?.archived_at).toBeNull()
      // Linked again (adjustments V1), with the same table codes; the publish brings the files
      // back (D86), so no job is queued here.
      expect(await linkedBid(venue.id)).toBe(till)
      expect(
        (await listVenueTables(getPool(), seedCan('tables.see', tenant, venue.id)))
          .map((table) => table.codeHash)
          .sort(),
      ).toEqual([...codes].sort())
      expect(queue.jobs).toEqual([])
      expect(revalidated).toEqual(['/'])
      expect((await getVenue(tenant, venue.id))?.name).toBe('Till Club')
    })

    it('refuses the restore, naming the venue, when another one serves its till venue now', async () => {
      const { venue, bid: till } = await tillVenueWithCodes()
      await deleteVenueAction({ venueId: venue.id, confirmName: 'Till Club' })
      const holder = await makeVenue(tenant, 'Holder Club')
      expect(
        await mapBarsyVenue(getPool(), seedAuthority(tenant), integrationId, till, holder.venue.id),
      ).toMatchObject({ ok: true })
      queue.jobs.length = 0

      expect(await restoreVenueAction({ venueId: venue.id })).toEqual({
        ok: false,
        error: 'till_taken',
        holder: 'Holder Club',
      })
      expect((await rowOf(venue.id))?.archived_at).toBeInstanceOf(Date)
      expect(await linkedBid(holder.venue.id)).toBe(till)
      expect(queue.jobs).toEqual([])
    })

    it('refuses an admin and a member, and restores nothing', async () => {
      const { venue } = await makeVenue(tenant, 'Stays deleted')
      await deleteVenueAction({ venueId: venue.id, confirmName: 'Stays deleted' })
      for (const role of ['admin', 'member']) {
        asked.role = role
        expect(await restoreVenueAction({ venueId: venue.id }), role).toEqual({
          ok: false,
          error: 'not_allowed',
        })
      }
      expect((await rowOf(venue.id))?.archived_at).toBeInstanceOf(Date)
    })

    it('answers ok for a venue that is live already, and refuses what is not the organisation’s', async () => {
      const { venue } = await makeVenue(tenant, 'Live already')
      expect(await restoreVenueAction({ venueId: venue.id })).toMatchObject({ ok: true })
      const theirs = await makeVenue(otherTenant, 'Theirs')
      await owner.query('update restro.venues set archived_at = now() where id = $1', [
        theirs.venue.id,
      ])
      expect(await restoreVenueAction({ venueId: theirs.venue.id })).toEqual({
        ok: false,
        error: 'invalid',
      })
      expect((await rowOf(theirs.venue.id))?.archived_at).toBeInstanceOf(Date)
      expect(await restoreVenueAction({ venueId: 'nope' })).toEqual({ ok: false, error: 'invalid' })
    })

    it('restores a venue without a till even when the queue is down (it needs no job)', async () => {
      const { venue } = await makeVenue(tenant, 'Restore late')
      await deleteVenueAction({ venueId: venue.id, confirmName: 'Restore late' })
      queue.failing = true
      expect(await restoreVenueAction({ venueId: venue.id })).toEqual({
        ok: true,
        name: 'Restore late',
        relinked: false,
      })
      expect((await rowOf(venue.id))?.archived_at).toBeNull()
    })
  })

  describe('unpublishVenueAction', () => {
    it('takes a live venue off the phones and hands its table codes to the files job (D86)', async () => {
      const { venue, codes } = await tillVenueWithCodes()
      queue.jobs.length = 0
      expect(await unpublishVenueAction({ venueId: venue.id })).toMatchObject({
        ok: true,
        name: 'Till Club',
        filesQueued: true,
      })
      const tokensJob = queue.jobs.find((job) => job.name === JOB_NAMES.publishTableTokens)
      expect([...((tokensJob?.data.retired as string[] | undefined) ?? [])].sort()).toEqual(
        [...codes].sort(),
      )
      expect((await getVenue(tenant, venue.id))?.unpublishedAt).toBeInstanceOf(Date)
    })
  })

  describe('the reads of the admin', () => {
    it('leave a deleted venue out of the list, the single read and the restore list moves it', async () => {
      const kept = await makeVenue(tenant, 'Kept')
      const gone = await makeVenue(tenant, 'Gone')
      expect((await listVenues(tenant)).map((venue) => venue.id)).toEqual(
        expect.arrayContaining([kept.venue.id, gone.venue.id]),
      )
      await deleteVenueAction({ venueId: gone.venue.id, confirmName: 'Gone' })

      const live = (await listVenues(tenant)).map((venue) => venue.id)
      expect(live).toContain(kept.venue.id)
      expect(live).not.toContain(gone.venue.id)
      expect(await getVenue(tenant, gone.venue.id)).toBeNull()
      expect((await getVenue(tenant, kept.venue.id))?.name).toBe('Kept')
      // In any state it is still found (the delete action tells "deleted" from "not yours").
      expect((await getVenueInAnyState(tenant, gone.venue.id))?.archivedAt).toBeInstanceOf(Date)
      expect(await getVenueInAnyState(otherTenant, gone.venue.id)).toBeNull()

      const archived = await listArchivedVenues(tenant)
      expect(archived.map((venue) => venue.id)).toContain(gone.venue.id)
      expect(archived.map((venue) => venue.id)).not.toContain(kept.venue.id)
      // Another organisation's deleted venues are not in it.
      expect((await listArchivedVenues(otherTenant)).map((venue) => venue.id)).not.toContain(
        gone.venue.id,
      )

      await restoreVenueAction({ venueId: gone.venue.id })
      expect((await listVenues(tenant)).map((venue) => venue.id)).toContain(gone.venue.id)
      expect((await listArchivedVenues(tenant)).map((venue) => venue.id)).not.toContain(
        gone.venue.id,
      )
    })

    it('list the most recently deleted venue first', async () => {
      const first = await makeVenue(tenant, 'Deleted first')
      const second = await makeVenue(tenant, 'Deleted second')
      await deleteVenueAction({ venueId: first.venue.id, confirmName: 'Deleted first' })
      await deleteVenueAction({ venueId: second.venue.id, confirmName: 'Deleted second' })
      const ids = (await listArchivedVenues(tenant)).map((venue) => venue.id)
      expect(ids.indexOf(second.venue.id)).toBeLessThan(ids.indexOf(first.venue.id))
    })
  })
})
