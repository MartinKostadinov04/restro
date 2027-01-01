// The roles Restro ships, made when something first needs them (D212): one Owner, Admin, Manager,
// Staff and Shared tablet role for each organisation, and one Owner role for each venue. A venue that
// had changed its Staff or Manager role before they were joined keeps its own (#1278).

import { roles } from '@restro/db'
import type { WriteTx } from '@restro/db/write'
import { and, eq, isNull } from 'drizzle-orm'

import { PERMISSION_LIST_VERSION, type ShippedRole, shippedRole } from '../access'
import { newId } from '../ids'
import type { Provenance } from './context'
import type { LogEntryInput } from './log'
import type { DefaultRoleKind } from './permissions'

interface Writer {
  readonly tx: WriteTx
  readonly tenantId: string
  readonly provenance: Provenance
}

/** The kind a venue's default role has among the shipped ones. */
export const SHIPPED_KIND: Readonly<Record<DefaultRoleKind, ShippedRole>> = {
  staff: 'staff',
  manager: 'manager',
  owner: 'venue_owner',
}

/** The default role of a venue this kind is, or null for a role the club made. */
export function defaultKindOf(kind: string | null): DefaultRoleKind | null {
  if (kind === 'staff' || kind === 'manager') return kind
  return kind === 'venue_owner' ? 'owner' : null
}

function valuesOf(writer: Writer, kind: ShippedRole) {
  const { name, permissions } = shippedRole(kind)
  return {
    id: newId('rl'),
    tenantId: writer.tenantId,
    kind,
    name,
    permissions: [...permissions],
    catalogueSeen: PERMISSION_LIST_VERSION,
    ...writer.provenance,
  }
}

/**
 * The id of the organisation's own role of this kind, made if it has none yet. Two writers making
 * it at once meet on the unique index: the second waits for the first and reads what it made.
 * `logToOrganization` appends to the organisation's own Log, never to one venue's.
 */
export async function organizationRoleOf(
  writer: Writer,
  kind: Exclude<ShippedRole, 'venue_owner'>,
  logToOrganization: (entry: LogEntryInput) => Promise<unknown>,
): Promise<string> {
  const find = async () => {
    const [role] = await writer.tx
      .select({ id: roles.id })
      .from(roles)
      .where(
        and(
          eq(roles.tenantId, writer.tenantId),
          eq(roles.kind, kind),
          isNull(roles.venueId),
          isNull(roles.archivedAt),
        ),
      )
    return role?.id
  }
  const there = await find()
  if (there !== undefined) return there
  const [made] = await writer.tx
    .insert(roles)
    .values(valuesOf(writer, kind))
    .onConflictDoNothing()
    .returning({ id: roles.id })
  if (made === undefined) {
    const theirs = await find()
    if (theirs === undefined) throw new Error(`the ${kind} role was neither made nor found`)
    return theirs
  }
  await logToOrganization({
    kind: 'role.changed',
    toState: 'created',
    details: { roleId: made.id },
  })
  return made.id
}

/** The longest part of a venue's name the Owner role of one venue carries. */
const VENUE_NAME_IN_ROLE = 100

/** The id of the role "Owner" of one venue, made if it has none; two writers meet on the index. */
async function venueOwnerRoleOf(
  writer: Writer,
  venue: { readonly id: string; readonly name: string },
): Promise<string> {
  const find = async () => (await ownRoleOf(writer, 'venue_owner', venue.id)) ?? null
  const there = await find()
  if (there !== null) return there
  const values = valuesOf(writer, 'venue_owner')
  const name = `${values.name} (${venue.name.trim().slice(0, VENUE_NAME_IN_ROLE).trim()})`
  await writer.tx
    .insert(roles)
    .values({ ...values, venueId: venue.id, name })
    .onConflictDoNothing()
  const made = await find()
  if (made === null) throw new Error('the venue’s Owner role was neither made nor found')
  return made
}

/** A venue's own role of this kind, if it has one. */
async function ownRoleOf(
  writer: Writer,
  kind: ShippedRole,
  venueId: string,
): Promise<string | undefined> {
  const [role] = await writer.tx
    .select({ id: roles.id })
    .from(roles)
    .where(and(eq(roles.venueId, venueId), eq(roles.kind, kind), isNull(roles.archivedAt)))
  return role?.id
}

/**
 * The role a default name means at this venue, made if nothing has needed it yet: the venue's own,
 * which for Staff and Manager is one it had changed before they were joined, or the organisation's.
 */
export async function defaultRoleOf(
  writer: Writer,
  name: DefaultRoleKind,
  venue: { readonly id: string; readonly name: string },
  logToOrganization: (entry: LogEntryInput) => Promise<unknown>,
): Promise<string> {
  if (name === 'owner') return venueOwnerRoleOf(writer, venue)
  return (
    (await ownRoleOf(writer, name, venue.id)) ??
    (await organizationRoleOf(writer, name, logToOrganization))
  )
}
