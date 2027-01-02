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
// (`code-pointers.ts`) lets the tablet find its venue.
import { randomBytes, timingSafeEqual } from 'node:crypto'

import {
  DEVICE_ACCOUNT_EMAIL_DOMAIN,
  DEVICE_CODE_VALID_SECONDS,
  DEVICE_PAIRING_POINTER_PREFIX,
  deviceCodeHash,
  deviceKeyHash,
  formatDeviceCode,
  type TabletRole,
} from '@restro/core/service'
import {
  authMember,
  authSession,
  authUser,
  devicePairingCodes,
  sharedDevices,
  withTenant,
} from '@restro/db'
import { and, eq, gt, isNull, like, sql } from 'drizzle-orm'

import { getAuthDb, getPool } from '../db'
import { serverEnv } from '../env'
import { BadCodeLimiter } from '../guard/bad-codes'
import { runSettingsCommand, type SettingsResult, type SettingsScope } from '../settings/command'
import { codePointers } from './code-pointers'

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

/** From a tablet's code to its venue (`code-pointers.ts`). */
export const tabletCodes = codePointers(DEVICE_PAIRING_POINTER_PREFIX)

/** What "Add a device" answers: the code to show once, and until when it works. */
export type AddDeviceResult =
  | {
      readonly ok: true
      readonly deviceId: string
      readonly code: string
      readonly expiresAt: string
    }
  | { readonly ok: false; readonly error: string }

/** A new code for a new device of the venue. */
export async function addDevice(
  scope: SettingsScope,
  name: string,
  roleId?: TabletRole,
): Promise<AddDeviceResult> {
  const key = deviceCodeKey()
  const { code, result } = await tabletCodes.issue(
    { tenantId: scope.tenantId, venueId: scope.venueId },
    DEVICE_CODE_VALID_SECONDS,
    (code, selector) =>
      runSettingsCommand(scope, {
        type: 'device.code_issue',
        name,
        selector,
        codeHash: deviceCodeHash(key, code),
        ...(roleId === undefined ? {} : { roleId }),
      }),
  )
  if (!result.ok) return { ok: false, error: result.error }
  return {
    ok: true,
    deviceId: String(result.details?.deviceId ?? ''),
    code: formatDeviceCode(code),
    expiresAt: String(result.details?.expiresAt ?? ''),
  }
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
    await tabletCodes.drop(code.selector, { tenantId: scope.tenantId, venueId: scope.venueId })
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

/**
 * Whether the browser with this key is a paired tablet that nobody has removed, whoever is signed in on
 * it now. The key doesn't say whose tablet it is, and nothing reads the devices of every organisation
 * at once, so each one that has paired a tablet is asked.
 */
export async function isPairedTablet(deviceKey: string | undefined): Promise<boolean> {
  if (deviceKey === undefined) return false
  const credentialHash = deviceKeyHash(deviceKey)
  const organizations = await getAuthDb()
    .selectDistinct({ id: authMember.organizationId })
    .from(authMember)
    .innerJoin(authUser, eq(authUser.id, authMember.userId))
    .where(like(authUser.email, `%@${DEVICE_ACCOUNT_EMAIL_DOMAIN}`))
  for (const { id } of organizations) {
    const found = await withTenant(getPool(), id, (tx) =>
      tx
        .select({ id: sharedDevices.id })
        .from(sharedDevices)
        .where(
          and(eq(sharedDevices.credentialHash, credentialHash), isNull(sharedDevices.revokedAt)),
        )
        .limit(1),
    )
    if (found.length > 0) return true
  }
  return false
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
