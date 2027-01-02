// Nobody is sent to a page that isn't there (#1281). For every "see" permission of a venue, and
// the two of the records, with what it needs: a role holding just that, a real sign-in, the venue's own address, and the real
// Settings pages with their section components, on a real Postgres as restro_app.
import { PERMISSION_KEYS, PERMISSION_LIST, type PermissionKey } from '@restro/core'
import { roleRows } from '@restro/core/role-rows-testing'
import type { DbPool } from '@restro/db'
import { getTableName } from 'drizzle-orm'
import type pg from 'pg'
import type { ReactNode } from 'react'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { VenueSettingsScreen } from '@/components/admin/venue-settings-screen'
import { type SettingsModule, settingsSectionsOf } from '@/components/admin/workspace-tab-defs'
import { tillVenueLinks } from '@/connectors/till-venues'
import { LogTab } from '@/ordering/log-tab'
import { NightPage } from '@/ordering/night-page'
import { TonightTab } from '@/ordering/tonight-tab'
import { TonightTabs } from '@/ordering/tonight-tabs'
import { SectionFailed } from '@/service/section-notices'

import OrderingSettingsPage from '../../../app/(admin)/venues/[venueId]/ordering/settings/page'
import VenuePage from '../../../app/(admin)/venues/[venueId]/page'
import ReservationsPage from '../../../app/(admin)/venues/[venueId]/reservations/page'
import ReservationsSettingsPage from '../../../app/(admin)/venues/[venueId]/reservations/settings/page'
import VenueSettingsPage from '../../../app/(admin)/venues/[venueId]/settings/page'
import NothingPage from '../../../app/(admin)/venues/[venueId]/songs/off/page'
import SongsPage from '../../../app/(admin)/venues/[venueId]/songs/page'
import SongsSettingsPage from '../../../app/(admin)/venues/[venueId]/songs/settings/page'
import StudioPage from '../../../app/(admin)/venues/[venueId]/studio/page'
import TablesPage from '../../../app/(admin)/venues/[venueId]/tables/page'
import TonightPage from '../../../app/(admin)/venues/[venueId]/tonight/page'
import { createAuth } from '../auth'
import { getPool } from '../db'
import { hasDatabase, openOwnerPool, useTestServerEnvironment } from '../test-database'
import { asked, refusingFetch } from './attack-session'
import { removeOrgs, type SeededOrg, seedOrg } from './tests/attack-world'

/** The browser asking: its cookies. */
const browser = vi.hoisted(() => ({ cookie: '' }))
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ cookie: browser.cookie }),
  cookies: async () => ({ get: () => undefined, set: () => undefined }),
}))
// The seed makes its menus as a made-up owner (`asked`); with nobody asked, every request here goes
// through the real session check.
vi.mock('@/server/session', async (original) => {
  const real = await original<typeof import('../session')>()
  const { asked, sessionModule } = await import('./attack-session')
  const which = () => (asked.person === null ? real : sessionModule)
  return {
    ...real,
    getAccess: () => which().getAccess(),
    requireAccess: () => which().requireAccess(),
    requireTenant: () => which().requireTenant(),
  }
})
vi.mock('next/cache', async () => (await import('./attack-session')).cacheModule)
vi.mock('next-intl/server', async () => (await import('./attack-session')).intlModule)
vi.mock('@/server/jobs', async () => (await import('./attack-session')).jobsModule)
vi.mock('@/server/log', async () => (await import('./attack-session')).logModule)

const PASSWORD = 'a-test-password-1'
const NOT_THERE = 'NEXT_HTTP_ERROR_FALLBACK;404'

/** A key with everything it needs. */
function withNeeds(key: PermissionKey): PermissionKey[] {
  return [key, ...PERMISSION_LIST[key].needs.flatMap((need) => withNeeds(need as PermissionKey))]
}

const SEES = PERMISSION_KEYS.filter(
  (key) => key.endsWith('.see') && PERMISSION_LIST[key].place === 'venue',
)

/** Where each lands, and what its Settings screens offer. The seeded venue has no till. */
const NOTHING = '/songs/off'
const ANYWHERE_ELSE = { to: '/studio', offered: {} }
const DOORS: Partial<Record<PermissionKey, { to: string; offered: Record<string, string[]> }>> = {
  'publish.see': { to: '/settings', offered: { '/settings': ['versioning'] } },
  'tables.see': { to: '/tables', offered: {} },
  'codes.see': { to: '/tables', offered: {} },
  'tonight.see': { to: '/tonight', offered: {} },
  'calls.see': { to: '/tonight', offered: {} },
  'payments.see': { to: '/tonight', offered: {} },
  'bookings.see': { to: '/reservations', offered: {} },
  'guests.see': { to: '/reservations', offered: {} },
  'booking_settings.see': {
    to: '/reservations/settings',
    offered: { '/reservations/settings': ['reservations'] },
  },
  'songs.see': { to: '/songs', offered: {} },
  'people.see': { to: '/settings', offered: { '/settings': ['staff'] } },
  'roles.see': { to: '/settings', offered: { '/settings': ['staff'] } },
  'devices.see': { to: '/settings', offered: { '/settings': ['staff'] } },
  'venue.see': {
    to: '/ordering/settings',
    offered: {
      '/settings': ['general'],
      '/ordering/settings': ['hours', 'ordering'],
      '/songs/settings': ['songs'],
    },
  },
  // Paying is not offered here, and there is no menu source to show.
  'account.see': { to: NOTHING, offered: {} },
  'venue_pos.see': { to: NOTHING, offered: {} },
}

const SETTINGS_PAGES = {
  '/settings': { page: VenueSettingsPage, module: 'venue' },
  '/ordering/settings': { page: OrderingSettingsPage, module: 'ordering' },
  '/reservations/settings': { page: ReservationsSettingsPage, module: 'reservations' },
  '/songs/settings': { page: SongsSettingsPage, module: 'songs' },
} as const
const OTHER_PAGES = {
  '/studio': StudioPage,
  '/tables': TablesPage,
  '/tonight': TonightPage,
  '/reservations': ReservationsPage,
  '/songs': SongsPage,
  [NOTHING]: NothingPage,
} as const

type Page = (props: never) => Promise<unknown>
interface Element {
  readonly type: unknown
  readonly props: Record<string, unknown>
}
const isElement = (node: unknown): node is Element =>
  typeof node === 'object' && node !== null && 'type' in node && 'props' in node

/** What a page or a section answered: an address it moved to, the 404, or what it drew. */
async function answer(work: () => unknown): Promise<string | { drawn: unknown }> {
  try {
    return { drawn: await work() }
  } catch (error) {
    const digest = (error as { digest?: unknown }).digest
    if (typeof digest !== 'string') throw error
    return digest.startsWith('NEXT_REDIRECT') ? (digest.split(';')[2] ?? '') : digest
  }
}

/**
 * Runs the server components of a Settings screen, the open section's among them, and answers with
 * everything that went wrong on the way.
 */
async function draw(node: unknown): Promise<string[]> {
  if (Array.isArray(node)) return (await Promise.all(node.map(draw))).flat()
  if (!isElement(node)) return []
  const { type, props } = node
  if (type === SectionFailed) return [`failed: ${String(props.what)}`]
  const server =
    type === VenueSettingsScreen ||
    (typeof type === 'function' && type.constructor.name === 'AsyncFunction')
  if (!server) {
    const inside = [props.children, ...Object.values(props.contents ?? {})] as ReactNode[]
    return draw(inside)
  }
  const got = await answer(() => (type as (p: unknown) => unknown)(props))
  if (typeof got === 'string') return [`${(type as { name: string }).name}: ${got}`]
  return draw(got.drawn)
}

describe.skipIf(!hasDatabase)('a venue’s Settings, for one "see" permission at a time', () => {
  let owner: pg.Pool
  let app: DbPool
  let auth: ReturnType<typeof createAuth>
  let org: SeededOrg
  const people: string[] = []

  /** Signs in somebody whose one role, at the first venue, holds `keys`. */
  async function signedInWith(keys: readonly PermissionKey[]): Promise<void> {
    const userId = `sd-${crypto.randomUUID()}`
    people.push(userId)
    await owner.query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
      userId,
      'A person',
      `${userId}@example.test`,
    ])
    await owner.query(
      `insert into restro.auth_member (id, organization_id, user_id, role)
       values ($1, $2, $3, 'member')`,
      [`mb-${crypto.randomUUID()}`, org.tenantId, userId],
    )
    const roles = roleRows(owner, org.tenantId)
    const venueId = org.venues[0].id
    const roleId = await roles.venueRole({ venueId, name: `Role ${userId}`, permissions: [] })
    // Written as stored: `venueRole` takes the old permissions' names.
    await owner.query('update restro.roles set permissions = $1 where id = $2', [keys, roleId])
    await roles.holdAtVenue(await roles.personOf(userId), venueId, roleId)
    const context = await auth.$context
    await context.internalAdapter.linkAccount({
      userId,
      providerId: 'credential',
      accountId: userId,
      password: await context.password.hash(PASSWORD),
    })
    const { headers } = await auth.api.signInEmail({
      body: { email: `${userId}@example.test`, password: PASSWORD },
      returnHeaders: true,
    })
    browser.cookie = headers
      .getSetCookie()
      .map((line) => line.split(';')[0])
      .join('; ')
  }

  const open = (page: unknown, query: Record<string, string> = {}) =>
    answer(() =>
      (page as Page)({
        params: Promise.resolve({ venueId: org.venues[0].id }),
        searchParams: Promise.resolve(query),
      } as never),
    )

  beforeAll(async () => {
    useTestServerEnvironment()
    vi.stubGlobal('fetch', refusingFetch)
    owner = openOwnerPool()
    app = getPool()
    auth = createAuth({ scripts: true })
    org = await seedOrg(app, owner, 'DOORS')
    asked.person = null
    await owner.query(
      `update restro.venues set settings = settings ||
         '{"modules":{"ordering":true,"reservations":true,"song_requests":true}}'::jsonb
       where tenant_id = $1`,
      [org.tenantId],
    )
  }, 120_000)

  afterAll(async () => {
    vi.unstubAllGlobals()
    if (org !== undefined) await removeOrgs(owner, [org])
    await owner.query('delete from restro.auth_user where id = any($1)', [people])
    await owner.end()
  })

  /** Signs in with `key`, follows the venue's address, and walks every Settings screen. */
  async function walk(key: PermissionKey) {
    await signedInWith(withNeeds(key))
    const venueId = org.venues[0].id

    const seen: Record<string, string[]> = {}
    const sent = await open(VenuePage)
    if (typeof sent !== 'string') throw new Error('the venue’s address drew a page')
    const to = sent.replace(`/venues/${venueId}`, '').split('?')[0] ?? ''

    for (const [path, { page, module }] of Object.entries(SETTINGS_PAGES)) {
      const first = await open(page)
      if (path === to) expect(typeof first, `${key} is sent to ${path}`).toBe('object')
      if (typeof first === 'string') continue
      expect(await draw(first.drawn), `${key} at ${path}`).toEqual([])
      const { settings } = (first.drawn as Element).props as {
        settings: Parameters<typeof VenueSettingsScreen>[0]['settings']
      }
      const offered = settingsSectionsOf(
        settings.hasTill,
        settings.rights,
        module as SettingsModule,
      )
      expect(offered, `${key} at ${path}`).toContain(settings.section)
      // The first offered is the one that opens, but where Ordering opens on itself (#1137).
      seen[path] = [...offered]
      for (const section of offered) {
        const shown = await open(page, section === settings.section ? {} : { section })
        if (typeof shown === 'string') throw new Error(`${key} at ${path} ${section}: ${shown}`)
        expect(await draw(shown.drawn), `${key} at ${path} ${section}`).toEqual([])
      }
      for (const section of settings.rights.unreadable ?? []) {
        expect(await open(page, { section }), `${key} at ${path} ${section}`).toBe(NOT_THERE)
      }
    }

    const other = OTHER_PAGES[to as keyof typeof OTHER_PAGES]
    if (!(to in SETTINGS_PAGES)) {
      expect(typeof (await open(other)), `${key} at ${to}`).toBe('object')
    }
    return { to, offered: seen }
  }

  it.each(SEES)(
    'sends somebody with %s only to pages that are there',
    async (key) => {
      expect(await walk(key)).toEqual(DOORS[key] ?? ANYWHERE_ELSE)
    },
    60_000,
  )

  /** The first element of `type` under `node`. */
  function find(node: unknown, type: unknown): Element | undefined {
    if (Array.isArray(node)) return node.map((one) => find(one, type)).find(Boolean)
    if (!isElement(node)) return undefined
    return node.type === type ? node : find(node.props.children, type)
  }

  it.each([
    ['records.night', 'night', NightPage],
    ['records.log', 'log', LogTab],
  ] as const)(
    'opens Tonight to %s on its own view alone, whatever the address asks for',
    async (key, own, screen) => {
      await signedInWith(withNeeds(key))
      expect(await open(VenuePage)).toContain('/tonight')
      for (const view of [undefined, 'actions', 'sent', 'log', 'night']) {
        const page = await open(TonightPage, view === undefined ? {} : { view })
        if (typeof page === 'string') throw new Error(`${key} ?view=${view}: ${page}`)
        const tab = find(page.drawn, TonightTab)
        const tabs = find(
          await TonightTab(tab?.props as Parameters<typeof TonightTab>[0]),
          TonightTabs,
        )
        expect(tabs?.props.views).toEqual([own])
        const contents = tabs?.props.contents as Record<string, Element>
        expect(Object.keys(contents)).toEqual([own])
        expect(contents[own]?.type).toBe(screen)
      }
    },
    60_000,
  )

  // A module that is off is not a permission somebody lacks.
  it('moves an address of a section whose module is off, as it always did', async () => {
    const modules = (on: boolean) =>
      owner.query(
        `update restro.venues set settings = jsonb_set(settings, '{modules,reservations}', $2)
          where id = $1`,
        [org.venues[0].id, JSON.stringify(on)],
      )
    await modules(false)
    await signedInWith(['venue.see', 'booking_settings.see'])
    expect(await open(VenueSettingsPage, { section: 'reservations' })).toMatch(/^\/venues\//)
    await modules(true)
  })

  // With Ordering off the hours follow the module that is on, to Reservations’ Settings.
  it('opens Hours to venue.hours where the venue takes bookings only', async () => {
    const ordering = (on: boolean) =>
      owner.query(
        `update restro.venues set settings = jsonb_set(settings, '{modules,ordering}', $2)
          where id = $1`,
        [org.venues[0].id, JSON.stringify(on)],
      )
    await ordering(false)
    await signedInWith(['venue.see', 'venue.hours'])
    const page = await open(ReservationsSettingsPage)
    if (typeof page === 'string') throw new Error(page)
    const { settings } = (page.drawn as Element).props as { settings: { section: string } }
    expect(settings.section).toBe('hours')
    expect(await draw(page.drawn)).toEqual([])
    await ordering(true)
  })

  // Last: it links a till to the venue.
  it('opens the menu source, and nothing else of General, to venue_pos.see', async () => {
    const { rows } = await owner.query<{ id: string }>(
      'select id from restro.integrations where tenant_id = $1',
      [org.tenantId],
    )
    await owner.query(
      `insert into restro.${getTableName(tillVenueLinks)} (tenant_id, integration_id, bid, name, venue_id)
       values ($1, $2, 7, 'Till', $3)`,
      [org.tenantId, rows[0]?.id, org.venues[0].id],
    )
    expect(await walk('venue_pos.see')).toEqual({
      to: '/settings',
      offered: { '/settings': ['general'] },
    })
  }, 60_000)
})
