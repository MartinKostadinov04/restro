// What one unchanged poll of Tonight costs the database (#1203): the mark's few small statements,
// against the page's read, on a real Postgres as restro_app. The poll must never come to read the
// screen's rows: its statements and the rows they hand back stay a fixed few however much the
// night holds.
import { DEFAULT_ORDERING_SETTINGS } from '@restro/core'
import { seedCan } from '@restro/core/seed-authority'
import { loadFacts, SCREEN_MARK_SLOW_TABLES, SCREEN_MARK_TABLES } from '@restro/core/service'
import type { DbPool } from '@restro/db'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { GET as screenChanges } from '../../app/api/venues/[venueId]/changes/route'
import { getPool } from './db'
import { loadFloorPlan, loadReservationNight } from './reservations/load'
import { asked, refusingFetch } from './security/attack-session'
import { removeOrgs, type SeededOrg, seedOrg } from './security/tests/attack-world'
import { loadAlertsView } from './settings/alerts-view'
import { signedInActor } from './staff/acting'
import { hasDatabase, openOwnerPool, useTestServerEnvironment } from './test-database'
import { loadTonightView } from './tonight/load'
import { getVenue } from './venues'

vi.mock('@/server/session', async () => (await import('./security/attack-session')).sessionModule)
vi.mock('next/cache', async () => (await import('./security/attack-session')).cacheModule)
vi.mock('next/headers', async () => (await import('./security/attack-session')).headersModule)
vi.mock('next-intl/server', async () => (await import('./security/attack-session')).intlModule)
vi.mock('@/server/jobs', async () => (await import('./security/attack-session')).jobsModule)
vi.mock('@/server/log', async () => (await import('./security/attack-session')).logModule)

describe.skipIf(!hasDatabase)('a Tonight poll when nothing changed (as restro_app)', () => {
  let owner: pg.Pool
  let app: DbPool
  let org: SeededOrg

  beforeAll(async () => {
    useTestServerEnvironment()
    vi.stubGlobal('fetch', refusingFetch)
    owner = openOwnerPool()
    app = getPool()
    org = await seedOrg(app, owner, 'MARKCOST')
    await owner.query(
      `update restro.venues
          set settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{modules}', $2::jsonb)
        where id = $1`,
      [org.venues[0].id, JSON.stringify({ ordering: true, reservations: true })],
    )
    // `getAccess` reads who is asking and hands it on; the route adds no reading of its own.
    const signIn = { userId: org.ownerId, sessionId: `s-${org.ownerId}` }
    const facts = await loadFacts(app, org.tenantId, signIn)
    asked.person = { ...signIn, tenantId: org.tenantId, role: 'owner', facts }
  }, 120_000)

  afterAll(async () => {
    vi.unstubAllGlobals()
    await removeOrgs(owner, [org])
    await owner?.end()
  }, 120_000)

  /** Every statement the pool runs while `run` does, and the rows they hand back to the app. */
  async function costOf<T>(run: () => Promise<T>) {
    const texts: string[] = []
    let rows = 0
    const original = pg.Client.prototype.query
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
      this: pg.Client,
      ...args: unknown[]
    ) {
      const first = args[0]
      texts.push(typeof first === 'string' ? first : ((first as { text?: string })?.text ?? ''))
      const answer = (original as (...rest: unknown[]) => unknown).apply(this, args)
      if (!(answer instanceof Promise)) return answer
      return answer.then((result: { rows?: unknown[] }) => {
        rows += result.rows?.length ?? 0
        return result
      })
    } as never)
    try {
      return { result: await run(), texts, rows }
    } finally {
      spy.mockRestore()
    }
  }

  it('reads the mark alone: one statement over the screen, a fixed few rows', async () => {
    const venueId = org.venues[0].id
    const poll = () =>
      screenChanges(new Request(`http://localhost/api/venues/${venueId}/changes?of=tonight`), {
        params: Promise.resolve({ venueId }),
      })
    await poll()
    const polled = await costOf(poll)
    expect(polled.result.status).toBe(200)

    const venue = await getVenue(org.tenantId, venueId)
    if (venue === null) throw new Error('no venue')
    const page = await costOf(() =>
      loadTonightView({
        tenantId: org.tenantId,
        venue,
        userId: org.ownerId,
        sessionId: `s-${org.ownerId}`,
        remembered: false,
      }),
    )
    expect(page.result.ok).toBe(true)

    // The one statement that touches the night's rows hands back one hash, not the rows.
    const overTheNight = polled.texts.filter((text) =>
      /restro\.sent_orders\b|"sent_orders"/.test(text),
    )
    expect(overTheNight).toHaveLength(1)
    expect(overTheNight[0]).toContain('md5(')
    // Who is asking, the venue and the hash: a handful of rows whatever the night holds.
    expect(polled.rows).toBeLessThanOrEqual(5)
    expect(polled.texts.length).toBeLessThanOrEqual(20)
    expect(polled.rows).toBeLessThan(page.rows)
    expect(polled.texts.length).toBeLessThan(page.texts.length)
    console.info(
      `poll: ${polled.texts.length} statements, ${polled.rows} rows; page read: ${page.texts.length} statements, ${page.rows} rows`,
    )
  }, 60_000)

  // Core's guard covers Tonight's and Reservations' reads; the alerts section's read lives here.
  it('the alerts mark names every table the alerts section reads', async () => {
    const venue = await getVenue(org.tenantId, org.venues[0].id)
    if (venue === null) throw new Error('no venue')
    const { texts } = await costOf(() =>
      loadAlertsView({
        tenantId: org.tenantId,
        can: seedCan('venue.see', org.tenantId, venue.id),
        venue,
        email: 'owner@example.test',
        canUnlinkPerson: true,
        canRecipients: true,
        canTelegram: true,
      }),
    )
    const read = new Set(
      texts.flatMap((text) =>
        [...text.matchAll(/(?:"restro"\."|\brestro\.)([a-z_]+)/g)].map((found) => found[1] ?? ''),
      ),
    )
    expect(read.size).toBeGreaterThan(2)
    const named = [...SCREEN_MARK_TABLES.alerts, ...Object.keys(SCREEN_MARK_SLOW_TABLES)]
    expect([...read].filter((table) => !named.includes(table))).toEqual([])
  }, 60_000)

  // The page loads the venue first and makes the mark after it: what changed in between has to be
  // in the read, or the mark already holds it and no later question brings it to the screen.
  it('the alerts section reads who is told and the group after the venue was loaded', async () => {
    const venue = await getVenue(org.tenantId, org.venues[0].id)
    if (venue === null) throw new Error('no venue')
    const load = () =>
      loadAlertsView({
        tenantId: org.tenantId,
        can: seedCan('venue.see', org.tenantId, venue.id),
        venue,
        email: 'owner@example.test',
        canUnlinkPerson: true,
        canRecipients: true,
        canTelegram: true,
      })
    expect(await load()).toMatchObject({ recipientIds: [], telegram: { state: 'none' } })
    await owner.query(
      `update restro.venues set settings = jsonb_set(settings, '{ordering}', $2::jsonb)
        where id = $1`,
      [
        venue.id,
        JSON.stringify({
          ...DEFAULT_ORDERING_SETTINGS,
          alertRecipientUserIds: [org.ownerId],
          telegramChatId: '-1001234567890',
        }),
      ],
    )
    expect(await load()).toMatchObject({
      recipientIds: [org.ownerId],
      telegram: { state: 'linked' },
    })
  }, 60_000)

  // The page loads the venue first and makes the mark after it: what changed in between has to be
  // in the read, or the mark already holds it and no later question brings it to the screen (#1301).
  describe('a venue setting saved after the page loaded the venue', () => {
    // Friday 15 January, 12:00 UTC: 14:00 in Sofia, 07:00 in New York.
    const now = new Date('2027-01-15T12:00:00Z')
    const hours = { opens: '10:00', lastOrders: '13:00', closes: '14:00' }
    const everyDayAt = (of: typeof hours) =>
      Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((day) => [day, of]))
    const everyDay = everyDayAt(hours)

    // The venue starts out open at `now`, so each save below changes what is drawn.
    const openNow = { opens: '10:00', lastOrders: '22:00', closes: '23:00' }

    /** The venue as the page holds it, stored with known values first. */
    async function loadedVenue() {
      const { id } = org.venues[0]
      await owner.query(
        `update restro.venues
            set timezone = 'Europe/Sofia', service_day_ends_at = '07:00', currency = 'EUR',
                settings = jsonb_set(settings, '{ordering}', $2::jsonb)
          where id = $1`,
        [id, JSON.stringify({ ...DEFAULT_ORDERING_SETTINGS, serviceHours: everyDayAt(openNow) })],
      )
      const venue = await getVenue(org.tenantId, id)
      if (venue === null) throw new Error('no venue')
      return venue
    }

    const save = (assignment: string, value: string) =>
      owner.query(`update restro.venues set ${assignment} where id = $1`, [org.venues[0].id, value])

    it('is in what Tonight draws', async () => {
      const venue = await loadedVenue()
      const drawn = async () => {
        const read = await loadTonightView({
          tenantId: org.tenantId,
          venue,
          userId: org.ownerId,
          sessionId: `s-${org.ownerId}`,
          now,
        })
        if (!read.ok) throw new Error(read.code)
        const { timezone, currency, phoneOrders } = read.view
        return { timezone, currency, phoneOrders }
      }
      expect(await drawn()).toEqual({
        timezone: 'Europe/Sofia',
        currency: 'EUR',
        phoneOrders: null,
      })

      // Each save alone changes the answer, so each value is proved on its own.
      await save(
        `settings = jsonb_set(settings, '{ordering}', $2::jsonb)`,
        JSON.stringify({ ...DEFAULT_ORDERING_SETTINGS, serviceHours: everyDay }),
      )
      expect(await drawn()).toEqual({
        timezone: 'Europe/Sofia',
        currency: 'EUR',
        phoneOrders: { state: 'none' },
      })
      await save('timezone = $2', 'America/New_York')
      expect(await drawn()).toEqual({
        timezone: 'America/New_York',
        currency: 'EUR',
        phoneOrders: { state: 'later', at: '10:00' },
      })
      await save('service_day_ends_at = $2::time', '08:00')
      expect(await drawn()).toEqual({
        timezone: 'America/New_York',
        currency: 'EUR',
        phoneOrders: { state: 'none' },
      })
      await save('currency = $2', 'USD')
      expect(await drawn()).toEqual({
        timezone: 'America/New_York',
        currency: 'USD',
        phoneOrders: { state: 'none' },
      })
    }, 60_000)

    it('is in what the Reservations list and plan draw', async () => {
      const venue = await loadedVenue()
      const scope = {
        tenantId: org.tenantId,
        venue,
        actor: await signedInActor({
          tenantId: org.tenantId,
          userId: org.ownerId,
          sessionId: `s-${org.ownerId}`,
        }),
        now,
      }
      await save('timezone = $2', 'America/New_York')
      await save('service_day_ends_at = $2::time', '08:00')
      const saved = { timezone: 'America/New_York', dayEndsAt: '08:00', today: '2027-01-14' }
      for (const read of [await loadReservationNight(scope, {}), await loadFloorPlan(scope, {})]) {
        if (!read.ok) throw new Error(read.code)
        expect(read.frame).toMatchObject(saved)
      }
    }, 60_000)
  })
})
