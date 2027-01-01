// A bar tablet paired with a one-time code (D153, #311): the web side of core's `device.*` pairing
// commands. The owner's "Add a device" makes a code here; the tablet's `/pair` page sends it to the
// pairing endpoint (`device-pairing-plugin.ts`); every request of the paired tablet is checked
// here (`deviceAccountHolds`, from `getAccess`).
//
// Why a device key besides Better Auth's session: Better Auth keeps a session's token in the
// database as it is, so a copy of the database would be a working tablet. The tablet also holds a
// random 256-bit key in its own httpOnly cookie, and only the key's SHA-256 is stored
// (`shared_devices.credential_hash`): a request of a device account is let in only with the key
// whose hash matches its live, unremoved device. Anything else signs the account out.
//
// The device's account is a Better Auth user nobody signs in as: no password, the fixed name
// "Restro device" (the owner's name for the tablet stays on the device and code rows, which the
// venue purge erases), and an email on a reserved domain that reaches nobody (`.invalid`,
// RFC 2606), which is how every screen and core's link guard tell it from a person, even once
// its device row is gone. It is a plain `member` of the organisation
// with no staff row, so it holds nothing on its own: what it does, it does as the venue's shared
// device (the tablet mode of RR-O35), or with a person's PIN.
//
// The code itself is never stored or logged: its keyed hash goes to the service, and a pointer
// from its selector to the organisation and venue (a Better Auth `verification` row, the one table
// read before anyone's organisation is known) lets the tablet find its venue. The pointer lives
// as long as the code and is deleted once the code is used, cancelled or locked; one that simply
// ran out is removed by the worker's daily sweep (`pairing-pointer-sweep`, #873).
import { randomBytes, timingSafeEqual } from 'node:crypto'

import {
  DEVICE_ACCOUNT_EMAIL_DOMAIN,
  DEVICE_CODE_VALID_SECONDS,
  DEVICE_PAIRING_POINTER_PREFIX,
  deviceCodeHash,
  deviceCodeSelector,
  deviceKeyHash,
  formatDeviceCode,
  generateDeviceCode,
  type TabletRole,
} from '@restro/core/service'
import {
  authSession,
  authVerification,
  devicePairingCodes,
  sharedDevices,
  withTenant,
} from '@restro/db'
import { and, eq, gt, isNull, sql } from 'drizzle-orm'

import { getAuthDb, getPool } from '../db'
import { serverEnv } from '../env'
import { BadCodeLimiter } from '../guard/bad-codes'
import { runSettingsCommand, type SettingsResult, type SettingsScope } from '../settings/command'

export { DEVICE_ACCOUNT_NAME, isDeviceAccountEmail } from '@restro/core/service'

/** A new device account's email: random, on the reserved domain. */
export function deviceAccountEmail(): string {
  return `device-${randomBytes(12).toString('hex')}@${DEVICE_ACCOUNT_EMAIL_DOMAIN}`
}

export {
  DEVICE_COOKIE_MAX_AGE_SECONDS,
  DEVICE_KEY_COOKIE,
  DEVICE_KEY_HOST_COOKIE,
  deviceKeyCookieName,
  deviceKeyOf,
} from '../cookie-prefix'

/** A paired device's Better Auth session expiry: far enough that only removing it ends it. */
export const DEVICE_SESSION_YEARS = 100

/** A new device key: 256 random bits, base64url. */
export function newDeviceKey(): string {
  return randomBytes(32).toString('base64url')
}

/** The key the code's hash is made with: the server's auth secret, never stored with the hash. */
export function deviceCodeKey(): string {
  return serverEnv().BETTER_AUTH_SECRET
}

/** The pointer's identifier for a selector. */
export function pointerIdentifier(selector: string): string {
  return `${DEVICE_PAIRING_POINTER_PREFIX}${selector}`
}

/** Where a pointer leads: the organisation and venue of the code. */
export interface CodePlace {
  readonly tenantId: string
  readonly venueId: string
}

const PLACE = /^(tn_[0-9A-Za-z]+) (vn_[0-9A-Za-z]+)$/

/** The live pointers of a selector (one, unless two codes were being made at once). */
export async function codePlacesOf(selector: string): Promise<CodePlace[]> {
  const rows = await getAuthDb()
    .select({ value: authVerification.value })
    .from(authVerification)
    .where(
      and(
        eq(authVerification.identifier, pointerIdentifier(selector)),
        gt(authVerification.expiresAt, sql`now()`),
      ),
    )
  return rows.flatMap((row) => {
    const match = PLACE.exec(row.value)
    return match?.[1] === undefined || match[2] === undefined
      ? []
      : [{ tenantId: match[1], venueId: match[2] }]
  })
}

/** Deletes the pointer of a selector at a place (the code was used, cancelled or locked). */
export async function dropPointer(selector: string, place: CodePlace): Promise<void> {
  await getAuthDb()
    .delete(authVerification)
    .where(
      and(
        eq(authVerification.identifier, pointerIdentifier(selector)),
        eq(authVerification.value, `${place.tenantId} ${place.venueId}`),
      ),
    )
}

/** How many codes "Add a device" tries before giving up (a selector clash is 1 in 32,768). */
const ISSUE_ATTEMPTS = 5

/** What "Add a device" answers: the code to show once, and until when it works. */
export type AddDeviceResult =
  | {
      readonly ok: true
      readonly deviceId: string
      readonly code: string
      readonly expiresAt: string
    }
  | { readonly ok: false; readonly error: string }

/**
 * A new code for a new device of the venue. The selector must be free among the live codes of
 * every organisation: the pointer is written first and counted, and a clash (or core's
 * `code_taken`) drops this pointer and draws another code, never touching the other code.
 */
export async function addDevice(
  scope: SettingsScope,
  name: string,
  roleId?: TabletRole,
): Promise<AddDeviceResult> {
  const key = deviceCodeKey()
  for (let attempt = 0; attempt < ISSUE_ATTEMPTS; attempt++) {
    const code = generateDeviceCode()
    const selector = deviceCodeSelector(code)
    const place = { tenantId: scope.tenantId, venueId: scope.venueId }
    const db = getAuthDb()
    await db.insert(authVerification).values({
      id: `dp_${randomBytes(16).toString('hex')}`,
      identifier: pointerIdentifier(selector),
      value: `${place.tenantId} ${place.venueId}`,
      expiresAt: new Date(Date.now() + DEVICE_CODE_VALID_SECONDS * 1000),
    })
    if ((await codePlacesOf(selector)).length > 1) {
      await dropPointer(selector, place)
      continue
    }
    const result: SettingsResult = await runSettingsCommand(scope, {
      type: 'device.code_issue',
      name,
      selector,
      codeHash: deviceCodeHash(key, code),
      ...(roleId === undefined ? {} : { roleId }),
    })
    if (!result.ok) {
      await dropPointer(selector, place)
      if (result.error === 'code_taken') continue
      return { ok: false, error: result.error }
    }
    return {
      ok: true,
      deviceId: String(result.details?.deviceId ?? ''),
      code: formatDeviceCode(code),
      expiresAt: String(result.details?.expiresAt ?? ''),
    }
  }
  return { ok: false, error: 'failed' }
}

/** Takes back a code nobody has used, and its pointer. */
export async function cancelDevice(
  scope: SettingsScope,
  deviceId: string,
): Promise<SettingsResult> {
  const [code] = await withTenant(scope.pool, scope.tenantId, (tx) =>
    tx
      .select({ selector: devicePairingCodes.selector })
      .from(devicePairingCodes)
      .where(
        and(
          eq(devicePairingCodes.deviceId, deviceId),
          eq(devicePairingCodes.venueId, scope.venueId),
        ),
      ),
  )
  const result = await runSettingsCommand(scope, { type: 'device.code_cancel', deviceId })
  if (result.ok && code !== undefined) {
    await dropPointer(code.selector, { tenantId: scope.tenantId, venueId: scope.venueId })
  }
  return result
}

/** A code made and not yet used, for the Team section's device list. */
export interface PendingDevice {
  readonly id: string
  readonly name: string
  readonly expiresAt: string
}

/** The venue's codes still waiting for a tablet (never the code or its hash). */
export async function pendingDevicesOf(
  tenantId: string,
  venueId: string,
): Promise<PendingDevice[]> {
  const rows = await withTenant(getPool(), tenantId, (tx) =>
    tx
      .select({
        id: devicePairingCodes.deviceId,
        name: devicePairingCodes.name,
        expiresAt: devicePairingCodes.expiresAt,
      })
      .from(devicePairingCodes)
      .where(
        and(
          eq(devicePairingCodes.venueId, venueId),
          isNull(devicePairingCodes.endedAt),
          gt(devicePairingCodes.expiresAt, sql`now()`),
        ),
      )
      .orderBy(devicePairingCodes.createdAt),
  )
  return rows.map((row) => ({ ...row, expiresAt: row.expiresAt.toISOString() }))
}

/** The device ids of the venue's shared devices that were paired with a code. */
export async function pairedDeviceIdsOf(tenantId: string, venueId: string): Promise<Set<string>> {
  const rows = await withTenant(getPool(), tenantId, (tx) =>
    tx
      .select({ id: sharedDevices.id })
      .from(sharedDevices)
      .where(
        and(eq(sharedDevices.venueId, venueId), sql`${sharedDevices.accountUserId} is not null`),
      ),
  )
  return new Set(rows.map((row) => row.id))
}

/** True when two hex hashes are equal, in constant time. */
function sameHash(a: string, b: string): boolean {
  return a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))
}

/**
 * True when a device account's request may go on: its organisation holds a live (unremoved)
 * shared device paired with this account and this session, and the key the tablet sent hashes to
 * that device's. A device whose row is gone, removed, of another session or of another key: false.
 */
export async function deviceAccountHolds(input: {
  readonly tenantId: string | null
  readonly userId: string
  readonly sessionId: string
  readonly deviceKey: string | undefined
}): Promise<boolean> {
  if (input.tenantId === null || input.deviceKey === undefined || input.deviceKey === '') {
    return false
  }
  const [device] = await withTenant(getPool(), input.tenantId, (tx) =>
    tx
      .select({ credentialHash: sharedDevices.credentialHash })
      .from(sharedDevices)
      .where(
        and(
          eq(sharedDevices.accountUserId, input.userId),
          eq(sharedDevices.sessionId, input.sessionId),
          isNull(sharedDevices.revokedAt),
        ),
      )
      .limit(1),
  )
  if (device?.credentialHash == null) return false
  return sameHash(device.credentialHash, deviceKeyHash(input.deviceKey))
}

/** Signs a device account out everywhere: its sessions are deleted (Better Auth's own rows). */
export async function signOutDeviceAccount(userId: string): Promise<void> {
  await getAuthDb().delete(authSession).where(eq(authSession.userId, userId))
}

/** The account a paired device of the venue was made with, or null for any other device. */
export async function deviceAccountOf(tenantId: string, deviceId: string): Promise<string | null> {
  const [device] = await withTenant(getPool(), tenantId, (tx) =>
    tx
      .select({ accountUserId: sharedDevices.accountUserId })
      .from(sharedDevices)
      .where(eq(sharedDevices.id, deviceId)),
  )
  return device?.accountUserId ?? null
}

/** The tablet's wrong codes per network (D122's limiter, its own count): 10 in 10 minutes block. */
export const pairingBadCodes = new BadCodeLimiter({
  windowMs: 10 * 60_000,
  turnstileAfter: 10,
  blockAfter: 10,
  blockMs: 15 * 60_000,
  maxNetworks: 10_000,
})
