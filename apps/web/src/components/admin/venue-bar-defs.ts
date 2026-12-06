// The phone's bottom bar (D161, #464): which destinations a person is shown at a venue below 768 px.
// It is drawn from the same entries as the sidebar (venue-nav-defs.ts) and from the screens the
// person opens (`venueScreensOf`, the page guard's own rule, D157), so there is no second rule: a
// screen the person does not open is neither on the bar nor under More, and the page decides again.
//
// The bar holds the service screens of the modules that are on, in D141's landing order
// (Reservations, then Tonight, then the DJ's song requests, #526), then the Studio:
// four at most before More. More lists only what the bar lacks (Table manager, Design and every
// Settings; the plan's K7, K17). The Studio's slot is not fixed: it follows however many service
// screens the venue has on (K19). Fewer than two destinations is no bar at all (K10), because one
// is nothing to choose between.
import type { VenueScreen } from '@restro/core'
import { PaletteIcon } from 'lucide-react'

import { VENUE_NAV_GROUPS, type VenueNavEntry } from './venue-nav-defs'

/** The most places the bar holds before More (Android's three to five; NN/g's four or fewer). */
export const MAX_BEFORE_MORE = 4

/** The screens the bar offers first, in landing order and then the Studio. */
export const BAR_SCREEN_ORDER: readonly VenueScreen[] = [
  'reservations',
  'tonight',
  'songs',
  'studio',
]

/** Where More lists what the bar lacks: the menu's screens, then each module's Settings. */
const MORE_SCREEN_ORDER: readonly VenueScreen[] = [
  'tables',
  'design',
  'ordering-settings',
  'reservations-settings',
  'songs-settings',
  'settings',
]

/**
 * The Design page is not a sidebar entry (K7: it is the Studio's second view there), and on a phone
 * it is under More (K17).
 */
const DESIGN_ENTRY: VenueNavEntry = {
  key: 'design',
  labelKey: 'nav.design',
  icon: PaletteIcon,
  screen: 'design',
}

// The DJ's song requests used to be declared here too, because the sidebar had no entry for them
// (#526). Since #885 the Song requests group has one, with the same key, label and icon this file
// used, so the bar reads it from the groups like every other screen and nothing it draws changed.
const ENTRIES: readonly VenueNavEntry[] = [
  ...VENUE_NAV_GROUPS.flatMap((group) => group.entries),
  DESIGN_ENTRY,
]

function entriesOf(screens: readonly VenueScreen[]): VenueNavEntry[] {
  return screens.flatMap((screen) => ENTRIES.find((entry) => entry.screen === screen) ?? [])
}

/** What the bar draws at one venue. */
export interface VenueBar {
  /** The places on the bar itself, in order. */
  readonly bar: readonly VenueNavEntry[]
  /** What More lists; empty when the bar lacks nothing (then there is no More). */
  readonly more: readonly VenueNavEntry[]
}

/**
 * The bar of a person who opens `screens` at a venue, or null when it has fewer than two
 * destinations (More counts as one). `order` is the bar's own list: the default is the real one; a
 * test passes a longer one to show the cut at four.
 */
export function venueBarOf(
  screens: readonly VenueScreen[],
  order: readonly VenueScreen[] = BAR_SCREEN_ORDER,
): VenueBar | null {
  const opened = new Set(screens)
  const wanted = order.filter((screen) => opened.has(screen))
  const bar = entriesOf(wanted.slice(0, MAX_BEFORE_MORE))
  // What does not fit before More leads More's list, then the rest in the menu's order.
  const rest = [...wanted.slice(MAX_BEFORE_MORE), ...MORE_SCREEN_ORDER].filter(
    (screen, index, all) =>
      opened.has(screen) &&
      !wanted.slice(0, MAX_BEFORE_MORE).includes(screen) &&
      all.indexOf(screen) === index,
  )
  const more = entriesOf(rest)
  const destinations = bar.length + (more.length > 0 ? 1 : 0)
  return destinations < 2 ? null : { bar, more }
}

/** What already offers the song requests where Tonight links to them (#717). */
export type SongsOfferedBy = 'row' | 'bar' | null

/**
 * Who already offers the song requests, so Tonight's link to them would only repeat it (#717).
 * Decided by what is offered, never by the viewport: on a shared device the row (every width,
 * where it has a second screen to choose between), on a person's own sign-in the phone's bar, but
 * only while `venueBarOf` really puts the songs on it, not under More (`MAX_BEFORE_MORE`). The bar
 * is a phone's, so a link behind it is hidden below 768 px alone.
 *
 * Since #885 the desktop sidebar has an entry for the songs as well, so by this function's own
 * logic Tonight's link does now repeat a route a person already has. Both are kept on purpose
 * (Menu design, 12-04): the link is what an owner standing on Tonight reaches for, and
 * `songs.spec.ts` holds it visible and clickable there. So this function still reports only the
 * device's row and the phone's bar, and the sidebar entry is not one of its answers.
 * The decision is by condition; the CSS only scopes it to where the bar exists (it is `md:hidden`),
 * so do not turn it into a pure condition: a desktop would then have no way in.
 * `order` is the bar's own list, as in `venueBarOf`; a test passes a longer one.
 */
export function songsOfferedBy(
  offer: {
    readonly sharedDevice: boolean
    /** The tabs the shared device's row has (`sharedDeviceTabsOf`). */
    readonly deviceTabs: readonly { readonly value: string }[]
    /** The screens the person opens at the venue (`venueScreensOf`). */
    readonly screens: readonly VenueScreen[]
  },
  order: readonly VenueScreen[] = BAR_SCREEN_ORDER,
): SongsOfferedBy {
  if (offer.sharedDevice) {
    // One tab is no row (K10).
    return offer.deviceTabs.length > 1 && offer.deviceTabs.some((tab) => tab.value === 'songs')
      ? 'row'
      : null
  }
  const onBar =
    venueBarOf(offer.screens, order)?.bar.some((entry) => entry.screen === 'songs') ?? false
  return onBar ? 'bar' : null
}
