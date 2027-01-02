// The browser's half of a person's own phone (#1280): it asks the phone to make or use its passkey
// and passes what the phone says to our endpoints (`own-phones-plugin.ts`), which decide everything.
// A prompt that is closed or runs out is `cancelled`, whatever the browser calls it.
import {
  platformAuthenticatorIsAvailable,
  startAuthentication,
  startRegistration,
  WebAuthnError,
} from '@simplewebauthn/browser'

import { alertsHere } from '@/service/push-device'

const REASONS = [
  'code_wrong',
  'code_expired',
  'code_locked',
  'too_many',
  'already_here',
  'no_lock_or_unsupported',
  'unsupported',
  'phone_gone',
  'cancelled',
  'failed',
] as const
/** Why nothing was set up, or nobody was signed in. */
export type PhoneTrouble = (typeof REASONS)[number]

type Answered<T> =
  | ({ readonly ok: true } & T)
  | { readonly ok: false; readonly error: PhoneTrouble }

/** Whether the browser has passkeys at all. */
export { browserSupportsWebAuthn as passkeysHere } from '@simplewebauthn/browser'

/** Whether the phone says it has a lock a passkey can use; true where it can't be asked. */
export const lockHere = (): Promise<boolean> => platformAuthenticatorIsAvailable().catch(() => true)

async function ask<T>(path: string, body: unknown): Promise<Answered<T>> {
  const response = await fetch(`/api/auth${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (response.status === 429) return { ok: false, error: 'too_many' }
  const answer = (await response.json().catch(() => null)) as
    | (T & { ok?: boolean; error?: string })
    | null
  if (answer?.ok === true) return answer as { ok: true } & T
  return { ok: false, error: REASONS.find((reason) => reason === answer?.error) ?? 'failed' }
}

/** What the browser's refusal means. It says "not allowed" for a closed prompt and a late one. */
function troubleOf(error: unknown): PhoneTrouble {
  if (error instanceof WebAuthnError) {
    if (error.code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED') return 'already_here'
    if (
      error.code === 'ERROR_AUTHENTICATOR_MISSING_DISCOVERABLE_CREDENTIAL_SUPPORT' ||
      error.code === 'ERROR_AUTHENTICATOR_MISSING_USER_VERIFICATION_SUPPORT' ||
      error.code === 'ERROR_AUTHENTICATOR_NO_SUPPORTED_PUBKEYCREDPARAMS_ALG'
    ) {
      return 'no_lock_or_unsupported'
    }
  }
  const name = error instanceof Error ? error.name : ''
  if (name === 'NotAllowedError' || name === 'AbortError') return 'cancelled'
  return name === 'NotSupportedError' ? 'no_lock_or_unsupported' : 'failed'
}

/** What the server ends the alerts of whoever was signed in here before by, if they were on. */
async function alertsOfBefore(): Promise<{ readonly alerts?: string }> {
  const alerts = await alertsHere()
  return alerts === null ? {} : { alerts }
}

/** Sets this phone up with a code. `signedIn` is false where the phone is in and its sign-in failed. */
export async function setUpPhone(code: string): Promise<Answered<{ readonly signedIn: boolean }>> {
  try {
    const asked = await ask<{ options: Parameters<typeof startRegistration>[0]['optionsJSON'] }>(
      '/phone/code',
      { code },
    )
    if (!asked.ok) return asked
    let passkey: Awaited<ReturnType<typeof startRegistration>>
    try {
      passkey = await startRegistration({ optionsJSON: asked.options })
    } catch (error) {
      return { ok: false, error: troubleOf(error) }
    }
    return await ask('/phone/save', { passkey, ...(await alertsOfBefore()) })
  } catch {
    return { ok: false, error: 'failed' }
  }
}

/** Signs in with a passkey this device has, or shows that it is still the person signed in. */
export async function signInByPasskey(purpose: 'sign_in' | 'confirm'): Promise<Answered<object>> {
  try {
    const asked = await ask<{ options: Parameters<typeof startAuthentication>[0]['optionsJSON'] }>(
      '/passkey/options',
      { for: purpose },
    )
    if (!asked.ok) return asked
    let passkey: Awaited<ReturnType<typeof startAuthentication>>
    try {
      passkey = await startAuthentication({ optionsJSON: asked.options })
    } catch (error) {
      return { ok: false, error: troubleOf(error) }
    }
    return await ask('/passkey/verify', { passkey, ...(await alertsOfBefore()) })
  } catch {
    return { ok: false, error: 'failed' }
  }
}

/** The same trouble as the sign-in's own sentences say it (`auth.error`). */
export const signInTrouble = (error: PhoneTrouble): 'tooMany' | 'phone_gone' | 'unknown' =>
  error === 'too_many' ? 'tooMany' : error === 'phone_gone' ? 'phone_gone' : 'unknown'
