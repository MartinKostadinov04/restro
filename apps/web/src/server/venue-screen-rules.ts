// Who opens which screen of a venue (#460), as one pure rule the page guard applies
// (`venue-page-guard.ts`) and a table of tests holds down. The sidebar hides what this refuses, but
// hiding is a convenience: a typed address gets this answer (D157 "refused, not only hidden").
//
// Today's rules, unchanged by the move to path addresses:
// - A shared device works the night (D122 §7, RR-83 to RR-85): Tonight, and Reservations where its
//   account works them (D141, #326). Every other screen sends it to Tonight.
// - Reservations is for a role holding `reservations.tonight` (D141); without it the screen sends
//   the person to their first screen. Reservations' Settings stay open to every role, read-only
//   without `settings.reservations` (#325).
// - A staff-only sign-in opens what a member opens: closing the Studio and every Settings to them
//   is D157's own ticket (#463), which changes this rule and its row of the table.
// - An off module refuses its screens with the same 404 as no venue (D155, #461): the venue's
//   switch is `venues.settings.modules`, read by core's `readModules`. A shared device whose
//   modules are both off has no screen left, and gets that 404 too.
import type { VenueModule, VenueModules, VenueScreen } from '@restro/core'

/** The module a screen belongs to, or null for the menu's screens and the venue's own. */
export const SCREEN_MODULE: Readonly<Record<VenueScreen, VenueModule | null>> = {
  studio: null,
  design: null,
  tables: null,
  'tables-print': null,
  tonight: 'ordering',
  'ordering-settings': 'ordering',
  reservations: 'reservations',
  'reservations-settings': 'reservations',
  settings: null,
}

/** What decides the screens a person opens at one venue. */
export interface VenueViewer {
  /** This session is a shared device of the venue's organisation (D122 §7). */
  readonly sharedDevice: boolean
  /** A staff-only sign-in: not an owner or admin, working this one venue (D141). */
  readonly staffOnly: boolean
  /** `reservations.tonight` at this venue (D141). */
  readonly reservations: boolean
  /** The venue's modules (D155): `readModules(venue.settings)`. */
  readonly modules: VenueModules
}

/** What a request for a screen gets: the screen, another screen, or the same 404 as no venue. */
export type VenueScreenAnswer =
  | { readonly kind: 'open' }
  | { readonly kind: 'redirect'; readonly to: VenueScreen }
  | { readonly kind: 'not-found' }

const OPEN: VenueScreenAnswer = { kind: 'open' }
const NOT_FOUND: VenueScreenAnswer = { kind: 'not-found' }

/** The screens a shared device opens, at most (D122 §7). */
const DEVICE_SCREENS: ReadonlySet<VenueScreen> = new Set(['tonight', 'reservations'])

/**
 * The screen a person's own address of the venue opens, and where a refused screen sends them: a
 * shared device's is Tonight, or Reservations where Ordering is off and its account works them;
 * anyone else's the Studio. A staff-only sign-in arriving from the venues list lands where D141
 * says (`staffLanding`); this is only the venue's own address.
 */
export function firstVenueScreen(viewer: VenueViewer): VenueScreen {
  if (!viewer.sharedDevice) return 'studio'
  if (!viewer.modules.ordering && viewer.modules.reservations && viewer.reservations) {
    return 'reservations'
  }
  return 'tonight'
}

/** The answer to one request for one screen of a venue the person's organisation has. */
export function venueScreenAnswer(screen: VenueScreen, viewer: VenueViewer): VenueScreenAnswer {
  const module = SCREEN_MODULE[screen]
  if (module !== null && !viewer.modules[module]) return NOT_FOUND
  if (viewer.sharedDevice && !DEVICE_SCREENS.has(screen)) {
    return { kind: 'redirect', to: firstVenueScreen(viewer) }
  }
  if (screen === 'reservations' && !viewer.reservations) {
    return { kind: 'redirect', to: firstVenueScreen(viewer) }
  }
  return OPEN
}
