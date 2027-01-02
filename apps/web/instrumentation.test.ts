// The server's start-up check: a bad BOOKING_FRAME_ANCESTORS (#581, D178), a PAYMENTS_ENV that is no
// environment (#1412), or a Cloudflare test secret for the human check where money is real (#1029),
// stops the app before it answers anything, naming the variable and never its value.
import { afterEach, describe, expect, it, vi } from 'vitest'

import { register } from './instrumentation'

describe('the start-up check', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('passes with the setting unset, and with good origins', () => {
    vi.stubEnv('BOOKING_FRAME_ANCESTORS', '')
    expect(() => register()).not.toThrow()
    vi.stubEnv('BOOKING_FRAME_ANCESTORS', 'https://club.example')
    expect(() => register()).not.toThrow()
  })

  it('stops the app on a bad value, naming the variable and never the value', () => {
    vi.stubEnv('BOOKING_FRAME_ANCESTORS', 'http://staging-host.example/book')
    let message = ''
    try {
      register()
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toContain('BOOKING_FRAME_ANCESTORS')
    expect(message).not.toContain('staging-host')
  })

  it('stops the app when PASSKEY_RP_ID is not this site’s (#1280)', () => {
    vi.stubEnv('BETTER_AUTH_URL', 'https://app.club.example')
    vi.stubEnv('PASSKEY_RP_ID', 'club.example')
    expect(() => register()).not.toThrow()
    vi.stubEnv('PASSKEY_RP_ID', 'other.example')
    expect(() => register()).toThrow('PASSKEY_RP_ID')
  })

  describe('PAYMENTS_ENV (#1412)', () => {
    it.each(['prod', 'live', 'productoin'])(
      'stops the app on "%s", naming the setting only',
      (value) => {
        vi.stubEnv('PAYMENTS_ENV', value)
        let message = ''
        try {
          register()
        } catch (error) {
          message = (error as Error).message
        }
        expect(message).toContain('PAYMENTS_ENV')
        expect(message).not.toContain(value)
      },
    )

    it('starts with the setting unset or empty, and with each known value', () => {
      vi.stubEnv('PAYMENTS_ENV', undefined)
      expect(() => register()).not.toThrow()
      for (const value of ['', 'development', 'test', 'staging', 'production']) {
        vi.stubEnv('PAYMENTS_ENV', value)
        expect(() => register(), value).not.toThrow()
      }
    })
  })

  describe('a Turnstile test secret where money is real (#1029)', () => {
    // Cloudflare's three published test secrets: always passes, always fails, token already spent.
    const testSecrets = [
      '1x0000000000000000000000000000000AA',
      '2x0000000000000000000000000000000AA',
      '3x0000000000000000000000000000000AA',
    ]

    const messageOf = (): string => {
      try {
        register()
      } catch (error) {
        return (error as Error).message
      }
      return ''
    }

    it.each(testSecrets)(
      'stops the app in production with %s, naming the variable only',
      (secret) => {
        vi.stubEnv('PAYMENTS_ENV', 'production')
        vi.stubEnv('TURNSTILE_SECRET_KEY', secret)
        const message = messageOf()
        expect(message).toContain('TURNSTILE_SECRET_KEY')
        expect(message).not.toContain(secret)
      },
    )

    it('reads PAYMENTS_ENV and the secret as the per-request check does: trimmed, any case', () => {
      vi.stubEnv('PAYMENTS_ENV', ' Production ')
      vi.stubEnv(
        'TURNSTILE_SECRET_KEY',
        ` ${testSecrets[0]}
`,
      )
      expect(messageOf()).toContain('TURNSTILE_SECRET_KEY')
    })

    it('starts with a test secret outside production, and with a real-looking secret in it', () => {
      for (const environment of ['test', 'development', '']) {
        vi.stubEnv('PAYMENTS_ENV', environment)
        vi.stubEnv('TURNSTILE_SECRET_KEY', testSecrets[0] as string)
        expect(() => register()).not.toThrow()
      }
      vi.unstubAllEnvs()
      vi.stubEnv('PAYMENTS_ENV', 'production')
      vi.stubEnv('TURNSTILE_SECRET_KEY', '0x4AAAAAAAreal-looking-secret-value')
      expect(() => register()).not.toThrow()
      vi.stubEnv('TURNSTILE_SECRET_KEY', '')
      expect(() => register()).not.toThrow()
    })
  })
})
