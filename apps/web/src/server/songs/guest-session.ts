// The guest's session for song requests (D165, D121): a cookie the server issues, scoped to the
// venue, that survives a refresh and a closed browser and nothing more. No account, no profile, no
// table (D9, D170). The read of an open door issues it, so a phone holds it before it sends
// anything and a lost answer cannot lose it (issue 1422); each ask sends it again, for its whole
// life from that ask. The cookie is 256 random bits; only its sha-256 is ever stored or compared, so
// a stolen database reads nothing and an invented value matches no row.
//
// One cookie per venue, so one venue's session never reaches another's, and it is read only by
// `/api/songs` (its path), never by a menu or a booking page. It lasts a night and a half: the
// request it names belongs to a service day, and the day's own end is the real limit.

import { createHash, randomBytes } from 'node:crypto'

/** How long the session cookie lives (seconds): a night's worth and then some. */
export const SONG_SESSION_SECONDS = 36 * 60 * 60

/** A session cookie's value: 32 random bytes, base64url. */
const COOKIE_VALUE = /^[A-Za-z0-9_-]{43}$/

/** The cookie's name for a venue (`vn_…` ids are letters, digits and underscores). */
export function songSessionCookieName(venueId: string): string {
  return `restro_songs_${venueId.replaceAll(/[^A-Za-z0-9_]/g, '')}`
}

/** What a song session is made of. */
export interface SongSession {
  /** The sha-256 of the cookie's value, which is all the platform ever keeps (D165). */
  readonly hash: string
  /** The cookie's own value, for an answer that starts its life again. */
  readonly value: string
  /** Set when this request had none: the value the answer must `Set-Cookie`. */
  readonly issued: string | null
}

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex')

/** The cookie's value in a `Cookie` header, or null. */
function readCookie(header: string | null, name: string): string | null {
  if (header === null) return null
  for (const part of header.split(';')) {
    const at = part.indexOf('=')
    if (at < 0) continue
    if (part.slice(0, at).trim() !== name) continue
    const value = part.slice(at + 1).trim()
    return COOKIE_VALUE.test(value) ? value : null
  }
  return null
}

/** The session this request carries, or null when it carries none. */
export function readSongSession(request: Request, venueId: string): SongSession | null {
  const value = readCookie(request.headers.get('cookie'), songSessionCookieName(venueId))
  return value === null ? null : { hash: sha256(value), value, issued: null }
}

/** The session this request carries, or a fresh one the answer must set. */
export function songSessionOf(request: Request, venueId: string): SongSession {
  const kept = readSongSession(request, venueId)
  if (kept !== null) return kept
  const value = randomBytes(32).toString('base64url')
  return { hash: sha256(value), value, issued: value }
}

/** True when the request came over https (directly, or through the proxy in front of the app). */
function secure(request: Request): boolean {
  const forwarded = request.headers.get('x-forwarded-proto')
  if (forwarded !== null) return forwarded.split(',')[0]?.trim() === 'https'
  return new URL(request.url).protocol === 'https:'
}

/**
 * The `Set-Cookie` line for a session: HttpOnly (a page script never reads it), SameSite=Lax,
 * on `/api/songs` only, Secure wherever the page is served over https.
 */
export function songSessionCookie(request: Request, venueId: string, value: string): string {
  return [
    `${songSessionCookieName(venueId)}=${value}`,
    'Path=/api/songs',
    `Max-Age=${SONG_SESSION_SECONDS}`,
    'HttpOnly',
    'SameSite=Lax',
    ...(secure(request) ? ['Secure'] : []),
  ].join('; ')
}
