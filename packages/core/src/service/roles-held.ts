// The organisation's roles a person holds now (`role_assignments`, D212), and the Log entries that
// say one began or ended. Shared by the organisation form, which makes and ends owners, and by the
// venue's commands that give and end every other role. What a stored role counts for is settled here
// too, for everybody who reads one (`ROLE_COLUMNS`).

import { roleAssignments, roles, venues } from '@restro/db'
import { and, asc, eq, getTableColumns, inArray, isNull, sql } from 'drizzle-orm'

import { countedKeys } from '../access/closure'
import type { ReadOnly } from './grants'
import { type LogEntryInput, listDetails } from './log'

/**
 * The columns of a role, its permissions as they count (`countedKeys`): every read of a role's
 * permissions takes them from here, so that two people with one role always hold the same, whoever
 * is asked about. Only the facts of a sign-in (`access/facts.ts`) are read in SQL of their own, and
 * counted there. `roles-held.test.ts` looks for any other.
 */
export const ROLE_COLUMNS = {
  ...getTableColumns(roles),
  permissions: sql`${roles.permissions}`.mapWith((stored: string[]) => [...countedKeys(stored)]),
}

export interface HeldAssignment {
  readonly id: string
  readonly roleId: string
  readonly kind: string | null
  /** Null: for the whole organisation. */
  readonly venueId: string | null
  /** At a venue that was deleted: it gives its person nothing until the venue is brought back. */
  readonly deleted: boolean
  /** What the role contains. */
  readonly permissions: readonly string[]
}

export async function rolesHeld(tx: ReadOnly, staffMemberId: string): Promise<HeldAssignment[]> {
  return (await rolesHeldBy(tx, [staffMemberId])).get(staffMemberId) ?? []
}

/** The same of several people at once; everybody asked about is in the answer. */
export async function rolesHeldBy(
  tx: ReadOnly,
  staffMemberIds: readonly string[],
): Promise<Map<string, HeldAssignment[]>> {
  const people = new Map<string, HeldAssignment[]>(staffMemberIds.map((id) => [id, []]))
  if (people.size === 0) return people
  const rows = await tx
    .select({
      staffMemberId: roleAssignments.staffMemberId,
      id: roleAssignments.id,
      roleId: roleAssignments.roleId,
      kind: roles.kind,
      venueId: roleAssignments.venueId,
      deleted: sql<boolean>`${venues.archivedAt} is not null`,
      permissions: ROLE_COLUMNS.permissions,
    })
    .from(roleAssignments)
    .innerJoin(roles, eq(roles.id, roleAssignments.roleId))
    .leftJoin(venues, eq(venues.id, roleAssignments.venueId))
    .where(
      and(
        inArray(roleAssignments.staffMemberId, [...people.keys()]),
        isNull(roleAssignments.endedAt),
      ),
    )
    .orderBy(asc(roleAssignments.id))
  for (const { staffMemberId, ...held } of rows) people.get(staffMemberId)?.push(held)
  return people
}

/** Where the entries go: the organisation's own Log, and the Log of each live venue. */
export interface RoleLogs<V extends { readonly id: string }> {
  readonly venues: readonly V[]
  readonly log: (entry: LogEntryInput) => Promise<void>
  readonly logAt: (venue: V, entry: LogEntryInput) => Promise<void>
}

const reaches = (venueId: string) => (role: { readonly venueId: string | null }) =>
  role.venueId === null || role.venueId === venueId

/**
 * A role began or ended: once in the organisation's Log with every role the person holds, and once
 * in the Log of each venue it reaches with those that reach it.
 */
export async function logRole<V extends { readonly id: string }>(
  logs: RoleLogs<V>,
  toState: 'assigned' | 'ended',
  change: {
    readonly staffMemberId: string
    readonly role: Pick<HeldAssignment, 'roleId' | 'venueId'>
    readonly before: readonly HeldAssignment[]
    readonly after: readonly HeldAssignment[]
    /** What else the entry says. */
    readonly details?: NonNullable<LogEntryInput['details']>
  },
): Promise<void> {
  const { staffMemberId, role, before, after, details } = change
  const named = (held: readonly HeldAssignment[]) =>
    held.map((one) => (one.venueId === null ? one.roleId : `${one.roleId}:${one.venueId}`))
  const entry = (rolesBefore: readonly HeldAssignment[], rolesAfter: readonly HeldAssignment[]) =>
    ({
      kind: 'assignment.changed',
      toState,
      details: {
        staffMemberId,
        roleId: role.roleId,
        ...details,
        ...listDetails('rolesBefore', named(rolesBefore)),
        ...listDetails('rolesAfter', named(rolesAfter)),
      },
    }) as const
  await logs.log(entry(before, after))
  for (const venue of logs.venues) {
    if (!reaches(venue.id)(role)) continue
    await logs.logAt(
      venue,
      entry(before.filter(reaches(venue.id)), after.filter(reaches(venue.id))),
    )
  }
}
