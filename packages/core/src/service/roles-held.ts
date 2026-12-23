// The organisation's roles a person holds now (`role_assignments`, D212), and the Log entries that
// say one began or ended. Shared by the organisation form, which makes and ends owners, and by
// removing a person, which ends every role they have.

import { roleAssignments, roles } from '@restro/db'
import { and, asc, eq, isNull } from 'drizzle-orm'

import type { ReadOnly } from './grants'
import { type LogEntryInput, listDetails } from './log'

export interface HeldAssignment {
  readonly id: string
  readonly roleId: string
  readonly kind: string | null
  /** Null: for the whole organisation. */
  readonly venueId: string | null
  /** What the role contains. */
  readonly permissions: readonly string[]
}

export async function rolesHeld(tx: ReadOnly, staffMemberId: string): Promise<HeldAssignment[]> {
  return tx
    .select({
      id: roleAssignments.id,
      roleId: roleAssignments.roleId,
      kind: roles.kind,
      venueId: roleAssignments.venueId,
      permissions: roles.permissions,
    })
    .from(roleAssignments)
    .innerJoin(roles, eq(roles.id, roleAssignments.roleId))
    .where(and(eq(roleAssignments.staffMemberId, staffMemberId), isNull(roleAssignments.endedAt)))
    .orderBy(asc(roleAssignments.id))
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
  },
): Promise<void> {
  const { staffMemberId, role, before, after } = change
  const named = (held: readonly HeldAssignment[]) =>
    held.map((one) => (one.venueId === null ? one.roleId : `${one.roleId}:${one.venueId}`))
  const entry = (rolesBefore: readonly HeldAssignment[], rolesAfter: readonly HeldAssignment[]) =>
    ({
      kind: 'assignment.changed',
      toState,
      details: {
        staffMemberId,
        roleId: role.roleId,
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
