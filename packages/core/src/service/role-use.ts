// Where a role is used now, and whether somebody may write it (the permissions plan, §5). A role
// belongs to the organisation, so a change to it reaches every venue where a person has it or a
// tablet runs on it, and everybody who has it. Ask once the role's row is locked.

import { roleAssignments, type roles, sharedDevices, venues } from '@restro/db'
import { and, eq, isNull } from 'drizzle-orm'
import { serviceDate } from '../service-day'
import { standingIn } from './access'
import type { LiveVenue, ServiceTx } from './definition'
import type { ReadOnly } from './grants'
import { appendLogEntry, appendOrganizationLogEntry, type LogEntryInput, listDetails } from './log'
import { givenByRole, type Place, type PowerRefusal, powerRefusal } from './power'
import { type HeldAssignment, type RoleLogs, rolesHeldBy } from './roles-held'

/** Where a role counts now, and who has it. At a deleted venue it gives nobody anything. */
export interface RoleUse {
  /** Every live venue somebody has it at or a tablet runs on it, and null where it is held for all. */
  readonly at: ReadonlySet<Place>
  readonly holders: readonly string[]
  /** Somebody has it, or a tablet runs on it, at a deleted venue, which may be brought back. */
  readonly atDeleted: boolean
}

export async function roleUseOf(
  tx: ReadOnly,
  role: Pick<typeof roles.$inferSelect, 'id' | 'venueId'>,
): Promise<RoleUse> {
  const held = await tx
    .select({
      staffMemberId: roleAssignments.staffMemberId,
      venueId: roleAssignments.venueId,
      deletedAt: venues.archivedAt,
    })
    .from(roleAssignments)
    .leftJoin(venues, eq(venues.id, roleAssignments.venueId))
    .where(and(eq(roleAssignments.roleId, role.id), isNull(roleAssignments.endedAt)))
  const tablets = await tx
    .select({ venueId: sharedDevices.venueId, deletedAt: venues.archivedAt })
    .from(sharedDevices)
    .innerJoin(venues, eq(venues.id, sharedDevices.venueId))
    .where(and(eq(sharedDevices.roleId, role.id), isNull(sharedDevices.revokedAt)))
  const uses = [...held, ...tablets]
  const counts = ({ deletedAt }: { readonly deletedAt: Date | null }) => deletedAt === null
  const at = new Set<Place>(uses.filter(counts).map(({ venueId }) => venueId))
  // A venue's own role is that venue's, used or not.
  if (role.venueId !== null) at.add(role.venueId)
  return {
    at,
    holders: [...new Set(held.filter(counts).map(({ staffMemberId }) => staffMemberId))],
    atDeleted: !uses.every(counts),
  }
}

/** The actor as they stand now, inside this transaction. */
export function standingOf(stx: ServiceTx) {
  const { tenantId, actor, signedInAt, now } = stx
  return standingIn(stx.tx, { tenantId, actor, signedInAt, now })
}

/**
 * Whether the actor may write this role so that it holds `keys` (`roles.edit` wherever it is used,
 * what is added held there, and nobody who has it holding more when something is taken out), and
 * where the change reaches.
 */
export async function roleWriteRefusal(
  stx: ServiceTx,
  role: typeof roles.$inferSelect,
  keys: readonly string[],
): Promise<{ readonly at: ReadonlySet<Place>; readonly refusal: PowerRefusal | null }> {
  const use = await roleUseOf(stx.tx, role)
  // Used nowhere yet, it counts where whoever edits it stands.
  const at = use.at.size === 0 ? new Set<Place>([stx.venueId]) : use.at
  const added = keys.filter((key) => !role.permissions.includes(key))
  const takesOut = role.permissions.some((key) => !keys.includes(key))
  const people: readonly HeldAssignment[][] = takesOut
    ? [...(await rolesHeldBy(stx.tx, use.holders)).values()]
    : []
  const refusal = powerRefusal(await standingOf(stx), {
    asks: [{ key: 'roles.edit', at }],
    gives: givenByRole(added, at),
    people,
  })
  return { at, refusal }
}

/** The organisation's Log, and the Log of each live venue on that venue's own service day. */
export function roleLogsOf(stx: ServiceTx): RoleLogs<LiveVenue> {
  const { tx, tenantId, provenance, via } = stx
  return {
    venues: stx.liveVenues,
    log: async (entry) => {
      await appendOrganizationLogEntry(tx, { tenantId, provenance, via }, entry)
    },
    logAt: async (venue, entry) => {
      if (venue.id === stx.venueId) {
        await stx.log(entry)
        return
      }
      const day = serviceDate(stx.now, venue.timezone, venue.serviceDayEndsAt)
      await appendLogEntry(
        tx,
        { tenantId, venueId: venue.id, serviceDate: day, provenance, via },
        entry,
      )
    },
  }
}

/** A change to a role: in the organisation's Log and in that of every venue it touches. */
export async function logRoleChange(
  stx: ServiceTx,
  at: ReadonlySet<Place>,
  entry: LogEntryInput,
): Promise<void> {
  const logs = roleLogsOf(stx)
  await logs.log(entry)
  for (const venue of logs.venues) {
    if (at.has(null) || at.has(venue.id)) await logs.logAt(venue, entry)
  }
}

/** What a role held before and after, for its Log entry. */
export const heldBeforeAndAfter = (before: readonly string[], after: readonly string[]) => ({
  ...listDetails('heldBefore', before),
  ...listDetails('heldAfter', after),
})
