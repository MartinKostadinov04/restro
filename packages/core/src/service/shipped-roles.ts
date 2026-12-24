// The roles Restro ships, made when something first needs them (D212): one Owner, Admin and Shared
// tablet role for each organisation, and one Owner, Manager and Staff role for each venue while
// their settings page still edits one venue at a time (the permissions plan, step 8).

import { roles } from '@restro/db'
import type { WriteTx } from '@restro/db/write'
import { and, eq, inArray, isNull } from 'drizzle-orm'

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
  kind: 'owner' | 'admin' | 'shared_tablet',
  logToOrganization: (entry: LogEntryInput) => Promise<unknown>,
): Promise<string> {
  const find = async () => {
    const [role] = await writer.tx
      .select({ id: roles.id })
      .from(roles)
      .where(
        and(eq(roles.tenantId, writer.tenantId), eq(roles.kind, kind), isNull(roles.archivedAt)),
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

/** Makes the venue's missing default roles; two writers at once meet on the unique index. */
export async function makeVenueRoles(
  writer: Writer,
  venue: { readonly id: string; readonly name: string },
): Promise<void> {
  const kinds = Object.values(SHIPPED_KIND)
  const there = await writer.tx
    .select({ kind: roles.kind })
    .from(roles)
    .where(and(eq(roles.venueId, venue.id), inArray(roles.kind, kinds), isNull(roles.archivedAt)))
  const missing = kinds.filter((kind) => !there.some((role) => role.kind === kind))
  if (missing.length === 0) return
  const nameOf = (kind: ShippedRole, name: string) =>
    kind === 'venue_owner'
      ? `${name} (${venue.name.trim().slice(0, VENUE_NAME_IN_ROLE).trim()})`
      : name
  await writer.tx
    .insert(roles)
    .values(
      missing.map((kind) => {
        const values = valuesOf(writer, kind)
        return { ...values, venueId: venue.id, name: nameOf(kind, values.name) }
      }),
    )
    .onConflictDoNothing()
}
