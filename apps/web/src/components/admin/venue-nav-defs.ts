// The side menu of a venue's page (D161, D217), declared once: the places people work in, the menu's
// two first and the evening's after a gap, then one Settings that holds every Settings page. Each
// entry opens one screen at its own path (`venuePath`, #460). A module owns its screen and its
// Settings page (D155, D156); the page's guard decides again who may open what: a missing entry is a
// convenience, never the guard. A module the venue switched off (D155, #461) loses its entries, and
// a screen the person does not open (D157, #463) its entry.
import { type VenueModule, type VenueModules, type VenueScreen, venuePath } from '@restro/core'
import {
  CalendarDaysIcon,
  ConciergeBellIcon,
  LayoutListIcon,
  type LucideIcon,
  MusicIcon,
  QrCodeIcon,
  SettingsIcon,
} from 'lucide-react'

import { SETTINGS_SCREEN_OF, type SettingsModule } from './workspace-tab-defs'

/** One entry of the venue's side menu. */
export interface VenueNavEntry {
  /** Stable key, also the entry's `data-nav` in the page (tests find entries by it). */
  readonly key: string
  /** next-intl key of the visible label. */
  readonly labelKey: string
  readonly icon: LucideIcon
  /** The screen it opens. */
  readonly screen: VenueScreen
  /** The module the screen belongs to (D155): listed only while the venue has it on. */
  readonly module?: VenueModule
}

const settingsEntry = (
  module: SettingsModule,
  labelKey: string,
  owner?: VenueModule,
): VenueNavEntry => ({
  key: `settings-${module}`,
  // Inside "Settings" each page is named by whose it is; the page's own title says it in full.
  labelKey,
  icon: SettingsIcon,
  screen: SETTINGS_SCREEN_OF[module],
  ...(owner === undefined ? {} : { module: owner }),
})

/** The places people work in, in menu order: a gap parts the two groups. */
export const VENUE_NAV_PLACES: readonly (readonly VenueNavEntry[])[] = [
  [
    { key: 'studio', labelKey: 'workspace.tabs.studio', icon: LayoutListIcon, screen: 'studio' },
    { key: 'tables', labelKey: 'workspace.tabs.tables', icon: QrCodeIcon, screen: 'tables' },
  ],
  [
    {
      key: 'tonight',
      labelKey: 'workspace.tabs.tonight',
      icon: ConciergeBellIcon,
      screen: 'tonight',
      module: 'ordering',
    },
    {
      key: 'reservations',
      labelKey: 'workspace.tabs.reservations',
      icon: CalendarDaysIcon,
      screen: 'reservations',
      module: 'reservations',
    },
    // The entry names who works the song requests ("DJ", GLOSSARY "DJ").
    {
      key: 'songs',
      labelKey: 'nav.songs',
      icon: MusicIcon,
      screen: 'songs',
      module: 'song_requests',
    },
  ],
]

/** The venue's pages inside "Settings", in order; the organisation's comes after them. */
export const VENUE_NAV_SETTINGS: readonly VenueNavEntry[] = [
  settingsEntry('venue', 'nav.groups.venue'),
  settingsEntry('ordering', 'nav.groups.ordering', 'ordering'),
  settingsEntry('reservations', 'nav.groups.reservations', 'reservations'),
  settingsEntry('songs', 'nav.groups.songs', 'song_requests'),
]

/** What decides which entries a person is shown at one venue. */
export interface VenueNavViewer {
  /** `reservations.tonight` at this venue (D141, #326): the night's list is theirs. */
  readonly reservations: boolean
  /** The venue's modules (D155): a module that is off loses its entries. */
  readonly modules: VenueModules
  /**
   * The screens the person opens here, by the page guard's rule (`venueScreensOf`): an entry for
   * any other screen is not shown (D157: a staff-only sign-in is shown Tonight and Reservations).
   */
  readonly screens?: readonly VenueScreen[]
}

export interface VenueNavMenu {
  /** The groups of places that have an entry, in order. */
  readonly places: readonly (readonly VenueNavEntry[])[]
  /** The venue's Settings pages the person opens. */
  readonly settings: readonly VenueNavEntry[]
}

/** What this person is shown at a venue: an entry goes with its module or its screen. */
export function venueNavOf(viewer: VenueNavViewer): VenueNavMenu {
  const shown = (entry: VenueNavEntry) =>
    (entry.module === undefined || viewer.modules[entry.module]) &&
    (entry.screen !== 'reservations' || viewer.reservations) &&
    (viewer.screens === undefined || viewer.screens.includes(entry.screen))
  return {
    places: VENUE_NAV_PLACES.map((group) => group.filter(shown)).filter(
      (group) => group.length > 0,
    ),
    settings: VENUE_NAV_SETTINGS.filter(shown),
  }
}

/** The address an entry opens, at one venue. */
export function venueEntryHref(venueId: string, entry: VenueNavEntry): string {
  return venuePath(venueId, entry.screen)
}

/**
 * Whether an entry is the open screen: the one the path names (`venueScreenOfPath`). Design and
 * Fill in from a file are views of the Studio, which has no entry of their own (D129, D208).
 */
export function isVenueEntryOpen(entry: VenueNavEntry, screen: VenueScreen | null): boolean {
  const viewOfStudio = screen === 'design' || screen === 'studio-fill'
  return entry.screen === (viewOfStudio ? 'studio' : screen)
}
