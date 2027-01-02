// Who opens which screen of a venue (#460, #463), as one pure rule the page guard applies
// (`venue-page-guard.ts`), the sidebar draws from (`venueScreensOf`) and a table of tests holds
// down. The sidebar hides what this refuses, but hiding is a convenience: a typed address gets this
// answer (D157 "refused, not only hidden").
//
// - An off module refuses its screens with the same 404 as no venue (D155, #461), unless the person
//   has a role here and opens no screen at all (below): the venue's switch is
//   `venues.settings.modules`, read by core's `readModules`.
// - Reservations is for a role holding `bookings.see` or `guests.see` (D212), on a device too.
// - Tonight is for a role holding one of `TONIGHT_SEES` (D212), on a device too: tonight itself, or
//   the Log or a night's records, each view drawn only for who holds its own.
// - A shared device works the night (D122 §7, RR-83 to RR-85): of Tonight, Reservations and Song
//   requests, those the role it holds opens, at its own venue only; any other venue is the 404 of no
//   venue.
// - A person opens a venue's screens only with a role there (D157, step 0's S4): an owner or admin
//   of the organisation and Restro's team at every venue, anyone else through a role at this venue
//   holding at least one right. Without one, every screen is the same 404 as no venue.
// - Each of the other screens asks its own "see" permission (D212): the Studio `menu.see`, which
//   its reads ask too; Design `design.see` as well; the Table manager and its print sheet
//   `tables.see`; each Settings screen one of `SETTINGS_SEES`. What a person may change on a screen
//   is each control's own permission (#1274).
// - Song requests is for a role holding a song permission, on a device too (D212, #526).
// - Whoever has a role here and opens no screen of it is sent from every screen of the venue to the
//   one page that says so (`opensNothingAt`, #1265, #1305). Somebody who holds the song queue and
//   neither Tonight nor Reservations, with song requests off, is told that; everybody else, that
//   this account has nothing to open here (`nothingToOpenWords`).
//
// Any other refused screen sends the person to their first screen (`firstVenueScreen`) when that one
// opens, and answers the 404 when it does not either, so a person without a role never loops. The
// page of nothing to open never loops with the venue's address: `opensNothingAt` alone decides which
// of the two answers.
import type { VenueKey, VenueModule, VenueModules, VenueScreen } from '@restro/core'

/** The module a screen belongs to, or null for the menu's screens and the venue's own. */
export const SCREEN_MODULE: Readonly<Record<VenueScreen, VenueModule | null>> = {
  studio: null,
  'studio-fill': null,
  design: null,
  tables: null,
  'tables-print': null,
  tonight: 'ordering',
  'ordering-settings': 'ordering',
  reservations: 'reservations',
  'reservations-settings': 'reservations',
  songs: 'song_requests',
  'songs-settings': 'song_requests',
  settings: null,
}

/**
 * The permissions that show each Settings screen, any one of them: what its sections are read under.
 */
export const SETTINGS_SEES = {
  settings: ['venue.see', 'venue_pos.see', 'publish.see', 'people.see', 'roles.see', 'devices.see'],
  'ordering-settings': ['venue.see', 'account.see'],
  // `venue.see` too: with Ordering off the hours are this screen's (#1281).
  'reservations-settings': ['booking_settings.see', 'venue.see'],
  'songs-settings': ['venue.see'],
} as const satisfies Partial<Record<VenueScreen, readonly VenueKey[]>>

export type SettingsScreenWithSees = keyof typeof SETTINGS_SEES

/** What decides the screens a person opens at one venue. */
export interface VenueViewer {
  /** This session is a shared device of the venue's organisation (D122 §7). */
  readonly sharedDevice: boolean
  /**
   * A role at this venue (D157, S4): an owner or admin of the organisation, Restro's team, or a
   * live assignment here whose role holds at least one right. On a shared device: this is the
   * venue the device is registered to.
   */
  readonly venueRole: boolean
  /** `menu.see` at this venue: the Studio is theirs, as its reads are (D212). */
  readonly menu: boolean
  /**
   * `design.see` and `menu.see` at this venue: the Design page is theirs. It draws the venue's own
   * menu, so it asks for both (D212).
   */
  readonly design: boolean
  /** `tables.see` at this venue: the Table manager and its print sheet are theirs (D212). */
  readonly tables: boolean
  /** One of `TONIGHT_SEES` at this venue: Tonight is theirs, as its reads are (D212). */
  readonly tonight: boolean
  /** `bookings.see` or `guests.see` at this venue (D212). */
  readonly reservations: boolean
  /** A song permission at this venue (D212): the DJ's screen is theirs. */
  readonly songs: boolean
  /** The Settings screens whose permissions they hold here (`SETTINGS_SEES`). */
  readonly settings: ReadonlySet<SettingsScreenWithSees>
  /** They hold the song queue by their role, whether or not song requests are switched on. */
  readonly songsHeld: boolean
  /** The venue's modules (D155): `readModules(venue.settings)`. */
  readonly modules: VenueModules
}

/**
 * What a request for a screen gets: the screen, another screen, the page that says there is nothing
 * to open here (#1265, #1305), or the same 404 as no venue.
 */
export type VenueScreenAnswer =
  | { readonly kind: 'open' }
  | { readonly kind: 'redirect'; readonly to: VenueScreen }
  | { readonly kind: 'nothing-to-open' }
  | { readonly kind: 'not-found' }

const OPEN: VenueScreenAnswer = { kind: 'open' }
const NOT_FOUND: VenueScreenAnswer = { kind: 'not-found' }
const NOTHING_TO_OPEN: VenueScreenAnswer = { kind: 'nothing-to-open' }

/** Any one opens Tonight; each of its views asks its own. */
export const TONIGHT_SEES = ['tonight.see', 'records.night', 'records.log'] as const

/** The service screens: all a shared device opens (D122 §7). */
const SERVICE_SCREENS: ReadonlySet<VenueScreen> = new Set(['tonight', 'reservations', 'songs'])

/** The order the screens are listed in (`venueScreensOf`): the sidebar's. */
const SCREEN_ORDER: readonly VenueScreen[] = [
  'studio',
  'studio-fill',
  'design',
  'tables',
  'tables-print',
  'tonight',
  'ordering-settings',
  'reservations',
  'reservations-settings',
  'songs',
  'songs-settings',
  'settings',
]

/** True when the person opens `screen` of the venue; a refused screen's answer is `venueScreenAnswer`'s. */
export function opensVenueScreen(screen: VenueScreen, viewer: VenueViewer): boolean {
  const module = SCREEN_MODULE[screen]
  if (module !== null && !viewer.modules[module]) return false
  if (screen === 'tonight' && !viewer.tonight) return false
  if (screen === 'reservations' && !viewer.reservations) return false
  if (screen === 'songs' && !viewer.songs) return false
  if (viewer.sharedDevice) return viewer.venueRole && SERVICE_SCREENS.has(screen)
  if (!viewer.venueRole) return false
  if (screen === 'studio' || screen === 'studio-fill') return viewer.menu
  if (screen === 'design') return viewer.design
  if (screen === 'tables' || screen === 'tables-print') return viewer.tables
  if (screen in SETTINGS_SEES) return viewer.settings.has(screen as SettingsScreenWithSees)
  return true
}

/**
 * Which of the viewer's two costlier facts `opensVenueScreen` uses for `screen`: a reader that
 * answers for one screen asks no other (`opensScreenAt`, #1203). A Settings screen uses neither. `venue-page-guard.test.ts` holds this against the rule.
 */
export function screenFactsOf(screen: VenueScreen): {
  readonly reservations: boolean
  readonly songs: boolean
} {
  return { reservations: screen === 'reservations', songs: screen === 'songs' }
}

/**
 * Whether a screen draws the venue header's Publish bar and its warnings: every screen but a
 * shared device's, Tonight (its own Publish section, below the night's work, RR-80) and the song
 * queue (RR-83, #526). The venue frame asks this for its header, so the header and
 * `mayWatchPublisher` cannot drift apart.
 */
export function offersPublishBar(screen: VenueScreen, viewer: VenueViewer): boolean {
  return !viewer.sharedDevice && screen !== 'tonight' && screen !== 'songs'
}

/**
 * Whether the person sees a publish header or section at all, on any screen they open: the
 * audience of the small read the open screen asks while a publish runs (#1203). Anyone who opens
 * a screen with the header, Reservations among them; never a shared device and never a person who
 * has only Tonight or the song queue.
 */
export function mayWatchPublisher(viewer: VenueViewer): boolean {
  return venueScreensOf(viewer).some((screen) => offersPublishBar(screen, viewer))
}

/** Every screen of the venue the person opens, in the sidebar's order; none without a role there. */
export function venueScreensOf(viewer: VenueViewer): VenueScreen[] {
  return SCREEN_ORDER.filter((screen) => opensVenueScreen(screen, viewer))
}

/** True where they open a screen beside the night's: the menu's, the tables' or a Settings. */
export function opensBesideTheNight(
  viewer: Pick<VenueViewer, 'menu' | 'tables' | 'settings'>,
): boolean {
  return viewer.menu || viewer.tables || viewer.settings.size > 0
}

/**
 * The screen a person's own address of the venue opens, and where a refused screen sends them: the
 * first they open. A shared device's is Tonight, else Reservations, else Song requests; somebody
 * with no screen beside the night's follows D141's landing order, Reservations, else Tonight, else
 * Song requests; anyone else's is the Studio, or the first of the sidebar. Whoever opens one screen
 * of the venue is never sent to another that refuses them. With none, `venueScreenAnswer` gives the
 * 404, or the page of nothing to open (#1265, #1305).
 */
export function firstVenueScreen(viewer: VenueViewer): VenueScreen {
  const firstOf = (screens: readonly VenueScreen[]) =>
    screens.find((screen) => opensVenueScreen(screen, viewer)) ?? 'tonight'
  if (viewer.sharedDevice) return firstOf(['tonight', 'reservations', 'songs'])
  if (!opensBesideTheNight(viewer)) return firstOf(['reservations', 'tonight', 'songs'])
  return viewer.menu ? 'studio' : (venueScreensOf(viewer)[0] ?? 'studio')
}

/**
 * Whether the person has a role at this venue and opens no screen of it (#1305, #1265). The one test both guards use, the screens'
 * (`venueScreenAnswer`) and the page's (`nothingToOpenGuard`): where it is true the venue leads to
 * the page, where it is false the page leads to the venue. Never a person without a role here, a
 * shared device at any venue but its own included, and never somebody who opens the menu's screens,
 * which no module switches off.
 */
export function opensNothingAt(viewer: VenueViewer): boolean {
  return viewer.venueRole && venueScreensOf(viewer).length === 0
}

/**
 * What the page of nothing to open says: that song requests are off, to somebody signed in as
 * themselves who holds the song queue and neither Tonight nor Reservations (#1265); else that this
 * account has nothing to open here, which is true of a shared device whatever account it is on
 * (#1305).
 */
export function nothingToOpenWords(viewer: VenueViewer): 'songs-off' | 'nothing' {
  return !viewer.sharedDevice &&
    !viewer.modules.song_requests &&
    viewer.songsHeld &&
    !viewer.tonight &&
    !viewer.reservations
    ? 'songs-off'
    : 'nothing'
}

/** The answer to one request for one screen of a venue the person's organisation has. */
export function venueScreenAnswer(screen: VenueScreen, viewer: VenueViewer): VenueScreenAnswer {
  // Every screen of the venue, and before the 404 of its off modules: the person is told (#1305).
  if (opensNothingAt(viewer)) return NOTHING_TO_OPEN
  // An off module's screen is not there at all, for anyone else (D155).
  const module = SCREEN_MODULE[screen]
  if (module !== null && !viewer.modules[module]) return NOT_FOUND
  if (opensVenueScreen(screen, viewer)) return OPEN
  const first = firstVenueScreen(viewer)
  return first !== screen && opensVenueScreen(first, viewer)
    ? { kind: 'redirect', to: first }
    : NOT_FOUND
}

/**
 * What decides whether a person opens the organisation's Settings (D157), read across the
 * organisation's venues.
 */
export interface OrganizationViewer {
  /** This session is a shared device (D122 §7): it works one venue's night and nothing else. */
  readonly sharedDevice: boolean
  /** They hold a permission of the organisation, or are of Restro's team. */
  readonly ofOrganization: boolean
  /**
   * For each venue where the person holds a role: whether they open only the night's screens there
   * (`opensBesideTheNight` is false).
   */
  readonly serviceOnlyAt: readonly boolean[]
}

/**
 * True when the person opens the organisation's Settings (D157). A shared device never does; whoever
 * holds a permission of the organisation and Restro's team do; anyone else only with a screen beside
 * the night's at some venue. Whoever opens them changes there only what their permissions allow
 * (each section's own check).
 */
export function opensOrganizationSettings(viewer: OrganizationViewer): boolean {
  if (viewer.sharedDevice) return false
  if (viewer.ofOrganization) return true
  return viewer.serviceOnlyAt.some((serviceOnly) => !serviceOnly)
}
