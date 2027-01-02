// The browser's half of a person's own phone (#1280), with the phone and our endpoints faked.
import { startAuthentication, startRegistration, WebAuthnError } from '@simplewebauthn/browser'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { alertsHere } from '@/service/push-device'

import { addPasskey, myPasskeys, removePasskey, setUpPhone, signInByPasskey } from './own-phone'

vi.mock('@simplewebauthn/browser', async (original) => ({
  ...(await original<typeof import('@simplewebauthn/browser')>()),
  startAuthentication: vi.fn(),
  startRegistration: vi.fn(),
}))

vi.mock('@/service/push-device', () => ({ alertsHere: vi.fn(async () => null) }))

const fetched = vi.fn<typeof fetch>()
vi.stubGlobal('fetch', fetched)
const json = (body: unknown, status = 200) => Response.json(body, { status })
const sent = () =>
  fetched.mock.calls.map(([path, init]) => [path, JSON.parse(String(init?.body))] as const)

beforeEach(() => {
  fetched.mockReset()
  vi.mocked(startRegistration)
    .mockReset()
    .mockResolvedValue({ id: 'made' } as never)
  vi.mocked(startAuthentication)
    .mockReset()
    .mockResolvedValue({ id: 'used' } as never)
})

const named = (name: string) => Object.assign(new Error('from the phone'), { name })
const coded = (code: ConstructorParameters<typeof WebAuthnError>[0]['code']) =>
  new WebAuthnError({ message: 'from the phone', code, cause: new Error('cause') })

describe('setUpPhone', () => {
  it('asks with the code, makes the passkey and saves it', async () => {
    const options = { challenge: 'abc' }
    fetched
      .mockResolvedValueOnce(json({ ok: true, options }))
      .mockResolvedValueOnce(json({ ok: true, signedIn: true }))
    expect(await setUpPhone('ABC-DEF-GHJ')).toEqual({ ok: true, signedIn: true })
    expect(startRegistration).toHaveBeenCalledWith({ optionsJSON: options })
    expect(sent()).toEqual([
      ['/api/auth/phone/code', { code: 'ABC-DEF-GHJ' }],
      ['/api/auth/phone/save', { passkey: { id: 'made' } }],
    ])
  })

  it.each([
    [json({ ok: false, error: 'code_expired' }, 400), 'code_expired'],
    [json({ message: 'slow down' }, 429), 'too_many'],
    [json({ ok: false, error: 'something new' }, 400), 'failed'],
    [new Response('<html>', { status: 502 }), 'failed'],
  ] as const)('never asks the phone after a refusal (%#)', async (answer, error) => {
    fetched.mockResolvedValueOnce(answer)
    expect(await setUpPhone('ABC')).toEqual({ ok: false, error })
    expect(startRegistration).not.toHaveBeenCalled()
  })

  it.each([
    [named('NotAllowedError'), 'cancelled'],
    [named('AbortError'), 'cancelled'],
    [named('NotSupportedError'), 'no_lock_or_unsupported'],
    [named('SecurityError'), 'failed'],
    [coded('ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED'), 'already_here'],
    [coded('ERROR_AUTHENTICATOR_MISSING_USER_VERIFICATION_SUPPORT'), 'no_lock_or_unsupported'],
  ])('saves nothing when the phone made none (%#)', async (thrown, error) => {
    fetched.mockResolvedValueOnce(json({ ok: true, options: {} }))
    vi.mocked(startRegistration).mockRejectedValue(thrown)
    expect(await setUpPhone('ABC')).toEqual({ ok: false, error })
    expect(fetched).toHaveBeenCalledTimes(1)
  })

  it('says it failed when the connection is down', async () => {
    fetched.mockRejectedValue(new TypeError('offline'))
    expect(await setUpPhone('ABC')).toEqual({ ok: false, error: 'failed' })
  })
})

describe('a browser where somebody’s alerts are on', () => {
  it('sends their address along, for the server to end them by', async () => {
    const alerts = 'https://push.example.test/this-phone'
    vi.mocked(alertsHere).mockResolvedValueOnce(alerts).mockResolvedValueOnce(alerts)
    fetched.mockImplementation(async () => json({ ok: true, options: {} }))
    await setUpPhone('ABC-DEF-GHJ')
    await signInByPasskey('sign_in')
    expect(sent().map(([, body]) => body)).toEqual([
      { code: 'ABC-DEF-GHJ' },
      { passkey: { id: 'made' }, alerts },
      { for: 'sign_in' },
      { passkey: { id: 'used' }, alerts },
    ])
  })
})

describe('signInByPasskey', () => {
  it.each(['sign_in', 'confirm'] as const)('says what it is for: %s', async (purpose) => {
    fetched
      .mockResolvedValueOnce(json({ ok: true, options: { challenge: 'abc' } }))
      .mockResolvedValueOnce(json({ ok: true }))
    expect(await signInByPasskey(purpose)).toEqual({ ok: true })
    expect(sent()).toEqual([
      ['/api/auth/passkey/options', { for: purpose }],
      ['/api/auth/passkey/verify', { passkey: { id: 'used' } }],
    ])
  })

  it('tells a phone that was removed from a prompt that was closed', async () => {
    fetched
      .mockResolvedValueOnce(json({ ok: true, options: {} }))
      .mockResolvedValueOnce(json({ ok: false, error: 'phone_gone' }, 401))
    expect(await signInByPasskey('sign_in')).toEqual({ ok: false, error: 'phone_gone' })
    fetched.mockResolvedValueOnce(json({ ok: true, options: {} }))
    vi.mocked(startAuthentication).mockRejectedValue(named('NotAllowedError'))
    expect(await signInByPasskey('sign_in')).toEqual({ ok: false, error: 'cancelled' })
  })
})

describe('somebody’s own passkeys', () => {
  it('makes one with what the server asks, and sends it', async () => {
    const options = { challenge: 'abc' }
    fetched
      .mockResolvedValueOnce(json({ ok: true, options }))
      .mockResolvedValueOnce(json({ ok: true }))
    expect(await addPasskey()).toEqual({ ok: true })
    expect(startRegistration).toHaveBeenCalledWith({ optionsJSON: options })
    expect(sent()).toEqual([
      ['/api/auth/passkey/new', {}],
      ['/api/auth/passkey/add', { passkey: { id: 'made' } }],
    ])
  })

  it('never asks the device when the sign-in is too old, and sends nothing it did not make', async () => {
    fetched.mockResolvedValueOnce(json({ ok: false, error: 'sign_in_again' }))
    expect(await addPasskey()).toEqual({ ok: false, error: 'sign_in_again' })
    expect(startRegistration).not.toHaveBeenCalled()
    fetched.mockResolvedValueOnce(json({ ok: true, options: {} }))
    vi.mocked(startRegistration).mockRejectedValue(named('NotAllowedError'))
    expect(await addPasskey()).toEqual({ ok: false, error: 'cancelled' })
    expect(fetched).toHaveBeenCalledTimes(2)
  })

  it('ends one with this browser’s alerts, for when its sign-in goes too', async () => {
    vi.mocked(alertsHere).mockResolvedValueOnce('https://push.example.test/here')
    fetched.mockResolvedValueOnce(json({ ok: true, signedOut: true }))
    expect(await removePasskey('key-1')).toEqual({ ok: true, signedOut: true })
    expect(sent()).toEqual([
      ['/api/auth/passkey/remove', { id: 'key-1', alerts: 'https://push.example.test/here' }],
    ])
  })

  it('says it failed when the connection is down', async () => {
    fetched.mockRejectedValue(new TypeError('offline'))
    const failed = { ok: false, error: 'failed' }
    expect(await myPasskeys()).toEqual(failed)
    expect(await addPasskey()).toEqual(failed)
    expect(await removePasskey('key-1')).toEqual(failed)
  })
})
