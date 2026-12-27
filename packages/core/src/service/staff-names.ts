// What a staff member is called: the one place that turns an actor of the Log into a person's name.
import { authUser, type ReadTx, staffMembers } from '@restro/db'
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

/** Who did a step, worded by the screen. */
export type Who =
  | { readonly kind: 'person'; readonly name: string }
  /** Restro itself: the worker, a guard, a connector. */
  | { readonly kind: 'restro' }
  /** A person of Restro's team, never named (D211): the account stays in the record. */
  | { readonly kind: 'restro_team' }
  | { readonly kind: 'guest' }

/** Who the actors are: a person's name, Restro's team, Restro itself, or a guest's phone. */
export async function whoOf(tx: ReadTx, actors: readonly string[]): Promise<Map<string, Who>> {
  const named = new Map<string, Who>()
  const memberIds: string[] = []
  const accountIds: string[] = []
  for (const actor of new Set(actors)) {
    if (actor === 'guest') named.set(actor, { kind: 'guest' })
    else if (actor.startsWith('staff:')) memberIds.push(actor.slice(6))
    else if (actor.startsWith('user:')) accountIds.push(actor.slice(5))
    else if (actor.startsWith('operator:')) named.set(actor, { kind: 'restro_team' })
    else named.set(actor, { kind: 'restro' })
  }
  if (memberIds.length > 0 || accountIds.length > 0) {
    const people = await staffNames(tx, { staffMemberIds: memberIds, userIds: accountIds })
    for (const [actor, name] of people) named.set(actor, { kind: 'person', name })
    // A signed-in account that is no staff member (a shared device's account): its own name.
    const bare = accountIds.filter((id) => !named.has(`user:${id}`))
    if (bare.length > 0) {
      const users = await tx
        .select({ id: authUser.id, name: authUser.name })
        .from(authUser)
        .where(inArray(authUser.id, bare))
      for (const user of users) named.set(`user:${user.id}`, { kind: 'person', name: user.name })
    }
  }
  return named
}

export const RESTRO: Who = { kind: 'restro' }
