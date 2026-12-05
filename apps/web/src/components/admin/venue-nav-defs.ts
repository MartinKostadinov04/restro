// The sidebar of a venue's page (D161), declared once: groups by what the venue does — its menu,
// its modules (ordering, reservations, song requests; D155) and the venue itself — each entry opening one screen
// at its own path (`venuePath`, #460). Each module has its own "Settings" (D156). A new module is one
// group here plus its screens. The page's guard decides again who may open what: a missing entry is
// a convenience, never the guard. A module the venue switched off (D155, #461) loses its group, and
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

/** One entry of the venue's sidebar. */
export interface VenueNavEntry {
  /** Stable key, also the entry's `data-nav` in the page (tests find entries by it). */
  readonly key: string
  /** next-intl key of the visible label. */
  readonly labelKey: string
  readonly icon: LucideIcon
  /** The screen it opens. */
  readonly screen: VenueScreen
}

export type VenueNavGroupKey = 'menu' | 'ordering' | 'reservations' | 'songs' | 'venue'

export interface VenueNavGroup {
  readonly key: VenueNavGroupKey
  readonly labelKey: string
  /** The module the group is (D155): shown only while the venue has it on. */
  readonly module?: VenueModule
  readonly entries: readonly VenueNavEntry[]
}

const settingsEntry = (module: SettingsModule): VenueNavEntry => ({
  key: `settings-${module}`,
  // The visible label is the full name ("Ordering settings"), so no two Settings read alike (#790);
  // it wraps to a second line rather than being cut, which the longest of them now needs.
  labelKey: `nav.settingsOf.${module}`,
  icon: SettingsIcon,
  screen: SETTINGS_SCREEN_OF[module],
})

/** The groups in sidebar order, every entry a person might be offered. */
export const VENUE_NAV_GROUPS: readonly VenueNavGroup[] = [
  {
    key: 'menu',
    labelKey: 'nav.groups.menu',
    entries: [
      { key: 'studio', labelKey: 'workspace.tabs.studio', icon: LayoutListIcon, screen: 'studio' },
      { key: 'tables', labelKey: 'workspace.tabs.tables', icon: QrCodeIcon, screen: 'tables' },
    ],
  },
  {
    key: 'ordering',
    labelKey: 'nav.groups.ordering',
    module: 'ordering',
    entries: [
      {
        key: 'tonight',
        labelKey: 'workspace.tabs.tonight',
        icon: ConciergeBellIcon,
        screen: 'tonight',
      },
      settingsEntry('ordering'),
    ],
  },
  {
    key: 'reservations',
    labelKey: 'nav.groups.reservations',
    module: 'reservations',
    entries: [
      {
        key: 'reservations',
        labelKey: 'workspace.tabs.reservations',
        icon: CalendarDaysIcon,
        screen: 'reservations',
      },
      settingsEntry('reservations'),
    ],
  },
  {
    // Song requests (D155, #885). Two labels for one place, each meaning something: the group names
    // the feature ("Song requests"), the entry names who works it ("DJ", GLOSSARY "DJ"), so the
    // phone's bottom bar matches the sidebar entry the owner tapped. The entry is deliberately the
    // same key, label and icon as the bar's own (venue-bar-defs.ts), which is why the bar and
    // `songsOfferedBy` do not change: they read this one now.
    key: 'songs',
    labelKey: 'nav.groups.songs',
    module: 'song_requests',
    entries: [
      { key: 'songs', labelKey: 'nav.songs', icon: MusicIcon, screen: 'songs' },
      settingsEntry('songs'),
    ],
  },
  { key: 'venue', labelKey: 'nav.groups.venue', entries: [settingsEntry('venue')] },
]

/** What decides which entries a person is shown at one venue. */
export interface VenueNavViewer {
  /** `reservations.tonight` at this venue (D141, #326): the night's list is theirs. */
  readonly reservations: boolean
  /** The venue's modules (D155): a module that is off loses its group. */
  readonly modules: VenueModules
  /**
   * The screens the person opens here, by the page guard's rule (`venueScreensOf`): an entry for
   * any other screen is not shown (D157: a staff-only sign-in is shown Tonight and Reservations).
   */
  readonly screens?: readonly VenueScreen[]
}

/**
 * The groups this person is shown at a venue: a group keeps its Settings whatever else goes, unless
 * the person does not open them (D157), and a group left with no entry goes.
 */
export function venueNavGroupsOf(viewer: VenueNavViewer): readonly VenueNavGroup[] {
  return VENUE_NAV_GROUPS.filter(
    (group) => group.module === undefined || viewer.modules[group.module],
  )
    .map((group) => ({
      ...group,
      entries: group.entries.filter(
        (entry) =>
          (entry.screen !== 'reservations' || viewer.reservations) &&
          (viewer.screens === undefined || viewer.screens.includes(entry.screen)),
      ),
    }))
    .filter((group) => group.entries.length > 0)
}

/** The address an entry opens, at one venue. */
export function venueEntryHref(venueId: string, entry: VenueNavEntry): string {
  return venuePath(venueId, entry.screen)
}

/** Whether an entry is the open screen: the one the path names (`venueScreenOfPath`). */
export function isVenueEntryOpen(entry: VenueNavEntry, screen: VenueScreen | null): boolean {
  return entry.screen === screen
}
