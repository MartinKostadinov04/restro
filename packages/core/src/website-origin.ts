// The club's own website as a venue setting (#609, story 31): up to three sites that may show the
// venue's booking page in a frame, besides its own origin and the sites configuration names (#581,
// D178). The owner types each one in Settings › Reservations; the venue's booking file publishes
// them, and the booking page's `frame-ancestors` reads them from there (rule 4).
//
// One shape for the setting, the command and the file: an `https://` origin with no path, query or
// `#part`, no name and password, and a host name or IPv4 address (a port is fine). Plain `http://`
// is refused: a club's site on the web is served over https, and the policy would let any network
// in between frame the page. No IPv6 address and no `*`: a policy's host-source has no form for
// the first, and the second would allow every site under a name. A name outside ASCII is kept in
// punycode (`xn--…`), as the browser compares it. Stored and published as the browser writes an
// origin (`URL.origin`: lower case, no default port), so `https://Club.example:443/` is
// `https://club.example`.
import { z } from 'zod'

/** The most websites one venue may name (#609). */
export const VENUE_WEBSITES_MAX = 3

/** The longest address the field takes: a host name's 253 characters, the scheme and a port. */
export const WEBSITE_ORIGIN_MAX_LENGTH = 300

const HOST = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/

/**
 * The origin `text` names, as the browser writes it, or null where it is not one a venue may name:
 * not `https://`, a path, query or `#part` after the host, a name and password, or a host that is
 * no plain name or IPv4 address. Spaces around it are ignored.
 */
export function websiteOriginOf(text: string): string | null {
  const trimmed = text.trim()
  if (trimmed.length > WEBSITE_ORIGIN_MAX_LENGTH || !/^https:\/\//i.test(trimmed)) return null
  // Anything after the host but one `/` is refused before the parser could drop it (`#`, `?`).
  const rest = trimmed.slice('https://'.length)
  if (/[/?#\\@\s]/.test(rest.replace(/\/$/, ''))) return null
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || !HOST.test(url.hostname)) return null
  return url.origin
}

/** One website a venue names: any text `websiteOriginOf` reads, given back as its origin. */
export const WebsiteOriginSchema = z
  .string()
  .max(WEBSITE_ORIGIN_MAX_LENGTH)
  .transform((text, context) => {
    const origin = websiteOriginOf(text)
    if (origin === null) {
      context.addIssue({ code: 'custom', message: 'an https:// origin with no path' })
      return z.NEVER
    }
    return origin
  })

/** A venue's websites: none to three, each named once. */
export const VenueWebsitesSchema = z
  .array(WebsiteOriginSchema)
  .max(VENUE_WEBSITES_MAX)
  .refine((origins) => new Set(origins).size === origins.length, 'a website named twice')
