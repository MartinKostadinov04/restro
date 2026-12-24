// An account's place in an organisation, for the seeds (D212): the membership, and for an owner or
// an admin the person who holds that role for the whole organisation. A plain member holds nothing
// until `seed-venue-role.ts` gives them a role at a venue. Safe to repeat.
import { roleRows } from '@restro/core/service/role-rows-testing'
import { authMember, authUser } from '@restro/db'
import { and, eq } from 'drizzle-orm'

import { getAuthDb, getPool } from '../../src/server/db'
import { authModelId } from '../../src/server/ids'
import { makeSeededOwner } from '../../src/server/seed/service'
import { seedOwnerPool } from './seed-venue-role'

export type MemberRole = 'owner' | 'admin' | 'member'

export async function memberAs(tenantId: string, userId: string, role: MemberRole): Promise<void> {
  const db = getAuthDb()
  const [membership] = await db
    .select({ id: authMember.id })
    .from(authMember)
    .where(and(eq(authMember.organizationId, tenantId), eq(authMember.userId, userId)))
    .limit(1)
  if (membership === undefined) {
    await db
      .insert(authMember)
      .values({ id: authModelId('member'), organizationId: tenantId, userId, role: 'member' })
  }
  if (role === 'member') return

  const [account] = await db
    .select({ name: authUser.name })
    .from(authUser)
    .where(eq(authUser.id, userId))
  const displayName = account?.name ?? 'Owner'
  if (role === 'owner') {
    // Through the app's own path, which needs no database owner: the demo club is seeded without.
    await makeSeededOwner(getPool(), tenantId, { userId, displayName })
    return
  }
  const owner = seedOwnerPool('seed-member')
  try {
    await roleRows(owner, tenantId, 'e2e-seed').holdEverywhere(userId, role, displayName)
  } finally {
    await owner.end()
  }
}
