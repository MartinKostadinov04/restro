// Who opens which screen of a venue (#460, #463), as one pure rule the page guard applies
// (`venue-page-guard.ts`), the sidebar draws from (`venueScreensOf`) and a table of tests holds
// down. The sidebar hides what this refuses, but hiding is a convenience: a typed address gets this
// answer (D157 "refused, not only hidden").
//
// - An off module refuses its screens with the same 404 as no venue (D155, #461), unless the person
//   has a role here and opens no screen at all (below): the venue's switch is
//   `venues.settings.modules`, read by core's `readModules`.
// - Reservations is for a role holding `bookings.see` or `guests.see` (D212), on a device too.
// - Tonight is for a role holding `tonight.see` (D212), on a device too.
// - A shared device works the night (D122 §7, RR-83 to RR-85): of Tonight, Reservations and Song
//   requests, those the role it holds opens, at its own venue only; any other venue is the 404 of no
//   venue.
// - A person opens a venue's screens only with a role there (D157, step 0's S4): an owner or admin
//   of the organisation and Restro's team at every venue, anyone else through a role at this venue
//   holding at least one right. Without one, every screen is the same 404 as no venue.
// - A staff-only sign-in (D157: at this venue, Staff's rights or fewer) opens its service screens,
//   Tonight and Reservations, and nothing else: the Studio, Design, Table manager and every Settings
//   send it to its first screen.
// - Song requests is for a role holding a song permission, on a device too (D212, #526). A DJ-only
//   sign-in (what it holds is the song queue and the ordering pause its door reuses, and nothing
//   more: `holdsSongRightsOnly`) opens that screen and no other, so it never reads a bill — its
//   Settings included, which holds the prices and is settings-class on purpose (#885). With song
//   requests off it opens no screen (#1243).
// - Whoever has a role here and opens no screen of it is sent from every screen of the venue to the
//   one page that says so (`opensNothingAt`, #1265, #1305): a DJ-only sign-in with song requests
//   off, a staff-only one or a shared device where the modules it works are off or its role may not
//   work what is on. A DJ's own sign-in is told that song requests are off; everybody else, that
//   this account has nothing to open here (`nothingToOpenWords`).
// - The Studio is for a role holding `menu.see`, which its reads ask too (D212); Design for one
//   holding `design.see` as well; the Table manager and its print sheet for one holding `tables.see`.
// - Everyone else opens every screen; what they may change on it is each screen's rights (every
//   button of the Studio and Design asks its own permission, #1274; a Settings section is read-only
//   without its key).
//
// Any other refused screen sends the person to their first screen (`firstVenueScreen`) when that one
// opens, and answers the 404 when it does not either, so a person without a role never loops. The
// page of nothing to open never loops with the venue's address: `opensNothingAt` alone decides which
// of the two answers.
import type { VenueModule, VenueModules, VenueScreen } from '@restro/core'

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
  /**
   * A staff-only sign-in at this venue (D157): what the person holds here is Staff's rights or
   * fewer (`holdsStaffRightsOnly`). Never an owner, an admin or Restro's team.
   */
  readonly staffOnly: boolean
  /** `menu.see` at this venue: the Studio is theirs, as its reads are (D212). */
  readonly menu: boolean
  /**
   * `design.see` and `menu.see` at this venue: the Design page is theirs. It draws the venue's own
   * menu, so it asks for both (D212).
   */
  readonly design: boolean
  /** `tables.see` at this venue: the Table manager and its print sheet are theirs (D212). */
  readonly tables: boolean
  /** `tonight.see` at this venue: Tonight is theirs, as its reads are (D212). */
  readonly tonight: boolean
  /** `bookings.see` or `guests.see` at this venue (D212). */
  readonly reservations: boolean
  /** A song permission at this venue (D212): the DJ's screen is theirs. */
  readonly songs: boolean
  /**
   * A DJ-only sign-in at this venue (`holdsSongRightsOnly`): the song queue and the pause its door
   * reuses, and nothing beyond. It opens the DJ's screen and no other, and none at all where the
   * venue's song requests are off (`opensNothingAt`): this says what the role holds, not what is
   * switched on. Never an owner, an admin or Restro's team.
   */
  readonly songsOnly: boolean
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

/** The service screens: all a shared device opens (D122 §7), all a staff-only sign-in does (D157). */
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
  // A DJ's sign-in is the booth's: that one screen, never a bill (D171, #526).
  if (viewer.songsOnly) return screen === 'songs' && viewer.venueRole
  if (viewer.sharedDevice) return viewer.venueRole && SERVICE_SCREENS.has(screen)
  if (!viewer.venueRole) return false
  if (viewer.staffOnly) return SERVICE_SCREENS.has(screen)
  if (screen === 'studio' || screen === 'studio-fill') return viewer.menu
  if (screen === 'design') return viewer.design
  if (screen === 'tables' || screen === 'tables-print') return viewer.tables
  return true
}

/**
 * Which of the viewer's two costlier facts `opensVenueScreen` uses for `screen`: a reader that
 * answers for one screen asks no other (`opensScreenAt`, #1203). Each module's Settings use
 * neither: they go by the role alone. `venue-page-guard.test.ts` holds this against the rule.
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
 * the Studio and the rest (owners, admins, Restro's team, and a role here above Staff's, a
 * manager's among them), and a staff-only sign-in on Reservations; never a shared device and
 * never a person who has only Tonight or the song queue.
 */
export function mayWatchPublisher(viewer: VenueViewer): boolean {
  return venueScreensOf(viewer).some((screen) => offersPublishBar(screen, viewer))
}

/** Every screen of the venue the person opens, in the sidebar's order; none without a role there. */
export function venueScreensOf(viewer: VenueViewer): VenueScreen[] {
  return SCREEN_ORDER.filter((screen) => opensVenueScreen(screen, viewer))
}

/**
 * The screen a person's own address of the venue opens, and where a refused screen sends them: the
 * first they open. A shared device's is Tonight, else Reservations, else Song requests; a staff-only
 * sign-in's follows D141's landing order, Reservations, else Tonight, else Song requests; anyone
 * else's is the Studio, or the first of the sidebar. Whoever opens one screen of the venue is never
 * sent to another that refuses them. With none, `venueScreenAnswer` gives the 404, or the page of
 * nothing to open (#1265, #1305).
 */
export function firstVenueScreen(viewer: VenueViewer): VenueScreen {
  if (viewer.songsOnly) return 'songs'
  const firstOf = (screens: readonly VenueScreen[]) =>
    screens.find((screen) => opensVenueScreen(screen, viewer)) ?? 'tonight'
  if (viewer.sharedDevice) return firstOf(['tonight', 'reservations', 'songs'])
  if (viewer.staffOnly) return firstOf(['reservations', 'tonight', 'songs'])
  return viewer.menu ? 'studio' : (venueScreensOf(viewer)[0] ?? 'studio')
}

/**
 * Whether the person has a role at this venue and opens no screen of it (#1305; a DJ's sign-in
 * with song requests off first, #1265). The one test both guards use, the screens'
 * (`venueScreenAnswer`) and the page's (`nothingToOpenGuard`): where it is true the venue leads to
 * the page, where it is false the page leads to the venue. Never a person without a role here, a
 * shared device at any venue but its own included, and never an owner, an admin or Restro's team,
 * whose menu screens no module switches off.
 */
export function opensNothingAt(viewer: VenueViewer): boolean {
  return viewer.venueRole && venueScreensOf(viewer).length === 0
}

/**
 * What the page of nothing to open says: that song requests are off, to a DJ's own sign-in where
 * that is so (#1265); else that this account has nothing to open here, which is true of a shared
 * device whatever account it is on (#1305).
 */
export function nothingToOpenWords(viewer: VenueViewer): 'songs-off' | 'nothing' {
  return viewer.songsOnly && !viewer.sharedDevice && !viewer.modules.song_requests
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
 * What decides whether a person opens the organisation's Settings (D157: "every Settings refuses"
 * a staff-only sign-in; a DJ-only one is the booth's, D171), read across the organisation's venues.
 */
export interface OrganizationViewer {
  /** This session is a shared device (D122 §7): it works one venue's night and nothing else. */
  readonly sharedDevice: boolean
  /** An owner or admin of the organisation, or Restro's team. */
  readonly everyVenue: boolean
  /**
   * For each venue where the person holds a role: whether it only works the night there, a
   * staff-only sign-in's or a DJ-only one's (`VenueViewer.staffOnly`, `songsOnly`).
   */
  readonly serviceOnlyAt: readonly boolean[]
}

/**
 * True when the person opens the organisation's Settings (D157). A shared device never does; an
 * owner, an admin and Restro's team always do; anyone else only with a role somewhere whose rights
 * go beyond Staff's and beyond the DJ's own. A staff-only sign-in and a DJ-only one do not (#1254),
 * and neither does a member with no role at any venue. Whoever opens them changes there only what
 * their organisation role allows (each section's own check).
 */
export function opensOrganizationSettings(viewer: OrganizationViewer): boolean {
  if (viewer.sharedDevice) return false
  if (viewer.everyVenue) return true
  return viewer.serviceOnlyAt.some((serviceOnly) => !serviceOnly)
}
