// Where a role is used now, and whether somebody may write it (the permissions plan, §5). A role
// belongs to the organisation, so a change to it reaches every venue where a person has it or a
// tablet runs on it, and everybody who has it. Ask once the role's row is locked.

import { roleAssignments, type roles, sharedDevices } from '@restro/db'
import { and, eq, isNull } from 'drizzle-orm'
import { countedKeys } from '../access/closure'
import { serviceDate } from '../service-day'
import { standingIn } from './access'
import type { LiveVenue, ServiceTx } from './definition'
import type { ReadOnly } from './grants'
import { appendLogEntry, appendOrganizationLogEntry, type LogEntryInput, listDetails } from './log'
import { givenByRole, type Place, type PowerRefusal, powerRefusal } from './power'
import { type HeldAssignment, type RoleLogs, rolesHeldBy } from './roles-held'

/** Where a role is used, and who has it. */
export interface RoleUse {
  /**
   * Every venue somebody has it at or a tablet runs on it, a deleted one too, which may be brought
   * back; and null where it is held for all.
   */
  readonly at: ReadonlySet<Place>
  readonly holders: readonly string[]
}

export async function roleUseOf(
  tx: ReadOnly,
  role: Pick<typeof roles.$inferSelect, 'id' | 'venueId'>,
): Promise<RoleUse> {
  const held = await tx
    .select({ staffMemberId: roleAssignments.staffMemberId, venueId: roleAssignments.venueId })
    .from(roleAssignments)
    .where(and(eq(roleAssignments.roleId, role.id), isNull(roleAssignments.endedAt)))
  const tablets = await tx
    .select({ venueId: sharedDevices.venueId })
    .from(sharedDevices)
    .where(and(eq(sharedDevices.roleId, role.id), isNull(sharedDevices.revokedAt)))
  const at = new Set<Place>([...held, ...tablets].map(({ venueId }) => venueId))
  // A venue's own role is that venue's, used or not.
  if (role.venueId !== null) at.add(role.venueId)
  return { at, holders: [...new Set(held.map(({ staffMemberId }) => staffMemberId))] }
}

/** The actor as they stand now, inside this transaction. */
export function standingOf(stx: ServiceTx) {
  const { tenantId, actor, signedInAt, now } = stx
  return standingIn(stx.tx, { tenantId, actor, signedInAt, now })
}

/**
 * Where somebody has to hold `roles.edit` to change a role: at its venue, or for the whole
 * organisation when it is the organisation's, also while only one venue uses it. Any other venue may
 * give it later, and would give what somebody of this one made of it.
 */
export const editedAt = ({ venueId }: Pick<typeof roles.$inferSelect, 'venueId'>): Place => venueId

/**
 * Whether the actor may write this role so that it holds `keys` (`editedAt`; what is added held
 * wherever the role is used, and nobody who has it holding more when something is taken out), and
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
  const before = countedKeys(role.permissions)
  const added = keys.filter((key) => !before.includes(key))
  const takesOut = before.some((key) => !keys.includes(key))
  const people: readonly HeldAssignment[][] = takesOut
    ? [...(await rolesHeldBy(stx.tx, use.holders)).values()]
    : []
  const refusal = powerRefusal(await standingOf(stx), {
    asks: [{ key: 'roles.edit', at: [editedAt(role)] }],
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
