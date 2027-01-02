// Optimistic gate for the admin: a request without a session cookie goes to /login at once,
// before anything renders. This only looks for the cookie (cheap, no database): a forged or
// expired cookie passes here and is refused by the real check in src/server/session.ts, which
// every page and action runs. Same pattern as the Next.js "Authentication" guide.
//
// The booking page (`/book/<organisation>/<venue>[/<token>]`) is public and passes untouched, with
// one header added: which sites may show it in a frame (#581, D178), its own origin and those
// `BOOKING_FRAME_ANCESTORS` names. It is sent here, per request, because the config's `headers()`
// are fixed when the image is built, and this setting belongs to the environment the image runs in.
// The page holds a card form too (a booking's prepayment, #582), so that one header also carries
// the card form's policy, which next.config.ts made when the image was built (`env`). The club's own
// websites (#609) join those sites: the venue's published booking file names them, which the proxy
// reads through the published files (`venueFrameSites`, rule 4), never the database.
import { getSessionCookie } from 'better-auth/cookies'
import { type NextRequest, NextResponse } from 'next/server'

import { bookingPagePolicy } from '@/frame-headers'
import { LAST_VENUE_COOKIE, LAST_VENUE_MAX_AGE_SECONDS } from '@/lib/last-venue'
import { bookingAddressOf, venueFrameSites } from '@/server/booking-frame-sites'
import {
  AUTH_COOKIE_PREFIX,
  DEVICE_COOKIE_MAX_AGE_SECONDS,
  DEVICE_KEY_COOKIE,
  DEVICE_KEY_HOST_COOKIE,
} from '@/server/cookie-prefix'
import { bookingFrameAncestors } from '@/server/env'

const VENUE_PAGE = /^\/venues\/(vn_[0-9A-Za-z]{22})(?:\/|$)/

// Remembers the venue a signed-in person opens (D158) in a first-party, httpOnly session cookie that
// holds only our venue id. Staff side only: the matcher already leaves the guest pages out. A
// prefetch of a link is not an opening. The id is shape-checked here and checked against what the
// person can open when it is read (`openingVenueFor`), so a forged value opens nothing.
function rememberVenue(request: NextRequest, response: NextResponse): void {
  if (
    request.headers.has('next-router-prefetch') ||
    request.headers.get('purpose') === 'prefetch'
  ) {
    return
  }
  const venueId = VENUE_PAGE.exec(request.nextUrl.pathname)?.[1]
  if (venueId === undefined || request.cookies.get(LAST_VENUE_COOKIE)?.value === venueId) return
  response.cookies.set(LAST_VENUE_COOKIE, venueId, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    ...(LAST_VENUE_MAX_AGE_SECONDS === undefined ? {} : { maxAge: LAST_VENUE_MAX_AGE_SECONDS }),
  })
}

// A paired tablet (D153, #311) is signed in until the owner removes it, but a browser keeps no
// cookie longer than 400 days. So each of its page requests sets its session and device-key
// cookies again, as they are and under the names they came with, for another 400 days. Nothing is
// checked here: the values are the browser's own, and every page checks them (`getAccess`). A
// `__Host-` key stays Secure, on path `/` and with no Domain, as its prefix requires.
const SESSION_COOKIES = [
  `__Secure-${AUTH_COOKIE_PREFIX}.session_token`,
  `${AUTH_COOKIE_PREFIX}.session_token`,
]
const DEVICE_KEY_COOKIES = [DEVICE_KEY_HOST_COOKIE, DEVICE_KEY_COOKIE]
function keepDeviceCookies(request: NextRequest, response: NextResponse): void {
  const present = (name: string) => {
    const value = request.cookies.get(name)?.value
    return value === undefined || value === '' ? null : { name, value }
  }
  const keys = DEVICE_KEY_COOKIES.map(present).filter((cookie) => cookie !== null)
  if (keys.length === 0) return
  const secure = process.env.NODE_ENV === 'production'
  const options = {
    path: '/',
    httpOnly: true,
    sameSite: 'lax' as const,
    maxAge: DEVICE_COOKIE_MAX_AGE_SECONDS,
  }
  const sessions = SESSION_COOKIES.map(present).filter((cookie) => cookie !== null)
  for (const { name, value } of [...sessions, ...keys]) {
    response.cookies.set(name, value, {
      ...options,
      secure: secure || name.startsWith('__Secure-') || name.startsWith('__Host-'),
    })
  }
}

/**
 * The booking page's one policy: the card form's, then its framing rule, which names its own
 * origin, the sites configuration names and the club's own websites, each once.
 */
async function bookingPage(request: NextRequest): Promise<NextResponse> {
  const configured = bookingFrameAncestors()
  const address = bookingAddressOf(request.nextUrl.pathname)
  const venues = address === null ? [] : await venueFrameSites(address)
  const response = NextResponse.next()
  // Read literally, so the build puts next.config.ts's value in (`CARD_FORM_POLICY_KEY`).
  const cardFormPolicy = process.env.RESTRO_CARD_FORM_POLICY ?? ''
  response.headers.set(
    'Content-Security-Policy',
    bookingPagePolicy(cardFormPolicy, [...new Set([...configured, ...venues])]),
  )
  return response
}

export function proxy(request: NextRequest): NextResponse | Promise<NextResponse> {
  if (request.nextUrl.pathname.startsWith('/book/')) return bookingPage(request)
  if (getSessionCookie(request, { cookiePrefix: AUTH_COOKIE_PREFIX })) {
    const response = NextResponse.next()
    rememberVenue(request, response)
    keepDeviceCookies(request, response)
    return response
  }

  const login = new URL('/login', request.url)
  const { pathname, search } = request.nextUrl
  if (pathname !== '/') login.searchParams.set('next', `${pathname}${search}`)
  return NextResponse.redirect(login)
}

export const config = {
  // Everything except: the sign-in page, the tablet's pairing page (#311), the page that sets up a person's own phone (#1280), Restro's public legal pages (`/legal/privacy`, `/legal/terms`, #812), Better Auth's own API and the health check, Next.js
  // internals and static files, the development-only field preview (it 404s in production) and
  // `/cdn/`, the published menus and photos, which are public by design (src/server/publish/cdn.ts),
  // and the guest's own pages: `/m/<venue>` (the menu), `/t/<token>` (a table's QR code) and
  // `/book/<organisation>/<venue>` (the booking page, #577), which the second entry matches for its
  // framing header alone (#581).
  matcher: [
    '/((?!login|pair|phone|legal/|api/|_next/|dev/|cdn/|m/|t/|book/|favicon\\.ico|.*\\.[a-zA-Z0-9]+$).*)',
    '/book/:path+',
  ],
}
