import { NextRequest, type NextResponse } from 'next/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { venueFrameSites } from '@/server/booking-frame-sites'
import { config, proxy } from './proxy'

// The club's own websites come from the venue's published booking file (#609); here, from the test.
vi.mock('@/server/booking-frame-sites', async (original) => ({
  ...(await original<typeof import('@/server/booking-frame-sites')>()),
  venueFrameSites: vi.fn(async () => []),
}))
const sitesOf = vi.mocked(venueFrameSites)

/** The proxy's answer to any page but the booking page's, which it gives at once. */
function gate(incoming: NextRequest): NextResponse {
  const response = proxy(incoming)
  if (response instanceof Promise) throw new Error('the proxy waited on a page that is not booking')
  return response
}

/** The proxy's answer to a booking page, which reads the venue's file first. */
async function booking(path: string, cookie?: string): Promise<NextResponse> {
  return proxy(request(path, cookie))
}

function request(path: string, cookie?: string) {
  return new NextRequest(`http://localhost:3000${path}`, {
    headers: cookie ? { cookie } : {},
  })
}

describe('proxy (the optimistic sign-in gate)', () => {
  it('sends a visitor without a session cookie to /login and remembers where they were going', () => {
    const response = gate(request('/venues/vn_x?tab=settings'))
    expect(response.status).toBe(307)
    const location = new URL(response.headers.get('location') ?? '')
    expect(location.pathname).toBe('/login')
    expect(location.searchParams.get('next')).toBe('/venues/vn_x?tab=settings')
  })

  it('does not add ?next= for the home page', () => {
    const location = new URL(gate(request('/')).headers.get('location') ?? '')
    expect(location.pathname).toBe('/login')
    expect(location.search).toBe('')
  })

  it('lets a request with the session cookie through (the real check is in each page)', () => {
    const response = gate(request('/venues', 'restro.session_token=abc.def'))
    expect(response.headers.get('x-middleware-next')).toBe('1')
    expect(response.headers.get('location')).toBeNull()
  })

  it('does not read another application’s cookie as a session', () => {
    const response = gate(request('/venues', 'better-auth.session_token=abc.def'))
    expect(response.status).toBe(307)
  })

  it('matches the admin pages but not sign-in, the API, assets or the dev preview', () => {
    const matcher = new RegExp(`^${config.matcher[0]}$`)
    for (const path of ['/', '/venues', '/venues/vn_x', '/no-organization', '/organizations']) {
      expect(matcher.test(path), path).toBe(true)
    }
    for (const path of [
      '/login',
      // A tablet pairs before it has any sign-in (#311).
      '/pair',
      '/phone',
      // Restro's notice and terms for guests are public (#812).
      '/legal/privacy',
      '/legal/terms',
      '/api/auth/sign-in/email',
      '/api/health',
      '/_next/static/chunks/a.js',
      '/dev/fields',
      '/cdn/m/nd_x/vn_x/current.json',
      '/m/demo-club',
      '/t/tb_0123456789ABCDEFGHIJKL',
      '/book/night-group/club-night',
      '/cdn/anything-without-an-extension',
      '/favicon.ico',
      '/logo.png',
      // Staff devices fetch these with no sign-in: the browser asks for them itself (RR-86).
      '/sw.js',
      '/manifest.webmanifest',
      '/icons/icon-192.png',
    ]) {
      expect(matcher.test(path), path).toBe(false)
    }
  })
})

describe("proxy (a paired tablet's cookies, #311)", () => {
  const YEAR_AND_MORE = 400 * 24 * 60 * 60

  it('sets the session and device-key cookies again, as they are, for 400 days', () => {
    const response = gate(
      request('/venues', 'restro.session_token=abc.d%2Bef; restro.device_key=key-123'),
    )
    expect(response.headers.get('x-middleware-next')).toBe('1')
    const session = response.cookies.get('restro.session_token')
    expect(session?.value).toBe('abc.d+ef')
    expect(session?.maxAge).toBe(YEAR_AND_MORE)
    expect(session?.httpOnly).toBe(true)
    const key = response.cookies.get('restro.device_key')
    expect(key?.value).toBe('key-123')
    expect(key?.maxAge).toBe(YEAR_AND_MORE)
    expect(response.headers.get('set-cookie')).toContain('restro.session_token=abc.d%2Bef')
  })

  it('keeps a __Host- device key under its own name: Secure, path /, no Domain', () => {
    const response = gate(
      request('/venues', '__Secure-restro.session_token=abc.def; __Host-restro.device_key=key-456'),
    )
    const key = response.cookies.get('__Host-restro.device_key')
    expect(key).toMatchObject({ value: 'key-456', secure: true, path: '/', maxAge: YEAR_AND_MORE })
    expect(key?.domain).toBeUndefined()
    expect(response.cookies.get('__Secure-restro.session_token')).toMatchObject({
      value: 'abc.def',
      secure: true,
    })
    // No plain-named copy appears beside it.
    expect(response.cookies.get('restro.device_key')).toBeUndefined()
  })

  it("leaves a person's sign-in alone: no device key, no cookie set", () => {
    const response = gate(request('/venues', 'restro.session_token=abc.def'))
    expect(response.cookies.get('restro.session_token')).toBeUndefined()
    expect(response.cookies.get('restro.device_key')).toBeUndefined()
  })
})

describe("proxy (the booking page's framing policy, #581, D178)", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    sitesOf.mockClear()
  })

  it('runs on the booking page and its guest links, as a second matcher entry', () => {
    expect(config.matcher).toEqual([config.matcher[0], '/book/:path+'])
  })

  it.each(['/book/night-group/club-night', `/book/night-group/club-night/${'Ab0_'.repeat(10)}Ab0`])(
    'lets %s through with no sign-in, and names only its own origin by default',
    async (path) => {
      vi.stubEnv('BOOKING_FRAME_ANCESTORS', '')
      const response = await booking(path)
      expect(response.headers.get('x-middleware-next')).toBe('1')
      expect(response.headers.get('location')).toBeNull()
      expect(response.headers.get('content-security-policy')).toBe("frame-ancestors 'self'")
      expect(response.headers.get('x-frame-options')).toBeNull()
      expect(sitesOf).toHaveBeenCalledWith({ organization: 'night-group', venue: 'club-night' })
    },
  )

  it('names the configured sites, read from the environment it runs in', async () => {
    vi.stubEnv('BOOKING_FRAME_ANCESTORS', 'https://club.example, http://localhost:3104')
    const response = await booking('/book/night-group/club-night', 'restro.session_token=abc.def')
    expect(response.headers.get('content-security-policy')).toBe(
      "frame-ancestors 'self' https://club.example http://localhost:3104",
    )
    vi.stubEnv('BOOKING_FRAME_ANCESTORS', 'https://other.example')
    expect(
      (await booking('/book/night-group/club-night')).headers.get('content-security-policy'),
    ).toBe("frame-ancestors 'self' https://other.example")
  })

  it("adds the club's own websites from its booking file, each site once (#609)", async () => {
    vi.stubEnv('BOOKING_FRAME_ANCESTORS', 'https://demo.example')
    sitesOf.mockResolvedValueOnce(['https://club.example', 'https://demo.example'])
    const response = await booking('/book/night-group/club-night')
    expect(response.headers.get('content-security-policy')).toBe(
      "frame-ancestors 'self' https://demo.example https://club.example",
    )
  })

  it('reads no file for a path that names no venue', async () => {
    vi.stubEnv('BOOKING_FRAME_ANCESTORS', '')
    const response = await booking('/book/night-group')
    expect(response.headers.get('content-security-policy')).toBe("frame-ancestors 'self'")
    expect(sitesOf).not.toHaveBeenCalled()
  })

  it("merges the card form's policy and the framing rule into one header (#582)", async () => {
    vi.stubEnv('BOOKING_FRAME_ANCESTORS', 'https://club.example')
    vi.stubEnv('RESTRO_CARD_FORM_POLICY', "script-src 'self'; frame-src 'self'")
    const response = await booking('/book/night-group/club-night')
    expect(response.headers.get('content-security-policy')).toBe(
      "script-src 'self'; frame-src 'self'; frame-ancestors 'self' https://club.example",
    )
  })

  it('sends no framing header elsewhere: the admin keeps its config rule', () => {
    vi.stubEnv('BOOKING_FRAME_ANCESTORS', 'https://club.example')
    const response = gate(request('/venues', 'restro.session_token=abc.def'))
    expect(response.headers.get('content-security-policy')).toBeNull()
    expect(sitesOf).not.toHaveBeenCalled()
  })

  describe('remembering the last venue (D158)', () => {
    const SESSION = 'restro.session_token=abc.def'
    const VENUE = 'vn_0123456789abcdefABCDEF'

    it('sets a session cookie with only our venue id, httpOnly and SameSite=Lax', () => {
      const cookie = gate(request(`/venues/${VENUE}/studio`, SESSION)).cookies.get(
        'restro_last_venue',
      )
      expect(cookie?.value).toBe(VENUE)
      expect(cookie?.httpOnly).toBe(true)
      expect(cookie?.sameSite).toBe('lax')
      expect(cookie?.maxAge).toBeUndefined()
    })

    it('sets nothing for the list, a made-up id, a prefetch or a request without a session', () => {
      for (const path of ['/venues', '/venues/vn_x/studio', '/venues/nd_0123456789abcdefABCDEF']) {
        expect(gate(request(path, SESSION)).cookies.get('restro_last_venue'), path).toBeUndefined()
      }
      const prefetch = new NextRequest(`http://localhost:3000/venues/${VENUE}`, {
        headers: { cookie: SESSION, 'next-router-prefetch': '1' },
      })
      expect(gate(prefetch).cookies.get('restro_last_venue')).toBeUndefined()
      expect(gate(request(`/venues/${VENUE}`)).cookies.get('restro_last_venue')).toBeUndefined()
    })
  })
})
