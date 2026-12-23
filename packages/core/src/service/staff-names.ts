// What a staff member is called: the one place that turns an actor of the Log into a person's name.
import { type ReadTx, staffMembers } from '@restro/db'
import { asc, desc, inArray, or } from 'drizzle-orm'

/**
 * The names of these staff members (`staff:<id>`) and of whoever these accounts belong to
 * (`user:<id>`), in one read. An account can be on several staff rows, because unlinking it leaves
 * an archived one behind (#1252): it is called what the live person is called, or, with nobody live
 * on it, the last one who left or lost it. An account on no staff row has no entry.
 */
export async function staffNames(
  tx: Pick<ReadTx, 'select'>,
  input: { readonly staffMemberIds: readonly string[]; readonly userIds: readonly string[] },
): Promise<Map<string, string>> {
  const named = new Map<string, string>()
  const { staffMemberIds, userIds } = input
  if (staffMemberIds.length === 0 && userIds.length === 0) return named
  const rows = await tx
    .select({ id: staffMembers.id, userId: staffMembers.userId, name: staffMembers.displayName })
    .from(staffMembers)
    .where(
      or(
        staffMemberIds.length > 0 ? inArray(staffMembers.id, [...staffMemberIds]) : undefined,
        userIds.length > 0 ? inArray(staffMembers.userId, [...userIds]) : undefined,
      ),
    )
    // Descending puts null first: the live row, then the newest archived one.
    .orderBy(desc(staffMembers.archivedAt), asc(staffMembers.id))
  for (const row of rows) {
    named.set(`staff:${row.id}`, row.name)
    const account = `user:${row.userId}`
    if (row.userId !== null && !named.has(account)) named.set(account, row.name)
  }
  return named
}
