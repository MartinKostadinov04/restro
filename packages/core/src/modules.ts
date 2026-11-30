// A venue's modules (D155; GLOSSARY "Module"): the parts of Restro a venue switches on beside the
// menu every venue has. Ordering (Tonight and its Settings), reservations (the book, the plan and
// the guests) and song requests (T82, not built: the key only gives them their place).
//
// Stored in `venues.settings.modules` = {ordering, reservations, song_requests}, JSON, so no
// migration; written only by core/apply's `setModules` (rule 1) and never published (rules 3, 4):
// it is the admin's switch, not a guest's. A venue with no key reads as before the switch existed
// (ordering and reservations on, song requests off); a venue made since starts with the menu only
// (`NEW_VENUE_MODULES`). Pure: no I/O.

import { z } from 'zod'

/** The modules, in the order the admin lists them. */
export const VENUE_MODULES = ['ordering', 'reservations', 'song_requests'] as const

/** One module of a venue. The menu is not one: every venue has it. */
export type VenueModule = (typeof VENUE_MODULES)[number]

/** The key of `venues.settings` the switch lives under. */
export const MODULES_SETTINGS_KEY = 'modules'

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
 * venues keep what they have"): Tonight and Reservations, and no song requests, which are not built.
 */
export const MODULES_BEFORE_THE_SWITCH: VenueModules = Object.freeze({
  ordering: true,
  reservations: true,
  song_requests: false,
})

/** What a venue made since the switch starts with: the menu only (D155). */
export const NEW_VENUE_MODULES: VenueModules = Object.freeze({
  ordering: false,
  reservations: false,
  song_requests: false,
})

/**
 * The modules of a venue (`venues.settings.modules`). No key, or a value that does not read, is
 * what the venue had before the switch: a stored value only ever comes from `setModules`, so an
 * unreadable one is a bug, and hiding a venue's Tonight over it would stop its night.
 */
export function readModules(settings: unknown): VenueModules {
  if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) {
    return MODULES_BEFORE_THE_SWITCH
  }
  const stored = Object.hasOwn(settings, MODULES_SETTINGS_KEY)
    ? (settings as Record<string, unknown>)[MODULES_SETTINGS_KEY]
    : undefined
  const parsed = VenueModulesSchema.safeParse(stored)
  return parsed.success ? parsed.data : MODULES_BEFORE_THE_SWITCH
}
