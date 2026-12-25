// The owners of an organisation (D212; the permissions plan, §2): who they are, and the one lock
// every path that may end one takes. Whoever ends an owner's role, removes the person or takes
// their sign-in away locks the organisation's row first, writes, and then asks whether an owner who
// can sign in is left. Two of them at the same moment queue at that row, and the second one counts
// what the first one left behind.

import {
  authAccount,
  authMember,
  operators,
  roleAssignments,
  roles,
  staffMembers,
  tenants,
} from '@restro/db'
import type { WriteTx } from '@restro/db/write'
import { and, eq, exists, isNotNull, isNull, notExists } from 'drizzle-orm'

import type { ServiceTx } from './definition'
import { endedAccounts, type ReadOnly } from './grants'

/**
 * Locks the organisation's row. After the venues, before any staff row (`LOCK_RANKS`). `FOR NO KEY
 * UPDATE`: writers that only name the organisation in a foreign key don't wait for it.
 */
export async function lockOrganizationRow(tx: WriteTx, tenantId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: tenants.id })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .for('no key update')
  return row !== undefined
}

const isLiveOwner = and(
  eq(roles.kind, 'owner'),
  isNull(roles.archivedAt),
  isNull(roleAssignments.endedAt),
  isNull(staffMembers.archivedAt),
)

/** The people who hold the Owner role now, whether or not they can sign in. */
export async function ownersOf(
  tx: ReadOnly,
  tenantId: string,
): Promise<{ readonly staffMemberId: string; readonly userId: string | null }[]> {
  return tx
    .select({ staffMemberId: staffMembers.id, userId: staffMembers.userId })
    .from(roleAssignments)
    .innerJoin(roles, eq(roles.id, roleAssignments.roleId))
    .innerJoin(staffMembers, eq(staffMembers.id, roleAssignments.staffMemberId))
    .where(and(eq(roleAssignments.tenantId, tenantId), isLiveOwner))
}

/**
 * The accounts of the owners who can sign in: a live person with the Owner role, an account with a
 * password, and a membership that has not ended. An account of Restro's team is let in as the team
 * and not as a person of the club, so it doesn't count.
 */
export async function ownersWhoCanSignIn(tx: ReadOnly, tenantId: string): Promise<string[]> {
  const able = await tx
    .select({ userId: authMember.userId })
    .from(roleAssignments)
    .innerJoin(roles, eq(roles.id, roleAssignments.roleId))
    .innerJoin(staffMembers, eq(staffMembers.id, roleAssignments.staffMemberId))
    .innerJoin(
      authMember,
      and(eq(authMember.organizationId, tenantId), eq(authMember.userId, staffMembers.userId)),
    )
    .where(
      and(
        eq(roleAssignments.tenantId, tenantId),
        isLiveOwner,
        exists(
          tx
            .select({ id: authAccount.id })
            .from(authAccount)
            .where(and(eq(authAccount.userId, authMember.userId), isNotNull(authAccount.password))),
        ),
        notExists(
          tx
            .select({ userId: operators.userId })
            .from(operators)
            .where(and(eq(operators.userId, authMember.userId), isNull(operators.revokedAt))),
        ),
      ),
    )
  const ended = await endedAccounts(
    tx,
    tenantId,
    able.map(({ userId }) => userId),
  )
  return able.flatMap(({ userId }) => (ended.has(userId) ? [] : [userId]))
}

/** Whether the organisation has an owner who can sign in. */
export async function hasOwnerWhoCanSignIn(tx: ReadOnly, tenantId: string): Promise<boolean> {
  return (await ownersWhoCanSignIn(tx, tenantId)).length > 0
}

/**
 * For a venue's command that may end an owner on its way (a person removed, a sign-in taken away):
 * locks the organisation's row, and says at the end whether the command took the last owner who
 * can sign in. Call it after the venues are locked and before any staff row; ask `lastOneGone`
 * after the writes. Removing somebody who is no owner is never refused.
 */
export async function holdOwners(
  stx: ServiceTx,
  staffMemberId: string,
): Promise<{ readonly lastOneGone: () => Promise<boolean> }> {
  if (stx.rows.claim('organization', [stx.tenantId]).length > 0) {
    await lockOrganizationRow(stx.tx, stx.tenantId)
  }
  const owners = await ownersOf(stx.tx, stx.tenantId)
  const isOwner = owners.some((owner) => owner.staffMemberId === staffMemberId)
  return {
    lastOneGone: async () => isOwner && !(await hasOwnerWhoCanSignIn(stx.tx, stx.tenantId)),
  }
}
