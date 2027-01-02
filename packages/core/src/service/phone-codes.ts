// A person's own phone, set up with a one-time code (D212; the permissions plan, §6; #1280).
// Somebody who may makes a code for one named person; the person types it on their phone, and the
// phone makes a passkey: from then on it signs in with its own lock, without email or password.
//
// The code has the tablet code's form (`device-pairing.ts`): nine characters, of which the first
// three find its row and the other six (30 bits) are the secret. Five wrong tries lock it. It lasts
// ten minutes, a person has one at a time, and only a keyed hash of it is stored.
//
// - `phone.code_issue`, `phone.code_cancel`, `phone.end`: somebody who may manage the person
//   (`people.phone`, and the person holds nothing they don't).
// - `phone.code_try` and `phone.save` come from the phone, which is nobody until the second one
//   succeeds, so they are a guest's commands and the code is the only proof. Both ask everything
//   about the code again, as things stand now: a code is worth what whoever gave it may do at the
//   moment it is used.
//
// **One account for one person at one club.** `phone.save` makes the account itself, in the same
// transaction as the phone, so there is nothing to tidy up when it is refused and no moment when one
// exists without the other. This is the one command that writes Better Auth's tables
// (`write-targets.test.ts`): the account, its one membership and the passkey. The account has no
// password, and a person who signs in with an email never gets a code: with one, a manager here could
// open another club that person belongs to.
//
// Nothing here logs the code, an address or the passkey.

import { createHmac, timingSafeEqual } from 'node:crypto'

import {
  authMember,
  authPasskey,
  authSession,
  authUser,
  PASSKEY_DEVICES,
  PHONE_CODE_MAX_WRONG_TRIES,
  personPhoneCodes,
  personPhones,
  staffMembers,
} from '@restro/db'
import { and, eq, gt, isNotNull, isNull, lte, sql } from 'drizzle-orm'
import { z } from 'zod'

import { idSchema, newId } from '../ids'
import { isPhoneAccountEmail, phoneAccountEmail } from '../phone-account'
import { AccountIdSchema } from './context'
import { defineCommand, type ServiceTx } from './definition'
import { holdsOperatorGrant } from './grants'
import { asRestroGiver, codeEntry, endOwnPhones, givenInLog, restroGiver } from './own-phones'
import { holdsMore, powerNextTo } from './pin-marks'
import { accepted, refused, type ServiceResult } from './results'
import { type HeldAssignment, rolesHeldBy } from './roles-held'
import { lockStaffRows, manageableMember } from './staff'

/** How long a code may be used after it is made. */
export const PHONE_CODE_VALID_SECONDS = 10 * 60

/**
 * The most codes an organisation may have waiting at once: enough to set up a whole shift together,
 * and few enough that one organisation can't fill the 32,768 selectors all of them share.
 */
export const PHONE_CODE_LIVE_MAX = 30

/** The start of a code's pointer (a Better Auth `verification` row's identifier). */
export const PHONE_CODE_POINTER_PREFIX = 'phone-code:'

/** The start of the identifier of a passkey's challenge, another `verification` row. */
export const PASSKEY_CHALLENGE_PREFIX = 'passkey-challenge:'

export { PHONE_CODE_MAX_WRONG_TRIES }

const HEX64 = /^[0-9a-f]{64}$/

/** The stored hash of a canonical code. Its own context, so no tablet code is ever a phone's. */
export function phoneCodeHash(key: string, code: string): string {
  if (key.length < 32) throw new TypeError('phone code key too short')
  return createHmac('sha256', key).update(`restro.phone-code.v1|${code}`, 'utf8').digest('hex')
}

/** True when two hex hashes are equal, in constant time. */
function sameHash(a: string, b: string): boolean {
  if (!HEX64.test(a) || !HEX64.test(b)) return false
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'))
}

const SelectorSchema = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{3}$/)
const HashSchema = z.string().regex(HEX64)

/** What the phone's passkey is, once the web app has checked that the phone made it. */
export const NewPasskeySchema = z.strictObject({
  credentialId: z.string().regex(/^[A-Za-z0-9_-]{1,1400}$/),
  publicKey: z.string().regex(/^[A-Za-z0-9_-]{1,2000}$/),
  counter: z.int().min(0).max(0xffffffff),
  transports: z.array(z.string().regex(/^[a-z-]{1,20}$/)).max(10),
  rpId: z.string().min(1).max(253),
  device: z.enum(PASSKEY_DEVICES).nullable(),
  copyable: z.boolean(),
  copied: z.boolean(),
})

type CodeRow = typeof personPhoneCodes.$inferSelect
type Person = Pick<typeof staffMembers.$inferSelect, 'id' | 'userId' | 'displayName'>

/** Ends codes with a reason: this one, or every one past its ten minutes. */
async function endCodes(
  stx: ServiceTx,
  which: { readonly id: string } | 'expired',
  reason: NonNullable<CodeRow['endReason']>,
): Promise<void> {
  await stx.tx
    .update(personPhoneCodes)
    .set({ endedAt: sql`now()`, endReason: reason, ...stx.provenance, updatedAt: sql`now()` })
    .where(
      and(
        isNull(personPhoneCodes.endedAt),
        which === 'expired'
          ? lte(personPhoneCodes.expiresAt, sql`now()`)
          : eq(personPhoneCodes.id, which.id),
      ),
    )
}

/**
 * How the code somebody typed ended, if it is one that did: `code_locked`, or `code_expired` for one
 * that ran out, was replaced, taken back or used. Only for the whole code, so a guess learns nothing.
 */
async function howItEnded(
  stx: ServiceTx,
  typed: { readonly selector: string; readonly codeHash: string },
): Promise<'code_locked' | 'code_expired' | null> {
  const ended = await stx.tx
    .select({ codeHash: personPhoneCodes.codeHash, endReason: personPhoneCodes.endReason })
    .from(personPhoneCodes)
    .where(
      and(
        eq(personPhoneCodes.venueId, stx.venueId),
        eq(personPhoneCodes.selector, typed.selector),
        isNotNull(personPhoneCodes.endedAt),
      ),
    )
  const code = ended.find(({ codeHash }) => sameHash(codeHash, typed.codeHash))
  if (code === undefined) return null
  return code.endReason === 'locked' ? 'code_locked' : 'code_expired'
}

/** The live code made at this venue, locked, or null. */
async function lockLiveCode(
  stx: ServiceTx,
  where: { readonly selector: string } | { readonly id: string },
): Promise<CodeRow | null> {
  const [row] = await stx.tx
    .select()
    .from(personPhoneCodes)
    .where(
      and(
        eq(personPhoneCodes.venueId, stx.venueId),
        isNull(personPhoneCodes.endedAt),
        'id' in where
          ? eq(personPhoneCodes.id, where.id)
          : eq(personPhoneCodes.selector, where.selector),
      ),
    )
    .for('update')
  return row ?? null
}

/** True when the code's ten minutes are over, by the database's clock. */
const expired = async (stx: ServiceTx, code: CodeRow): Promise<boolean> =>
  code.expiresAt.getTime() <= (await stx.dbNow()).getTime()

/**
 * The account a code may sign in to: the one made for this person's phones, `none` where the first
 * phone makes it, or `own` for somebody who signs in with an account of theirs.
 */
async function accountFor(
  stx: ServiceTx,
  { userId }: Pick<Person, 'userId'>,
): Promise<{ readonly userId: string } | 'none' | 'own'> {
  if (userId === null) return 'none'
  const [account] = await stx.tx
    .select({ email: authUser.email })
    .from(authUser)
    .where(eq(authUser.id, userId))
  return account !== undefined && isPhoneAccountEmail(account.email) ? { userId } : 'own'
}

/** The passkey this sign-in was made with, and whether it still counts; null for one by password. */
async function passkeyOf(
  { tx }: ServiceTx,
  sessionId: string,
): Promise<{ readonly id: string; readonly live: boolean } | null> {
  const [key] = await tx
    .select({ id: authPasskey.id, revokedAt: authPasskey.revokedAt })
    .from(authSession)
    .innerJoin(authPasskey, eq(authPasskey.id, authSession.passkeyId))
    .where(eq(authSession.id, sessionId))
  return key === undefined ? null : { id: key.id, live: key.revokedAt === null }
}

/** Who gave a code, and the passkey they were signed in with. */
type Giver = Pick<CodeRow, 'givenBy' | 'givenFrom'>

/**
 * Who a code counts as given by, and from which phone. Somebody who adds a phone for themselves passes
 * on nobody's trust but that of whoever gave them the phone they do it from: otherwise a phone set up
 * by the wrong hands could add another one, and that one would outlive the first.
 */
async function giverOf(stx: ServiceTx, staffMemberId: string): Promise<Giver | null> {
  const { actor, tx } = stx
  if (actor.kind !== 'user' && actor.kind !== 'operator') return null
  const key = await passkeyOf(stx, actor.sessionId)
  if (key?.live === false) return null
  const givenFrom = key?.id ?? null
  if (actor.kind === 'operator') return { givenBy: asRestroGiver(actor.userId), givenFrom }
  const [giver] = await tx
    .select({ id: staffMembers.id })
    .from(staffMembers)
    .where(and(eq(staffMembers.userId, actor.userId), isNull(staffMembers.archivedAt)))
  if (giver === undefined) return null
  if (giver.id !== staffMemberId) return { givenBy: giver.id, givenFrom }
  if (givenFrom === null) return null
  const [from] = await tx
    .select({ givenBy: personPhones.givenBy })
    .from(personPhones)
    .where(and(eq(personPhones.passkeyId, givenFrom), isNull(personPhones.revokedAt)))
  return from === undefined ? null : { givenBy: from.givenBy, givenFrom }
}

/** Whether the phone a code was made from still counts; true for one made without a phone. */
async function phoneStillThere(stx: ServiceTx, { givenFrom }: Giver): Promise<boolean> {
  if (givenFrom === null) return true
  const [key] = await stx.tx
    .select({ id: authPasskey.id })
    .from(authPasskey)
    .where(and(eq(authPasskey.id, givenFrom), isNull(authPasskey.revokedAt)))
  return key !== undefined
}

/**
 * Whether whoever gave the code could give it to this person now: they still may add phones wherever
 * the person works, and the person holds nothing they don't. What somebody holds at a deleted venue
 * asks the permission for the whole organisation, as it does when a code is made (`mayAt`).
 */
async function stillGiven(
  stx: ServiceTx,
  code: Pick<CodeRow, 'givenBy'>,
  held: readonly HeldAssignment[],
  givers: readonly HeldAssignment[],
): Promise<boolean> {
  const team = restroGiver(code.givenBy)
  if (team !== null) return holdsOperatorGrant(stx.tx, team)
  if (holdsMore(stx.tenantId, givers, held)) return false
  const places = held.map(({ venueId, deleted }) => (deleted ? null : venueId))
  return powerNextTo(stx.tenantId, givers, held).holdsAllOf(
    places.map((venueId) => ({ venueId, keys: ['people.phone'] })),
  )
}

/**
 * The person a live code is for and the account it signs in to, or null when the code is no longer
 * good: the person has left or no longer works here, signs in with an account of their own by now,
 * the phone it was made from has ended, or whoever gave it could not give it any more.
 */
async function usableFor(
  stx: ServiceTx,
  code: CodeRow,
): Promise<{ readonly person: Person; readonly userId: string | null } | null> {
  const [person] = await stx.tx
    .select({
      id: staffMembers.id,
      userId: staffMembers.userId,
      displayName: staffMembers.displayName,
    })
    .from(staffMembers)
    .where(and(eq(staffMembers.id, code.staffMemberId), isNull(staffMembers.archivedAt)))
  if (person === undefined || !(await phoneStillThere(stx, code))) return null
  const giver = restroGiver(code.givenBy) === null ? [code.givenBy] : []
  const roles = await rolesHeldBy(stx.tx, [person.id, ...giver])
  const held = roles.get(person.id) ?? []
  const worksHere = held.some(({ venueId }) => venueId === null || venueId === stx.venueId)
  if (!worksHere || !(await stillGiven(stx, code, held, roles.get(code.givenBy) ?? []))) return null
  const account = await accountFor(stx, person)
  if (account === 'own') return null
  return { person, userId: account === 'none' ? null : account.userId }
}

/**
 * `phone.code_issue`: a code for one person's own phone, in place of any they still have. The caller
 * made the code and hands in its selector and hash; a selector another live code of the organisation
 * has is refused `code_taken`, and the caller makes another.
 */
export async function issuePhoneCode(
  stx: ServiceTx,
  command: { readonly staffMemberId: string; readonly selector: string; readonly codeHash: string },
): Promise<ServiceResult> {
  if (stx.actor.kind !== 'user' && stx.actor.kind !== 'operator') {
    return refused(null, 'own_session_required')
  }
  const found = await manageableMember(stx, command.staffMemberId, { key: 'people.phone' })
  if (!found.ok) return found.result
  const { member } = found
  if ((await accountFor(stx, member)) === 'own') return refused(null, 'has_own_account')
  const giver = await giverOf(stx, member.id)
  if (giver === null) return refused(null, 'own_session_required')

  await endCodes(stx, 'expired', 'expired')
  const [earlier] = await stx.tx
    .select({ id: personPhoneCodes.id })
    .from(personPhoneCodes)
    .where(and(eq(personPhoneCodes.staffMemberId, member.id), isNull(personPhoneCodes.endedAt)))
  if (earlier !== undefined) await endCodes(stx, earlier, 'cancelled')
  // The organisation's row is locked, so two codes made at once can't both be the one over.
  const [live] = await stx.tx
    .select({ count: sql<number>`count(*)::int` })
    .from(personPhoneCodes)
    .where(and(isNull(personPhoneCodes.endedAt), gt(personPhoneCodes.expiresAt, sql`now()`)))
  if ((live?.count ?? 0) >= PHONE_CODE_LIVE_MAX) {
    return refused(null, 'too_many_codes', { max: PHONE_CODE_LIVE_MAX })
  }
  const codeId = newId('pc')
  const expiresAt = new Date((await stx.dbNow()).getTime() + PHONE_CODE_VALID_SECONDS * 1000)
  const [row] = await stx.tx
    .insert(personPhoneCodes)
    .values({
      id: codeId,
      tenantId: stx.tenantId,
      staffMemberId: member.id,
      venueId: stx.venueId,
      ...giver,
      selector: command.selector,
      codeHash: command.codeHash,
      expiresAt,
      ...stx.provenance,
    })
    .onConflictDoNothing()
    .returning({ id: personPhoneCodes.id })
  if (row === undefined) return refused(null, 'code_taken')
  const made = { staffMemberId: member.id, ...giver }
  const replaced = earlier !== undefined
  await stx.log(await codeEntry(stx.tx, made, 'phone_code_issued', { replaced }))
  return accepted(null, { details: { codeId, expiresAt: expiresAt.toISOString() } })
}

/** `phone.code_cancel`: takes back a code nobody has used. One that ended already is left as it is. */
export async function cancelPhoneCode(
  stx: ServiceTx,
  command: { readonly codeId: string },
): Promise<ServiceResult> {
  const details = { codeId: command.codeId }
  const code = await lockLiveCode(stx, { id: command.codeId })
  if (code === null) {
    const [ended] = await stx.tx
      .select({ id: personPhoneCodes.id })
      .from(personPhoneCodes)
      .where(
        and(eq(personPhoneCodes.venueId, stx.venueId), eq(personPhoneCodes.id, command.codeId)),
      )
    return ended === undefined ? refused(null, 'code_missing') : accepted(null, { details })
  }
  await endCodes(stx, code, 'cancelled')
  await stx.log(await codeEntry(stx.tx, code, 'phone_code_cancelled'))
  return accepted(null, { details })
}

/**
 * `phone.code_try`: the code typed on the phone. Right: accepted with whose it is, and nothing is
 * written. Wrong: one more wrong try, kept although the answer is a refusal; the fifth locks the code.
 * Right but of no use any more (`usableFor`, `howItEnded`): refused now, before the phone makes a
 * passkey. Only the whole code is told how it ended; anything else is wrong, as if it never was.
 */
export async function tryPhoneCode(
  stx: ServiceTx,
  command: { readonly selector: string; readonly codeHash: string },
): Promise<ServiceResult> {
  const code = await lockLiveCode(stx, { selector: command.selector })
  if (code === null) return refused(null, (await howItEnded(stx, command)) ?? 'code_wrong')
  const right = sameHash(code.codeHash, command.codeHash)
  if (await expired(stx, code)) {
    stx.keepOnRefusal(() => endCodes(stx, code, 'expired'))
    return refused(null, right ? 'code_expired' : 'code_wrong')
  }
  if (right) {
    const usable = await usableFor(stx, code)
    if (usable === null) return refused(null, 'code_expired')
    return accepted(null, {
      details: { codeId: code.id, name: usable.person.displayName, accountUserId: usable.userId },
    })
  }
  // Counted in SQL, as a tablet's code is: the refusal's rollback lets go of the row lock before this
  // runs, so a try made at the same moment may have read the same count.
  const locked = code.wrongTries + 1 >= PHONE_CODE_MAX_WRONG_TRIES
  stx.keepOnRefusal(async () => {
    const tries = sql`${personPhoneCodes.wrongTries} + 1`
    const last = sql`${tries} >= ${PHONE_CODE_MAX_WRONG_TRIES}`
    const [counted] = await stx.tx
      .update(personPhoneCodes)
      .set({
        wrongTries: tries,
        endedAt: sql`case when ${last} then now() end`,
        endReason: sql`case when ${last} then 'locked' end`,
        ...stx.provenance,
        updatedAt: sql`now()`,
      })
      .where(and(eq(personPhoneCodes.id, code.id), isNull(personPhoneCodes.endedAt)))
      .returning({ endReason: personPhoneCodes.endReason })
    if (counted?.endReason === 'locked') {
      await stx.log(await codeEntry(stx.tx, code, 'phone_code_locked'))
    }
  })
  return refused(null, locked ? 'code_locked' : 'code_wrong')
}

/** A new id for a row of Better Auth's, which has no prefix. */
const authRowId = (): string => newId('pn').slice('pn_'.length)

/** The account for this person's phones, its one membership, and the person's link to it. */
async function makeAccount(stx: ServiceTx, person: Person, userId: string): Promise<boolean> {
  const [made] = await stx.tx
    .insert(authUser)
    .values({ id: userId, name: person.displayName, email: phoneAccountEmail(userId) })
    .onConflictDoNothing()
    .returning({ id: authUser.id })
  if (made === undefined) return false
  await stx.tx
    .insert(authMember)
    .values({ id: authRowId(), organizationId: stx.tenantId, userId, role: 'member' })
  await stx.tx
    .update(staffMembers)
    .set({ userId, ...stx.provenance })
    .where(eq(staffMembers.id, person.id))
  return true
}

/**
 * `phone.save`: spends the code and saves the phone it was typed on, with the passkey the phone made
 * for it and, for a person's first phone, their account. `accountUserId` is the account the passkey
 * was made for. Of two phones that come with one code the second finds it used. Answers
 * `code_expired` for every code that no longer works, whatever ended it.
 */
export async function savePhone(
  stx: ServiceTx,
  command: {
    readonly codeId: string
    readonly codeHash: string
    readonly accountUserId: string
    readonly passkey: z.infer<typeof NewPasskeySchema>
  },
): Promise<ServiceResult> {
  const [named] = await stx.tx
    .select({ staffMemberId: personPhoneCodes.staffMemberId })
    .from(personPhoneCodes)
    .where(and(eq(personPhoneCodes.venueId, stx.venueId), eq(personPhoneCodes.id, command.codeId)))
  if (named === undefined) return refused(null, 'code_expired')
  await lockStaffRows(stx, [named.staffMemberId])
  const code = await lockLiveCode(stx, { id: command.codeId })
  if (code === null || !sameHash(code.codeHash, command.codeHash)) {
    return refused(null, 'code_expired')
  }
  if (await expired(stx, code)) {
    stx.keepOnRefusal(() => endCodes(stx, code, 'expired'))
    return refused(null, 'code_expired')
  }
  const usable = await usableFor(stx, code)
  if (usable === null) return refused(null, 'code_expired')
  const { person } = usable
  const userId = command.accountUserId
  // The passkey is good for one account only: the person's, or the one made now.
  const theirs =
    usable.userId === null ? await makeAccount(stx, person, userId) : usable.userId === userId
  if (!theirs) return refused(null, 'code_expired')

  const passkeyId = authRowId()
  const [saved] = await stx.tx
    .insert(authPasskey)
    .values({ id: passkeyId, userId, ...command.passkey, lastUsedAt: sql`now()` })
    .onConflictDoNothing()
    .returning({ id: authPasskey.id })
  if (saved === undefined) return refused(null, 'already_here')
  const phoneId = newId('pn')
  await stx.tx.insert(personPhones).values({
    id: phoneId,
    tenantId: stx.tenantId,
    staffMemberId: person.id,
    passkeyId,
    givenBy: code.givenBy,
    givenFrom: code.givenFrom,
    ...stx.provenance,
  })
  await endCodes(stx, code, 'used')
  await stx.log({
    kind: 'staff.changed',
    toState: 'own_phone_added',
    details: { ...(await givenInLog(stx.tx, code)), phoneId, device: command.passkey.device },
  })
  return accepted(null, { details: { phoneId, passkeyId } })
}

/**
 * `phone.end`: ends one phone of a person, with its passkey and what was set up from it. One that
 * ended already stays ended. Somebody with no role left still has their phones, so they end too.
 */
export async function endPhone(
  stx: ServiceTx,
  command: { readonly phoneId: string },
): Promise<ServiceResult> {
  const [phone] = await stx.tx
    .select({ staffMemberId: personPhones.staffMemberId })
    .from(personPhones)
    .where(eq(personPhones.id, command.phoneId))
  if (phone === undefined) return refused(null, 'phone_missing')
  const found = await manageableMember(stx, phone.staffMemberId, {
    key: 'people.phone',
    evenWithoutRole: true,
  })
  if (!found.ok) return found.result
  const ended = await endOwnPhones(stx, command, 'removed')
  return accepted(null, { details: { phoneId: command.phoneId, ended } })
}

const byStaff = {
  origins: ['staff'],
  permission: 'settings.roles',
  asks: 'people.phone',
  freshSignIn: true,
  organizationLock: 'share',
  idempotency: 'by_nature',
} as const
const byThePhone = { origins: ['guest'], permission: null, idempotency: 'by_nature' } as const

/** The commands of people's own phones, for the registry. */
export const OWN_PHONE_COMMANDS = {
  'phone.code_issue': defineCommand({
    ...byStaff,
    schema: z.strictObject({
      type: z.literal('phone.code_issue'),
      staffMemberId: idSchema('sm'),
      selector: SelectorSchema,
      codeHash: HashSchema,
    }),
    handle: issuePhoneCode,
  }),
  'phone.code_cancel': defineCommand({
    ...byStaff,
    schema: z.strictObject({ type: z.literal('phone.code_cancel'), codeId: idSchema('pc') }),
    handle: cancelPhoneCode,
  }),
  'phone.end': defineCommand({
    ...byStaff,
    schema: z.strictObject({ type: z.literal('phone.end'), phoneId: idSchema('pn') }),
    handle: endPhone,
  }),
  'phone.code_try': defineCommand({
    ...byThePhone,
    schema: z.strictObject({
      type: z.literal('phone.code_try'),
      selector: SelectorSchema,
      codeHash: HashSchema,
    }),
    handle: tryPhoneCode,
  }),
  'phone.save': defineCommand({
    ...byThePhone,
    schema: z.strictObject({
      type: z.literal('phone.save'),
      codeId: idSchema('pc'),
      codeHash: HashSchema,
      accountUserId: AccountIdSchema,
      passkey: NewPasskeySchema,
    }),
    organizationLock: 'share',
    handle: savePhone,
  }),
} as const
