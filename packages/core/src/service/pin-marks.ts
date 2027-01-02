// Who has been shown a person's PIN (the permissions plan, §5; #1278): a PIN somebody was shown is a
// way to act as that person on a shared tablet, so it must not outlive the moment the person holds
// more than whoever saw it. `staff_members.pin_seen_by` keeps who that is, for the PIN they have now.

import { staffMembers } from '@restro/db'
import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm'

import { powerOfRoles } from './access'
import type { ServiceTx } from './definition'
import type { ReadOnly } from './grants'
import { mayChangePerson } from './power'
import { type HeldAssignment, rolesHeldBy } from './roles-held'

/** Stands for somebody who was no longer in the team when the marks began: they hold nothing. */
const GONE = 'gone'

/**
 * What these roles give, for comparing with those. A role at a deleted venue counts on both sides as
 * it will once the venue is brought back, so that neither deleting nor restoring one changes who
 * holds more.
 */
export function powerNextTo(
  tenantId: string,
  roles: readonly HeldAssignment[],
  others: readonly HeldAssignment[],
) {
  const venueIds = [...new Set([...roles, ...others].flatMap(({ venueId }) => venueId ?? []))]
  return powerOfRoles({ tenantId, venueIds, roles })
}

/** Whether these roles give something, somewhere, that those did not. */
export function holdsMore(
  tenantId: string,
  before: readonly HeldAssignment[],
  after: readonly HeldAssignment[],
): boolean {
  return !mayChangePerson(powerNextTo(tenantId, before, after), after)
}

/**
 * Of these people, those whose PIN somebody has been shown who holds less than they do, now, with who
 * that is. Somebody who has left holds nothing.
 */
export async function shownToLess(
  tx: ReadOnly,
  tenantId: string,
  people: readonly {
    readonly id: string
    readonly pinSeenBy: readonly string[]
    readonly held: readonly HeldAssignment[]
  }[],
): Promise<Map<string, string[]>> {
  const ids = [...new Set(people.flatMap(({ pinSeenBy }) => pinSeenBy))].filter((id) => id !== GONE)
  const roles = await rolesHeldBy(tx, ids)
  const marked = new Map<string, string[]>()
  for (const { id, pinSeenBy, held } of people) {
    const less = pinSeenBy.filter(
      (seer) => !mayChangePerson(powerNextTo(tenantId, roles.get(seer) ?? [], held), held),
    )
    if (less.length > 0) marked.set(id, less)
  }
  return marked
}

/** Writes on these PINs, whose rows are locked, that the actor is shown them. */
export async function markShown(stx: ServiceTx, staffMemberIds: readonly string[]): Promise<void> {
  // Restro's team holds everything a club can, so nobody ever holds more than they do.
  if (stx.actor.kind !== 'user') return
  const [viewer] = await stx.tx
    .select({ id: staffMembers.id })
    .from(staffMembers)
    .where(and(eq(staffMembers.userId, stx.actor.userId), isNull(staffMembers.archivedAt)))
  if (viewer === undefined) throw new Error('somebody who may see a PIN is nobody of the team')
  await stx.tx
    .update(staffMembers)
    .set({
      pinSeenBy: sql`array_append(${staffMembers.pinSeenBy}, ${viewer.id}::text)`,
      ...stx.provenance,
    })
    .where(
      and(
        inArray(staffMembers.id, [...staffMemberIds]),
        ne(staffMembers.id, viewer.id),
        sql`not ${viewer.id}::text = any(${staffMembers.pinSeenBy})`,
      ),
    )
}
