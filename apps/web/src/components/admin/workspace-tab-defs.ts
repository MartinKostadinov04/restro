// The screens of a venue, declared once. Each is at its own path (`venuePath`, #460) and keeps its
// views in the query (`?view=`, and `?section=` for a Settings, D97); the old `?tab=` links of the
// venue's page lead there (`legacyVenueAddress`). On a person's own sign-in the sidebar opens them
// (D161, venue-nav-defs.ts); a shared device keeps them as one row of tabs (D122 §7). The Platform
// (PassportEdit.jsx) wrote the tab list twice and let it drift; here a new screen is one entry.
// Each Settings section belongs to one module (D156), whose Settings is a screen of its own: the
// page's row shows that module's sections only.
import {
  MODULES_BEFORE_THE_SWITCH,
  type VenueKey,
  type VenueModule,
  type VenueModules,
  type VenuePathQuery,
  type VenueScreen,
  venuePath,
} from '@restro/core'
import {
  BellIcon,
  CalendarCheckIcon,
  CalendarDaysIcon,
  ClockIcon,
  CloudUploadIcon,
  ConciergeBellIcon,
  CreditCardIcon,
  HistoryIcon,
  LayoutListIcon,
  ListChecksIcon,
  type LucideIcon,
  MusicIcon,
  QrCodeIcon,
  SettingsIcon,
  SlidersHorizontalIcon,
  UsersIcon,
} from 'lucide-react'
import { PART_PARAM } from '@/design/part-address'

/** What a tab is, without its content (the page supplies the content per value). */
export interface WorkspaceTabDef {
  /** The `?tab=` value: stable, lower-case, URL-safe. */
  readonly value: string
  /** next-intl key of the label. */
  readonly labelKey: string
  readonly icon: LucideIcon
}

/**
 * The venue page's tabs (D97, #85): Studio, Table manager, Tonight, Reservations, Settings. Structure
 * and Design are the Studio's subtabs (D129); Reservations is its own tab (D141, #326), offered
 * only to a role that holds `bookings.see`. The Publishing tab is gone: the Publish button
 * is in the header on every tab, and its settings are Settings › Publish and › Versioning.
 */
export const WORKSPACE_TAB_DEFS = [
  { value: 'studio', labelKey: 'workspace.tabs.studio', icon: LayoutListIcon },
  { value: 'tables', labelKey: 'workspace.tabs.tables', icon: QrCodeIcon },
  { value: 'tonight', labelKey: 'workspace.tabs.tonight', icon: ConciergeBellIcon },
  { value: 'reservations', labelKey: 'workspace.tabs.reservations', icon: CalendarDaysIcon },
  { value: 'settings', labelKey: 'workspace.tabs.settings', icon: SettingsIcon },
] as const satisfies readonly WorkspaceTabDef[]

/** The value of one of the declared tabs. */
export type WorkspaceTabValue = (typeof WORKSPACE_TAB_DEFS)[number]['value']

/** The tab shown when `?tab=` is absent or unknown. */
export const DEFAULT_WORKSPACE_TAB: WorkspaceTabValue = 'studio'

export function isWorkspaceTab(value: unknown): value is WorkspaceTabValue {
  return WORKSPACE_TAB_DEFS.some((tab) => tab.value === value)
}

/**
 * Which permission-gated tabs the signed-in person's role holds the key for. Reservations is
 * `bookings.see` (D141, #326): a role without it is not shown a tab it cannot open, on a
 * shared device either.
 */
export interface WorkspaceRights {
  readonly reservations: boolean
  /** False where the role doesn't hold `tonight.see`: a shared device then has no Tonight. */
  readonly tonight?: boolean
  /** `songs.see` (D171, #526): the song requests are a shared device's third screen (#717). */
  readonly songs?: boolean
}

/** No keys: what the screens offered assume until the page has read them. */
export const NO_WORKSPACE_RIGHTS: WorkspaceRights = { reservations: false }

/** The tabs a venue page offers this person. */
export function workspaceTabsOf(
  rights: WorkspaceRights = NO_WORKSPACE_RIGHTS,
): readonly WorkspaceTabDef[] {
  return WORKSPACE_TAB_DEFS.filter((tab) => tab.value !== 'reservations' || rights.reservations)
}

/**
 * The tab a `?tab=` value opens. Tabs that are gone open where their content went: the venue's
 * Integration tab (CF-09b, D73: the venue's part is the Menu source card) and the Publishing tab
 * (D97: Settings › Publish and › Versioning) open Settings; the composer and the Design tab open
 * the Studio (D129; the page sends an old link on to its new address). A tab the person's rights do
 * not offer, and anything else unknown, open the default tab.
 */
export function workspaceTabOf(
  requested: unknown,
  rights: WorkspaceRights = NO_WORKSPACE_RIGHTS,
): WorkspaceTabValue {
  if (requested === 'integration' || requested === 'publishing') return 'settings'
  if (requested === 'composer' || requested === 'design') return 'studio'
  const offered = workspaceTabsOf(rights)
  return isWorkspaceTab(requested) && offered.some((tab) => tab.value === requested)
    ? requested
    : DEFAULT_WORKSPACE_TAB
}

/**
 * The song requests as a shared device's screen (#717). They are no tab of the venue's page, so
 * they are not in `WORKSPACE_TAB_DEFS`; the label is the bar's (`nav.songs`).
 */
export const SONGS_DEVICE_TAB_DEF = {
  value: 'songs',
  labelKey: 'nav.songs',
  icon: MusicIcon,
} as const satisfies WorkspaceTabDef

/** A tab of a shared device's row: a tab of the venue's page, or the song requests. */
export type DeviceTabValue = WorkspaceTabValue | 'songs'

/** The screen a tab of a shared device's row opens. */
export function screenOfDeviceTab(tab: DeviceTabValue): VenueScreen {
  return tab === 'songs' ? 'songs' : screenOfTab(tab)
}

/**
 * The tabs a shared device offers (D122 §7, RR-83, RR-84, RR-85): Tonight, where it opens,
 * Reservations where the device's own account works them (D141, #326) — a tablet on the door is
 * what the night's list is for — and the song requests after them where the venue has the module
 * on and the account holds `songs.see` (#717), so the DJ's screen has a way back. The Studio,
 * Table manager and Settings need the person's own sign-in, so they are not there at all.
 */
export function sharedDeviceTabsOf(
  rights: WorkspaceRights = NO_WORKSPACE_RIGHTS,
  modules: Pick<VenueModules, 'ordering' | 'reservations'> &
    Partial<Pick<VenueModules, 'song_requests'>> = MODULES_BEFORE_THE_SWITCH,
): readonly (WorkspaceTabDef & { readonly value: DeviceTabValue })[] {
  // A module the venue switched off (D155, #461) takes its tab with it.
  const own = (
    workspaceTabsOf(rights) as readonly (WorkspaceTabDef & { readonly value: WorkspaceTabValue })[]
  ).filter(
    (tab) =>
      (tab.value === 'tonight' && modules.ordering && rights.tonight !== false) ||
      (tab.value === 'reservations' && modules.reservations),
  )
  return rights.songs === true && modules.song_requests === true
    ? [...own, SONGS_DEVICE_TAB_DEF]
    : own
}

/**
 * The sections of the Settings tab (D97, #87), by the module they belong to (D156): the venue's
 * own (General, Staff and roles, Publish only for a venue with a till, Versioning), Ordering's
 * (Hours, Ordering, Paying only where the venue's POS can take card payments, #116, and Alerts,
 * whose every alert is the night's), and Reservations' one section (#325, for every venue:
 * reservations are Restro's own, never a POS's; read-only without a `booking_settings` permission), and
 * Song requests' one section (#529, read-only without `songs.settings`, drawn only where the venue
 * has the module on). Hours and Ordering are read-only without `venue.hours` and
 * `venue.order_rules`; Staff and roles, Alerts, Publish and Versioning are left out for somebody
 * without their permissions (`SettingsRights`).
 */
export const SETTINGS_SECTION_DEFS = [
  { value: 'general', labelKey: 'workspace.settingsSections.general', icon: SlidersHorizontalIcon },
  { value: 'staff', labelKey: 'ownerSettings.sf_title', icon: UsersIcon },
  { value: 'publish', labelKey: 'workspace.settingsSections.publish', icon: CloudUploadIcon },
  { value: 'versioning', labelKey: 'workspace.settingsSections.versioning', icon: HistoryIcon },
  { value: 'hours', labelKey: 'ownerSettings.st_hours', icon: ClockIcon },
  { value: 'ordering', labelKey: 'ownerSettings.st_ordering', icon: ListChecksIcon },
  { value: 'paying', labelKey: 'ownerSettings.pa_title', icon: CreditCardIcon },
  { value: 'alerts', labelKey: 'ownerSettings.al_title', icon: BellIcon },
  { value: 'reservations', labelKey: 'ownerSettings.rs_title', icon: CalendarCheckIcon },
  { value: 'songs', labelKey: 'ownerSettings.sg_title', icon: MusicIcon },
] as const satisfies readonly WorkspaceTabDef[]

export type SettingsSectionValue = (typeof SETTINGS_SECTION_DEFS)[number]['value']

/**
 * The part of the venue a Settings section belongs to: the venue itself, or one of its modules
 * (D155, D156; GLOSSARY "Module").
 */
export type SettingsModule = 'venue' | 'ordering' | 'reservations' | 'songs'

/**
 * The module a Settings belongs to, or null for the venue's own: the switch that decides whether
 * that Settings is drawn at all (D155). The names differ on purpose — a Settings module is `songs`,
 * the venue's switch is `song_requests` — so nothing may index the modules with a `SettingsModule`.
 */
const MODULE_OF_SETTINGS: Readonly<Record<SettingsModule, VenueModule | null>> = {
  venue: null,
  ordering: 'ordering',
  reservations: 'reservations',
  songs: 'song_requests',
}

/**
 * Each section's module: each module has its own Settings page, and its row shows its own sections.
 * Hours is Ordering's here; with Ordering off it follows the module that is on (`moduleOfSection`).
 */
export const SETTINGS_MODULE_OF: Readonly<Record<SettingsSectionValue, SettingsModule>> = {
  general: 'venue',
  staff: 'venue',
  publish: 'venue',
  versioning: 'venue',
  hours: 'ordering',
  ordering: 'ordering',
  paying: 'ordering',
  alerts: 'ordering',
  reservations: 'reservations',
  // Song requests' own (D155: a module owns its settings, #885). #529 kept this section in the
  // venue's Settings while the module had no page of its own, which is the first of the two
  // branches D171 left open; the page exists now, so the section moved to it.
  // The old address `/venues/<id>/settings?section=songs` lands here by `canonicalScreenAddress`.
  songs: 'songs',
}

/** The section a module's "Settings" opens: one every role is offered. */
export const FIRST_SECTION_OF: Readonly<Record<SettingsModule, SettingsSectionValue>> = {
  venue: 'general',
  ordering: 'hours',
  reservations: 'reservations',
  songs: 'songs',
}

/**
 * The module whose Settings shows Hours (D155, #461; Martin 11-30, "follows the module"): Ordering's
 * while Ordering is on (D156 as built); with only Reservations on, Reservations', as its first
 * section, since the booking page and the plan read the venue's hours too; with neither on, no
 * module's: Hours is not shown.
 */
export function hoursModuleOf(
  modules: Pick<VenueModules, 'ordering' | 'reservations'>,
): SettingsModule | null {
  if (modules.ordering) return 'ordering'
  return modules.reservations ? 'reservations' : null
}

/** The module a section belongs to at this venue: Hours follows the module that is on. */
export function moduleOfSection(
  section: SettingsSectionValue,
  rights: SettingsRights = NO_SETTINGS_RIGHTS,
): SettingsModule | null {
  return section === 'hours'
    ? hoursModuleOf(rights.modules ?? MODULES_BEFORE_THE_SWITCH)
    : SETTINGS_MODULE_OF[section]
}

/**
 * The section a module's "Settings" opens, when no `?section=` is asked for: Hours wherever it is
 * shown, except in Ordering's Settings while the venue has no day opened (`rights.hoursOpened` is
 * false): hours are optional then and gate nothing, so it opens on Ordering, which tonight needs.
 * The row keeps its order (Hours first); only this default moves. Where `hoursOpened` is not
 * known, Hours opens, as before.
 */
export function firstSectionOf(
  module: SettingsModule,
  rights: SettingsRights = NO_SETTINGS_RIGHTS,
  hasTill = false,
): SettingsSectionValue {
  const usual =
    moduleOfSection('hours', rights) !== module
      ? FIRST_SECTION_OF[module]
      : module === 'ordering' && rights.hoursOpened === false
        ? 'ordering'
        : 'hours'
  // Somebody who may not read it opens the first section they are offered.
  if (rights.unreadable?.has(usual) !== true) return usual
  return settingsSectionsOf(hasTill, rights, module)[0] ?? usual
}

/**
 * Where the venue's Hours are, or null when neither module is on: the screen, and its query (none,
 * Hours being its module's first section).
 */
export function hoursScreenOf(
  modules: Pick<VenueModules, 'ordering' | 'reservations'>,
): SettingsVenueScreen | null {
  const module = hoursModuleOf(modules)
  return module === null ? null : SETTINGS_SCREEN_OF[module]
}

/**
 * The query that opens Hours on `hoursScreenOf`'s screen: none where Hours is what that screen
 * opens on, `?section=hours` in Ordering's Settings while no day is opened (#1137).
 */
export function hoursQueryOf(
  modules: Pick<VenueModules, 'ordering' | 'reservations'>,
  hoursOpened: boolean,
): VenuePathQuery {
  return settingsQueryOf('hours', undefined, { ...NO_SETTINGS_RIGHTS, modules, hoursOpened })
}

/** The section shown when `?section=` is absent or unknown (an unoffered one opens its module's first). */
export const DEFAULT_SETTINGS_SECTION: SettingsSectionValue = 'general'

/**
 * What the sections that draw a venue's data are read under, any one of them. The other sections are
 * offered by their own flags in `SettingsRights`. General draws the cards the person may see: the
 * venue's under `venue.see`, the menus' under `menu.see`, the menu source's (with a till) under
 * `venue_pos.see`.
 */
export const SECTION_READS = {
  general: ['venue.see', 'menu.see', 'venue_pos.see'],
  hours: ['venue.see'],
  ordering: ['venue.see'],
  reservations: ['booking_settings.see'],
  songs: ['venue.see'],
} as const satisfies Partial<Record<SettingsSectionValue, readonly VenueKey[]>>

/** The sections of `SECTION_READS` somebody holding what `holds` answers may not read. */
export function unreadableSections(
  holds: (key: VenueKey) => boolean,
  hasTill: boolean,
): ReadonlySet<SettingsSectionValue> {
  return new Set(
    (Object.keys(SECTION_READS) as (keyof typeof SECTION_READS)[]).filter(
      (section) =>
        !SECTION_READS[section].some((key) => (key !== 'venue_pos.see' || hasTill) && holds(key)),
    ),
  )
}

/** Which permission-gated sections the signed-in person's role holds the right for. */
export interface SettingsRights {
  /** The sections they may not read (`unreadableSections`); left out, they read every one. */
  readonly unreadable?: ReadonlySet<SettingsSectionValue>
  /** `people.see`, `roles.see` or `devices.see`: Staff and roles. */
  readonly roles: boolean
  /** `venue.alerts` or `venue.telegram`: Alerts. */
  readonly alerts: boolean
  /** `publish.see`: Publish and Versioning. Left out, they are offered. */
  readonly versions?: boolean
  /**
   * The venue's POS can take card payments (D122 §3, #116): Paying is listed for every role then,
   * read-only without an `account` permission. Never at a venue no POS serves.
   */
  readonly paying?: boolean
  /**
   * The venue's modules (D155): where Hours is shown, and which module's sections are offered.
   * Left out, as before the switch.
   */
  readonly modules?: Pick<VenueModules, 'ordering' | 'reservations'> &
    Partial<Pick<VenueModules, 'song_requests'>>
  /**
   * The venue's ordering hours have at least one open day (`hoursConfigured`). False opens
   * Ordering's Settings on Ordering instead of Hours; left out, Hours opens, as before.
   */
  readonly hoursOpened?: boolean
}

/** No rights: what the Settings tab assumes until the page has read them. */
export const NO_SETTINGS_RIGHTS: SettingsRights = { roles: false, alerts: false }

/**
 * The sections a venue has (Publish only with a till; Staff, Alerts and Paying only with their
 * right), of one module when one is named.
 */
export function settingsSectionsOf(
  hasTill: boolean,
  rights: SettingsRights = NO_SETTINGS_RIGHTS,
  module?: SettingsModule,
): readonly SettingsSectionValue[] {
  const modules = rights.modules ?? MODULES_BEFORE_THE_SWITCH
  return SETTINGS_SECTION_DEFS.map((section) => section.value).filter((value) => {
    const home = moduleOfSection(value, rights)
    if (home === null) return false
    // A section of a module that is off is not offered, and Hours with neither module on is not
    // either (it has no home then). The switch is read by the module's own name, never by the
    // Settings module's: song requests are `songs` here and `song_requests` in the venue's settings.
    const switched = MODULE_OF_SETTINGS[home]
    if (switched !== null && modules[switched] !== true) return false
    if (module !== undefined && home !== module) return false
    if (rights.unreadable?.has(value) === true) return false
    if (value === 'publish') return hasTill && rights.versions !== false
    if (value === 'versioning') return rights.versions !== false
    if (value === 'staff') return rights.roles
    if (value === 'alerts') return rights.alerts
    if (value === 'paying') return rights.paying === true
    return true
  })
}

/**
 * The section a `?section=` value opens for a venue with or without a till. A known section the
 * venue or the person is not offered (Paying without a POS, Alerts without the right) opens its
 * own module's first section, so the person stays in that module's Settings; anything else opens
 * the default.
 */
export function settingsSectionOf(
  requested: unknown,
  hasTill: boolean,
  rights: SettingsRights = NO_SETTINGS_RIGHTS,
): SettingsSectionValue {
  const sections = settingsSectionsOf(hasTill, rights)
  const offered = sections.find((section) => section === requested)
  if (offered !== undefined) return offered
  if (!isSettingsSection(requested)) return DEFAULT_SETTINGS_SECTION
  const home = moduleOfSection(requested, rights)
  const first = home === null ? DEFAULT_SETTINGS_SECTION : firstSectionOf(home, rights, hasTill)
  return sections.includes(first) ? first : DEFAULT_SETTINGS_SECTION
}

function isSettingsSection(value: unknown): value is SettingsSectionValue {
  return typeof value === 'string' && Object.hasOwn(SETTINGS_MODULE_OF, value)
}

/** A page's query as Next.js hands it over. */
export type VenueQuery = Readonly<Record<string, string | readonly string[] | undefined>>

/** What Settings offers this person at this venue, for resolving a `?section=`. */
export interface SettingsOffer {
  readonly hasTill: boolean
  readonly rights: SettingsRights
}

/** A screen that is a Settings: the venue's own, or one module's (D156). */
export type SettingsVenueScreen =
  | 'settings'
  | 'ordering-settings'
  | 'reservations-settings'
  | 'songs-settings'

/** The screen each module's Settings is (D156, D155): the venue's own, and one per module. */
export const SETTINGS_SCREEN_OF: Readonly<Record<SettingsModule, SettingsVenueScreen>> = {
  venue: 'settings',
  ordering: 'ordering-settings',
  reservations: 'reservations-settings',
  songs: 'songs-settings',
}

/** The module whose Settings a screen is, or null for a screen that is not a Settings. */
export function settingsModuleOfScreen(screen: VenueScreen): SettingsModule | null {
  const found = (Object.keys(SETTINGS_SCREEN_OF) as SettingsModule[]).find(
    (module) => SETTINGS_SCREEN_OF[module] === screen,
  )
  return found ?? null
}

/** The screen a tab of the old venue page is now (`?tab=settings` is the venue's own Settings). */
const SCREEN_OF_TAB: Readonly<Record<WorkspaceTabValue, VenueScreen>> = {
  studio: 'studio',
  tables: 'tables',
  tonight: 'tonight',
  reservations: 'reservations',
  settings: 'settings',
}

/** The screen a tab of the venue's page opens (a shared device's row names its screens so). */
export function screenOfTab(tab: WorkspaceTabValue): VenueScreen {
  return SCREEN_OF_TAB[tab]
}

/** The tab whose name a screen carries, or null for a screen no tab opens (Design, filling from a file, print). */
export function tabOfScreen(screen: VenueScreen): WorkspaceTabValue | null {
  const found = (Object.keys(SCREEN_OF_TAB) as WorkspaceTabValue[]).find(
    (tab) => SCREEN_OF_TAB[tab] === screen,
  )
  return found ?? null
}

/**
 * The parameters each screen reads, in the order the address writes them. The Studio's `section`
 * is a menu section's id (`item-param.ts`), not a Settings section. Anything else a link carries
 * (another screen's `view`, Paying's `connection` on the Studio) is left behind, so one screen's
 * state never leaks into another's (lane 6 step 0, C1). A Settings screen's `section` and Paying's
 * `connection` are resolved by `canonicalScreenAddress` itself.
 */
const KEPT_PARAMS: Readonly<Partial<Record<VenueScreen, readonly string[]>>> = {
  studio: ['menu', 'section', 'item', 'sub', 'tag', 'names', 'untranslated'],
  'studio-fill': ['menu'],
  design: ['menu', PART_PARAM],
  // `entry` is the line of the Log a payment's "Why" opens (#1290).
  tonight: ['view', 'day', 'entry'],
  reservations: ['view', 'day', 'guest'],
}

function oneOf(query: VenueQuery, key: string): string | undefined {
  const value = query[key]
  return typeof value === 'string' ? value : undefined
}

function keptOf(screen: VenueScreen, query: VenueQuery): VenuePathQuery {
  const kept: Record<string, string | undefined> = {}
  for (const key of KEPT_PARAMS[screen] ?? []) kept[key] = oneOf(query, key)
  return kept
}

/**
 * The one address of a screen that is not a Settings: its own parameters kept, the others left
 * behind, and the Studio's old Design subtab (`sub=design`) the Design page, on the same menu (D129).
 */
function plainScreenAddress(screen: VenueScreen, query: VenueQuery): VenueAddress {
  const shown = screen === 'studio' && oneOf(query, 'sub') === 'design' ? 'design' : screen
  return { screen: shown, query: keptOf(shown, query) }
}

/**
 * The section a Settings screen of `module` opens for `requested`: the module's first when none or
 * an unknown one is asked for; a known one where it is offered, whichever module's it is (the
 * address then moves to that module's Settings); a known one the venue or the person is not
 * offered (Paying without a POS, Alerts without the right) opens its own module's first.
 */
export function settingsSectionAt(
  module: SettingsModule,
  requested: unknown,
  offer: SettingsOffer,
): SettingsSectionValue {
  if (!isSettingsSection(requested)) return firstSectionOf(module, offer.rights, offer.hasTill)
  return settingsSectionOf(requested, offer.hasTill, offer.rights)
}

/** The query of a module's Settings showing `section`: none for the module's first section. */
function settingsQueryOf(
  section: SettingsSectionValue,
  connection: string | undefined,
  rights: SettingsRights = NO_SETTINGS_RIGHTS,
  role?: string,
  hasTill = false,
): VenuePathQuery {
  const home = moduleOfSection(section, rights) ?? 'venue'
  return {
    section: section === firstSectionOf(home, rights, hasTill) ? undefined : section,
    // The payment provider's return and refresh addresses (#116) are Paying's alone.
    connection: section === 'paying' ? connection : undefined,
    // The role opened on Staff and roles (#1279): a save, a reload and "back" keep it open.
    role: section === 'staff' ? role : undefined,
  }
}

/** A venue screen's address: the screen, and what it keeps in its query. */
export interface VenueAddress {
  readonly screen: VenueScreen
  readonly query: VenuePathQuery
}

/**
 * The one address a request for `screen` with `query` means (C1, C9): only the parameters the
 * screen reads; on a Settings screen the section resolved against what the person is offered (a
 * section of another module moves to that module's Settings) and left out when it is the module's
 * first.
 */
export function canonicalScreenAddress(
  screen: VenueScreen,
  query: VenueQuery,
  offer: SettingsOffer,
): VenueAddress {
  const module = settingsModuleOfScreen(screen)
  if (module === null) return plainScreenAddress(screen, query)
  const section = settingsSectionAt(module, oneOf(query, 'section'), offer)
  return {
    screen: SETTINGS_SCREEN_OF[moduleOfSection(section, offer.rights) ?? 'venue'],
    query: settingsQueryOf(
      section,
      oneOf(query, 'connection'),
      offer.rights,
      oneOf(query, 'role'),
      offer.hasTill,
    ),
  }
}

/**
 * Where a request for `screen` with `query` should be sent instead, or null when it already is the
 * one address it means. The parameters are compared as a set, whatever their order.
 */
export function screenAddressRedirect(
  venueId: string,
  screen: VenueScreen,
  query: VenueQuery,
  offer: SettingsOffer,
): string | null {
  const target = canonicalScreenAddress(screen, query, offer)
  const wanted = Object.entries(target.query).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string',
  )
  const keys = Object.keys(query).filter((key) => query[key] !== undefined)
  const same =
    target.screen === screen &&
    keys.length === wanted.length &&
    wanted.every(([key, value]) => query[key] === value)
  return same ? null : venuePath(venueId, target.screen, target.query)
}

/**
 * Where an old link of the venue's page (`/venues/<id>?tab=…&section=…`, before #460) leads now:
 * the screen it meant, with what that screen keeps. The composer is the Studio, the Design tab and
 * subtab the Design page (D129), the Integration tab Settings › General, the Publishing tab Settings
 * › Publish (D97), a Settings section its module's Settings (D156), an unknown tab and no tab at
 * all the Studio. Hours goes where the venue's modules show it (`hoursScreenOf`, D155, #461), and
 * to the venue's own Settings when neither module is on. `hoursOpened` is whether the venue has a
 * day opened: without one an old Hours link keeps `?section=hours`, Ordering's Settings opening on
 * Ordering then (#1137). What the person may open there is that screen's guard's to decide, after
 * this.
 */
export function legacyVenueAddress(
  query: VenueQuery,
  modules: Pick<VenueModules, 'ordering' | 'reservations'> = MODULES_BEFORE_THE_SWITCH,
  hoursOpened?: boolean,
): VenueAddress {
  const requested = oneOf(query, 'tab')
  if (requested === 'design') return plainScreenAddress('design', query)
  const tab = workspaceTabOf(requested, { reservations: true })
  if (tab !== 'settings') return plainScreenAddress(SCREEN_OF_TAB[tab], query)
  const asked =
    requested === 'integration'
      ? 'general'
      : requested === 'publishing'
        ? 'publish'
        : oneOf(query, 'section')
  const rights: SettingsRights = { ...NO_SETTINGS_RIGHTS, modules, hoursOpened }
  const known = isSettingsSection(asked) ? asked : FIRST_SECTION_OF.venue
  // Hours with neither module on is shown nowhere: the venue's own Settings, not a 404.
  const section = moduleOfSection(known, rights) === null ? FIRST_SECTION_OF.venue : known
  return {
    screen: SETTINGS_SCREEN_OF[moduleOfSection(section, rights) ?? 'venue'],
    query: settingsQueryOf(section, oneOf(query, 'connection'), rights, oneOf(query, 'role')),
  }
}
