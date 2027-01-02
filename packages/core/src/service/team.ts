// The commands of the roles page (the permissions plan, §5 and §7 step 8): a role written in single
// permissions, a role copied for the whole organisation, and one more or one less role for a person,
// at chosen venues or for the whole organisation. Who may is `power.ts`, as for every command in
// `staff.ts`.

import { roles } from '@restro/db'
import { eq } from 'drizzle-orm'
import { z } from 'zod'

import {
  isPermissionKey,
  PERMISSION_KEYS,
  PERMISSION_LIST,
  PERMISSION_LIST_VERSION,
  type PermissionKey,
} from '../access'
import { changedKeys, countedKeys } from '../access/closure'
import { idSchema, newId } from '../ids'
import type { ServiceTx } from './definition'
import { accountOfStaff, markedDevicesOf } from './leaving'
import { listDetails } from './log'
import { givenByRole, mayAt, OWNERS_PERMISSION, type Place, powerRefusal, refusedBy } from './power'
import { accepted, type ResultDetails, refused, type ServiceResult } from './results'
import {
  heldBeforeAndAfter,
  logRoleChange,
  roleLogsOf,
  roleWriteRefusal,
  standingOf,
} from './role-use'
import { type HeldAssignment, logRole, rolesHeld } from './roles-held'
import {
  assignAt,
  endAssignments,
  fitsAPerson,
  givenMore,
  isThat,
  leaveAlertLists,
  liveRoleHere,
  lockStaffRows,
  RoleNameSchema,
  RoleRefSchema,
  roleIdOf,
  roleNameTaken,
  stopDevices,
} from './staff'

/** Every permission a role may be given by hand: none of Restro's own, and not the owners' one. */
export const TICKABLE_PERMISSIONS: readonly PermissionKey[] = PERMISSION_KEYS.filter(
  (key) => key !== OWNERS_PERMISSION && PERMISSION_LIST[key].place !== 'restro',
)

const TickSchema = z.array(z.enum(TICKABLE_PERMISSIONS as [PermissionKey, ...PermissionKey[]]))

export const ROLE_SAVE_FIELDS = {
  roleId: RoleRefSchema,
  /** The version the person had on the screen: another one means somebody changed it meanwhile. */
  version: z.int().positive(),
  name: RoleNameSchema.optional(),
  add: TickSchema,
  remove: TickSchema,
  /** For the Undo of an answer: what it says was added and removed goes back, and nothing beside it. */
  exactly: z.literal(true).optional(),
}

/** Where a role is given or ended: the whole organisation, or these venues. */
export const WhereSchema = z.union([
  z.literal('organization'),
  z
    .array(idSchema('vn'))
    .min(1)
    .max(200)
    .refine((ids) => new Set(ids).size === ids.length),
])
type WhereGiven = z.infer<typeof WhereSchema>

/**
 * `role.save`: ticks, unticks and renames in one write. What a tick needs comes with it and what
 * needs an unticked one goes with it, all named in the answer, so one Undo can put everything back.
 * The Owner role is fixed, and the roles Restro ships keep their names.
 */
export async function saveRole(
  stx: ServiceTx,
  command: {
    readonly roleId: string
    readonly version: number
    readonly name?: string | undefined
    readonly add: readonly PermissionKey[]
    readonly remove: readonly PermissionKey[]
    readonly exactly?: true | undefined
  },
): Promise<ServiceResult> {
  const roleId = await roleIdOf(stx, command.roleId)
  const { roles: found } = await lockStaffRows(stx, roleId === null ? [] : [roleId])
  const role = liveRoleHere(stx, roleId === null ? undefined : found.get(roleId))
  if (role === null) return refused(null, 'role_missing')
  if (role.version !== command.version) return refused(null, 'role_changed')
  const name = command.name ?? role.name
  const renamed = name !== role.name
  if (role.kind === 'owner' || (renamed && role.kind !== null)) {
    return refused(null, 'role_read_only')
  }
  const change = changedKeys(countedKeys(role.permissions), command, command.exactly)
  if (change === null) return refused(null, 'invalid_command')
  const { added, removed, alsoAdded, alsoRemoved } = change
  // A permission this release doesn't know stays where it is: it is a later one's.
  const unknown = role.permissions.filter((key) => !isPermissionKey(key))
  const keys = [...change.keys, ...unknown]
  const { at, refusal } = await roleWriteRefusal(stx, role, keys)
  if (refusal !== null) return refusedBy(refusal)
  if (renamed && (await roleNameTaken(stx, name, role))) return refused(null, 'role_name_taken')

  const changed = renamed || added.length > 0 || removed.length > 0
  // Saving is seeing: what was new on the list is new no more. A role as Restro ships it stays so.
  const edited = changed || role.editedAt !== null
  const version = role.version + 1
  const answer = { roleId: role.id, version: changed ? version : role.version } as const
  if (!changed && (!edited || role.catalogueSeen >= PERMISSION_LIST_VERSION)) {
    return accepted(null, { details: answer })
  }
  await stx.tx
    .update(roles)
    .set({
      ...(changed ? { name, permissions: keys, editedAt: stx.now, version } : {}),
      catalogueSeen: PERMISSION_LIST_VERSION,
      updatedAt: stx.now,
      ...stx.provenance,
    })
    .where(eq(roles.id, role.id))
  if (!changed) return accepted(null, { details: answer })
  await logRoleChange(stx, at, {
    kind: 'role.changed',
    toState: 'updated',
    details: {
      roleId: role.id,
      renamed,
      ...(renamed ? { nameBefore: role.name, nameAfter: name } : {}),
      holdsCount: keys.filter(isPermissionKey).length,
      ...listDetails('added', added),
      ...listDetails('removed', removed),
      ...heldBeforeAndAfter(role.permissions, keys),
    },
  })
  const details: ResultDetails = {
    ...answer,
    ...listDetails('added', added),
    ...listDetails('removed', removed),
    ...listDetails('alsoAdded', alsoAdded),
    ...listDetails('alsoRemoved', alsoRemoved),
  }
  return accepted(null, { details })
}

/**
 * `role.duplicate`: a new role that holds exactly what another one does, which whoever copies it has
 * to hold themselves at this venue. It is the organisation's when they may change those, else this
 * venue's own, so that whoever made it can change it. The owners' own permission stays behind, and so
 * does one this version doesn't know.
 */
export async function duplicateRole(
  stx: ServiceTx,
  command: { readonly fromRoleId: string; readonly name: string },
): Promise<ServiceResult> {
  const fromId = await roleIdOf(stx, command.fromRoleId)
  const { roles: found } = await lockStaffRows(stx, fromId === null ? [] : [fromId])
  const source = liveRoleHere(stx, fromId === null ? undefined : found.get(fromId))
  if (source === null) return refused(null, 'role_missing')
  const permissions = countedKeys(source.permissions).filter(
    (key) => key !== OWNERS_PERMISSION && isPermissionKey(key),
  )
  const here = [stx.venueId]
  const standing = await standingOf(stx)
  const venueId = mayAt(standing, 'roles.edit', null) ? null : stx.venueId
  const refusal = powerRefusal(standing, {
    asks: [{ key: 'roles.edit', at: here }],
    gives: givenByRole(permissions, here),
  })
  if (refusal !== null) return refusedBy(refusal)
  const id = newId('rl')
  if (await roleNameTaken(stx, command.name, { id, venueId })) {
    return refused(null, 'role_name_taken')
  }
  await stx.tx.insert(roles).values({
    id,
    tenantId: stx.tenantId,
    venueId,
    name: command.name,
    permissions,
    catalogueSeen: PERMISSION_LIST_VERSION,
    madeFrom: source.kind ?? source.madeFrom,
    ...stx.provenance,
  })
  await logRoleChange(stx, new Set(here), {
    kind: 'role.changed',
    toState: 'created',
    details: { roleId: id, fromRoleId: source.id, ...heldBeforeAndAfter([], permissions) },
  })
  return accepted(null, { details: { roleId: id, version: 1 } })
}

/**
 * The places a command names, or null when one of them is no live venue of the organisation, nor one
 * of the `deleted` ones it may name too.
 */
function placesOf(
  stx: ServiceTx,
  where: WhereGiven,
  deleted: readonly string[] = [],
): Place[] | null {
  if (where === 'organization') return [null]
  const known = new Set([...stx.liveVenues.map(({ id }) => id), ...deleted])
  return where.every((id) => known.has(id)) ? [...where].sort() : null
}

/** What giving or ending a role asks: `org_people.give` for every venue, else at each of them. */
const givingAt = (places: readonly Place[]) =>
  [
    { key: 'org_people.give', at: places.filter((place) => place === null) },
    { key: 'people.give_role', at: places.filter((place) => place !== null) },
  ] as const

/** `staff.give_role`: one more role for a person, beside those they have. */
export async function giveRole(
  stx: ServiceTx,
  command: { readonly staffMemberId: string; readonly roleId: string; readonly where: WhereGiven },
): Promise<ServiceResult> {
  const places = placesOf(stx, command.where)
  if (places === null) return refused(null, 'venue_missing')
  const roleId = await roleIdOf(stx, command.roleId)
  const keys = roleId === null ? [command.staffMemberId] : [roleId, command.staffMemberId]
  const { roles: found, members } = await lockStaffRows(stx, keys)
  const role = roleId === null ? undefined : found.get(roleId)
  if (role === undefined || !places.every((place) => fitsAPerson(role, place))) {
    return refused(null, 'role_missing')
  }
  const member = members.get(command.staffMemberId)
  if (member === undefined || member.archivedAt !== null) return refused(null, 'staff_missing')
  const start = await rolesHeld(stx.tx, member.id)
  let before = start
  const refusal = powerRefusal(await standingOf(stx), {
    asks: givingAt(places),
    gives: places.map((venueId) => ({ venueId, keys: role.permissions })),
    people: [before],
  })
  if (refusal !== null) return refusedBy(refusal)

  for (const venueId of places) {
    const given = { roleId: role.id, venueId }
    if (before.some(isThat(given))) continue
    await assignAt(stx, member.id, role, venueId)
    const after = await rolesHeld(stx.tx, member.id)
    await logRole(roleLogsOf(stx), 'assigned', {
      staffMemberId: member.id,
      role: given,
      before,
      after,
    })
    before = after
  }
  return givenMore(stx, member, start, before)
}

const reaches = (held: readonly HeldAssignment[], venueId: string): boolean =>
  held.some((role) => role.venueId === null || role.venueId === venueId)

/**
 * `staff.end_role`: ends one role of a person and leaves the others. Where it was the last one that
 * reached a venue they no longer work there, so that also asks `people.remove`, and takes them off
 * its alerts and its shared browsers as `staff.unassign` does. One at a deleted venue ends too, by
 * somebody who may for the whole organisation. An owner's role ends with `owner.remove`.
 */
export async function endRole(
  stx: ServiceTx,
  command: { readonly staffMemberId: string; readonly roleId: string; readonly where: WhereGiven },
): Promise<ServiceResult> {
  const held = await rolesHeld(stx.tx, command.staffMemberId)
  const deleted = held.flatMap(({ venueId, deleted }) => (deleted && venueId) || [])
  const places = placesOf(stx, command.where, deleted)
  if (places === null) return refused(null, 'venue_missing')
  const account = await accountOfStaff(stx, command.staffMemberId)
  const ending = held.filter((role) =>
    places.some((venueId) => isThat({ roleId: command.roleId, venueId })(role)),
  )
  const rest = held.filter((role) => !ending.includes(role))
  const left = stx.liveVenues.flatMap(({ id }) =>
    reaches(held, id) && !reaches(rest, id) ? [id] : [],
  )
  const devices = account === null ? [] : await markedDevicesOf(stx, account.userId, left)
  const { members } = await lockStaffRows(stx, [...devices, command.staffMemberId])
  const member = members.get(command.staffMemberId)
  if (member === undefined || member.archivedAt !== null) return refused(null, 'staff_missing')
  if (ending.some(({ kind }) => kind === 'owner')) return refused(null, 'role_missing')
  const refusal = powerRefusal(await standingOf(stx), {
    asks: [
      ...givingAt(places),
      // Here too: the proof the alert lists ask for is this venue's.
      { key: 'people.remove', at: left.length === 0 ? [] : [stx.venueId, ...left] },
    ],
    people: [held],
  })
  if (refusal !== null) return refusedBy(refusal)
  // Ended before, by this person or another: nothing is left to do.
  if (ending.length === 0) return accepted(null, { details: { staffMemberId: member.id } })

  for (const { roleId, venueId } of ending)
    await endAssignments(stx, member.id, { roleId, venueId })
  const alertListsLeft =
    account === null || left.length === 0 ? 0 : await leaveAlertLists(stx, left, account.userId)
  const devicesStopped = await stopDevices(stx, devices)
  let before = held
  for (const role of ending) {
    const after = before.filter((one) => one !== role)
    await logRole(roleLogsOf(stx), 'ended', {
      staffMemberId: member.id,
      role,
      before,
      after,
      details: { alertListsLeft, devicesStopped },
    })
    before = after
  }
  return accepted(null, { details: { staffMemberId: member.id } })
}
