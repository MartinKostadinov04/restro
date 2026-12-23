// A venue's modules (D155, D210; GLOSSARY "Module"): the parts of Restro a venue can have beside the
// menu every venue has. Ordering (Tonight and its Settings), reservations (the book, the plan and
// the guests) and song requests (the DJ's queue).
//
// Two keys of `venues.settings`, each {ordering, reservations, song_requests}:
// - `modules`: which are on. The organisation's owner switches them.
// - `modules_opened`: which the venue has access to. Restro's team gives and removes it.
//
// Written only in core/apply, by `setModules`, `setOpenedModules` and `provisionVenue` (rule 1),
// and neither key is published (rules 3, 4): they are the admin's, not a guest's. A venue with no
// `modules` reads as before the switch existed (ordering and reservations on, song requests off); a
// venue made since starts with the menu only (`NEW_VENUE_MODULES`). Pure: no I/O.

import { z } from 'zod'

/** The modules, in the order the admin lists them. */
export const VENUE_MODULES = ['ordering', 'reservations', 'song_requests'] as const

/** One module of a venue. The menu is not one: every venue has it. */
export type VenueModule = (typeof VENUE_MODULES)[number]

/** The key of `venues.settings` the switch lives under. */
export const MODULES_SETTINGS_KEY = 'modules'

/** The key of `venues.settings` the access lives under. */
export const MODULES_OPENED_SETTINGS_KEY = 'modules_opened'

/** The modules of one venue, as stored. */
export const VenueModulesSchema = z.strictObject({
  ordering: z.boolean(),
  reservations: z.boolean(),
  song_requests: z.boolean(),
})

/** Which modules a venue has on. */
export type VenueModules = z.output<typeof VenueModulesSchema>

/**
 * What a venue with no stored switch has: what every venue had before the switch (D155 "existing
 * venues keep what they have"): Tonight and Reservations, and no song requests.
 */
export const MODULES_BEFORE_THE_SWITCH: VenueModules = Object.freeze({
  ordering: true,
  reservations: true,
  song_requests: false,
})

/** What a venue made since the switch starts with: the menu only (D155), and access to no module. */
export const NEW_VENUE_MODULES: VenueModules = Object.freeze({
  ordering: false,
  reservations: false,
  song_requests: false,
})

/**
 * The modules of a venue (`venues.settings.modules`). No key, or a value that does not read, is
 * what the venue had before the switch: a stored value only ever comes from core/apply, so an
 * unreadable one is a bug, and hiding a venue's Tonight over it would stop its night.
 */
export function readModules(settings: unknown): VenueModules {
  return storedModules(settings, MODULES_SETTINGS_KEY) ?? MODULES_BEFORE_THE_SWITCH
}

/**
 * The modules a venue has access to (`venues.settings.modules_opened`, D210), answered per module:
 * its stored access, or on now. So a venue with no key, or with a value that does not read, has
 * access to the modules it has on, and no module can read as on without access.
 */
export function readOpenedModules(settings: unknown): VenueModules {
  const on = readModules(settings)
  const stored = storedModules(settings, MODULES_OPENED_SETTINGS_KEY)
  if (stored === null) return on
  return {
    ordering: stored.ordering || on.ordering,
    reservations: stored.reservations || on.reservations,
    song_requests: stored.song_requests || on.song_requests,
  }
}

/** One of the two keys as stored; null when it is missing or does not read. */
function storedModules(settings: unknown, key: string): VenueModules | null {
  if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) return null
  const stored = Object.hasOwn(settings, key)
    ? (settings as Record<string, unknown>)[key]
    : undefined
  const parsed = VenueModulesSchema.safeParse(stored)
  return parsed.success ? parsed.data : null
}
