// The one table of who opens which venue address (#460, plan K1): every screen × every kind of
// visitor, through the guard every venue page calls. `venue-pages.test.ts` checks that
// each page calls it with its screen; this checks what the guard answers.
import { MODULES_BEFORE_THE_SWITCH, VENUE_SCREENS, type VenueScreen, venuePath } from '@restro/core'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { reservationsOffered } from '@/server/reservations/load'
import { sharedDeviceOf } from '@/server/staff/shared-device'
import { staffLandingVenue } from '@/server/tonight/landing'
import { getVenue } from '@/server/venues'

import { venuePageGuard } from './venue-page-guard'
import { firstVenueScreen, venueScreenAnswer } from './venue-screen-rules'

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('404')
  },
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`)
  },
}))
vi.mock('@/server/session', () => ({
  requireTenant: vi.fn(async () => ({
    organization: { id: 'org_ours', role: 'owner', name: 'Ours' },
    user: { id: 'us_1', email: 'owner@example.com', name: 'Owner' },
    sessionId: 'se_1',
  })),
}))
vi.mock('@/server/venues', () => ({ getVenue: vi.fn() }))
vi.mock('@/server/staff/shared-device', () => ({ sharedDeviceOf: vi.fn() }))
vi.mock('@/server/reservations/load', () => ({ reservationsOffered: vi.fn() }))
vi.mock('@/server/tonight/landing', () => ({ staffLandingVenue: vi.fn() }))

const VENUE = 'vn_0123456789ABCDEFGHIJKL'

/** A kind of visitor, as the guard's reads see them. */
interface Visitor {
  /** The venue is another organisation's (row-level security hides it) or does not exist. */
  readonly otherTenant?: boolean
  readonly device?: boolean
  readonly staffOnly?: boolean
  /** Holds `reservations.tonight` at the venue. */
  readonly reservations: boolean
}

const VISITORS = {
  owner: { reservations: true },
  'other tenant': { otherTenant: true, reservations: true },
  'shared device': { device: true, reservations: true },
  'shared device without reservations.tonight': { device: true, reservations: false },
  'staff-only': { staffOnly: true, reservations: true },
  'no reservations.tonight': { reservations: false },
} as const satisfies Record<string, Visitor>

type Expected = 'open' | '404' | `redirect ${VenueScreen}`

/** What each visitor gets at each address; a row per visitor, a column per screen. */
const TABLE: Readonly<Record<keyof typeof VISITORS, Readonly<Record<VenueScreen, Expected>>>> = {
  owner: {
    studio: 'open',
    design: 'open',
    tables: 'open',
    'tables-print': 'open',
    tonight: 'open',
    'ordering-settings': 'open',
    reservations: 'open',
    'reservations-settings': 'open',
    settings: 'open',
  },
  'other tenant': {
    studio: '404',
    design: '404',
    tables: '404',
    'tables-print': '404',
    tonight: '404',
    'ordering-settings': '404',
    reservations: '404',
    'reservations-settings': '404',
    settings: '404',
  },
  // A shared device works the night: the rest needs the person's own sign-in (D122 §7).
  'shared device': {
    studio: 'redirect tonight',
    design: 'redirect tonight',
    tables: 'redirect tonight',
    'tables-print': 'redirect tonight',
    tonight: 'open',
    'ordering-settings': 'redirect tonight',
    reservations: 'open',
    'reservations-settings': 'redirect tonight',
    settings: 'redirect tonight',
  },
  'shared device without reservations.tonight': {
    studio: 'redirect tonight',
    design: 'redirect tonight',
    tables: 'redirect tonight',
    'tables-print': 'redirect tonight',
    tonight: 'open',
    'ordering-settings': 'redirect tonight',
    reservations: 'redirect tonight',
    'reservations-settings': 'redirect tonight',
    settings: 'redirect tonight',
  },
  // Today a staff-only sign-in opens what a member opens; D157 (#463) closes the Studio and every
  // Settings to them, and changes this row.
  'staff-only': {
    studio: 'open',
    design: 'open',
    tables: 'open',
    'tables-print': 'open',
    tonight: 'open',
    'ordering-settings': 'open',
    reservations: 'open',
    'reservations-settings': 'open',
    settings: 'open',
  },
  // Reservations' list is for whoever works the night's reservations (D141); its Settings are
  // every role's, read-only without `settings.reservations` (#325).
  'no reservations.tonight': {
    studio: 'open',
    design: 'open',
    tables: 'open',
    'tables-print': 'open',
    tonight: 'open',
    'ordering-settings': 'open',
    reservations: 'redirect studio',
    'reservations-settings': 'open',
    settings: 'open',
  },
}

function visit(visitor: Visitor) {
  vi.mocked(getVenue).mockResolvedValue(
    visitor.otherTenant === true
      ? null
      : ({ id: VENUE, name: 'Club', slug: 'club' } as Awaited<ReturnType<typeof getVenue>>),
  )
  vi.mocked(sharedDeviceOf).mockResolvedValue(
    visitor.device === true
      ? ({ name: 'Bar tablet', venueId: VENUE } as Awaited<ReturnType<typeof sharedDeviceOf>>)
      : null,
  )
  vi.mocked(staffLandingVenue).mockResolvedValue(
    visitor.staffOnly === true || visitor.device === true ? VENUE : null,
  )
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
            expected.startsWith('redirect ')
              ? `redirect ${venuePath(VENUE, expected.slice('redirect '.length) as VenueScreen)}`
              : expected,
          )
        })
      }
    })
  }

  it('reads nothing of the venue for another organisation: the 404 comes first', async () => {
    visit(VISITORS['other tenant'])
    await answerOf('settings')
    expect(reservationsOffered).not.toHaveBeenCalled()
    expect(sharedDeviceOf).not.toHaveBeenCalled()
  })

  it('hands the open screen what it needs to draw', async () => {
    visit(VISITORS.owner)
    const context = await venuePageGuard(VENUE, 'tonight')
    expect(context.venue.id).toBe(VENUE)
    expect(context.viewer).toEqual({
      sharedDevice: false,
      staffOnly: false,
      reservations: true,
      modules: MODULES_BEFORE_THE_SWITCH,
    })
  })
})

describe('venueScreenAnswer: an off module (D155)', () => {
  const viewer = {
    sharedDevice: false,
    staffOnly: false,
    reservations: true,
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

  it('sends a device to Reservations without Ordering, and to the 404 without either', () => {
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
    // Without the key (D141), or with both modules off, nothing is left: the 404, never a loop.
    const keyless = { ...device, reservations: false, modules: modules(false, true) }
    expect(venueScreenAnswer(firstVenueScreen(keyless), keyless)).toEqual({ kind: 'not-found' })
    const none = { ...device, modules: modules(false, false) }
    expect(venueScreenAnswer(firstVenueScreen(none), none)).toEqual({ kind: 'not-found' })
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
