// The venue a signed-in person opened last (D158), remembered in one first-party cookie so that
// `/` and a fresh sign-in open it again. Pure: the name, the lifetime, the cookie's shape and the
// choice itself, with no I/O, so the proxy (which sets it), the home page (which reads it) and the
// tests all use the same words.
//
// The cookie holds our prefixed venue id and nothing else (rule 3: no POS id, no personal data). It
// is a hint, never a grant: it is read back only against the venues this person can open right now.
//
// Why it needs no consent banner (D158): it is strictly necessary for the service the signed-in
// person asked for, and a user-interface customisation cookie is exempt for the length of a
// session (Article 29 Working Party, Opinion 04/2012, WP194, section 3.6). A longer life would need
// a consent route (Martin's decision #430), so it is a session cookie and `LAST_VENUE_MAX_AGE_SECONDS`
// is the one line to change then.
import { isId } from '@restro/core'

/** The cookie's name. Staff side only: the proxy never sets it for a guest page. */
export const LAST_VENUE_COOKIE = 'restro_last_venue'

/** How long it lives, in seconds; undefined is a session cookie (gone when the browser closes). */
export const LAST_VENUE_MAX_AGE_SECONDS: number | undefined = undefined

/** The venue id a cookie value names, or null when it is not a venue id's shape. */
export function lastVenueFromCookie(value: string | undefined | null): string | null {
  return typeof value === 'string' && isId('vn', value) ? value : null
}

/**
 * The venue `/` opens, or null for the venues list: the only venue the person can open, else the
 * remembered one if they can still open it, else none. A remembered venue that is not among
 * `openable` (role removed, venue deleted or off, another organisation's) is never opened.
 */
export function chooseOpeningVenue(
  openable: readonly string[],
  remembered: string | undefined | null,
): string | null {
  if (openable.length === 1) return openable[0] ?? null
  const last = lastVenueFromCookie(remembered)
  return last !== null && openable.includes(last) ? last : null
}
