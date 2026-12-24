// Who opens what at a venue (D157, #463), attacked on a real Postgres as restro_app: the guard's
// rule read from real rows (`mayOpenVenueScreen`: the role at the venue through the service read
// side), and the reads behind the Studio a person could call without its page — the item sheet,
// its history and the draft preview. An owner, an admin and a manager of the venue read them; a
// staff-only sign-in, a member with no role at the venue and the bar tablet are refused, and the
// manager is refused at the venue where they hold no role (step 0's S4). The page guard's own table,
// every screen × every visitor, is `venue-page-guard.test.ts`.
import { songsOffPath, VENUE_SCREENS, type VenueScreen, venuePath } from '@restro/core'
import { DEFAULT_ROLE_PERMISSIONS, type Permission } from '@restro/core/service'
import { roleRows } from '@restro/core/service/role-rows-testing'
import type { DbPool } from '@restro/db'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { getPool } from '../db'
import { hasDatabase, openOwnerPool, useTestServerEnvironment } from '../test-database'
import { nothingToOpenGuard, venuePageGuard } from '../venue-page-guard'
import { opensOrganizationSettings } from '../venue-screen-rules'
import { mayOpenVenueScreen, organizationViewerFor } from '../venue-viewer'
import { asked, refusingFetch } from './attack-session'
import { ATTACKS } from './attack-table'
import { removeOrgs, type SeededOrg, seedOrg } from './tests/attack-world'

vi.mock('@/server/session', async () => (await import('./attack-session')).sessionModule)
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('404')
  },
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`)
  },
}))
vi.mock('next/cache', async () => (await import('./attack-session')).cacheModule)
vi.mock('next/headers', async () => (await import('./attack-session')).headersModule)
vi.mock('next-intl/server', async () => (await import('./attack-session')).intlModule)
vi.mock('@/server/jobs', async () => (await import('./attack-session')).jobsModule)
vi.mock('@/server/log', async () => (await import('./attack-session')).logModule)

/** The Studio's reads a person can call as server actions. */
const STUDIO_READS = ['loadItemSheetAction', 'loadItemHistoryAction', 'previewDraftAction'] as const

/** The Publish bar's writes, behind the same Studio rule (`publish/actions.ts`). */
const PUBLISH_WRITES = [
  'publishNowAction',
  'approveHeldAction',
  'rejectHeldAction',
  'rollbackAction',
  'saveAutomationAction',
  'resumeAutoPublishAction',
] as const

type Who = 'owner' | 'admin' | 'manager' | 'staff' | 'member' | 'tablet'

/** The item sheet answers null, its history an empty page, the preview `{ ok: false }`. */
function refused(action: (typeof STUDIO_READS)[number], answer: unknown): boolean {
  if (action === 'loadItemHistoryAction') {
    return JSON.stringify(answer) === JSON.stringify({ entries: [], nextBefore: null })
  }
  return answer === null || (answer as { ok?: unknown }).ok === false
}

describe.skipIf(!hasDatabase)('who opens what at a venue (as restro_app; D157)', () => {
  let owner: pg.Pool
  let app: DbPool
  const orgs: SeededOrg[] = []

  /**
   * An organisation where the member's account holds `kind`'s default rights, or the rights listed,
   * at the first venue.
   */
  async function orgWith(
    kind: 'manager' | 'staff' | readonly Permission[] | null,
  ): Promise<SeededOrg> {
    const org = await seedOrg(app, owner, 'SCREENS')
    orgs.push(org)
    if (kind !== null) {
      await owner.query('update restro.staff_members set user_id = $2 where id = $1', [
        org.venues[0].staff,
        org.memberId,
      ])
      await roleRows(owner, org.tenantId).setPermissions(
        org.venues[0].role,
        typeof kind === 'string' ? DEFAULT_ROLE_PERMISSIONS[kind] : kind,
      )
    }
    return org
  }

  function as(org: SeededOrg, who: Who): { userId: string; role: string; sessionId: string } {
    const userId =
      who === 'owner' || who === 'tablet'
        ? org.ownerId
        : who === 'admin'
          ? org.adminId
          : org.memberId
    const role =
      who === 'owner' || who === 'tablet' ? 'owner' : who === 'admin' ? 'admin' : 'member'
    // The bar tablet: the owner's account on the venue's shared device.
    const sessionId = who === 'tablet' ? org.venues[0].deviceSession : `s-${userId}`
    asked.person = { userId, tenantId: org.tenantId, role, sessionId }
    return { userId, role, sessionId }
  }

  const call = (
    org: SeededOrg,
    action: (typeof STUDIO_READS)[number] | (typeof PUBLISH_WRITES)[number],
  ) => {
    const entry = ATTACKS.find((attack) => attack.action === action)
    if (entry === undefined) throw new Error(`no attack for ${action}`)
    return entry.call(org, org)
  }

  const opens = async (org: SeededOrg, who: Who, venue: number, screen: VenueScreen) =>
    mayOpenVenueScreen(
      { tenantId: org.tenantId, ...as(org, who) },
      org.venues[venue]?.id as string,
      screen,
    )

  beforeAll(() => {
    useTestServerEnvironment()
    vi.stubGlobal('fetch', refusingFetch)
    owner = openOwnerPool()
    app = getPool()
  }, 60_000)

  afterAll(async () => {
    vi.unstubAllGlobals()
    await removeOrgs(owner, orgs)
    await owner?.end()
  }, 120_000)

  const REFUSED: readonly [Who, 'manager' | 'staff' | null][] = [
    ['staff', 'staff'],
    ['member', null],
    ['tablet', null],
  ]

  for (const [who, kind] of REFUSED) {
    it(`${who}: the Studio's reads are refused`, async () => {
      const org = await orgWith(kind)
      as(org, who)
      for (const action of STUDIO_READS) {
        const answer = await call(org, action)
        expect(refused(action, answer), `${action} answered ${JSON.stringify(answer)}`).toBe(true)
      }
    }, 60_000)

    it(`${who}: the Publish bar's writes are refused`, async () => {
      const org = await orgWith(kind)
      as(org, who)
      for (const action of PUBLISH_WRITES)
        expect(await call(org, action), action).toEqual({ ok: false, error: 'not_allowed' })
    }, 60_000)
  }

  for (const [who, kind] of [
    ['owner', null],
    ['admin', null],
    ['manager', 'manager'],
  ] as const) {
    it(`${who}: the Studio's reads answer`, async () => {
      const org = await orgWith(kind)
      as(org, who)
      expect(await call(org, 'loadItemSheetAction')).not.toBeNull()
      expect(await call(org, 'previewDraftAction')).toMatchObject({ ok: true })
    }, 60_000)
  }

  it('the guard’s rule, read from the rows', async () => {
    const staff = await orgWith('staff')
    // D157: a staff-only sign-in opens its service screens and nothing else.
    expect(await opens(staff, 'staff', 0, 'tonight')).toBe(true)
    expect(await opens(staff, 'staff', 0, 'reservations')).toBe(true)
    for (const screen of ['studio', 'design', 'tables', 'settings', 'ordering-settings'] as const)
      expect(await opens(staff, 'staff', 0, screen), screen).toBe(false)
    // An owner and an admin open every screen at every venue, unchanged.
    for (const who of ['owner', 'admin'] as const)
      for (const venue of [0, 1])
        for (const screen of ['studio', 'tables', 'settings', 'tonight'] as const)
          expect(await opens(staff, who, venue, screen), `${who} ${venue} ${screen}`).toBe(true)

    const manager = await orgWith('manager')
    expect(await opens(manager, 'manager', 0, 'studio')).toBe(true)
    expect(await opens(manager, 'manager', 0, 'settings')).toBe(true)
    // S4: no role at the second venue, so none of its screens, Settings included.
    for (const screen of ['studio', 'settings', 'tonight', 'reservations-settings'] as const)
      expect(await opens(manager, 'manager', 1, screen), screen).toBe(false)

    const plain = await orgWith(null)
    for (const screen of ['studio', 'settings', 'tonight'] as const)
      expect(await opens(plain, 'member', 0, screen), screen).toBe(false)
  }, 120_000)

  it('a shared device opens its own venue and no other (D122 §7)', async () => {
    const org = await orgWith(null)
    expect(await opens(org, 'tablet', 0, 'tonight')).toBe(true)
    for (const screen of ['tonight', 'reservations', 'studio', 'settings'] as const)
      expect(await opens(org, 'tablet', 1, screen), screen).toBe(false)
  }, 60_000)

  it('the organisation’s Settings, read from the rows (D157)', async () => {
    const settingsOpen = async (org: SeededOrg, who: Who) =>
      opensOrganizationSettings(
        await organizationViewerFor({ tenantId: org.tenantId, ...as(org, who) }),
      )
    const staff = await orgWith('staff')
    expect(await settingsOpen(staff, 'staff')).toBe(false)
    expect(await settingsOpen(staff, 'tablet')).toBe(false)
    for (const who of ['owner', 'admin'] as const)
      expect(await settingsOpen(staff, who), who).toBe(true)
    const manager = await orgWith('manager')
    expect(await settingsOpen(manager, 'manager')).toBe(true)
    // A member with no role at any venue: refused, so the venues' POS connections stay hidden.
    const plain = await orgWith(null)
    expect(await settingsOpen(plain, 'member')).toBe(false)
  }, 120_000)

  /** What the DJ of a venue holds: the queue, with or without the pause its door reuses (D171). */
  const DJS: readonly (readonly Permission[])[] = [
    ['songs.queue'],
    ['songs.queue', 'ordering.pause'],
  ]

  /** What a guard answers: 'open', '404' or the redirect it makes. */
  const answerOf = async (guard: () => Promise<unknown>): Promise<string> => {
    try {
      await guard()
      return 'open'
    } catch (error) {
      return (error as Error).message
    }
  }

  const switchModules = (org: SeededOrg, settings: Record<string, unknown>) =>
    owner.query(
      `update restro.venues set settings = coalesce(settings, '{}'::jsonb) || $2::jsonb
        where tenant_id = $1`,
      [org.tenantId, JSON.stringify(settings)],
    )

  it('tells the DJ of a venue with song requests off so, and opens them nothing (#1265)', async () => {
    const on = { ordering: true, reservations: true, song_requests: true }
    const off = { ...on, song_requests: false }
    for (const held of DJS) {
      const dj = await orgWith(held)
      const [here, elsewhere] = dj.venues
      const guard = (screen: VenueScreen, venueId: string = here.id) =>
        answerOf(() => venuePageGuard(venueId, screen))
      const page = (venueId: string = here.id) => answerOf(() => nothingToOpenGuard(venueId))

      // With access to the module and without: off is all it takes.
      for (const modules_opened of [on, off]) {
        await switchModules(dj, { modules: off, modules_opened })
        as(dj, 'member')
        expect(await page()).toBe('open')
        for (const screen of VENUE_SCREENS) {
          expect(await guard(screen), screen).toBe(`redirect ${songsOffPath(here.id)}`)
          // The server actions behind the screen stay refused.
          expect(await opens(dj, 'member', 0, screen), screen).toBe(false)
        }
        // No role at the other venue: the same 404 as no venue, and the page leads nowhere else.
        expect(await guard('songs', elsewhere.id)).toBe('404')
        expect(await page(elsewhere.id)).toBe(`redirect ${venuePath(elsewhere.id)}`)
        // Nobody else is told: the owner's Studio opens, and the page sends them to the venue.
        for (const who of ['owner', 'admin', 'tablet'] as const) {
          as(dj, who)
          expect(await page(), who).toBe(`redirect ${venuePath(here.id)}`)
          expect(await guard('songs'), who).toBe('404')
        }
      }

      await switchModules(dj, { modules: on, modules_opened: on })
      as(dj, 'member')
      expect(await page()).toBe(`redirect ${venuePath(here.id)}`)
      expect(await guard('songs')).toBe('open')
      expect(await guard('studio')).toBe(`redirect ${venuePath(here.id, 'songs')}`)

      // Another organisation's DJ, and an id that is nobody's.
      const other = await orgWith(held)
      as(other, 'member')
      expect(await page()).toBe('404')
      expect(await page('vn_0000000000000000000000')).toBe('404')
    }
  }, 120_000)

  it('the organisation’s Settings are refused to a DJ-only account (D171, #1254)', async () => {
    for (const held of DJS) {
      const dj = await orgWith(held)
      expect(
        opensOrganizationSettings(
          await organizationViewerFor({ tenantId: dj.tenantId, ...as(dj, 'member') }),
        ),
        held.join(' + '),
      ).toBe(false)
    }
    // One right beyond the DJ's own and beyond Staff's: not a DJ-only account, as before.
    const more = await orgWith(['songs.queue', 'settings.songs'])
    expect(
      opensOrganizationSettings(
        await organizationViewerFor({ tenantId: more.tenantId, ...as(more, 'member') }),
      ),
    ).toBe(true)
  }, 120_000)
})
