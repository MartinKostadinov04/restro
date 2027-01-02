// What ends a person's own phone (D212; the permissions plan, §5 and §6; #1280): the one place that
// writes the end. A phone is ended together with its passkey, and every request asks whether the
// passkey still counts, so its sessions are over from the commit on. The rows stay as history.
//
// "Phones" alone means the devices that get alerts (`endPhonesOf` in leaving.ts). They end with it: an
// alert device's row doesn't say which phone it is on, so a person who keeps another phone switches
// its alerts on again, and an ended phone is never told of a table any more.

import { authPasskey, authUser, personPhoneCodes, personPhones } from '@restro/db'
import { and, asc, eq, inArray, isNull, like, type SQL, sql } from 'drizzle-orm'

import type { ServiceTx } from './definition'
import type { ReadOnly } from './grants'
import { endPhonesOf } from './leaving'
import type { LogEntryInput } from './log'
import type { OrganizationTx } from './organization/definition'
import { PHONE_ACCOUNT_EMAIL_DOMAIN } from './phone-account'
import { holdsMore } from './pin-marks'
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
  readonly device: string | null
}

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
      device: authPasskey.device,
    })
    .from(personPhones)
    .innerJoin(authPasskey, eq(authPasskey.id, personPhones.passkeyId))
    .where(and(eq(personPhones.tenantId, tenantId), isNull(personPhones.revokedAt), which))
    .orderBy(asc(personPhones.id))
}

/** Ends these phones with their passkeys, and logs each. */
async function endThem(
  at: Pick<ServiceTx, 'tx' | 'provenance'>,
  phones: readonly OwnPhone[],
  reason: PhoneEndReason,
  log: (phone: OwnPhone, entry: LogEntryInput) => Promise<unknown>,
): Promise<void> {
  if (phones.length === 0) return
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
    await log(phone, {
      kind: 'staff.changed',
      toState: 'own_phone_ended',
      reason,
      details: {
        staffMemberId: phone.staffMemberId,
        phoneId: phone.id,
        device: phone.device,
        givenBy: giverInLog(phone.givenBy),
      },
    })
  }
}

/** Ends one phone, or every phone of a person; how many there were. */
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
  await endThem(stx, phones, reason, (_, entry) => stx.log(entry))
  return phones.length
}

/** Ends everything a person's phones have here: the phones, and a code nobody has used yet. */
export async function endOwnPhonesAndCodes(
  stx: ServiceTx,
  staffMemberId: string,
  reason: PhoneEndReason,
): Promise<number> {
  await stx.tx
    .update(personPhoneCodes)
    .set({
      endedAt: sql`now()`,
      endReason: 'cancelled',
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(and(eq(personPhoneCodes.staffMemberId, staffMemberId), isNull(personPhoneCodes.endedAt)))
  return endOwnPhones(stx, { staffMemberId }, reason)
}

const worksAt = (held: readonly HeldAssignment[], venueId: string): boolean =>
  held.some((role) => role.venueId === null || role.venueId === venueId)

/**
 * After a change of who holds what: ends every phone added with the code of somebody who now holds
 * less than its person, whichever of the two the change was about. Somebody who has left holds
 * nothing. Both forms of a command ask it, once their writes are done and while the organisation is
 * still locked.
 */
export async function endOutgrownPhones(
  at: Pick<OrganizationTx, 'tx' | 'tenantId' | 'provenance' | 'venues' | 'log' | 'logAt'>,
): Promise<number> {
  const { tx, tenantId } = at
  const phones = (await livePhones(tx, tenantId)).filter(
    ({ givenBy }) => restroGiver(givenBy) === null,
  )
  if (phones.length === 0) return 0
  const held = await rolesHeldBy(tx, [
    ...new Set(phones.flatMap(({ staffMemberId, givenBy }) => [staffMemberId, givenBy])),
  ])
  const of = (staffMemberId: string) => held.get(staffMemberId) ?? []
  const outgrown = phones.filter(({ staffMemberId, givenBy }) =>
    holdsMore(tenantId, of(givenBy), of(staffMemberId)),
  )
  await endThem(at, outgrown, 'giver_holds_less', async (phone, entry) => {
    await at.log(entry)
    for (const venue of at.venues) {
      if (worksAt(of(phone.staffMemberId), venue.id)) await at.logAt(venue, entry)
    }
  })
  return outgrown.length
}

/** The same, from a venue's command. */
export const endOutgrownPhonesAfter = (stx: ServiceTx): Promise<number> =>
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
