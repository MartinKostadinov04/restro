// Sign-ins that reach a venue with nothing to open there (#1305), on a real Postgres as restro_app:
// what the venue's addresses, its one small page, `/venues` and `/` answer them. The rule itself,
// every screen × every visitor, is `venue-page-guard.test.ts`.
import { songsOffPath, VENUE_SCREENS, venuePath } from '@restro/core'
import { roleRows } from '@restro/core/role-rows-testing'
import { DEFAULT_ROLE_PERMISSIONS, type Permission } from '@restro/core/service'
import type { DbPool } from '@restro/db'
import type pg from 'pg'
import type { ReactNode } from 'react'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import NothingToOpenPage from '../../app/(admin)/venues/[venueId]/songs/off/page'
import VenuesPage from '../../app/(admin)/venues/page'
import HomePage from '../../app/page'
import { getPool } from './db'
import { asked, refusingFetch } from './security/attack-session'
import { removeOrgs, type SeededOrg, seedOrg } from './security/tests/attack-world'
import { hasDatabase, openOwnerPool, useTestServerEnvironment } from './test-database'
import { staffLanding } from './tonight/landing'
import { venuePageGuard } from './venue-page-guard'

vi.mock('@/server/session', async () => (await import('./security/attack-session')).sessionModule)
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('404')
  },
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`)
  },
}))
vi.mock('next/cache', async () => (await import('./security/attack-session')).cacheModule)
vi.mock('@/server/jobs', async () => (await import('./security/attack-session')).jobsModule)
vi.mock('next/headers', async () => (await import('./security/attack-session')).headersModule)
// Every word comes back as its key with its namespace, so a page says which words it shows.
vi.mock('next-intl/server', () => ({
  getLocale: async () => 'en',
  getTranslations: async (namespace: string) => (key: string) => `${namespace}.${key}`,
}))
vi.mock('@/server/log', async () => (await import('./security/attack-session')).logModule)

/** The words and links a page's elements hold, without drawing its client components. */
function told(node: ReactNode, into: string[] = []): string[] {
  if (typeof node === 'string') into.push(node)
  else if (Array.isArray(node)) for (const child of node) told(child, into)
  else if (typeof node === 'object' && node !== null && 'props' in node) {
    const props = node.props as { children?: ReactNode; href?: unknown }
    if (typeof props.href === 'string') into.push(`href ${props.href}`)
    told(props.children, into)
  }
  return into
}

/** What a page answers: the words it holds, or the 404 or redirect it makes. */
async function answerOf(page: () => Promise<ReactNode | void>): Promise<string[] | string> {
  try {
    return told((await page()) ?? null)
  } catch (error) {
    return (error as Error).message
  }
}

const venuesList = () => answerOf(() => VenuesPage())
const home = () => answerOf(() => HomePage())
const nothingPage = (venueId: string) =>
  answerOf(() =>
    NothingToOpenPage({ params: Promise.resolve({ venueId }) } as Parameters<
      typeof NothingToOpenPage
    >[0]),
  )
const guard = async (venueId: string, screen: (typeof VENUE_SCREENS)[number]) => {
  try {
    await venuePageGuard(venueId, screen)
    return 'open'
  } catch (error) {
    return (error as Error).message
  }
}

describe.skipIf(!hasDatabase)('nothing to open (#1305)', () => {
  let owner: pg.Pool
  let app: DbPool
  const orgs: SeededOrg[] = []
  const NOTHING_ON = { ordering: false, reservations: false, song_requests: false }
  const ALL_ON = { ordering: true, reservations: true, song_requests: true }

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

  /** An organisation whose member holds `held` at the first `venues` venues. */
  async function orgWith(held: readonly Permission[] | null, venues = 1): Promise<SeededOrg> {
    const org = await seedOrg(app, owner, 'NOTHING')
    orgs.push(org)
    if (held === null) return org
    const [here] = org.venues
    await owner.query('update restro.staff_members set user_id = $2 where id = $1', [
      here.staff,
      org.memberId,
    ])
    for (const venue of org.venues.slice(0, venues)) {
      await roleRows(owner, org.tenantId).setPermissions(venue.role, held)
      if (venue === here) continue
      await roleRows(owner, org.tenantId).holdAtVenue(here.staff, venue.id, venue.role)
    }
    return org
  }

  const modules = (org: SeededOrg, on: Record<string, boolean>) =>
    owner.query(
      `update restro.venues
          set settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{modules}', $2::jsonb)
        where tenant_id = $1`,
      [org.tenantId, JSON.stringify(on)],
    )
  const deleteVenues = (ids: readonly string[]) =>
    owner.query('update restro.venues set archived_at = now() where id = any($1)', [ids])

  const asMember = (org: SeededOrg) => {
    asked.person = {
      userId: org.memberId,
      tenantId: org.tenantId,
      role: 'member',
      sessionId: `s-${org.memberId}`,
    }
  }
  const asOwner = (org: SeededOrg) => {
    asked.person = {
      userId: org.ownerId,
      tenantId: org.tenantId,
      role: 'owner',
      sessionId: `s-${org.ownerId}`,
    }
  }
  /** The first venue's tablet, on an account that is no owner's. */
  const asTablet = (org: SeededOrg) => {
    asked.person = {
      userId: org.memberId,
      tenantId: org.tenantId,
      role: 'member',
      sessionId: org.venues[0].deviceSession,
    }
  }
  const landingOf = () => {
    const person = asked.person
    if (person === null) throw new Error('nobody asks')
    return staffLanding(person)
  }

  const PLAIN_PAGE = 'venues.nothingAtVenue'
  const DJ_PAGE = 'songs.moduleOff'

  async function expectNothingPage(org: SeededOrg, words: string): Promise<void> {
    const venueId = org.venues[0].id
    for (const screen of VENUE_SCREENS)
      expect(await guard(venueId, screen), screen).toBe(`redirect ${songsOffPath(venueId)}`)
    const page = await nothingPage(venueId)
    expect(page).toEqual(
      expect.arrayContaining([
        `${words}.title`,
        `${words}.description`,
        `${words}.checkAgain`,
        `href ${venuePath(venueId)}`,
      ]),
    )
  }

  it('tells a staff-only sign-in, and lets them back in once a screen opens', async () => {
    const org = await orgWith(DEFAULT_ROLE_PERMISSIONS.staff)
    const venueId = org.venues[0].id
    await modules(org, NOTHING_ON)
    asMember(org)
    await expectNothingPage(org, PLAIN_PAGE)
    expect(await venuesList()).toBe(`redirect ${venuePath(venueId, 'studio')}`)
    // No role at the other venue: the 404 of no venue, and the page says nothing of it.
    expect(await guard(org.venues[1].id, 'studio')).toBe('404')
    expect(await nothingPage(org.venues[1].id)).toBe(`redirect ${venuePath(org.venues[1].id)}`)

    await modules(org, ALL_ON)
    expect(await nothingPage(venueId)).toBe(`redirect ${venuePath(venueId)}`)
    expect(await guard(venueId, 'tonight')).toBe('open')
  }, 120_000)

  it('tells a role that may not work Reservations, the only module on', async () => {
    const held = DEFAULT_ROLE_PERMISSIONS.staff.filter((p) => p !== 'reservations.tonight')
    const org = await orgWith(held)
    await modules(org, { ...NOTHING_ON, reservations: true })
    asMember(org)
    await expectNothingPage(org, PLAIN_PAGE)
  }, 120_000)

  it('tells the venue’s shared tablet the same, and no other venue’s', async () => {
    const org = await orgWith(null)
    await modules(org, { ...NOTHING_ON, song_requests: true })
    asTablet(org)
    await expectNothingPage(org, PLAIN_PAGE)
    expect(await guard(org.venues[1].id, 'tonight')).toBe('404')
    // The tablet lands on the venue's own address, which takes it to the first screen it opens.
    const { id } = org.venues[0]
    expect(await landingOf()).toEqual({ venueId: id, tab: null })
    await modules(org, ALL_ON)
    expect(await landingOf()).toEqual({ venueId: id, tab: null })
    expect(await venuesList()).toBe(`redirect ${venuePath(id)}`)
    expect(await guard(id, 'studio')).toBe(`redirect ${venuePath(id, 'tonight')}`)
  }, 120_000)

  it('tells a shared tablet whose venue was deleted, and never sends it round', async () => {
    const org = await orgWith(null)
    await deleteVenues([org.venues[0].id])
    asTablet(org)
    expect(await guard(org.venues[0].id, 'studio')).toBe('404')
    expect(await venuesList()).toEqual(listSays('venues.noAccess'))
    // The same on an owner's account, whose own list has the other venues.
    asked.person = { ...asked.person, userId: org.ownerId, role: 'owner' } as typeof asked.person
    expect(await venuesList()).toEqual(listSays('venues.noAccess'))
  }, 120_000)

  it('keeps the DJ’s own words (#1265)', async () => {
    const org = await orgWith(['songs.queue', 'ordering.pause'])
    await modules(org, { ...ALL_ON, song_requests: false })
    asMember(org)
    await expectNothingPage(org, DJ_PAGE)
  }, 120_000)

  const listSays = (words: string) =>
    expect.arrayContaining([
      `${words}.title`,
      `${words}.description`,
      `${words}.checkAgain`,
      'href /venues',
    ])

  it('says roles open nothing, to somebody with roles at several venues', async () => {
    const org = await orgWith(DEFAULT_ROLE_PERMISSIONS.staff, 2)
    await modules(org, NOTHING_ON)
    asMember(org)
    expect(await venuesList()).toEqual(listSays('venues.nothingAtVenues'))
    expect(await home()).toBe('redirect /venues')
  }, 120_000)

  it('says no access, to a member with no role at any venue', async () => {
    const org = await orgWith(null)
    asMember(org)
    const page = await venuesList()
    expect(page).toEqual(listSays('venues.noAccess'))
    expect(page).not.toContain('venues.empty.title')
  }, 120_000)

  it('says "no venue yet" only where the organisation has none', async () => {
    const org = await orgWith(null)
    await deleteVenues(org.venues.map((venue) => venue.id))
    for (const [as, description] of [
      [asMember, 'venues.empty.descriptionReadOnly'],
      [asOwner, 'venues.empty.description'],
    ] as const) {
      as(org)
      expect(await venuesList()).toEqual(
        expect.arrayContaining(['venues.empty.title', description]),
      )
    }
  }, 120_000)

  it('leaves a role with no right on the list, from / too, and its venue a 404', async () => {
    const org = await orgWith([])
    asMember(org)
    expect(await landingOf()).toBeNull()
    expect(await home()).toBe('redirect /venues')
    expect(await venuesList()).toEqual(listSays('venues.noAccess'))
    expect(await guard(org.venues[0].id, 'studio')).toBe('404')
  }, 120_000)

  it('leaves somebody whose one venue was deleted on the list, from / too', async () => {
    const org = await orgWith(DEFAULT_ROLE_PERMISSIONS.staff)
    await deleteVenues([org.venues[0].id])
    asMember(org)
    expect(await landingOf()).toBeNull()
    expect(await home()).toBe('redirect /venues')
    expect(await venuesList()).toEqual(listSays('venues.noAccess'))
    expect(await guard(org.venues[0].id, 'studio')).toBe('404')
    // And with no venue left in the organisation at all.
    await deleteVenues([org.venues[1].id])
    expect(await venuesList()).toEqual(expect.arrayContaining(['venues.empty.title']))
  }, 120_000)
})
