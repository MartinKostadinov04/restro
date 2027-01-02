// The one table of who opens which venue address (#460, plan K1; #463, D157): every screen × every
// kind of visitor, through the guard every venue page calls. `venue-pages.test.ts` checks that
// each page calls it with its screen; this checks what the guard answers.

import {
  MODULES_BEFORE_THE_SWITCH,
  type PermissionKey,
  shippedRole,
  songsOffPath,
  VENUE_SCREENS,
  type VenueModules,
  type VenueScreen,
  venuePath,
} from '@restro/core'
import {
  DEFAULT_ROLE_PERMISSIONS,
  newPermissionsOfRole,
  type Permission,
} from '@restro/core/role-rows-testing'
import { type ActorFacts, loadFacts, readSongAccess } from '@restro/core/service'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { reservationsOffered } from '@/server/reservations/load'
import { requireTenant } from '@/server/session'
import { staffLandingVenue } from '@/server/tonight/landing'
import { getVenue, listVenues } from '@/server/venues'

import { nothingToOpenGuard, organizationSettingsGuard, venuePageGuard } from './venue-page-guard'
import {
  firstVenueScreen,
  mayWatchPublisher,
  nothingToOpenWords,
  offersPublishBar,
  opensNothingAt,
  opensOrganizationSettings,
  opensVenueScreen,
  SETTINGS_SEES,
  type SettingsScreenWithSees,
  screenFactsOf,
  type VenueViewer,
  venueScreenAnswer,
  venueScreensOf,
} from './venue-screen-rules'
import {
  mayOpenVenueScreen,
  mayWatchPublisherAt,
  opensScreenAt,
  organizationViewerOf,
  venueViewerOf,
} from './venue-viewer'

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('404')
  },
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`)
  },
}))
vi.mock('@/server/session', () => ({ requireTenant: vi.fn() }))
vi.mock('@/server/db', () => ({ getPool: () => ({}) }))
vi.mock('@/server/venues', () => ({ getVenue: vi.fn(), listVenues: vi.fn() }))
vi.mock('@/server/tonight/landing', () => ({ staffLandingVenue: vi.fn() }))
vi.mock('@/server/staff/team', () => ({ isTeamSignIn: async () => true }))
vi.mock('@/server/reservations/load', () => ({ reservationsOffered: vi.fn() }))
vi.mock('@restro/core/service', async (original) => ({
  ...(await original<typeof import('@restro/core/service')>()),
  loadFacts: vi.fn(),
  readSongAccess: vi.fn(),
}))

/** Every Settings screen, and what somebody who works the night alone has beside it: nothing. */
const ALL_SETTINGS: ReadonlySet<SettingsScreenWithSees> = new Set(
  Object.keys(SETTINGS_SEES) as SettingsScreenWithSees[],
)
const SERVICE = {
  menu: false,
  design: false,
  tables: false,
  settings: new Set<SettingsScreenWithSees>(),
} as const
const VENUE = 'vn_0123456789ABCDEFGHIJKL'
/** Another venue of the same organisation. */
const OTHER_VENUE = 'vn_ZYXWVUTSRQPONMLKJIHGFE'

const STAFF = DEFAULT_ROLE_PERMISSIONS.staff
const MANAGER = DEFAULT_ROLE_PERMISSIONS.manager
const without = (held: readonly Permission[], gone: Permission) => held.filter((p) => p !== gone)

/** A kind of visitor, as the guard's reads see them. */
interface Visitor {
  /** What they are for the whole organisation (D212): the Owner role, the Admin role or neither. */
  readonly role: 'owner' | 'admin' | 'member'
  /** The venue is another organisation's (row-level security hides it) or does not exist. */
  readonly otherTenant?: boolean
  readonly device?: boolean
  /** The shared device is another venue's of the organisation, not this one's. */
  readonly deviceElsewhere?: boolean
  /** What the shared device's role holds; unsaid, the role Restro ships. */
  readonly tablet?: readonly PermissionKey[]
  /** On Restro's team, on its own sign-in. */
  readonly operator?: boolean
  /** What the person's role at this venue holds, in today's permissions; none without one. */
  readonly held?: readonly Permission[]
  /** Holds `reservations.tonight` at the venue. */
  readonly reservations: boolean
  /** The venue's `settings.modules`; unsaid, as before the switch. */
  readonly modules?: Partial<VenueModules>
}

const VISITORS = {
  owner: { role: 'owner', reservations: true },
  admin: { role: 'admin', reservations: true },
  'other tenant': { role: 'owner', otherTenant: true, reservations: true },
  manager: { role: 'member', held: MANAGER, reservations: true },
  'manager without reservations.tonight': {
    role: 'member',
    held: without(MANAGER, 'reservations.tonight'),
    reservations: false,
  },
  // D157: a waiter or door host on their own phone holds Staff's rights or fewer here.
  'staff-only': { role: 'member', held: STAFF, reservations: true },
  'staff-only without reservations.tonight': {
    role: 'member',
    held: without(STAFF, 'reservations.tonight'),
    reservations: false,
  },
  'staff-only door host (reservations.tonight alone)': {
    role: 'member',
    held: ['reservations.tonight'],
    reservations: true,
  },
  // D157, S4: a member of the organisation without a role at this venue.
  'no role at the venue': { role: 'member', held: [], reservations: false },
  // A DJ (D171, #526), where the venue's song requests are off, as they are in every row here.
  'DJ (the song queue alone), song requests off': {
    role: 'member',
    held: ['songs.queue'],
    reservations: false,
  },
  'DJ (the song queue and the pause), song requests off': {
    role: 'member',
    held: ['songs.queue', 'ordering.pause'],
    reservations: false,
  },
  // Restro's team holds every right at any venue, whatever its membership says (D211).
  'Restro team': { role: 'member', operator: true, reservations: true },
  'shared device': { role: 'owner', device: true, reservations: true },
  'shared device without reservations.tonight': {
    role: 'owner',
    device: true,
    reservations: false,
  },
  // A shared device is its own venue's and no other's, whoever's account it is (D122 §7).
  'shared device of another venue': {
    role: 'owner',
    device: true,
    deviceElsewhere: true,
    reservations: true,
  },
  // #1305: a role here that opens no screen of the venue.
  'staff-only, Ordering and Reservations off': {
    role: 'member',
    held: STAFF,
    reservations: true,
    modules: { ordering: false, reservations: false },
  },
  'staff-only without reservations.tonight, Ordering off': {
    role: 'member',
    held: without(STAFF, 'reservations.tonight'),
    reservations: false,
    modules: { ordering: false },
  },
  'shared device, Ordering and Reservations off': {
    role: 'owner',
    device: true,
    reservations: true,
    modules: { ordering: false, reservations: false },
  },
  'shared device without reservations.tonight, Ordering off': {
    role: 'owner',
    device: true,
    reservations: false,
    modules: { ordering: false },
  },
  'shared device of another venue, Ordering and Reservations off': {
    role: 'owner',
    device: true,
    deviceElsewhere: true,
    reservations: true,
    modules: { ordering: false, reservations: false },
  },
  'no role at the venue, every module off': {
    role: 'member',
    held: [],
    reservations: false,
    modules: { ordering: false, reservations: false },
  },
} as const satisfies Record<string, Visitor>

/** `nothing`: the page that says there is nothing to open here (`songsOffPath`, #1265, #1305). */
type Expected = 'open' | '404' | 'nothing' | `redirect ${VenueScreen}`

const EVERY_SCREEN_OPEN: Readonly<Record<VenueScreen, Expected>> = {
  studio: 'open',
  'studio-fill': 'open',
  design: 'open',
  tables: 'open',
  'tables-print': 'open',
  tonight: 'open',
  'ordering-settings': 'open',
  reservations: 'open',
  'reservations-settings': 'open',
  // The venue's song requests are off in these rows (`MODULES_BEFORE_THE_SWITCH`): no screen, for
  // anyone, and its Settings is the same screen's half (#885).
  songs: '404',
  'songs-settings': '404',
  settings: 'open',
}

const EVERY_SCREEN_404: Readonly<Record<VenueScreen, Expected>> = {
  studio: '404',
  'studio-fill': '404',
  design: '404',
  tables: '404',
  'tables-print': '404',
  tonight: '404',
  'ordering-settings': '404',
  reservations: '404',
  'reservations-settings': '404',
  songs: '404',
  'songs-settings': '404',
  settings: '404',
}

/** Every address sends the visitor to the page that says there is nothing to open (#1305). */
const EVERY_SCREEN_NOTHING = Object.fromEntries(
  VENUE_SCREENS.map((screen) => [screen, 'nothing']),
) as Readonly<Record<VenueScreen, Expected>>

/** Only the service screens open; every other sends the visitor to `to` (D122 §7, D157). */
const serviceOnly = (
  to: VenueScreen,
  reservations: Expected = 'open',
): Readonly<Record<VenueScreen, Expected>> => ({
  studio: `redirect ${to}`,
  'studio-fill': `redirect ${to}`,
  design: `redirect ${to}`,
  tables: `redirect ${to}`,
  'tables-print': `redirect ${to}`,
  tonight: 'open',
  'ordering-settings': `redirect ${to}`,
  reservations,
  'reservations-settings': `redirect ${to}`,
  songs: '404',
  'songs-settings': '404',
  settings: `redirect ${to}`,
})

/** What each visitor gets at each address; a row per visitor, a column per screen. */
const TABLE: Readonly<Record<keyof typeof VISITORS, Readonly<Record<VenueScreen, Expected>>>> = {
  // An owner's and an admin's reach is unchanged by D157: every screen.
  owner: EVERY_SCREEN_OPEN,
  admin: EVERY_SCREEN_OPEN,
  'other tenant': EVERY_SCREEN_404,
  // More than Staff's rights: every screen, read-only where the role lacks the right (D157 leaves
  // whether a manager needs the Studio to each role's rights).
  manager: EVERY_SCREEN_OPEN,
  // Reservations' list is for whoever works the night's reservations (D141); its Settings are
  // every role's at the venue, read-only without `settings.reservations` (#325).
  'manager without reservations.tonight': { ...EVERY_SCREEN_OPEN, reservations: 'redirect studio' },
  // D157: Tonight and Reservations, nothing else; a refused screen goes to D141's first screen.
  'staff-only': serviceOnly('reservations'),
  'staff-only without reservations.tonight': serviceOnly('tonight', 'redirect tonight'),
  'staff-only door host (reservations.tonight alone)': serviceOnly('reservations'),
  // D157, S4: no screen without a role at the venue, the 404 of no venue.
  'no role at the venue': EVERY_SCREEN_404,
  // Their one screen is off with its module, and no other opens in its place: never a bill (#1243).
  // Every address says so on one small page (#1265).
  'DJ (the song queue alone), song requests off': EVERY_SCREEN_NOTHING,
  'DJ (the song queue and the pause), song requests off': EVERY_SCREEN_NOTHING,
  'staff-only, Ordering and Reservations off': EVERY_SCREEN_NOTHING,
  'staff-only without reservations.tonight, Ordering off': EVERY_SCREEN_NOTHING,
  'shared device, Ordering and Reservations off': EVERY_SCREEN_NOTHING,
  'shared device without reservations.tonight, Ordering off': EVERY_SCREEN_NOTHING,
  'shared device of another venue, Ordering and Reservations off': EVERY_SCREEN_404,
  'no role at the venue, every module off': EVERY_SCREEN_404,
  'Restro team': EVERY_SCREEN_OPEN,
  // A shared device works the night: the rest needs the person's own sign-in (D122 §7).
  'shared device': serviceOnly('tonight'),
  'shared device without reservations.tonight': serviceOnly('tonight', 'redirect tonight'),
  // Not its venue: the 404 of no venue on every screen, Tonight and Reservations included.
  'shared device of another venue': EVERY_SCREEN_404,
}

type HeldRole = ActorFacts['roles'][number]

/** Gives the sign-in of the last `visit` other facts. */
async function withFacts(changed: Partial<ActorFacts>) {
  const tenant = await requireTenant()
  vi.mocked(requireTenant).mockResolvedValue({
    ...tenant,
    facts: { ...(tenant.facts as ActorFacts), ...changed },
  })
}

/** What the one reading of the sign-in says of the visitor (`staff/facts.ts`). */
function factsOf(visitor: Visitor): ActorFacts {
  const { role, held = [] } = visitor
  const everywhere: HeldRole[] =
    role === 'owner'
      ? [{ kind: 'owner', venueId: null }]
      : role === 'admin'
        ? [{ kind: 'admin', venueId: null, keys: shippedRole('admin').permissions }]
        : []
  const here: HeldRole[] =
    held.length > 0 ? [{ kind: null, venueId: VENUE, keys: newPermissionsOfRole(held) }] : []
  return {
    tenantId: 'org_ours',
    who: { userId: 'us_1', sessionId: 'se_1' },
    team: visitor.operator === true,
    member: true,
    ended: false,
    tablet:
      visitor.device === true
        ? {
            id: 'sd_1',
            venueId: visitor.deviceElsewhere === true ? OTHER_VENUE : VENUE,
            name: 'Bar tablet',
            keys: visitor.tablet ?? shippedRole('shared_tablet').permissions,
            person: null,
          }
        : null,
    tabletStopped: false,
    person: { id: 'st_1', userId: 'us_1', name: 'Person' },
    roles: [...everywhere, ...here],
  }
}

function visit(visitor: Visitor) {
  const facts = factsOf(visitor)
  vi.mocked(requireTenant).mockResolvedValue({
    organization: { id: 'org_ours', role: visitor.role, name: 'Ours' },
    user: { id: 'us_1', email: 'person@example.com', name: 'Person' },
    sessionId: 'se_1',
    facts,
  } as unknown as Awaited<ReturnType<typeof requireTenant>>)
  vi.mocked(getVenue).mockResolvedValue(
    visitor.otherTenant === true
      ? null
      : ({
          id: VENUE,
          name: 'Club',
          slug: 'club',
          settings:
            visitor.modules === undefined
              ? undefined
              : { modules: { ...MODULES_BEFORE_THE_SWITCH, ...visitor.modules } },
        } as unknown as Awaited<ReturnType<typeof getVenue>>),
  )
  vi.mocked(loadFacts).mockResolvedValue(facts)
  vi.mocked(reservationsOffered).mockResolvedValue(visitor.reservations)
}

async function answerOf(screen: VenueScreen): Promise<string> {
  try {
    await venuePageGuard(VENUE, screen)
    return 'open'
  } catch (error) {
    return (error as Error).message
  }
}

beforeEach(() => vi.clearAllMocks())

describe('venuePageGuard: every venue address × every visitor', () => {
  it('has a row for every screen', () => {
    for (const row of Object.values(TABLE))
      expect(Object.keys(row).sort()).toEqual([...VENUE_SCREENS].sort())
  })

  for (const [name, visitor] of Object.entries(VISITORS)) {
    describe(name, () => {
      for (const screen of VENUE_SCREENS) {
        const expected = TABLE[name as keyof typeof VISITORS][screen]
        it(`${screen}: ${expected}`, async () => {
          visit(visitor)
          const answer = await answerOf(screen)
          expect(answer).toBe(
            expected === 'nothing'
              ? `redirect ${songsOffPath(VENUE)}`
              : expected.startsWith('redirect ')
                ? `redirect ${venuePath(VENUE, expected.slice('redirect '.length) as VenueScreen)}`
                : expected,
          )
        })
      }
    })
  }

  // A tablet's role is the club's to choose (D212): a "DJ booth" holds the song permissions alone.
  describe.each([true, false])(
    'a shared device with only song permissions, Ordering on: %s',
    (ordering) => {
      beforeEach(() => {
        visit({
          role: 'owner',
          device: true,
          reservations: false,
          tablet: ['songs.see', 'songs.play'],
          modules: { ordering, song_requests: true },
        })
        vi.mocked(readSongAccess).mockResolvedValue({ ok: true } as unknown as Awaited<
          ReturnType<typeof readSongAccess>
        >)
      })

      it('opens the DJ’s screen, and no other', async () => {
        expect(await answerOf('songs')).toBe('open')
        for (const screen of VENUE_SCREENS.filter((one) => one !== 'songs')) {
          const off = !ordering && ['tonight', 'ordering-settings'].includes(screen)
          expect(await answerOf(screen), screen).toBe(
            off ? '404' : `redirect ${venuePath(VENUE, 'songs')}`,
          )
        }
      })

      it('lands on it from the venue’s own address', async () => {
        // `/venues/<id>` asks the Studio's guard.
        expect(await answerOf('studio')).toBe(`redirect ${venuePath(VENUE, 'songs')}`)
      })
    },
  )

  it('reads nothing of the venue for another organisation: the 404 comes first', async () => {
    visit(VISITORS['other tenant'])
    await answerOf('settings')
    expect(reservationsOffered).not.toHaveBeenCalled()
    expect(readSongAccess).not.toHaveBeenCalled()
  })

  it('hands the open screen what it needs to draw', async () => {
    visit(VISITORS.owner)
    const context = await venuePageGuard(VENUE, 'tonight')
    expect(context.venue.id).toBe(VENUE)
    expect(context.viewer).toEqual({
      sharedDevice: false,
      venueRole: true,
      menu: true,
      design: true,
      tables: true,
      tonight: true,
      reservations: true,
      songs: false,
      settings: ALL_SETTINGS,
      songsHeld: true,
      modules: MODULES_BEFORE_THE_SWITCH,
    })
  })

  it.each(['admin', 'staff-only', 'manager', 'shared device', 'Restro team'] as const)(
    '%s: answers from what the request has read of the sign-in, with no question of its own',
    async (name) => {
      visit(VISITORS[name])
      await answerOf('studio')
      await answerOf('tonight')
      expect(loadFacts).not.toHaveBeenCalled()
    },
  )

  it('counts a role at this venue, never one at another', async () => {
    visit(VISITORS.manager)
    const keys = newPermissionsOfRole(MANAGER)
    await withFacts({ roles: [{ kind: null, venueId: OTHER_VENUE, keys }] })
    expect(await answerOf('studio')).toBe('404')
    expect(await answerOf('tonight')).toBe('404')
  })

  it('gives a membership that has ended nothing, whatever roles are left', async () => {
    visit(VISITORS.manager)
    await withFacts({ ended: true })
    expect(await answerOf('studio')).toBe('404')
    expect(await answerOf('tonight')).toBe('404')
  })
})

describe('venueScreenAnswer: an off module (D155)', () => {
  const viewer: VenueViewer = {
    sharedDevice: false,
    venueRole: true,
    menu: true,
    design: true,
    tables: true,
    tonight: true,
    reservations: true,
    songs: false,
    settings: ALL_SETTINGS,
    songsHeld: false,
    modules: MODULES_BEFORE_THE_SWITCH,
  }

  it('refuses the screens of the module that is off, and only those', () => {
    const off = { ...viewer, modules: { ...viewer.modules, reservations: false } }
    expect(venueScreenAnswer('reservations', off)).toEqual({ kind: 'not-found' })
    expect(venueScreenAnswer('reservations-settings', off)).toEqual({ kind: 'not-found' })
    expect(venueScreenAnswer('tonight', off)).toEqual({ kind: 'open' })
    const noOrdering = { ...viewer, modules: { ...viewer.modules, ordering: false } }
    expect(venueScreenAnswer('tonight', noOrdering)).toEqual({ kind: 'not-found' })
    expect(venueScreenAnswer('ordering-settings', noOrdering)).toEqual({ kind: 'not-found' })
    expect(venueScreenAnswer('studio', noOrdering)).toEqual({ kind: 'open' })
  })

  it('sends a device to Reservations without Ordering, and to nothing to open without either', () => {
    const device = { ...viewer, sharedDevice: true }
    const modules = (ordering: boolean, reservations: boolean) => ({
      ...viewer.modules,
      ordering,
      reservations,
    })
    expect(firstVenueScreen({ ...device, modules: modules(false, true) })).toBe('reservations')
    expect(venueScreenAnswer('studio', { ...device, modules: modules(false, true) })).toEqual({
      kind: 'redirect',
      to: 'reservations',
    })
    // Without the key (D141), or with both modules off, nothing is left: the page that says so (#1305).
    const keyless = { ...device, reservations: false, modules: modules(false, true) }
    expect(venueScreenAnswer(firstVenueScreen(keyless), keyless)).toEqual({
      kind: 'nothing-to-open',
    })
    const none = { ...device, modules: modules(false, false) }
    expect(venueScreenAnswer(firstVenueScreen(none), none)).toEqual({ kind: 'nothing-to-open' })
  })
})

describe('venuePageGuard: the venue’s own switch (D155, #461)', () => {
  it('reads the modules from the venue’s settings and refuses an off module’s screen', async () => {
    visit(VISITORS.owner)
    vi.mocked(getVenue).mockResolvedValue({
      id: VENUE,
      name: 'Club',
      slug: 'club',
      settings: { modules: { ordering: false, reservations: true, song_requests: false } },
    } as unknown as Awaited<ReturnType<typeof getVenue>>)
    expect(await answerOf('tonight')).toBe('404')
    expect(await answerOf('ordering-settings')).toBe('404')
    expect(await answerOf('reservations')).toBe('open')
    expect(await answerOf('studio')).toBe('open')
  })

  it('opens no module’s Settings, and so no Hours, with neither module on', async () => {
    visit(VISITORS.owner)
    vi.mocked(getVenue).mockResolvedValue({
      id: VENUE,
      name: 'Club',
      slug: 'club',
      settings: { modules: { ordering: false, reservations: false, song_requests: false } },
    } as unknown as Awaited<ReturnType<typeof getVenue>>)
    for (const screen of ['ordering-settings', 'reservations-settings', 'tonight', 'reservations'])
      expect(await answerOf(screen as VenueScreen), screen).toBe('404')
    expect(await answerOf('settings')).toBe('open')
  })
})

describe('venueScreenAnswer: a staff-only sign-in (D157)', () => {
  const staff: VenueViewer = {
    sharedDevice: false,
    venueRole: true,
    ...SERVICE,
    tonight: true,
    reservations: true,
    songs: false,
    songsHeld: false,
    modules: MODULES_BEFORE_THE_SWITCH,
  }
  const modules = (ordering: boolean, reservations: boolean) => ({
    ...MODULES_BEFORE_THE_SWITCH,
    ordering,
    reservations,
  })

  it('lands as D141 says: Reservations where they work them, else Tonight', () => {
    expect(firstVenueScreen(staff)).toBe('reservations')
    expect(firstVenueScreen({ ...staff, reservations: false })).toBe('tonight')
    expect(firstVenueScreen({ ...staff, modules: modules(true, false) })).toBe('tonight')
  })

  it('goes to Tonight from the Studio when Reservations is off', () => {
    expect(venueScreenAnswer('studio', { ...staff, modules: modules(true, false) })).toEqual({
      kind: 'redirect',
      to: 'tonight',
    })
  })

  it('goes to Reservations from the Studio when Ordering is off', () => {
    expect(venueScreenAnswer('settings', { ...staff, modules: modules(false, true) })).toEqual({
      kind: 'redirect',
      to: 'reservations',
    })
  })

  it('gets the page that says so, never a loop, with no service screen left (#1305)', () => {
    const none = [
      { ...staff, modules: modules(false, false) },
      { ...staff, reservations: false, modules: modules(false, true) },
    ]
    for (const viewer of none) {
      expect(venueScreensOf(viewer)).toEqual([])
      for (const screen of VENUE_SCREENS)
        expect(venueScreenAnswer(screen, viewer), screen).toEqual({ kind: 'nothing-to-open' })
    }
  })

  it('opens nothing at all without a role', () => {
    const noRole = { ...staff, venueRole: false }
    expect(venueScreensOf(noRole)).toEqual([])
    expect(venueScreenAnswer('tonight', noRole)).toEqual({ kind: 'not-found' })
  })
})

describe('venueScreenAnswer: the DJ’s screen (D171, #526)', () => {
  const on = { ...MODULES_BEFORE_THE_SWITCH, song_requests: true }
  const manager: VenueViewer = {
    sharedDevice: false,
    venueRole: true,
    menu: true,
    design: true,
    tables: true,
    tonight: true,
    reservations: true,
    songs: true,
    settings: ALL_SETTINGS,
    songsHeld: false,
    modules: on,
  }
  // The role a venue gives its DJ: the song queue and the pause its door reuses, nothing else.
  const dj: VenueViewer = {
    ...manager,
    ...SERVICE,
    tonight: false,
    reservations: false,
    songsHeld: true,
  }

  it('opens for a role holding the song queue, beside every other screen it holds', () => {
    expect(venueScreenAnswer('songs', manager)).toEqual({ kind: 'open' })
    expect(venueScreenAnswer('tonight', manager)).toEqual({ kind: 'open' })
  })

  it('is refused without the right (the person’s first screen) and the 404 with the module off', () => {
    expect(venueScreenAnswer('songs', { ...manager, songs: false })).toEqual({
      kind: 'redirect',
      to: 'studio',
    })
    expect(venueScreenAnswer('songs', { ...manager, modules: MODULES_BEFORE_THE_SWITCH })).toEqual({
      kind: 'not-found',
    })
  })

  it('opens that screen and no other for a DJ-only sign-in: it never reads a bill', () => {
    expect(venueScreensOf(dj)).toEqual(['songs'])
    expect(firstVenueScreen(dj)).toBe('songs')
    for (const screen of VENUE_SCREENS.filter((one) => one !== 'songs'))
      expect(venueScreenAnswer(screen, dj), screen).toEqual({ kind: 'redirect', to: 'songs' })
  })

  it('does the same for the booth’s own shared device, and for no other venue’s', () => {
    const device = { ...dj, sharedDevice: true }
    expect(venueScreensOf(device)).toEqual(['songs'])
    expect(venueScreenAnswer('tonight', device)).toEqual({ kind: 'redirect', to: 'songs' })
    expect(venueScreensOf({ ...device, venueRole: false })).toEqual([])
  })

  it('gets the page that says so, on every screen, when the module goes off under a DJ (#1265)', () => {
    const off = { ...dj, modules: MODULES_BEFORE_THE_SWITCH }
    expect(opensNothingAt(off)).toBe(true)
    expect(nothingToOpenWords(off)).toBe('songs-off')
    for (const screen of VENUE_SCREENS)
      expect(venueScreenAnswer(screen, off), screen).toEqual({ kind: 'nothing-to-open' })
  })

  it('gives that page to nobody who opens a screen, or has no role here (#1265, #1305)', () => {
    const off = { ...dj, modules: MODULES_BEFORE_THE_SWITCH }
    const others: Readonly<Record<string, VenueViewer>> = {
      'the DJ with the module on': dj,
      'a DJ with no role at this venue': { ...off, venueRole: false },
      'a role that holds more than the DJ’s own rights': { ...off, menu: true },
      'a staff-only sign-in': { ...off, tonight: true, songsHeld: false },
    }
    for (const [name, viewer] of Object.entries(others)) {
      expect(opensNothingAt(viewer), name).toBe(false)
      for (const screen of VENUE_SCREENS)
        expect(venueScreenAnswer(screen, viewer).kind, `${name}: ${screen}`).not.toBe(
          'nothing-to-open',
        )
    }
  })

  it('reads the DJ’s rights from the role, as the member', async () => {
    const visitWith = (held: readonly Permission[]) => {
      visit({ role: 'member', reservations: false, held })
      vi.mocked(getVenue).mockResolvedValue({
        id: VENUE,
        name: 'Club',
        slug: 'club',
        settings: { modules: { ordering: false, reservations: false, song_requests: true } },
      } as unknown as Awaited<ReturnType<typeof getVenue>>)
      vi.mocked(readSongAccess).mockResolvedValue({
        ok: true,
        access: { permissions: held },
      } as unknown as Awaited<ReturnType<typeof readSongAccess>>)
    }
    visitWith(['songs.queue', 'ordering.pause'])
    expect(await answerOf('songs')).toBe('open')
    expect(readSongAccess).toHaveBeenCalledWith(expect.anything(), {
      tenantId: 'org_ours',
      venueId: VENUE,
      actor: { kind: 'user', userId: 'us_1', sessionId: 'se_1' },
      facts: expect.objectContaining({ tenantId: 'org_ours' }),
    })
    expect(await answerOf('studio')).toBe(`redirect ${venuePath(VENUE, 'songs')}`)
    // Staff's rights beside the queue are the floor's and the booth's, not the office's (D212).
    visitWith(['songs.queue', 'tables.open_close'])
    expect(await answerOf('studio')).toBe(`redirect ${venuePath(VENUE, 'songs')}`)
    // Anything beyond the two: the Studio stays open.
    visitWith(['songs.queue', 'log.view'])
    expect(await answerOf('studio')).toBe('open')
  })

  it('is a DJ-only sign-in with the module off too, and has no songs screen then (#1243)', async () => {
    const person = { tenantId: 'org_ours', userId: 'us_1', sessionId: 'se_1' }
    visit({ role: 'member', held: ['songs.queue'], reservations: false })
    const viewer = await venueViewerOf(person, { id: VENUE }, null, false)
    expect(viewer).toMatchObject({ songs: false, songsHeld: true, menu: false, venueRole: true })
    expect(venueScreensOf(viewer)).toEqual([])
    expect(readSongAccess).not.toHaveBeenCalled()
  })

  it('never makes an owner, an admin or Restro’s team a DJ-only sign-in (#1243)', async () => {
    // Restro's team may hold a DJ's role at the venue as well: its own reach stays.
    visit({ role: 'member', operator: true, held: ['songs.queue'], reservations: false })
    vi.mocked(readSongAccess).mockResolvedValue({
      ok: true,
      access: { permissions: ['songs.queue'] },
    } as unknown as Awaited<ReturnType<typeof readSongAccess>>)
    const person = { tenantId: 'org_ours', userId: 'us_1', sessionId: 'se_1' }
    for (const song_requests of [false, true]) {
      const settings = { modules: { ordering: true, reservations: true, song_requests } }
      const viewer = await venueViewerOf(person, { id: VENUE, settings }, null, true)
      expect(viewer).toMatchObject({ songs: song_requests, menu: true })
      expect(opensVenueScreen('tonight', viewer)).toBe(true)
    }
  })
})

describe('the venue’s own address, over every mix of what a role sees and of the modules', () => {
  const both = [false, true] as const
  const mixes = both.flatMap((sharedDevice) =>
    both.flatMap((venueRole) =>
      [ALL_SETTINGS, SERVICE.settings].flatMap((settings) =>
        both.flatMap((songsHeld) =>
          both.flatMap((menu) =>
            both.flatMap((design) =>
              both.flatMap((tables) =>
                both.flatMap((tonight) =>
                  both.flatMap((reservations) =>
                    both.flatMap((songs) =>
                      both.flatMap((ordering) =>
                        both.flatMap((reservationsOn) =>
                          both.map(
                            (song_requests): VenueViewer => ({
                              sharedDevice,
                              venueRole,
                              settings,
                              songsHeld,
                              menu,
                              design,
                              tables,
                              tonight,
                              reservations,
                              songs,
                              modules: { ordering, reservations: reservationsOn, song_requests },
                            }),
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  )

  it('opens a screen for whoever opens one, and never a 404', () => {
    // Design is the menu's too (`venueViewerOf`): no viewer has it without the Studio.
    const possible = mixes.filter((viewer) => viewer.menu || !viewer.design)
    expect(possible).toHaveLength((2 ** 13 * 3) / 4)
    for (const viewer of possible) {
      const opened = venueScreensOf(viewer)
      if (opened.length === 0) continue
      const answer = venueScreenAnswer('studio', viewer)
      const lands =
        answer.kind === 'redirect' ? answer.to : answer.kind === 'open' ? 'studio' : null
      expect(opened, JSON.stringify(viewer)).toContain(lands)
    }
  })
})

describe('venueScreensOf: what the sidebar lists is what the guard opens', () => {
  it('lists, for every visitor, exactly the screens the guard answers open', () => {
    const viewers: VenueViewer[] = []
    for (const sharedDevice of [false, true])
      for (const venueRole of [false, true])
        for (const beside of [false, true])
          for (const reservations of [false, true])
            for (const ordering of [false, true])
              for (const reservationsOn of [false, true])
                for (const [songs, songsHeld, songsOn] of [
                  [false, false, false],
                  [true, false, true],
                  [true, true, true],
                  // A DJ's rights with the module off: the screen is not there for anyone.
                  [true, true, false],
                ] as const)
                  viewers.push({
                    sharedDevice,
                    venueRole,
                    menu: beside,
                    design: beside,
                    tables: beside,
                    settings: beside ? ALL_SETTINGS : SERVICE.settings,
                    tonight: true,
                    reservations,
                    songs,
                    songsHeld,
                    modules: {
                      ...MODULES_BEFORE_THE_SWITCH,
                      ordering,
                      reservations: reservationsOn,
                      song_requests: songsOn,
                    },
                  })
    for (const viewer of viewers) {
      const listed = venueScreensOf(viewer)
      for (const screen of VENUE_SCREENS) {
        const open = venueScreenAnswer(screen, viewer).kind === 'open'
        expect(listed.includes(screen), `${screen} ${JSON.stringify(viewer)}`).toBe(open)
        expect(opensVenueScreen(screen, viewer)).toBe(open)
      }
    }
  })
})

describe('nothingToOpenGuard: the page that says there is nothing to open (#1265, #1305)', () => {
  const DJ = 'DJ (the song queue alone), song requests off'
  const DJ_WITH_THE_PAUSE = 'DJ (the song queue and the pause), song requests off'
  const DJS = [DJ, DJ_WITH_THE_PAUSE] as const

  /** The venue with these settings; a DJ then reads their queue's right where the module is on. */
  function venueWith(settings: unknown, held: readonly Permission[] = ['songs.queue']) {
    vi.mocked(getVenue).mockResolvedValue({
      id: VENUE,
      name: 'Club',
      slug: 'club',
      settings,
    } as unknown as Awaited<ReturnType<typeof getVenue>>)
    vi.mocked(readSongAccess).mockResolvedValue({
      ok: true,
      access: { permissions: held },
    } as unknown as Awaited<ReturnType<typeof readSongAccess>>)
  }

  async function answerOfPage(): Promise<string> {
    try {
      const { venueId, words } = await nothingToOpenGuard(VENUE)
      return `open ${venueId} ${words}`
    } catch (error) {
      return (error as Error).message
    }
  }

  const OFF = { ordering: true, reservations: true, song_requests: false }
  const ON = { ...OFF, song_requests: true }

  /** Who the page answers, and in which words; everybody else is sent on. */
  const TOLD: Partial<Record<keyof typeof VISITORS, 'songs-off' | 'nothing'>> = {
    [DJ]: 'songs-off',
    [DJ_WITH_THE_PAUSE]: 'songs-off',
    'staff-only, Ordering and Reservations off': 'nothing',
    'staff-only without reservations.tonight, Ordering off': 'nothing',
    'shared device, Ordering and Reservations off': 'nothing',
    'shared device without reservations.tonight, Ordering off': 'nothing',
  }

  for (const [name, visitor] of Object.entries(VISITORS)) {
    const words = TOLD[name as keyof typeof VISITORS]
    const expected = words
      ? `open ${VENUE} ${words}`
      : name === 'other tenant'
        ? '404'
        : // Everyone else goes to the venue's own address, which answers them as it always does.
          `redirect ${venuePath(VENUE)}`
    it(`${name}: ${expected}`, async () => {
      visit(visitor)
      expect(await answerOfPage()).toBe(expected)
    })
  }

  it.each(DJS)('says so with access to song requests and without: %s', async (name) => {
    for (const song_requests of [true, false]) {
      visit(VISITORS[name])
      venueWith({ modules: OFF, modules_opened: { ...OFF, song_requests } })
      expect(await answerOfPage()).toBe(`open ${VENUE} songs-off`)
      expect(await answerOf('songs')).toBe(`redirect ${songsOffPath(VENUE)}`)
    }
  })

  it.each(DJS)('leads back to the queue once the owner switches them on: %s', async (name) => {
    visit(VISITORS[name])
    venueWith({ modules: ON })
    expect(await answerOfPage()).toBe(`redirect ${venuePath(VENUE)}`)
    expect(await answerOf('studio')).toBe(`redirect ${venuePath(VENUE, 'songs')}`)
    expect(await answerOf('songs')).toBe('open')
  })

  it('is the 404 of no venue for another organisation, and reads nothing of the venue', async () => {
    visit({ ...VISITORS[DJ], otherTenant: true })
    expect(await answerOfPage()).toBe('404')
    expect(reservationsOffered).not.toHaveBeenCalled()
    expect(readSongAccess).not.toHaveBeenCalled()
  })

  it('never loops: every way in ends on a page, a screen or the 404, for every visitor', async () => {
    /** The address `to` answers with: null where it draws, '404', or where it sends the person. */
    async function next(address: string): Promise<string | null> {
      const answer = await (async () => {
        if (address === '/settings') {
          try {
            await organizationSettingsGuard()
            return 'open'
          } catch (error) {
            return (error as Error).message
          }
        }
        if (address === songsOffPath(VENUE)) return answerOfPage()
        // The venue's own address asks the Studio's guard, which is where it sends a plain link;
        // `/venues` sends a sign-in with one venue to that address.
        const screen = VENUE_SCREENS.find((one) => venuePath(VENUE, one) === address) ?? 'studio'
        return answerOf(screen)
      })()
      if (answer === '404') return null
      return answer.startsWith('redirect ') ? answer.slice('redirect '.length) : null
    }

    const starts = [
      venuePath(VENUE),
      songsOffPath(VENUE),
      '/settings',
      ...VENUE_SCREENS.map((screen) => venuePath(VENUE, screen)),
    ]
    for (const [name, visitor] of Object.entries(VISITORS)) {
      for (const modules of [OFF, ON, MODULES_BEFORE_THE_SWITCH]) {
        visit(visitor)
        const own = (visitor as Visitor).modules
        venueWith({ modules: { ...modules, ...own } }, (visitor as Visitor).held ?? [])
        if ((visitor as Visitor).otherTenant) vi.mocked(getVenue).mockResolvedValue(null)
        vi.mocked(listVenues).mockResolvedValue([{ id: VENUE }] as unknown as Awaited<
          ReturnType<typeof listVenues>
        >)
        vi.mocked(staffLandingVenue).mockResolvedValue(VENUE)
        for (const start of starts) {
          const seen: string[] = []
          for (let at: string | null = start; at !== null; at = await next(at)) {
            expect(seen, `${name} from ${start}`).not.toContain(at)
            seen.push(at)
          }
          if (name === DJ && !modules.song_requests)
            expect(seen.at(-1), start).toBe(songsOffPath(VENUE))
        }
      }
    }
  })
})

describe('mayOpenVenueScreen: the guard’s rule for the actions behind a screen (D157)', () => {
  const person = { tenantId: 'org_ours', userId: 'us_1', sessionId: 'se_1' }

  it.each([
    ['owner', true],
    ['admin', true],
    ['manager', true],
    ['Restro team', true],
    ['staff-only', false],
    ['staff-only door host (reservations.tonight alone)', false],
    ['no role at the venue', false],
    ['shared device', false],
    ['other tenant', false],
  ] as const)('%s: the Studio %s', async (name, opens) => {
    const visitor: Visitor = VISITORS[name]
    visit(visitor)
    expect(await mayOpenVenueScreen(person, VENUE, 'studio')).toBe(opens)
  })

  it('a staff-only sign-in still opens its service screens', async () => {
    visit(VISITORS['staff-only'])
    expect(await mayOpenVenueScreen(person, VENUE, 'tonight')).toBe(true)
    expect(await mayOpenVenueScreen(person, VENUE, 'reservations')).toBe(true)
    expect(await mayOpenVenueScreen(person, VENUE, 'settings')).toBe(false)
  })

  it.each([
    'DJ (the song queue alone), song requests off',
    'DJ (the song queue and the pause), song requests off',
  ] as const)(
    'refuses the actions behind every screen, the page or not: %s (#1265)',
    async (name) => {
      visit(VISITORS[name])
      for (const screen of VENUE_SCREENS)
        expect(await mayOpenVenueScreen(person, VENUE, screen), screen).toBe(false)
    },
  )
})

describe('opensScreenAt: one screen’s answer reads only that screen’s facts (#1203, #1243)', () => {
  const person = { tenantId: 'org_ours', userId: 'us_1', sessionId: 'se_1' }
  const bools = [false, true] as const

  it('no screen’s answer changes with a fact that is not read for it, for any viewer', () => {
    const viewers: VenueViewer[] = []
    for (const sharedDevice of bools)
      for (const venueRole of bools)
        for (const beside of bools)
          for (const songsHeld of bools)
            for (const ordering of bools)
              for (const reservationsOn of bools)
                for (const song_requests of bools)
                  viewers.push({
                    sharedDevice,
                    venueRole,
                    menu: beside,
                    design: beside,
                    tables: beside,
                    settings: beside ? ALL_SETTINGS : SERVICE.settings,
                    tonight: true,
                    reservations: false,
                    songs: false,
                    songsHeld,
                    modules: { ordering, reservations: reservationsOn, song_requests },
                  })
    for (const fact of ['reservations', 'songs'] as const) {
      for (const screen of VENUE_SCREENS) {
        const matters = viewers.some((viewer) =>
          bools.some((other) => {
            const beside = { ...viewer, reservations: other, songs: other }
            return (
              opensVenueScreen(screen, { ...beside, [fact]: true }) !==
              opensVenueScreen(screen, { ...beside, [fact]: false })
            )
          }),
        )
        // Both ways: what is skipped never matters, and what is read is not read for nothing.
        expect(screenFactsOf(screen)[fact], `${fact} for ${screen}`).toBe(matters)
      }
    }
  })

  it.each(['owner', 'staff-only', 'manager', 'shared device', 'no role at the venue'] as const)(
    '%s: Tonight reads neither the reservations nor the song rights',
    async (name) => {
      const visitor: Visitor = VISITORS[name]
      visit(visitor)
      const settings = { modules: { ordering: true, reservations: true, song_requests: true } }
      const opens = await opensScreenAt(person, { id: VENUE, settings }, 'tonight')
      expect(opens).toBe(TABLE[name].tonight === 'open')
      expect(reservationsOffered).not.toHaveBeenCalled()
      expect(readSongAccess).not.toHaveBeenCalled()
    },
  )

  it('reads nothing where the screen’s module is off', async () => {
    visit(VISITORS['staff-only'])
    const settings = { modules: { ordering: false, reservations: true, song_requests: true } }
    const venue = { id: VENUE, settings }
    expect(await opensScreenAt(person, venue, 'tonight')).toBe(false)
    expect(loadFacts).not.toHaveBeenCalled()
  })

  it('reads the one fact a screen does use', async () => {
    visit(VISITORS['staff-only without reservations.tonight'])
    const venue = { id: VENUE }
    expect(await opensScreenAt(person, venue, 'reservations')).toBe(false)
    expect(reservationsOffered).toHaveBeenCalledTimes(1)
    expect(readSongAccess).not.toHaveBeenCalled()
  })
})

describe('mayWatchPublisherAt: who the venue header’s publish read answers (#1203)', () => {
  const person = { tenantId: 'org_ours', userId: 'us_1', sessionId: 'se_1' }

  it.each([
    ['owner', true],
    ['admin', true],
    ['manager', true],
    ['Restro team', true],
    // A staff-only sign-in with Reservations: the venue frame draws the header there.
    ['staff-only', true],
    ['staff-only door host (reservations.tonight alone)', true],
    // Staff with neither the Studio nor Reservations has Tonight alone, which draws no header.
    ['staff-only without reservations.tonight', false],
    ['no role at the venue', false],
    ['shared device', false],
    ['shared device without reservations.tonight', false],
    ['shared device of another venue', false],
    ['other tenant', false],
  ] as const)('%s: %s', async (name, watches) => {
    const visitor: Visitor = VISITORS[name]
    visit(visitor)
    expect(await mayWatchPublisherAt(person, VENUE)).toBe(watches)
  })

  it('the venue frame draws its bar on the screens the watcher is for, and nowhere else', () => {
    const owner: VenueViewer = {
      sharedDevice: false,
      venueRole: true,
      menu: true,
      design: true,
      tables: true,
      tonight: true,
      reservations: true,
      songs: false,
      settings: ALL_SETTINGS,
      songsHeld: false,
      modules: MODULES_BEFORE_THE_SWITCH,
    }
    expect(offersPublishBar('studio', owner)).toBe(true)
    expect(offersPublishBar('reservations', owner)).toBe(true)
    expect(offersPublishBar('tonight', owner)).toBe(false)
    expect(offersPublishBar('songs', owner)).toBe(false)
    expect(offersPublishBar('studio', { ...owner, sharedDevice: true })).toBe(false)
    expect(mayWatchPublisher(owner)).toBe(true)
    const staff = { ...owner, ...SERVICE }
    expect(mayWatchPublisher(staff)).toBe(true)
    expect(mayWatchPublisher({ ...staff, reservations: false })).toBe(false)
    expect(mayWatchPublisher({ ...owner, sharedDevice: true })).toBe(false)
  })
})

describe('opensOrganizationSettings: the organisation’s Settings (D157)', () => {
  const person = { sharedDevice: false, ofOrganization: false }

  it('opens them for a permission of the organisation, never to a shared device', () => {
    expect(opensOrganizationSettings({ ...person, ofOrganization: true, serviceOnlyAt: [] })).toBe(
      true,
    )
    for (const ofOrganization of [false, true])
      expect(
        opensOrganizationSettings({ sharedDevice: true, ofOrganization, serviceOnlyAt: [] }),
        `ofOrganization ${ofOrganization}`,
      ).toBe(false)
  })

  it('refuses a sign-in that only works the night at every venue where it holds a role', () => {
    expect(opensOrganizationSettings({ ...person, serviceOnlyAt: [true] })).toBe(false)
    expect(opensOrganizationSettings({ ...person, serviceOnlyAt: [true, true] })).toBe(false)
    // More than that at one venue: a manager there.
    expect(opensOrganizationSettings({ ...person, serviceOnlyAt: [true, false] })).toBe(true)
    expect(opensOrganizationSettings({ ...person, serviceOnlyAt: [false] })).toBe(true)
  })

  it('refuses a member with no role at any venue', () => {
    expect(opensOrganizationSettings({ ...person, serviceOnlyAt: [] })).toBe(false)
  })

  // The admin frame draws the sidebar's row from the venues it read, by the same rule (#1254).
  it('counts Staff and a DJ alike, from what each venue’s viewer says', () => {
    const role = { venueRole: true, menu: true, tables: true, settings: ALL_SETTINGS }
    const staff = { ...role, ...SERVICE }
    const dj = { ...role, ...SERVICE }
    const none = { ...role, venueRole: false }
    const opens = (...atVenues: (typeof role)[]) =>
      opensOrganizationSettings(organizationViewerOf(false, atVenues))
    expect(opens(staff)).toBe(false)
    expect(opens(dj)).toBe(false)
    expect(opens(dj, staff, none)).toBe(false)
    expect(opens(none)).toBe(false)
    expect(opens(dj, role)).toBe(true)
    expect(opensOrganizationSettings(organizationViewerOf(true, [dj]))).toBe(true)
  })
})

describe('organizationSettingsGuard: every page of the organisation’s Settings (D157)', () => {
  async function answer(): Promise<string> {
    try {
      await organizationSettingsGuard()
      return 'open'
    } catch (error) {
      return (error as Error).message
    }
  }

  function atVenues(visitor: Visitor, landing: string | null = VENUE) {
    visit(visitor)
    vi.mocked(listVenues).mockResolvedValue([
      { id: VENUE },
      { id: OTHER_VENUE },
    ] as unknown as Awaited<ReturnType<typeof listVenues>>)
    vi.mocked(staffLandingVenue).mockResolvedValue(landing)
  }

  /** What the person's role holds at each venue, where the two differ. */
  function holdsAt(held: Readonly<Record<string, readonly Permission[]>>) {
    return withFacts({
      roles: Object.entries(held).map(([venueId, permissions]) => ({
        kind: null,
        venueId,
        keys: newPermissionsOfRole(permissions),
      })),
    })
  }

  it.each([
    ['owner', 'open'],
    ['admin', 'open'],
    ['Restro team', 'open'],
    ['manager', 'open'],
    // No role at any venue: the 404 of no venue, never the venues' POS connections.
    ['no role at the venue', '404'],
  ] as const)('%s: %s', async (name, expected) => {
    atVenues(VISITORS[name])
    expect(await answer()).toBe(expected)
  })

  it('sends a staff-only sign-in to its venue’s first screen', async () => {
    atVenues(VISITORS['staff-only'])
    expect(await answer()).toBe(`redirect ${venuePath(VENUE)}`)
  })

  it('gives a staff-only sign-in with no one venue the 404', async () => {
    atVenues(VISITORS['staff-only'], null)
    expect(await answer()).toBe('404')
  })

  // The DJ's account is the booth's (D157, D171): the sign-in, the venues and the venues' POS
  // connections in there are not theirs, whether the venue's song requests are on or off (#1254).
  it.each([
    'DJ (the song queue alone), song requests off',
    'DJ (the song queue and the pause), song requests off',
  ] as const)(
    'sends a DJ-only sign-in to its venue, and gives it the 404 with no one venue: %s',
    async (name) => {
      atVenues(VISITORS[name])
      expect(await answer()).toBe(`redirect ${venuePath(VENUE)}`)
      atVenues(VISITORS[name], null)
      expect(await answer()).toBe('404')
    },
  )

  it('refuses a sign-in that is a DJ at one venue and Staff at the other (#1254)', async () => {
    atVenues(VISITORS['staff-only'], null)
    await holdsAt({ [VENUE]: ['songs.queue'], [OTHER_VENUE]: STAFF })
    expect(await answer()).toBe('404')
  })

  it('opens them to a DJ at one venue who is a manager at the other (#1254)', async () => {
    atVenues(VISITORS.manager)
    await holdsAt({ [VENUE]: ['songs.queue'], [OTHER_VENUE]: MANAGER })
    expect(await answer()).toBe('open')
  })

  it('sends a shared device to its own venue (#467)', async () => {
    atVenues(VISITORS['shared device'])
    expect(await answer()).toBe(`redirect ${venuePath(VENUE)}`)
  })

  it('sends a shared device of another venue to that venue, whoever’s account it is', async () => {
    atVenues(VISITORS['shared device of another venue'])
    expect(await answer()).toBe(`redirect ${venuePath(OTHER_VENUE)}`)
  })

  it('never sends a member with no role anywhere to a venue', async () => {
    atVenues(VISITORS['no role at the venue'])
    expect(await answer()).toBe('404')
    expect(staffLandingVenue).not.toHaveBeenCalled()
  })

  it('knows a member’s role at every venue from what the request has read of the sign-in', async () => {
    atVenues(VISITORS['staff-only'])
    await holdsAt({ [OTHER_VENUE]: MANAGER })
    expect(await answer()).toBe('open')
    expect(loadFacts).not.toHaveBeenCalled()
  })
})

describe('venueViewerOf: the reservations read once for every venue (#467)', () => {
  const person = { tenantId: 'org_ours', userId: 'us_1', sessionId: 'se_1' }

  it('takes the answer from the set it is given and asks no venue on its own', async () => {
    const offered = new Set([VENUE])
    expect((await venueViewerOf(person, { id: VENUE }, null, true, offered)).reservations).toBe(
      true,
    )
    expect(
      (await venueViewerOf(person, { id: OTHER_VENUE }, null, true, offered)).reservations,
    ).toBe(false)
    expect(reservationsOffered).not.toHaveBeenCalled()
  })

  it('still asks the venue itself when no set is given', async () => {
    vi.mocked(reservationsOffered).mockResolvedValue(true)
    expect((await venueViewerOf(person, { id: VENUE }, null, true)).reservations).toBe(true)
    expect(reservationsOffered).toHaveBeenCalledTimes(1)
  })
})

describe('opensNothingAt: a role here and no screen (#1305)', () => {
  const off = { ordering: false, reservations: false, song_requests: false }
  const staff: VenueViewer = {
    sharedDevice: false,
    venueRole: true,
    ...SERVICE,
    tonight: true,
    reservations: true,
    songs: false,
    songsHeld: false,
    modules: off,
  }

  it('is true for a staff-only sign-in and a shared device with nothing on', () => {
    expect(opensNothingAt(staff)).toBe(true)
    expect(opensNothingAt({ ...staff, sharedDevice: true })).toBe(true)
  })

  it('is true with Reservations on for a role that may not work them, Ordering off', () => {
    const on = { ...off, reservations: true }
    expect(opensNothingAt({ ...staff, reservations: false, modules: on })).toBe(true)
    expect(opensNothingAt({ ...staff, modules: on })).toBe(false)
  })

  it('is never true without a role here', () => {
    expect(opensNothingAt({ ...staff, venueRole: false })).toBe(false)
    expect(opensNothingAt({ ...staff, venueRole: false, sharedDevice: true })).toBe(false)
  })

  it('is never true for an owner, an admin, Restro’s team or a manager: the menu stays theirs', () => {
    expect(opensNothingAt({ ...staff, menu: true })).toBe(false)
  })

  it('says song requests are off to a DJ’s own sign-in alone', () => {
    const dj = { ...staff, tonight: false, reservations: false, songsHeld: true }
    expect(nothingToOpenWords(dj)).toBe('songs-off')
    // A shared tablet belongs to nobody, whoever's account it is.
    expect(nothingToOpenWords({ ...dj, sharedDevice: true })).toBe('nothing')
    expect(nothingToOpenWords(staff)).toBe('nothing')
    // The module on and nothing to open all the same: "off" would be untrue.
    expect(nothingToOpenWords({ ...dj, modules: { ...off, song_requests: true } })).toBe('nothing')
  })
})
