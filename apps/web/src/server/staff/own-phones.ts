// People's own phones (#1280), the web side of core's `phone.*` commands: making and taking back a
// code, ending a phone, and what a passkey has to be for us. The phone's own requests are answered
// by `own-phones-plugin.ts`.
import {
  formatDeviceCode,
  isPhoneAccountEmail,
  PHONE_CODE_POINTER_PREFIX,
  PHONE_CODE_VALID_SECONDS,
  phoneCodeHash,
} from '@restro/core/service'
import {
  authPasskey,
  authSession,
  type PASSKEY_DEVICES,
  personPhoneCodes,
  withTenant,
} from '@restro/db'
import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm'

import { getAuthDb } from '../db'
import { serverEnv } from '../env'
import { BadCodeLimiter } from '../guard/bad-codes'
import { runSettingsCommand, type SettingsResult, type SettingsScope } from '../settings/command'
import { codePointers } from './code-pointers'
import type { Account } from './leaving'

/** From a phone's code to its venue. */
export const phoneCodes = codePointers(PHONE_CODE_POINTER_PREFIX)

/** The wrong codes typed on phones, per network: 10 in 10 minutes close it for 15. */
export const phoneBadCodes = new BadCodeLimiter({
  windowMs: 10 * 60_000,
  turnstileAfter: 10,
  blockAfter: 10,
  blockMs: 15 * 60_000,
  maxNetworks: 10_000,
})

/**
 * Whether a passkey that the phone's maker may copy to the person's other devices is good enough
 * (iCloud Keychain, Google Password Manager). `false` refuses every new one of that kind; nearly
 * every phone makes that kind.
 */
export const COPYABLE_PASSKEYS_ALLOWED = true

/** The keyed hash of a code, by the server's auth secret, which is never stored with it. */
export const hashOfPhoneCode = (code: string): string =>
  phoneCodeHash(serverEnv().BETTER_AUTH_SECRET, code)

/** What making a code answers: the code to show once, and until when it works. */
export type IssuedPhoneCode =
  | {
      readonly ok: true
      readonly codeId: string
      readonly code: string
      readonly expiresAt: string
    }
  | { readonly ok: false; readonly error: string }

/** A new code for one person's own phone, in place of any they still have. */
export async function issuePhoneCode(
  scope: SettingsScope,
  staffMemberId: string,
): Promise<IssuedPhoneCode> {
  const { code, result } = await phoneCodes.issue(
    { tenantId: scope.tenantId, venueId: scope.venueId },
    PHONE_CODE_VALID_SECONDS,
    (code, selector) =>
      runSettingsCommand(scope, {
        type: 'phone.code_issue',
        staffMemberId,
        selector,
        codeHash: hashOfPhoneCode(code),
      }),
  )
  if (!result.ok) return { ok: false, error: result.error }
  return {
    ok: true,
    codeId: String(result.details?.codeId ?? ''),
    code: formatDeviceCode(code),
    expiresAt: String(result.details?.expiresAt ?? ''),
  }
}

/** Takes back a code nobody has used, and its pointer. */
export async function cancelPhoneCode(
  scope: SettingsScope,
  codeId: string,
): Promise<SettingsResult> {
  const { tenantId, venueId } = scope
  const [code] = await withTenant(scope.pool, tenantId, (tx) =>
    tx
      .select({ selector: personPhoneCodes.selector })
      .from(personPhoneCodes)
      .where(and(eq(personPhoneCodes.id, codeId), eq(personPhoneCodes.venueId, venueId))),
  )
  const result = await runSettingsCommand(scope, { type: 'phone.code_cancel', codeId })
  if (result.ok && code !== undefined) await phoneCodes.drop(code.selector, { tenantId, venueId })
  return result
}

/** Ends one phone of a person, and every sign-in made with its passkey. */
export async function endOwnPhone(scope: SettingsScope, phoneId: string): Promise<SettingsResult> {
  const result = await runSettingsCommand(scope, { type: 'phone.end', phoneId })
  if (result.ok) await dropEndedSignIns()
  return result
}

/**
 * Deletes the sign-ins of passkeys that have ended. They are refused from the moment the passkey
 * ends (`keyHolds`), so this only tidies up, and may run again.
 */
export async function dropEndedSignIns(): Promise<void> {
  const db = getAuthDb()
  await db
    .delete(authSession)
    .where(
      and(
        isNotNull(authSession.passkeyId),
        inArray(
          authSession.passkeyId,
          db
            .select({ id: authPasskey.id })
            .from(authPasskey)
            .where(isNotNull(authPasskey.revokedAt)),
        ),
      ),
    )
}

/**
 * True when a sign-in may go on as far as its passkey goes: it was made without one, or with one
 * that still counts. The account made for somebody's phones has no other way in, so a sign-in of its
 * own without a passkey is none.
 */
export function keyHolds({ key, email }: Pick<Account, 'key' | 'email'>): boolean {
  if (key === 'ended') return false
  return key === 'live' || email === null || !isPhoneAccountEmail(email)
}

/** The passkeys of an account that still count, as the browser wants them named. */
export async function liveKeysOf(
  userId: string,
): Promise<{ readonly id: string; readonly transports: string[] }[]> {
  return getAuthDb()
    .select({ id: authPasskey.credentialId, transports: authPasskey.transports })
    .from(authPasskey)
    .where(and(eq(authPasskey.userId, userId), isNull(authPasskey.revokedAt)))
}

/**
 * What the browser says it runs on, for the list of a person's phones. An iPad calls itself a Mac
 * unless asked for its mobile page, and can't be told apart here.
 */
export function deviceNamed(userAgent: string | null): (typeof PASSKEY_DEVICES)[number] | null {
  const text = userAgent ?? ''
  if (/\biPhone\b/.test(text)) return 'iPhone'
  if (/\biPad\b/.test(text)) return 'iPad'
  if (/\bAndroid\b/.test(text)) return 'Android'
  if (/\bMacintosh\b/.test(text)) return 'Mac'
  if (/\bWindows\b/.test(text)) return 'Windows'
  return null
}
