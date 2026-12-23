// The admin's address of each screen of a venue (D161, #460): `/venues/<id>/<screen>`, with what
// the screen keeps in its query (a view, a day, a Settings section) after it. `venuePath` is the one
// place that builds them: the sidebar, every in-app link, the server actions' refresh, the worker's
// push link and the payment provider's return address all call it, so no code assembles a venue's
// address by hand. `songsOffPath` builds on it for a page that is no screen (#1265). Pure: no I/O,
// and nothing in it but our own ids (rule 3).

/**
 * A venue's screens, each at its own path. The menu's (Studio, Table manager, with the Design page,
 * filling in from a file and the printed sheet of table codes beside them), each module's (Tonight, Reservations and the DJ's
 * song requests, and their Settings; D155, D156) and the venue's own Settings.
 */
export const VENUE_SCREEN_PATHS = {
  studio: 'studio',
  'studio-fill': 'studio/fill',
  design: 'design',
  tables: 'tables',
  'tables-print': 'tables/print',
  tonight: 'tonight',
  'ordering-settings': 'ordering/settings',
  reservations: 'reservations',
  'reservations-settings': 'reservations/settings',
  songs: 'songs',
  'songs-settings': 'songs/settings',
  settings: 'settings',
} as const

/** One of a venue's screens. */
export type VenueScreen = keyof typeof VENUE_SCREEN_PATHS

/** The screens, in the order their paths are declared. */
export const VENUE_SCREENS = Object.keys(VENUE_SCREEN_PATHS) as readonly VenueScreen[]

/** What a screen keeps in its address: a missing or null value is left out. */
export type VenuePathQuery = Readonly<Record<string, string | null | undefined>>

/**
 * The address of a venue's screen: `/venues/<id>/<screen>?<query>#<fragment>`. Without a screen it
 * is the venue's own address, which opens the person's first screen there. The query keeps the order
 * it is given.
 */
export function venuePath(
  venueId: string,
  screen?: VenueScreen,
  query: VenuePathQuery = {},
  fragment?: string,
): string {
  const base = `/venues/${encodeURIComponent(venueId)}`
  const path = screen === undefined ? base : `${base}/${VENUE_SCREEN_PATHS[screen]}`
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null) params.set(key, value)
  }
  const search = params.toString()
  return `${path}${search === '' ? '' : `?${search}`}${fragment === undefined ? '' : `#${fragment}`}`
}

/**
 * The address of the page that says there is nothing to open at a venue: a DJ's song requests are off
 * (#1265), or a role there opens no screen (#1305).
 * `/venues/<id>/songs/off`. It is no screen, so no menu lists it and `venueScreenOfPath` reads null.
 */
export function songsOffPath(venueId: string): string {
  return `${venuePath(venueId, 'songs')}/off`
}

const SCREEN_OF_PATH: ReadonlyMap<string, VenueScreen> = new Map(
  VENUE_SCREENS.map((screen) => [VENUE_SCREEN_PATHS[screen], screen]),
)

/**
 * Which venue and screen a pathname is, or null when it is not a venue's address. The venue's own
 * address (`/venues/<id>`) has no screen.
 */
export function venueScreenOfPath(
  pathname: string,
): { readonly venueId: string; readonly screen: VenueScreen | null } | null {
  const match = /^\/venues\/([^/?#]+)(?:\/([^?#]*?))?\/?$/.exec(pathname)
  if (match === null) return null
  const [, id, rest] = match
  if (id === undefined) return null
  const venueId = decodeURIComponent(id)
  if (rest === undefined || rest === '') return { venueId, screen: null }
  const screen = SCREEN_OF_PATH.get(rest)
  return screen === undefined ? null : { venueId, screen }
}
