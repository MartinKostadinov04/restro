// What ends a person's own phone (D212; the permissions plan, §5 and §6; #1280): the one place that
// writes the end. A phone is ended together with its passkey, and every request asks whether the
// passkey still counts, so its sessions are over from the commit on. The rows stay as history.
//
// **What was set up from a phone goes with it:** the phones its person added for themselves from it,
// those added from these, and every code still waiting that was made with one of them or for that
// person. Otherwise whoever holds a phone that is taken away could keep another. A phone given from it
// to somebody else stays: it is listed under that person, and is ended there.
//
// "Phones" alone means the devices that get alerts (`endPhonesOf` in leaving.ts). They end with it: an
// alert device's row doesn't say which phone it is on, so a person who keeps another phone switches
// its alerts on again, and an ended phone is never told of a table any more.

import { createHash } from 'node:crypto'

import {
  authPasskey,
  authSession,
  authUser,
  personPhoneCodes,
  personPhones,
  staffMembers,
} from '@restro/db'
import type { WriteTx } from '@restro/db/write'
import { and, asc, eq, gt, inArray, isNull, like, or, type SQL, sql } from 'drizzle-orm'
import { newId } from '../ids'
import { PHONE_ACCOUNT_EMAIL_DOMAIN } from '../phone-account'
import type { ServiceTx } from './definition'
import type { ReadOnly } from './grants'
import { endPhonesOf } from './leaving'
import type { LogEntryInput } from './log'
import type { OrganizationTx } from './organization/definition'
import { holdsMore } from './pin-marks'
import { accepted, refused, type ServiceResult } from './results'
import { roleLogsOf } from './role-use'
import { type HeldAssignment, rolesHeldBy } from './roles-held'

/** Why a phone ended, as its Log entry says it. */
export type PhoneEndReason = 'removed' | 'person_left' | 'account_unlinked' | 'giver_holds_less'

/** A person's live phone. */
export interface OwnPhone {
  readonly id: string
  readonly staffMemberId: string
  readonly passkeyId: string
  /** The account it signs in to. */
  readonly userId: string
  readonly givenBy: string
  /** The passkey the code for it was made with; null for a sign-in by password. */
  readonly givenFrom: string | null
  readonly device: string | null
}

/** A new id for a row of Better Auth's, which has no prefix. */
export const authRowId = (): string => newId('pn').slice('pn_'.length)

/** What may happen to a passkey of somebody's own account, as its Log entry says it. */
type PasskeyStep = 'passkey_added' | 'passkey_removed'

/** Somebody of Restro's team gave it: `operator:` and their account. */
const BY_RESTRO = 'operator:'

/** The account of whoever of Restro's team gave it, or null for a person of the organisation. */
export const restroGiver = (givenBy: string): string | null =>
  givenBy.startsWith(BY_RESTRO) ? givenBy.slice(BY_RESTRO.length) : null

/** What is kept of a giver on Restro's team. */
export const asRestroGiver = (userId: string): string => `${BY_RESTRO}${userId}`

/** Who gave it, as a Log entry names them: a person of the organisation, or only "Restro". */
export const giverInLog = (givenBy: string): string =>
  restroGiver(givenBy) === null ? givenBy : 'restro'

async function livePhones(
  tx: ReadOnly,
  tenantId: string,
  which?: SQL | undefined,
): Promise<OwnPhone[]> {
  return tx
    .select({
      id: personPhones.id,
      staffMemberId: personPhones.staffMemberId,
      passkeyId: personPhones.passkeyId,
      userId: authPasskey.userId,
      givenBy: personPhones.givenBy,
      givenFrom: personPhones.givenFrom,
      device: authPasskey.device,
    })
    .from(personPhones)
    .innerJoin(authPasskey, eq(authPasskey.id, personPhones.passkeyId))
    .where(and(eq(personPhones.tenantId, tenantId), isNull(personPhones.revokedAt), which))
    .orderBy(asc(personPhones.id))
}

type Ending = Pick<ServiceTx, 'tx' | 'tenantId' | 'provenance'>
/** Writes a Log entry about somebody. */
type LogOf = (staffMemberId: string, entry: LogEntryInput) => Promise<unknown>

/** Whose a phone or its code is, who answers for it, and the passkey the code was made with. */
type Given = Pick<OwnPhone, 'staffMemberId' | 'givenBy' | 'givenFrom'>

/**
 * What a Log entry keeps of whose a phone or its code is and who gave it. `ownPhone` where the person
 * made the code on a phone of their own: whoever gave them that one answers for this one too, and
 * gave no code for it.
 */
export async function givenInLog(
  tx: ReadOnly,
  { staffMemberId, givenBy, givenFrom }: Given,
): Promise<{ staffMemberId: string; givenBy: string; ownPhone?: true }> {
  const given = { staffMemberId, givenBy: giverInLog(givenBy) }
  if (givenFrom === null) return given
  const own = await tx
    .select({ id: personPhones.id })
    .from(personPhones)
    .where(
      and(eq(personPhones.passkeyId, givenFrom), eq(personPhones.staffMemberId, staffMemberId)),
    )
  return own.length === 0 ? given : { ...given, ownPhone: true }
}

/** A Log entry about a code: whose, and who gave it. Never the code. */
export const codeEntry = async (
  tx: ReadOnly,
  code: Given,
  toState: 'phone_code_issued' | 'phone_code_cancelled' | 'phone_code_locked',
  more: Readonly<Record<string, boolean>> = {},
): Promise<LogEntryInput> => ({
  kind: 'staff.changed',
  toState,
  details: { ...(await givenInLog(tx, code)), ...more },
})

/** Takes back every code still waiting for one of these people, or made with one of these passkeys. */
async function cancelWaitingCodes(
  { tx, tenantId, provenance }: Ending,
  staffMemberIds: readonly string[],
  passkeyIds: readonly string[],
  log: LogOf,
): Promise<void> {
  const cancelled = await tx
    .update(personPhoneCodes)
    .set({ endedAt: sql`now()`, endReason: 'cancelled', ...provenance, updatedAt: sql`now()` })
    .where(
      and(
        eq(personPhoneCodes.tenantId, tenantId),
        isNull(personPhoneCodes.endedAt),
        gt(personPhoneCodes.expiresAt, sql`now()`),
        or(
          inArray(personPhoneCodes.staffMemberId, [...staffMemberIds]),
          inArray(personPhoneCodes.givenFrom, [...passkeyIds]),
        ),
      ),
    )
    .returning({
      staffMemberId: personPhoneCodes.staffMemberId,
      givenBy: personPhoneCodes.givenBy,
      givenFrom: personPhoneCodes.givenFrom,
    })
  for (const code of cancelled) {
    await log(code.staffMemberId, await codeEntry(tx, code, 'phone_code_cancelled'))
  }
}

/** These phones, and all that their people added for themselves from them, down the line. */
async function withThoseAddedFrom(
  { tx, tenantId }: Ending,
  phones: readonly OwnPhone[],
): Promise<OwnPhone[]> {
  const people = [...new Set(phones.map(({ staffMemberId }) => staffMemberId))]
  const theirs = await livePhones(tx, tenantId, inArray(personPhones.staffMemberId, people))
  const all = new Map(phones.map((phone) => [phone.id, phone]))
  // A Map's walk reaches what is added on the way, so each found phone is asked about too.
  for (const from of all.values()) {
    for (const phone of theirs) {
      const added = phone.givenFrom === from.passkeyId
      if (added && phone.staffMemberId === from.staffMemberId) all.set(phone.id, phone)
    }
  }
  return [...all.values()]
}

/** Ends these phones with their passkeys and what was set up from them, and logs each; all it ended. */
async function endThem(
  at: Ending,
  asked: readonly OwnPhone[],
  reason: PhoneEndReason,
  log: LogOf,
): Promise<readonly OwnPhone[]> {
  if (asked.length === 0) return []
  const phones = await withThoseAddedFrom(at, asked)
  const { tx, provenance } = at
  const ended = { revokedAt: sql`now()`, updatedAt: sql`now()` }
  await tx
    .update(personPhones)
    .set({ ...ended, ...provenance })
    .where(
      inArray(
        personPhones.id,
        phones.map(({ id }) => id),
      ),
    )
  await tx
    .update(authPasskey)
    .set(ended)
    .where(
      inArray(
        authPasskey.id,
        phones.map(({ passkeyId }) => passkeyId),
      ),
    )
  // Whoever left or was unlinked loses them all in the same step, counted there (`endAccountHere`).
  if (reason === 'removed' || reason === 'giver_holds_less') {
    for (const userId of new Set(phones.map((phone) => phone.userId))) await endPhonesOf(at, userId)
  }
  for (const phone of phones) {
    await log(phone.staffMemberId, {
      kind: 'staff.changed',
      toState: 'own_phone_ended',
      reason,
      details: {
        ...(await givenInLog(tx, phone)),
        phoneId: phone.id,
        device: phone.device,
      },
    })
  }
  await cancelWaitingCodes(
    at,
    phones.map(({ staffMemberId }) => staffMemberId),
    phones.map(({ passkeyId }) => passkeyId),
    log,
  )
  return phones
}

/** Which phones these are, in one short word that names none of them: the same for the same ones. */
export const whichPhones = (phones: readonly Pick<OwnPhone, 'id'>[]): string =>
  createHash('sha256')
    .update(
      phones
        .map(({ id }) => id)
        .sort()
        .join(),
    )
    .digest('hex')

/** Ends one phone, or every phone of a person, with what was set up from it; how many phones. */
export async function endOwnPhones(
  stx: ServiceTx,
  which: { readonly phoneId: string } | { readonly staffMemberId: string },
  reason: PhoneEndReason,
): Promise<number> {
  const phones = await livePhones(
    stx.tx,
    stx.tenantId,
    'phoneId' in which
      ? eq(personPhones.id, which.phoneId)
      : eq(personPhones.staffMemberId, which.staffMemberId),
  )
  return (await endThem(stx, phones, reason, (_, entry) => stx.log(entry))).length
}

/** Ends everything a person's phones have here: the phones, and a code nobody has used yet. */
export async function endOwnPhonesAndCodes(
  stx: ServiceTx,
  staffMemberId: string,
  reason: PhoneEndReason,
): Promise<number> {
  const ended = await endOwnPhones(stx, { staffMemberId }, reason)
  await cancelWaitingCodes(stx, [staffMemberId], [], (_, entry) => stx.log(entry))
  return ended
}

const worksAt = (held: readonly HeldAssignment[], venueId: string): boolean =>
  held.some((role) => role.venueId === null || role.venueId === venueId)

/**
 * Whether a phone goes because of what whoever gave it now holds. **The one place for that rule:**
 * somebody who has left holds nothing, so every phone they gave goes with them. To keep those, answer
 * no here for a giver who has left.
 */
const outgrew = (
  tenantId: string,
  giver: readonly HeldAssignment[],
  person: readonly HeldAssignment[],
): boolean => holdsMore(tenantId, giver, person)

/**
 * After a change of who holds what: ends every phone added with the code of somebody who now holds
 * less than its person, whichever of the two the change was about (`outgrew`); which ones. Both forms
 * of a command ask it, once their writes are done and while the organisation is still locked.
 */
export async function endOutgrownPhones(
  at: Pick<OrganizationTx, 'tx' | 'tenantId' | 'provenance' | 'venues' | 'log' | 'logAt'>,
): Promise<readonly OwnPhone[]> {
  const { tx, tenantId } = at
  const phones = (await livePhones(tx, tenantId)).filter(
    ({ givenBy }) => restroGiver(givenBy) === null,
  )
  if (phones.length === 0) return []
  const held = await rolesHeldBy(tx, [
    ...new Set(phones.flatMap(({ staffMemberId, givenBy }) => [staffMemberId, givenBy])),
  ])
  const of = (staffMemberId: string) => held.get(staffMemberId) ?? []
  const outgrown = phones.filter(({ staffMemberId, givenBy }) =>
    outgrew(tenantId, of(givenBy), of(staffMemberId)),
  )
  return endThem(at, outgrown, 'giver_holds_less', whereTheyWork(at, of))
}

/** Logs an entry about somebody for the organisation and at every venue they work at. */
const whereTheyWork =
  (
    at: Pick<OrganizationTx, 'venues' | 'log' | 'logAt'>,
    of: (staffMemberId: string) => readonly HeldAssignment[],
  ): LogOf =>
  async (staffMemberId, entry) => {
    await at.log(entry)
    for (const venue of at.venues) {
      if (worksAt(of(staffMemberId), venue.id)) await at.logAt(venue, entry)
    }
  }

/**
 * `phone.end_mine`: somebody ends one of their own phones, with what they added from it. Whose phone
 * it is, is the whole question: one of anybody else's is missing, as one that ended already is.
 */
export async function removeMyPhone(
  otx: OrganizationTx,
  command: { readonly passkeyId: string },
): Promise<ServiceResult> {
  const { tx, tenantId, actor } = otx
  if (actor.kind !== 'user') return refused(null, 'own_session_required')
  const phones = await livePhones(
    tx,
    tenantId,
    and(eq(personPhones.passkeyId, command.passkeyId), eq(authPasskey.userId, actor.userId)),
  )
  if (phones.length === 0) return refused(null, 'phone_missing')
  const held = await rolesHeldBy(
    tx,
    phones.map(({ staffMemberId }) => staffMemberId),
  )
  const ended = await endThem(
    otx,
    phones,
    'removed',
    whereTheyWork(otx, (staffMemberId) => held.get(staffMemberId) ?? []),
  )
  return accepted(null, { details: { ended: ended.length } })
}

/**
 * The Log's line about a passkey somebody added to the account they sign in to with an email, or
 * removed from it (`applyMyPasskey`); none where they don't work any more.
 */
export async function logMyPasskey(
  otx: OrganizationTx,
  { step, device }: { readonly step: PasskeyStep; readonly device: string | null },
): Promise<ServiceResult> {
  const { tx, tenantId, actor } = otx
  if (actor.kind !== 'user') return refused(null, 'own_session_required')
  const [person] = await tx
    .select({ id: staffMembers.id })
    .from(staffMembers)
    .where(
      and(
        eq(staffMembers.tenantId, tenantId),
        eq(staffMembers.userId, actor.userId),
        isNull(staffMembers.archivedAt),
      ),
    )
  if (person === undefined) return accepted(null)
  const held = await rolesHeldBy(tx, [person.id])
  await whereTheyWork(otx, (id) => held.get(id) ?? [])(person.id, {
    kind: 'staff.changed',
    toState: step,
    details: { staffMemberId: person.id, device },
  })
  return accepted(null)
}

/** A live passkey of somebody's own account, as it was before they remove it. */
interface MyPasskey {
  readonly userId: string
  readonly device: string | null
  /** Whether it has ever signed anybody in. */
  readonly used: boolean
  /** Whether the sign-in that asks was made with it. */
  readonly ofThisSignIn: boolean
}

/** The passkey, or null when it ended already or is anybody else's. */
export async function myPasskey(
  tx: ReadOnly,
  passkeyId: string,
  mine: { readonly userId: string; readonly sessionId: string },
): Promise<MyPasskey | null> {
  const [key] = await tx
    .select({
      device: authPasskey.device,
      lastUsedAt: authPasskey.lastUsedAt,
      session: authSession.id,
    })
    .from(authPasskey)
    .leftJoin(
      authSession,
      and(eq(authSession.passkeyId, authPasskey.id), eq(authSession.id, mine.sessionId)),
    )
    .where(
      and(
        eq(authPasskey.id, passkeyId),
        eq(authPasskey.userId, mine.userId),
        isNull(authPasskey.revokedAt),
      ),
    )
  if (key === undefined) return null
  return {
    userId: mine.userId,
    device: key.device,
    used: key.lastUsedAt !== null,
    ofThisSignIn: key.session !== null,
  }
}

/** Adds the passkey to somebody's own account. */
export async function saveMyPasskey(
  tx: WriteTx,
  userId: string,
  passkey: Omit<typeof authPasskey.$inferInsert, 'id' | 'userId'>,
): Promise<ServiceResult> {
  const saved = await tx
    .insert(authPasskey)
    .values({ id: authRowId(), userId, ...passkey })
    .onConflictDoNothing({ target: authPasskey.credentialId })
    .returning({ id: authPasskey.id })
  return saved.length === 0 ? refused(null, 'already_here') : accepted(null)
}

/**
 * Ends it. `busy` when it signed somebody in for the first time since `before` was read: alerts may
 * have been switched on with it, and nobody has ended them.
 */
export async function endMyPasskey(
  tx: WriteTx,
  passkeyId: string,
  before: MyPasskey,
): Promise<ServiceResult> {
  const [ended] = await tx
    .update(authPasskey)
    .set({ revokedAt: sql`now()`, updatedAt: sql`now()` })
    .where(
      and(
        eq(authPasskey.id, passkeyId),
        eq(authPasskey.userId, before.userId),
        isNull(authPasskey.revokedAt),
      ),
    )
    .returning({ lastUsedAt: authPasskey.lastUsedAt })
  if (ended === undefined) return refused(null, 'phone_missing')
  return ended.lastUsedAt !== null && !before.used ? refused(null, 'busy') : accepted(null)
}

/** The same, from a venue's command. */
export const endOutgrownPhonesAfter = (stx: ServiceTx): Promise<readonly OwnPhone[]> =>
  endOutgrownPhones({
    tx: stx.tx,
    tenantId: stx.tenantId,
    provenance: stx.provenance,
    ...roleLogsOf(stx),
  })

/** Keeps the name of the account made for somebody's phones the person's own. */
export async function renamePhoneAccount(
  stx: ServiceTx,
  userId: string | null,
  name: string,
): Promise<void> {
  if (userId === null) return
  await stx.tx
    .update(authUser)
    .set({ name, updatedAt: sql`now()` })
    .where(and(eq(authUser.id, userId), like(authUser.email, `%@${PHONE_ACCOUNT_EMAIL_DOMAIN}`)))
}
