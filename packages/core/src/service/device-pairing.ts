// A bar tablet paired with a one-time code (D153, ticket #311). The owner taps "Add a device" in
// Settings › Team and gets a code; somebody types it on the tablet, and the tablet becomes the
// venue's shared device, exactly as a browser a staff account marked shared does (RR-O35): every
// check of the tablet mode (`grants.ts`, `identify.ts`, `shared-device.ts`) keys on the device's
// session, so nothing there changes. What is new is how the device gets that session: its own
// account, which no person signs in with, made by the web app when the code is right.
//
// The code (lead's choice from common practice: Square's device codes). Nine characters of
// Crockford's base32 (no I, L, O or U), shown ABC-DEF-GHJ. The first three, the selector, find the
// code's row; the other six (30 bits) are the secret part. Five wrong tries lock the code, and the
// web app's per-network limiter and Better Auth's rate limit come on top, so guessing within the
// window is hopeless. Valid five minutes: Square's Terminal API quickstart says a device code must
// be used "within 5 minutes" of its creation. Only a keyed hash of the code is stored; a used,
// expired, locked or cancelled code is marked, never deleted.
//
// Three commands, one per step:
// - `device.code_issue` (the owner, Settings › Team): the code's row, with the device's id kept
//   for it, so the Log names one device from the code to its removal.
// - `device.code_try` (the tablet, before it has any identity, so a `guest` actor): checks the code
//   and counts a wrong one against it; nothing is made yet. It refuses everything `device.pair`
//   would refuse about the code as it stands, so the web app makes the device's account only for
//   a code that can still pair (#873).
// - `device.pair` (the tablet's new account, with its session): checks the code again under its
//   lock, uses it up and makes the shared device bound to that session and the device key's hash.
// Stopping a paired device is `device.revoke`, as for every shared device (`staff.ts`).
//
// Nothing here sees, logs or returns the code, its secret part or the device key: the web app
// hashes them and hands in the hashes.

import { createHash, createHmac, randomInt, timingSafeEqual } from 'node:crypto'

import {
  authMember,
  authUser,
  DEVICE_CODE_MAX_WRONG_TRIES,
  devicePairingCodes,
  logEntries,
  roles,
  sharedDevices,
  staffMembers,
} from '@restro/db'
import { and, eq, gt, isNull, lte, type SQL, sql } from 'drizzle-orm'
import { z } from 'zod'

import { idSchema, newId } from '../ids'
import { standingIn } from './access'
import type { ServiceActor } from './context'
import { defineCommand, type ServiceTx } from './definition'
import { isDeviceAccountEmail } from './device-account'
import { mayGive } from './power'
import { accepted, refused, type ServiceResult } from './results'
import {
  fitsATablet,
  setDeviceRole,
  type TabletRole,
  TabletRoleSchema,
  tabletRoleFor,
} from './staff'

export {
  DEVICE_ACCOUNT_EMAIL_DOMAIN,
  DEVICE_ACCOUNT_NAME,
  isDeviceAccountEmail,
} from './device-account'

/** Crockford's base32: digits and capitals without I, L, O and U. */
export const DEVICE_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** Characters in a code. */
export const DEVICE_CODE_LENGTH = 9

/** The leading characters that find a code's row. */
export const DEVICE_CODE_SELECTOR_LENGTH = 3

/**
 * How long a code may be used after it is made: five minutes, Square's figure ("the seller must
 * use the device code to sign in to a Square Terminal within 5 minutes", Terminal API quickstart,
 * read 2026-12-04).
 */
export const DEVICE_CODE_VALID_SECONDS = 5 * 60

/**
 * The start of a code's pointer (a Better Auth `verification` row's identifier,
 * `device-pairing:<selector>`): the web app writes and drops them, the worker's daily sweep
 * removes the ones past their expiry (#873).
 */
export const DEVICE_PAIRING_POINTER_PREFIX = 'device-pairing:'

/** The most codes an organisation may have waiting for a tablet at once. */
export const DEVICE_CODE_LIVE_MAX = 5

export { DEVICE_CODE_MAX_WRONG_TRIES }

const CODE_PATTERN = /^[0-9A-HJKMNP-TV-Z]{9}$/
const HEX64 = /^[0-9a-f]{64}$/

/** A new random code (`crypto.randomInt`, uniform over the alphabet). */
export function generateDeviceCode(): string {
  let code = ''
  for (let i = 0; i < DEVICE_CODE_LENGTH; i++) {
    code += DEVICE_CODE_ALPHABET[randomInt(DEVICE_CODE_ALPHABET.length)]
  }
  return code
}

/**
 * The code as typed, made canonical: upper case, spaces and dashes dropped, and the letters
 * Crockford reads as digits (O as 0, I and L as 1) read so. Null when it can't be a code.
 */
export function normalizeDeviceCode(typed: string): string | null {
  if (typed.length > 40) return null
  const code = typed.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1')
  return CODE_PATTERN.test(code) ? code : null
}

/** The code as the screen shows it: three groups of three. */
export function formatDeviceCode(code: string): string {
  return `${code.slice(0, 3)}-${code.slice(3, 6)}-${code.slice(6)}`
}

/** The part of a canonical code that finds its row. */
export function deviceCodeSelector(code: string): string {
  return code.slice(0, DEVICE_CODE_SELECTOR_LENGTH)
}

/**
 * The stored hash of a canonical code: HMAC-SHA-256 under the server's key, so a copy of the
 * database alone can't try the codes.
 */
export function deviceCodeHash(key: string, code: string): string {
  if (key.length < 32) throw new TypeError('device code key too short')
  return createHmac('sha256', key).update(`restro.device-code.v1|${code}`, 'utf8').digest('hex')
}

/** The stored hash of a device key (256 random bits, so a plain SHA-256 is enough). */
export function deviceKeyHash(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex')
}

/** True when two hex hashes are equal, in constant time. */
function sameHash(a: string, b: string): boolean {
  if (!HEX64.test(a) || !HEX64.test(b)) return false
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'))
}

const SelectorSchema = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{3}$/)
const HashSchema = z.string().regex(HEX64)
/** A Better Auth id (the device's account, its session), as the Log's actor text allows one. */
const AuthIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/)
/** A device's name as the owner gives it. */
const NameSchema = z
  .string()
  .min(1)
  .max(40)
  .refine((name) => name === name.trim())

type CodeRow = typeof devicePairingCodes.$inferSelect

/** Marks the venue's codes past their five minutes that nobody marked yet. */
async function markExpired(stx: ServiceTx): Promise<void> {
  await stx.tx
    .update(devicePairingCodes)
    .set({ endedAt: sql`now()`, endReason: 'expired', ...stx.provenance, updatedAt: sql`now()` })
    .where(
      and(
        eq(devicePairingCodes.venueId, stx.venueId),
        isNull(devicePairingCodes.endedAt),
        lte(devicePairingCodes.expiresAt, sql`now()`),
      ),
    )
}

/** Ends one code with a reason. */
async function endCode(stx: ServiceTx, code: CodeRow, reason: CodeRow['endReason']): Promise<void> {
  await stx.tx
    .update(devicePairingCodes)
    .set({ endedAt: sql`now()`, endReason: reason, ...stx.provenance, updatedAt: sql`now()` })
    .where(eq(devicePairingCodes.deviceId, code.deviceId))
}

/** The venue's live code with this selector, locked, or null. */
async function lockLiveCode(stx: ServiceTx, where: { selector?: string; deviceId?: string }) {
  const [row] = await stx.tx
    .select()
    .from(devicePairingCodes)
    .where(
      and(
        eq(devicePairingCodes.venueId, stx.venueId),
        isNull(devicePairingCodes.endedAt),
        where.selector === undefined ? undefined : eq(devicePairingCodes.selector, where.selector),
        where.deviceId === undefined ? undefined : eq(devicePairingCodes.deviceId, where.deviceId),
      ),
    )
    .for('update')
  return row ?? null
}

/** True when the code's five minutes are over, by the database's clock. */
async function expired(stx: ServiceTx, code: CodeRow): Promise<boolean> {
  return code.expiresAt.getTime() <= (await stx.dbNow()).getTime()
}

/**
 * `device.code_issue`: a new code for a new device of the venue. The caller made the code and
 * hands in its selector and hash; a selector a live code of the organisation holds already is
 * refused `code_taken`, and the caller makes another code (it never takes another code over).
 * Only a person's own sign-in, or Restro's team's, which holds every right (D211).
 */
export async function issueDeviceCode(
  stx: ServiceTx,
  command: {
    readonly name: string
    readonly selector: string
    readonly codeHash: string
    /** What the tablet will hold; left out, the shipped role. */
    readonly roleId?: TabletRole | undefined
  },
): Promise<ServiceResult> {
  if (stx.actor.kind !== 'user' && stx.actor.kind !== 'operator') {
    return refused(null, 'own_session_required')
  }
  const picked = await tabletRoleFor(stx, command.roleId ?? 'shared_tablet')
  if (!picked.ok) return picked.result
  await markExpired(stx)
  // At most a few live codes per organisation, so no one fills the selectors (a 1 in 32,768
  // space shared by every organisation). Counted under a lock of the organisation's own, so two
  // codes made at once can't both be the one over.
  await stx.tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`restro:device-codes:${stx.tenantId}`}, 0))`,
  )
  const [live] = await stx.tx
    .select({ count: sql<number>`count(*)::int` })
    .from(devicePairingCodes)
    .where(and(isNull(devicePairingCodes.endedAt), gt(devicePairingCodes.expiresAt, sql`now()`)))
  if ((live?.count ?? 0) >= DEVICE_CODE_LIVE_MAX) {
    return refused(null, 'too_many_codes', { max: DEVICE_CODE_LIVE_MAX })
  }
  const deviceId = newId('dv')
  const expiresAt = new Date((await stx.dbNow()).getTime() + DEVICE_CODE_VALID_SECONDS * 1000)
  const [row] = await stx.tx
    .insert(devicePairingCodes)
    .values({
      tenantId: stx.tenantId,
      deviceId,
      venueId: stx.venueId,
      name: command.name,
      selector: command.selector,
      codeHash: command.codeHash,
      expiresAt,
      ...stx.provenance,
    })
    .onConflictDoNothing()
    .returning({ deviceId: devicePairingCodes.deviceId })
  if (row === undefined) return refused(null, 'code_taken')
  // The role waits in the Log's line: the tablet is not there yet, and the code's row has no place
  // for it.
  await stx.log({
    kind: 'device.changed',
    toState: 'code_issued',
    details: { deviceId, roleId: picked.roleId },
  })
  return accepted(null, { details: { deviceId, expiresAt: expiresAt.toISOString() } })
}

/**
 * `device.code_cancel`: the owner takes back a code nobody has used yet. A code of the venue that
 * ended already is left as it is; a device id the venue never issued a code for is refused.
 */
export async function cancelDeviceCode(
  stx: ServiceTx,
  command: { readonly deviceId: string },
): Promise<ServiceResult> {
  const code = await lockLiveCode(stx, { deviceId: command.deviceId })
  if (code === null) {
    const [ended] = await stx.tx
      .select({ deviceId: devicePairingCodes.deviceId })
      .from(devicePairingCodes)
      .where(
        and(
          eq(devicePairingCodes.venueId, stx.venueId),
          eq(devicePairingCodes.deviceId, command.deviceId),
        ),
      )
    if (ended === undefined) return refused(null, 'device_missing')
    return accepted(null, { details: { deviceId: command.deviceId } })
  }
  await endCode(stx, code, 'cancelled')
  await stx.log({
    kind: 'device.changed',
    toState: 'code_cancelled',
    details: { deviceId: code.deviceId },
  })
  return accepted(null, { details: { deviceId: code.deviceId } })
}

/**
 * `device.code_try`: the code typed on the tablet. Right: accepted with the device's id and name,
 * and nothing written. Wrong: one more wrong try on the code its selector finds, kept although the
 * answer is a refusal; the fifth locks the code. Past its five minutes: marked expired. Right, but
 * a device row holds its device id already: refused `already_shared`, as `device.pair` would be,
 * so no account is made for a pairing that cannot go through (#873).
 */
export async function tryDeviceCode(
  stx: ServiceTx,
  command: { readonly selector: string; readonly codeHash: string },
): Promise<ServiceResult> {
  const code = await lockLiveCode(stx, { selector: command.selector })
  if (code === null) return refused(null, 'code_wrong')
  if (await expired(stx, code)) {
    stx.keepOnRefusal(() => endCode(stx, code, 'expired'))
    return refused(null, 'code_expired')
  }
  if (sameHash(code.codeHash, command.codeHash)) {
    const [shared] = await stx.tx
      .select({ id: sharedDevices.id })
      .from(sharedDevices)
      .where(eq(sharedDevices.id, code.deviceId))
    if (shared !== undefined) return refused(null, 'already_shared')
    return accepted(null, { details: { deviceId: code.deviceId, name: code.name } })
  }
  // The answer is told from the count this command read; the count itself is raised in SQL. The
  // row lock above is taken inside the handler's savepoint, and the refusal's rollback releases it
  // before this kept write runs, so a parallel try may have read the same count: `wrong_tries + 1`
  // counts every try, and the code is locked by the one that reaches five, whichever it is.
  const locked = code.wrongTries + 1 >= DEVICE_CODE_MAX_WRONG_TRIES
  stx.keepOnRefusal(async () => {
    const [counted] = await stx.tx
      .update(devicePairingCodes)
      .set({
        wrongTries: sql`${devicePairingCodes.wrongTries} + 1`,
        endedAt: sql`case when ${devicePairingCodes.wrongTries} + 1 >= ${DEVICE_CODE_MAX_WRONG_TRIES}
          then now() else ${devicePairingCodes.endedAt} end`,
        endReason: sql`case when ${devicePairingCodes.wrongTries} + 1 >= ${DEVICE_CODE_MAX_WRONG_TRIES}
          then 'locked' else ${devicePairingCodes.endReason} end`,
        ...stx.provenance,
        updatedAt: sql`now()`,
      })
      .where(
        and(eq(devicePairingCodes.deviceId, code.deviceId), isNull(devicePairingCodes.endedAt)),
      )
      .returning({ endReason: devicePairingCodes.endReason })
    if (counted?.endReason === 'locked') {
      await stx.log({
        kind: 'device.changed',
        toState: 'code_locked',
        reason: 'wrong_tries',
        details: { deviceId: code.deviceId },
      })
    }
  })
  return refused(null, locked ? 'code_locked' : 'code_wrong')
}

/** Whoever made the code, from its Log entry. */
function makerOf(actor: string): ServiceActor | null {
  const [, kind, userId] = /^(user|operator):(.+)$/.exec(actor) ?? []
  if (userId === undefined) return null
  // The sign-in they made it with is not kept, and what they hold doesn't depend on it.
  return { kind: kind === 'operator' ? 'operator' : 'user', userId, sessionId: NO_SESSION }
}

/** No session has this id: Better Auth's have no spaces. */
const NO_SESSION = 'not kept'

/**
 * The role picked when the code was made, while it still fits a tablet and whoever made the code may
 * still give it here; otherwise the tablet is left with none, and may do nothing until somebody
 * picks another.
 */
async function roleOfCode(stx: ServiceTx, deviceId: string) {
  // The Log's entry, not the code's row: a wrong try writes its own provenance on the row.
  const [issued] = await stx.tx
    .select({ actor: logEntries.actor, roleId: sql<string>`${logEntries.details} ->> 'roleId'` })
    .from(logEntries)
    .where(
      and(
        eq(logEntries.venueId, stx.venueId),
        eq(logEntries.kind, 'device.changed'),
        eq(logEntries.toState, 'code_issued'),
        sql`${logEntries.details} ->> 'deviceId' = ${deviceId}`,
      ),
    )
    .limit(1)
  if (issued === undefined) return null
  const find = async (which: SQL | undefined) =>
    (await stx.tx.select().from(roles).where(which).for('share'))[0]
  const named = await find(eq(roles.id, issued.roleId))
  // Staff and Manager are put away only when they are joined: then the organisation's is meant.
  const role =
    named?.archivedAt != null && (named.kind === 'staff' || named.kind === 'manager')
      ? await find(and(eq(roles.kind, named.kind), isNull(roles.venueId), isNull(roles.archivedAt)))
      : named
  const maker = makerOf(issued.actor)
  if (role === undefined || !fitsATablet(role, stx.venueId) || maker === null) return null
  const standing = await standingIn(stx.tx, { tenantId: stx.tenantId, actor: maker, now: stx.now })
  const keys = ['devices.add', ...role.permissions]
  return mayGive(standing, [{ venueId: stx.venueId, keys }]) ? role : null
}

/**
 * `device.pair`: the code is used up for the tablet's own account and its new session, both made
 * by the server a moment before and named in the command. It comes from the tablet, which is
 * nobody until this succeeds, so it is a guest's command, as the try before it is: the account
 * holds no permission, and the code is the only proof. The code is checked again under its lock
 * (another tablet may have been quicker), then the shared device is made, bound to the session and
 * the device key's hash, and the code marked used. The account must be a device's: an organisation
 * member with the plain `member` role, the device email domain and no staff row, never a person's.
 */
export async function pairDevice(
  stx: ServiceTx,
  command: {
    readonly deviceId: string
    readonly codeHash: string
    readonly credentialHash: string
    readonly accountUserId: string
    readonly sessionId: string
  },
): Promise<ServiceResult> {
  const userId = command.accountUserId
  const [member] = await stx.tx
    .select({ role: authMember.role, email: authUser.email })
    .from(authMember)
    .innerJoin(authUser, eq(authUser.id, authMember.userId))
    .where(and(eq(authMember.organizationId, stx.tenantId), eq(authMember.userId, userId)))
  const [staff] = await stx.tx
    .select({ id: staffMembers.id })
    .from(staffMembers)
    .where(eq(staffMembers.userId, userId))
  const [used] = await stx.tx
    .select({ id: sharedDevices.id })
    .from(sharedDevices)
    .where(eq(sharedDevices.accountUserId, userId))
  if (
    member?.role !== 'member' ||
    !isDeviceAccountEmail(member.email) ||
    staff !== undefined ||
    used !== undefined
  ) {
    return refused(null, 'device_account_required')
  }

  const code = await lockLiveCode(stx, { deviceId: command.deviceId })
  if (code === null || !sameHash(code.codeHash, command.codeHash)) {
    return refused(null, 'code_wrong')
  }
  if (await expired(stx, code)) {
    stx.keepOnRefusal(() => endCode(stx, code, 'expired'))
    return refused(null, 'code_expired')
  }
  const role = await roleOfCode(stx, code.deviceId)
  const [row] = await stx.tx
    .insert(sharedDevices)
    .values({
      id: code.deviceId,
      tenantId: stx.tenantId,
      venueId: stx.venueId,
      name: code.name,
      sessionId: command.sessionId,
      accountUserId: userId,
      credentialHash: command.credentialHash,
      roleId: role?.id ?? null,
      roleHolder: role?.holder ?? null,
      ...stx.provenance,
    })
    .onConflictDoNothing()
    .returning({ id: sharedDevices.id })
  if (row === undefined) return refused(null, 'already_shared')
  await endCode(stx, code, 'used')
  // `none`: the role picked with the code could not be given any more.
  await stx.log({
    kind: 'device.changed',
    toState: 'paired',
    details: { deviceId: code.deviceId, roleId: role?.id ?? 'none' },
  })
  return accepted(null, { details: { deviceId: code.deviceId } })
}

/** The commands of pairing a device, for the registry. */
export const DEVICE_PAIRING_COMMANDS = {
  'device.code_issue': defineCommand({
    schema: z.strictObject({
      type: z.literal('device.code_issue'),
      name: NameSchema,
      selector: SelectorSchema,
      codeHash: HashSchema,
      roleId: TabletRoleSchema.optional(),
    }),
    origins: ['staff'],
    permission: 'settings.roles',
    asks: 'devices.add',
    freshSignIn: true,
    organizationLock: 'share',
    idempotency: 'by_nature',
    handle: issueDeviceCode,
  }),
  'device.code_cancel': defineCommand({
    schema: z.strictObject({ type: z.literal('device.code_cancel'), deviceId: idSchema('dv') }),
    origins: ['staff'],
    permission: 'settings.roles',
    asks: 'devices.add',
    freshSignIn: true,
    idempotency: 'by_nature',
    handle: cancelDeviceCode,
  }),
  'device.set_role': defineCommand({
    schema: z.strictObject({
      type: z.literal('device.set_role'),
      deviceId: idSchema('dv'),
      roleId: TabletRoleSchema,
    }),
    origins: ['staff'],
    permission: 'settings.roles',
    asks: 'devices.add',
    freshSignIn: true,
    organizationLock: 'share',
    idempotency: 'by_nature',
    handle: setDeviceRole,
  }),
  'device.code_try': defineCommand({
    schema: z.strictObject({
      type: z.literal('device.code_try'),
      selector: SelectorSchema,
      codeHash: HashSchema,
    }),
    origins: ['guest'],
    permission: null,
    idempotency: 'by_nature',
    handle: tryDeviceCode,
  }),
  'device.pair': defineCommand({
    schema: z.strictObject({
      type: z.literal('device.pair'),
      deviceId: idSchema('dv'),
      codeHash: HashSchema,
      credentialHash: HashSchema,
      accountUserId: AuthIdSchema,
      sessionId: AuthIdSchema,
    }),
    origins: ['guest'],
    permission: null,
    organizationLock: 'share',
    idempotency: 'by_nature',
    handle: pairDevice,
  }),
} as const
