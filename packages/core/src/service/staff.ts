// The people side of Tonight (D122 §7; design §5; spec #64, 12; ticket #72): venue roles, staff
// members, their PINs and shared devices. Every command here needs `settings.roles`, which a PIN
// never unlocks; each change is a `record` Log entry, kept 18 months.
//
// - **Roles** belong to the organisation (D212), and each still has the one venue whose settings
//   page edits it (the permissions plan, step 8, ends that). Every venue has the default roles
//   Staff, Manager and Owner, created the first time a command needs them. Staff and Manager are a
//   preselection: the venue ticks and unticks them in place (`role.update`), and `role.reset` puts
//   back what Restro ships (Martin 11-09, #366). A role's row says what it holds. These commands
//   still speak of the old permissions: a tick is written as the new ones it stands for
//   (`newPermissionsOfRole`) and read back the same way. The Owner role is fixed, so nobody takes `settings.roles` off their own role and
//   locks the venue out. The three names stay as Restro ships them, and no default role is
//   archived: a venue that wants its own name or its own set copies one.
// - **Staff members** belong to the organisation and need no account; one role per venue
//   (an assignment; an ended one stays as history). Restro generates each PIN (`pins.ts`): four digits, unique in the
//   organisation, stored as its HMAC and a copy sealed for the worker. Seeing it again goes through
//   the worker's reveal endpoint, after `pin.reveal` is accepted here.
// - **Who may change whom** is one question, asked of one place (`power.ts`, D212): nobody gives
//   more than they hold, and nobody changes, or sees the PIN of, a person who holds something they
//   don't, whatever role it comes from and wherever it counts. Every command here locks the
//   organisation first (`organizationLock`), so two of them never judge by the same old state.
//   Restro's team holds every permission everywhere (D211), so none of this stops it.
// - **Leaving (#1252).** Ending somebody's work ends what their own account has with it, in the same
//   transaction (`leaving.ts`); the web app then signs them out.
// - **Shared devices.** A signed-in person marks their own browser session as a shared device of
//   the venue; from then on every staff write there asks a PIN (`grants.ts`). Revoking one is done
//   from another session, since a shared device itself never reaches settings, and ends its sign-in.
//
// Nothing here logs or returns a PIN, its HMAC or the pepper.

import {
  authMember,
  authUser,
  logEntries,
  roleAssignments,
  roles,
  sharedDevices,
  staffMembers,
} from '@restro/db'
import { and, eq, gte, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import {
  isPermissionKey,
  PERMISSION_LIST_VERSION,
  type PermissionKey,
  type ShippedRole,
  shippedRole,
  type VenueKey,
} from '../access'
import { dropAlertRecipientIn } from '../apply/ordering-settings'
import { idSchema, newId } from '../ids'
import { sealStaffPin } from '../seal/staff-pin'
import { newPermissionsOfRole } from './access'
import { oldPermissionsOfRoles } from './access/convert'
import type { ServiceTx } from './definition'
import { isDeviceAccountEmail } from './device-account'
import { postgresCode } from './engine'
import {
  accountOfStaff,
  endPhonesOf,
  holdsEverywhere,
  keepAccountEnded,
  markedDevicesOf,
  mayRemoveWithoutRole,
  membershipIsEnded,
  peopleWithoutRole,
  removesEverywhere,
  type StaffAccount,
} from './leaving'
import {
  appendOrganizationLogEntry,
  type LogEntryInput,
  listDetails,
  recordRetainUntil,
} from './log'
import { endOwnPhonesAndCodes, renamePhoneAccount } from './own-phones'
import { watchOwners } from './owners'
import {
  DEFAULT_ROLE_KINDS,
  holdsStaffRightsOnly,
  isDefaultRoleKind,
  PERMISSIONS,
  type Permission,
  PermissionSchema,
} from './permissions'
import { isPhoneAccountEmail } from './phone-account'
import { holdsMore, markShown, shownToLess } from './pin-marks'
import { generatePin, pinHmac } from './pins'
import { mayGive, type Place, powerRefusal, refusedBy } from './power'
import { accepted, type ResultDetails, refused, type ServiceResult } from './results'
import {
  editedAt,
  heldBeforeAndAfter,
  logRoleChange,
  roleLogsOf,
  roleUseOf,
  roleWriteRefusal,
  standingOf,
} from './role-use'
import { type HeldAssignment, logRole, rolesHeld, rolesHeldBy } from './roles-held'
import { defaultRoleOf, organizationRoleOf } from './shipped-roles'

/** The most people one `pin.reveal` shows: a venue's whole team. */
export const MAX_REVEALED_PINS = 200

/** A role as a command names it: its id, or a default role by its kind. */
export const RoleRefSchema = z.union([idSchema('rl'), z.enum(DEFAULT_ROLE_KINDS)])

/** A role's name: trimmed, 1–40 characters (the table's check). */
export const RoleNameSchema = z.string().trim().min(1).max(40)

/** A staff member's name: trimmed, 1–60 characters (the table's check). */
export const DisplayNameSchema = z.string().trim().min(1).max(60)

/** A shared device's name: trimmed, 1–40 characters (the table's check). */
export const DeviceNameSchema = z.string().trim().min(1).max(40)

/** A permission list as a command carries it. */
export const PermissionListSchema = z.array(PermissionSchema).max(PERMISSIONS.length)

/** How many times a new PIN is drawn before giving up (the organisation's PINs are nearly all used). */
const PIN_ATTEMPTS = 20

/** Postgres's `unique_violation`. */
const UNIQUE_VIOLATION = '23505'

type Role = typeof roles.$inferSelect
type Member = typeof staffMembers.$inferSelect

// --- helpers ----------------------------------------------------------------------------------

/** What a role holds, as the permissions these commands still speak of. */
export function roleHolds(role: Pick<Role, 'kind' | 'permissions'>): Permission[] {
  return oldPermissionsOfRoles([{ kind: role.kind, keys: role.permissions }])
}

/** A role the club may tick and untick in place: one it made, or a Staff or Manager role. */
const isEditable = ({ kind }: Pick<Role, 'kind'>) =>
  kind === null || kind === 'staff' || kind === 'manager'

/** Nobody gives a role, a tick or a tablet what they don't hold at this venue themselves (D212). */
async function holdsHere(stx: ServiceTx, keys: readonly string[]): Promise<boolean> {
  return mayGive(await standingOf(stx), [{ venueId: stx.venueId, keys }])
}

/**
 * The id of the role a command names; a default role is created first if there is none yet. Called
 * before any row lock: two commands creating it at once meet on the unique index, and the second
 * waits for the first.
 */
export async function roleIdOf(stx: ServiceTx, ref: string): Promise<string | null> {
  if (!isDefaultRoleKind(ref)) return ref
  return defaultRoleOf(stx, ref, stx.venue, roleLogsOf(stx).log)
}

/**
 * Locks roles, staff members and shared devices of this command, in the fixed order (rank
 * `staff`, then by key: `dv_` before `rl_` before `sm_`), and returns the rows found.
 */
export async function lockStaffRows(
  stx: ServiceTx,
  keys: readonly string[],
): Promise<{
  roles: Map<string, Role>
  members: Map<string, Member>
  devices: Map<string, typeof sharedDevices.$inferSelect>
}> {
  const found = { roles: new Map(), members: new Map(), devices: new Map() }
  for (const key of stx.rows.claim('staff', keys)) {
    if (key.startsWith('rl_')) {
      const [row] = await stx.tx.select().from(roles).where(eq(roles.id, key)).for('update')
      if (row !== undefined) found.roles.set(key, row)
    } else if (key.startsWith('sm_')) {
      const [row] = await stx.tx
        .select()
        .from(staffMembers)
        .where(eq(staffMembers.id, key))
        .for('update')
      if (row !== undefined) found.members.set(key, row)
    } else if (key.startsWith('dv_')) {
      const [row] = await stx.tx
        .select()
        .from(sharedDevices)
        .where(eq(sharedDevices.id, key))
        .for('update')
      if (row !== undefined) found.devices.set(key, row)
    } else {
      throw new Error(`no staff row has a key like ${key}`)
    }
  }
  return found
}

/** A live role of this venue or of the organisation, or null. */
export function liveRoleHere(stx: ServiceTx, role: Role | undefined): Role | null {
  return role !== undefined &&
    role.archivedAt === null &&
    (role.venueId === null || role.venueId === stx.venueId)
    ? role
    : null
}

/**
 * Whether a person can be given this role there at all, whoever gives it: never the Owner role,
 * which `owner.add` alone gives, never a tablet's, Admin for the whole organisation only, and a
 * role kept for one venue only there.
 */
export function fitsAPerson(
  role: Pick<Role, 'holder' | 'venueId' | 'archivedAt'>,
  place: Place,
): boolean {
  return (
    role.archivedAt === null &&
    (role.holder === 'any' || (role.holder === 'admin' && place === null)) &&
    (role.venueId === null || role.venueId === place)
  )
}

/**
 * A live staff member of this venue the actor may change, locked, with every role they have; or the
 * refusal. "Of this venue" means a live role that counts here: at this venue, or for the whole
 * organisation, and then the command's permission is asked for the whole organisation too.
 */
export async function manageableMember(
  stx: ServiceTx,
  staffMemberId: string,
  {
    key,
    deviceIds = [],
    forGood = false,
    evenWithoutRole = false,
    hereOnly = false,
  }: {
    /** The permission of the command, asked at every venue the person works at. */
    readonly key: VenueKey
    /** Shared devices the command will stop: locked with the person, in the fixed order. */
    readonly deviceIds?: readonly string[]
    /** Removing for good: a person with no role left anywhere counts too, by its own rule. */
    readonly forGood?: boolean
    /** The same for a person with no role left anywhere, where the command isn't removing them. */
    readonly evenWithoutRole?: boolean
    /** Only somebody with a role at this venue itself, whatever they have everywhere. */
    readonly hereOnly?: boolean
  },
): Promise<
  { ok: true; member: Member; held: HeldAssignment[] } | { ok: false; result: ServiceResult }
> {
  const { members } = await lockStaffRows(stx, [...deviceIds, staffMemberId])
  const member = members.get(staffMemberId)
  if (member === undefined || member.archivedAt !== null) {
    return { ok: false, result: refused(null, 'staff_missing') }
  }
  const held = await rolesHeld(stx.tx, staffMemberId)
  const at = placesOf(held)
  const ofThisVenue = at.has(stx.venueId) || (at.has(null) && !forGood && !hereOnly)
  if (!ofThisVenue) {
    const refusal =
      forGood || evenWithoutRole
        ? await reachableWithoutRole(stx, member, held, key)
        : refused(null, 'staff_missing')
    if (refusal !== null) return { ok: false, result: refusal }
  }
  const refusal = powerRefusal(await standingOf(stx), {
    // Ending a role here leaves what they have for the whole organisation, so that place isn't asked;
    // for somebody without a role here `reachableWithoutRole` has asked it.
    asks: [{ key, at: ofThisVenue && !hereOnly ? at : venuesOf(held) }],
    people: [held],
  })
  return refusal === null ? { ok: true, member, held } : { ok: false, result: refusedBy(refusal) }
}

/**
 * The venues a person has a role at, a deleted one too, where a command's permission has to be held
 * for the whole organisation (`mayAt`). One for the whole organisation is at none of them.
 */
const venuesOf = (held: readonly HeldAssignment[]): ReadonlySet<string> =>
  new Set(held.flatMap(({ venueId }) => venueId ?? []))

/** The places a person's roles count at, the whole organisation as null. */
const placesOf = (held: readonly HeldAssignment[]): ReadonlySet<Place> =>
  new Set(held.map(({ venueId }) => venueId))

/** Whether a role somebody has is this one at this place. */
export const isThat =
  (role: Pick<HeldAssignment, 'roleId' | 'venueId'>) =>
  (one: Pick<HeldAssignment, 'roleId' | 'venueId'>): boolean =>
    one.roleId === role.roleId && one.venueId === role.venueId

/** True for somebody with a role for the whole organisation, who works at every venue. */
const worksEverywhere = (held: readonly HeldAssignment[]): boolean =>
  held.some(({ venueId }) => venueId === null)

/**
 * Whether a person with no role at this venue may be removed for good from here, or have their phone
 * ended, by somebody who holds `key`; or the refusal (`mayRemoveWithoutRole`). Their row is locked,
 * so nobody gives them a role meanwhile. Somebody with a role for the whole organisation works at
 * every venue, so whoever holds `key` everywhere may ask from any; their roles are then compared
 * like anybody's.
 */
async function reachableWithoutRole(
  stx: ServiceTx,
  member: Member,
  held: readonly HeldAssignment[],
  key: VenueKey,
): Promise<ServiceResult | null> {
  const standing = await standingOf(stx)
  const everywhere = holdsEverywhere(standing, key)
  const may = standing.access.holds(key, { venueId: stx.venueId })
  const last = (await peopleWithoutRole(stx.tx, member.id)).get(member.id)
  if (last === undefined) {
    if (!worksEverywhere(held)) return refused(null, 'staff_missing')
    return everywhere && may ? null : refused(null, 'permission_denied')
  }
  const answer = mayRemoveWithoutRole(last, {
    venueId: stx.venueId,
    may,
    holdsAll: (keys) => standing.holdsAllOf([{ venueId: stx.venueId, keys }]),
    everywhere,
  })
  return answer === 'yes' ? null : refused(null, answer)
}

/** Appends a Log entry at another live venue of the tenant (its own service day). */
async function logAt(stx: ServiceTx, venueId: string, entry: LogEntryInput): Promise<void> {
  const venue = stx.liveVenues.find(({ id }) => id === venueId)
  if (venue !== undefined) await roleLogsOf(stx).logAt(venue, entry)
}

/** The keys needed to write a PIN: the pepper and the worker's public seal key. */
function pinKeys(stx: ServiceTx): {
  pepper: string
  sealKey: NonNullable<ServiceTx['sealPublicKey']>
} {
  if (stx.pinPepper === null) throw new Error('a new PIN needs the PIN pepper (STAFF_PIN_PEPPER)')
  if (stx.sealPublicKey === null) throw new Error('a new PIN needs the worker’s public seal key')
  return { pepper: stx.pinPepper, sealKey: stx.sealPublicKey }
}

/**
 * Draws PINs until one is free in the organisation and writes it with `write` (an insert of the
 * person, or an update of their PIN), each try inside a savepoint: a PIN another person holds fails
 * on the unique index and is drawn again. False when every try collided.
 */
async function writeNewPin(
  stx: ServiceTx,
  staffMemberId: string,
  write: (pin: {
    pinHmac: string
    pinSealed: string
    pinSetAt: Date
    pinSeenBy: string[]
  }) => Promise<unknown>,
  previousHmac: string | null = null,
): Promise<boolean> {
  const { pepper, sealKey } = pinKeys(stx)
  for (let attempt = 0; attempt < PIN_ATTEMPTS; attempt++) {
    const pin = generatePin()
    const hmac = pinHmac(pepper, stx.tenantId, pin)
    if (hmac === previousHmac) continue
    const sealed = sealStaffPin(sealKey, pin, { tenantId: stx.tenantId, staffMemberId })
    await stx.tx.execute(sql`savepoint staff_pin`)
    try {
      await write({ pinHmac: hmac, pinSealed: sealed, pinSetAt: stx.now, pinSeenBy: [] })
      await stx.tx.execute(sql`release savepoint staff_pin`)
      return true
    } catch (error) {
      if (postgresCode(error) !== UNIQUE_VIOLATION) throw error
      await stx.tx.execute(sql`rollback to savepoint staff_pin`)
    }
  }
  return false
}

/**
 * True when another live role shows this name (case aside): of this venue or the organisation, and
 * for a role of the organisation, which is seen at every venue, any at all.
 */
export async function roleNameTaken(
  stx: ServiceTx,
  name: string,
  /** The role that would be called so; null for a new one of the organisation. */
  role: Pick<Role, 'id' | 'venueId'> | null,
): Promise<boolean> {
  const venueId = role?.venueId ?? null
  const shown = sql`case when ${roles.kind} = 'venue_owner' then ${shippedRole('venue_owner').name} else ${roles.name} end`
  const rows = await stx.tx
    .select({ id: roles.id })
    .from(roles)
    .where(
      and(
        venueId === null ? undefined : or(isNull(roles.venueId), eq(roles.venueId, venueId)),
        isNull(roles.archivedAt),
        sql`lower(${name}) in (lower(${shown}), lower(${roles.name}))`,
        role === null ? undefined : ne(roles.id, role.id),
      ),
    )
  return rows.length > 0
}

/** Ends the person's live roles, all of them or those of one place or one role; what ended. */
export async function endAssignments(
  stx: ServiceTx,
  staffMemberId: string,
  only: { readonly venueId?: Place; readonly roleId?: string } = {},
): Promise<{ readonly roleId: string; readonly venueId: Place }[]> {
  const { venueId, roleId } = only
  return stx.tx
    .update(roleAssignments)
    .set({ endedAt: stx.now, updatedAt: stx.now, ...stx.provenance })
    .where(
      and(
        eq(roleAssignments.staffMemberId, staffMemberId),
        isNull(roleAssignments.endedAt),
        roleId === undefined ? undefined : eq(roleAssignments.roleId, roleId),
        venueId === undefined
          ? undefined
          : venueId === null
            ? isNull(roleAssignments.venueId)
            : eq(roleAssignments.venueId, venueId),
      ),
    )
    .returning({ roleId: roleAssignments.roleId, venueId: roleAssignments.venueId })
}

/** Gives a person a role at a venue, or for the whole organisation. */
export async function assignAt(
  stx: ServiceTx,
  staffMemberId: string,
  role: Role,
  venueId: Place,
): Promise<void> {
  await stx.tx.insert(roleAssignments).values({
    id: newId('ra'),
    tenantId: stx.tenantId,
    staffMemberId,
    roleId: role.id,
    roleHolder: role.holder,
    venueId,
    ...stx.provenance,
  })
}

// --- roles ------------------------------------------------------------------------------------

/** `role.copy`: a venue's own role, a copy of a default role or of another of its roles. */
export async function copyRole(
  stx: ServiceTx,
  command: { readonly fromRoleId: string; readonly name: string },
): Promise<ServiceResult> {
  const fromId = await roleIdOf(stx, command.fromRoleId)
  const { roles: found } = await lockStaffRows(stx, fromId === null ? [] : [fromId])
  const source = liveRoleHere(stx, fromId === null ? undefined : found.get(fromId))
  if (source === null) return refused(null, 'role_missing')
  const holds = roleHolds(source)
  const permissions = newPermissionsOfRole(holds)
  // What the copy holds is written anew, so both are compared: what is copied, and what is stored. One
  // of a later version stays behind.
  const copied = source.permissions.filter(isPermissionKey)
  if (!(await holdsHere(stx, [...new Set([...copied, ...permissions])]))) {
    return refused(null, 'permission_not_held')
  }
  const id = newId('rl')
  if (await roleNameTaken(stx, command.name, { id, venueId: stx.venueId })) {
    return refused(null, 'role_name_taken')
  }
  await stx.tx.insert(roles).values({
    id,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    name: command.name,
    permissions,
    catalogueSeen: PERMISSION_LIST_VERSION,
    madeFrom: source.kind ?? source.madeFrom,
    ...stx.provenance,
  })
  await logRoleChange(stx, new Set([stx.venueId]), {
    kind: 'role.changed',
    toState: 'created',
    details: { roleId: id, fromRoleId: source.id, ...heldBeforeAndAfter([], permissions) },
  })
  return accepted(null, { details: { roleId: id } })
}

/**
 * `role.update`: changes what a role holds, and renames a venue's own role.
 *
 * The venue's Staff and Manager roles are ticked and unticked here like any role it made itself
 * (Martin 11-09, #366): the first such change writes `edited_at`, and one Restro adds later arrives
 * unticked. `role.reset` undoes that. Three things this refuses: the Owner role, which is fixed;
 * renaming a default role, whose three names stay as Restro ships them (a venue that wants its own
 * name copies one); and taking permissions out while somebody who has the role holds more than the
 * actor does (D212).
 */
export async function updateRole(
  stx: ServiceTx,
  command: {
    readonly roleId: string
    readonly name?: string | undefined
    readonly permissions?: readonly Permission[] | undefined
  },
): Promise<ServiceResult> {
  const roleId = await roleIdOf(stx, command.roleId)
  const { roles: found } = await lockStaffRows(stx, roleId === null ? [] : [roleId])
  const role = liveRoleHere(stx, roleId === null ? undefined : found.get(roleId))
  if (role === null) return refused(null, 'role_missing')
  if (!isEditable(role)) return refused(null, 'role_read_only')
  const editableDefault = role.kind !== null

  const before = roleHolds(role)
  // What the ticks come back as: one the new list has no place for is not kept.
  const keys = command.permissions === undefined ? null : newPermissionsOfRole(command.permissions)
  const after = keys === null ? before : oldPermissionsOfRoles([{ kind: role.kind, keys }])
  const added = after.filter((permission) => !before.includes(permission))
  const removed = before.filter((permission) => !after.includes(permission))
  const { at, refusal } = await roleWriteRefusal(stx, role, keys ?? role.permissions)
  if (refusal !== null) return refusedBy(refusal)
  const renamed = command.name !== undefined && command.name !== role.name
  // The three default names stay as Restro ships them (#366).
  if (renamed && editableDefault) return refused(null, 'role_read_only')
  if (renamed && (await roleNameTaken(stx, command.name ?? '', role))) {
    return refused(null, 'role_name_taken')
  }
  // An unedited default role whose ticks don't change is left as it is: marking it edited would
  // freeze it, and a permission Restro adds later would stop reaching it.
  if (!renamed && added.length === 0 && removed.length === 0) {
    return accepted(null, { details: { roleId: role.id } })
  }

  await stx.tx
    .update(roles)
    .set({
      name: command.name ?? role.name,
      permissions: keys ?? role.permissions,
      ...(keys === null ? {} : { catalogueSeen: PERMISSION_LIST_VERSION }),
      editedAt: stx.now,
      version: role.version + 1,
      updatedAt: stx.now,
      ...stx.provenance,
    })
    .where(eq(roles.id, role.id))
  await logRoleChange(stx, at, {
    kind: 'role.changed',
    toState: 'updated',
    details: {
      roleId: role.id,
      renamed,
      ...(renamed ? { nameBefore: role.name, nameAfter: command.name } : {}),
      holdsCount: after.length,
      ...listDetails('added', added),
      ...listDetails('removed', removed),
      ...heldBeforeAndAfter(role.permissions, keys ?? role.permissions),
    },
  })
  return accepted(null, { details: { roleId: role.id } })
}

/**
 * `role.reset`: puts a default role back as Restro ships it (#366), no longer marked as edited, so
 * a permission shipped later reaches it. The organisation's Owner role is never edited, so there is
 * nothing to reset on it.
 */
export async function resetRole(
  stx: ServiceTx,
  command: { readonly roleId: string },
): Promise<ServiceResult> {
  const roleId = await roleIdOf(stx, command.roleId)
  const { roles: found } = await lockStaffRows(stx, roleId === null ? [] : [roleId])
  const role = liveRoleHere(stx, roleId === null ? undefined : found.get(roleId))
  if (role === null) return refused(null, 'role_missing')
  if (role.kind === null || role.kind === 'owner') return refused(null, 'role_read_only')

  const before = roleHolds(role)
  const keys = [...shippedRole(role.kind as ShippedRole).permissions]
  const after = oldPermissionsOfRoles([{ kind: role.kind, keys }])
  const added = after.filter((permission) => !before.includes(permission))
  const removed = before.filter((permission) => !after.includes(permission))
  // Nobody hands out what they don't hold, or takes from somebody who holds more, by a reset.
  const { at, refusal } = await roleWriteRefusal(stx, role, keys)
  if (refusal !== null) return refusedBy(refusal)

  await stx.tx
    .update(roles)
    .set({
      permissions: keys,
      editedAt: null,
      catalogueSeen: PERMISSION_LIST_VERSION,
      version: role.version + 1,
      updatedAt: stx.now,
      ...stx.provenance,
    })
    .where(eq(roles.id, role.id))
  await logRoleChange(stx, at, {
    kind: 'role.changed',
    toState: 'reset',
    details: {
      roleId: role.id,
      holdsCount: after.length,
      ...listDetails('added', added),
      ...listDetails('removed', removed),
      ...heldBeforeAndAfter(role.permissions, keys),
    },
  })
  return accepted(null, { details: { roleId: role.id } })
}

/** `role.archive`: retires a role the club made, once nobody holds it and no tablet runs on it. */
export async function archiveRole(
  stx: ServiceTx,
  command: { readonly roleId: string },
): Promise<ServiceResult> {
  const { roles: found } = await lockStaffRows(stx, [command.roleId])
  const role = liveRoleHere(stx, found.get(command.roleId))
  if (role === null) return refused(null, 'role_missing')
  if (role.kind !== null) return refused(null, 'role_read_only')
  const refusal = powerRefusal(await standingOf(stx), {
    asks: [{ key: 'roles.edit', at: [editedAt(role)] }],
  })
  if (refusal !== null) return refusedBy(refusal)
  const use = await roleUseOf(stx.tx, { id: role.id, venueId: null })
  if (use.at.size > 0) return refused(null, 'role_in_use')
  await stx.tx
    .update(roles)
    .set({
      archivedAt: stx.now,
      version: role.version + 1,
      updatedAt: stx.now,
      ...stx.provenance,
    })
    .where(eq(roles.id, role.id))
  await logRoleChange(stx, new Set([role.venueId ?? stx.venueId]), {
    kind: 'role.changed',
    toState: 'archived',
    details: { roleId: role.id, ...heldBeforeAndAfter(role.permissions, []) },
  })
  return accepted(null, { details: { roleId: role.id } })
}

// --- staff members ----------------------------------------------------------------------------

/** `staff.add`: a new person of the organisation with a role at this venue and a new PIN. */
export async function addStaff(
  stx: ServiceTx,
  command: { readonly displayName: string; readonly roleId: string },
): Promise<ServiceResult> {
  const roleId = await roleIdOf(stx, command.roleId)
  const { roles: found } = await lockStaffRows(stx, roleId === null ? [] : [roleId])
  const role = liveRoleHere(stx, roleId === null ? undefined : found.get(roleId))
  if (role === null || !fitsAPerson(role, stx.venueId)) return refused(null, 'role_missing')
  if (!(await holdsHere(stx, role.permissions))) return refused(null, 'permission_not_held')

  const id = newId('sm')
  const written = await writeNewPin(stx, id, (pin) =>
    stx.tx.insert(staffMembers).values({
      id,
      tenantId: stx.tenantId,
      displayName: command.displayName,
      ...pin,
      ...stx.provenance,
    }),
  )
  if (!written) return refused(null, 'pins_exhausted')
  await assignAt(stx, id, role, stx.venueId)
  await stx.log({ kind: 'staff.changed', toState: 'added', details: { staffMemberId: id } })
  await logRole(roleLogsOf(stx), 'assigned', {
    staffMemberId: id,
    role: { roleId: role.id, venueId: stx.venueId },
    before: [],
    after: await rolesHeld(stx.tx, id),
  })
  await stx.log({ kind: 'pin.changed', toState: 'issued', details: { staffMemberId: id } })
  return accepted(null, { details: { staffMemberId: id } })
}

/** `staff.rename`: the name the Log and Tonight show. */
export async function renameStaff(
  stx: ServiceTx,
  command: { readonly staffMemberId: string; readonly displayName: string },
): Promise<ServiceResult> {
  const found = await manageableMember(stx, command.staffMemberId, {
    key: 'people.edit',
  })
  if (!found.ok) return found.result
  if (found.member.displayName === command.displayName) {
    return accepted(null, { details: { staffMemberId: found.member.id } })
  }
  await stx.tx
    .update(staffMembers)
    .set({ displayName: command.displayName, ...stx.provenance })
    .where(eq(staffMembers.id, found.member.id))
  await renamePhoneAccount(stx, found.member.userId, command.displayName)
  await stx.log({
    kind: 'staff.changed',
    toState: 'renamed',
    details: { staffMemberId: found.member.id },
  })
  return accepted(null, { details: { staffMemberId: found.member.id } })
}

/**
 * `staff.assign`: gives a person a role at this venue, or another one. The person may come from
 * another venue of the organisation; the actor needs the rights to manage them there too.
 */
export async function assignStaff(
  stx: ServiceTx,
  command: { readonly staffMemberId: string; readonly roleId: string },
): Promise<ServiceResult> {
  const roleId = await roleIdOf(stx, command.roleId)
  const keys = roleId === null ? [command.staffMemberId] : [roleId, command.staffMemberId]
  const { roles: found, members } = await lockStaffRows(stx, keys)
  const role = liveRoleHere(stx, roleId === null ? undefined : found.get(roleId))
  if (role === null || !fitsAPerson(role, stx.venueId)) return refused(null, 'role_missing')
  const member = members.get(command.staffMemberId)
  if (member === undefined || member.archivedAt !== null) return refused(null, 'staff_missing')
  const before = await rolesHeld(stx.tx, member.id)
  const refusal = powerRefusal(await standingOf(stx), {
    asks: [{ key: 'people.give_role', at: new Set([stx.venueId, ...venuesOf(before)]) }],
    gives: [{ venueId: stx.venueId, keys: role.permissions }],
    people: [before],
  })
  if (refusal !== null) return refusedBy(refusal)

  const current = before.filter(({ venueId }) => venueId === stx.venueId)
  if (current.length === 1 && current[0]?.roleId === role.id) {
    return accepted(null, { details: { staffMemberId: member.id } })
  }
  await endAssignments(stx, member.id, { venueId: stx.venueId })
  await assignAt(stx, member.id, role, stx.venueId)
  const after = await rolesHeld(stx.tx, member.id)
  await logRole(roleLogsOf(stx), 'assigned', {
    staffMemberId: member.id,
    role: { roleId: role.id, venueId: stx.venueId },
    before,
    after,
    ...(current[0] === undefined ? {} : { details: { fromRoleId: current[0].roleId } }),
  })
  return givenMore(stx, member, before, after)
}

/**
 * True when this person's work at this venue has ended already, so asking again is the same
 * removal: accepted, with nothing left to write (#1252). `forGood`: they left the organisation;
 * whoever may remove people everywhere may have asked at a venue they never worked at, and may ask
 * again there.
 */
async function leftBefore(
  stx: ServiceTx,
  staffMemberId: string,
  forGood: boolean,
): Promise<boolean> {
  const [person] = await stx.tx
    .select({ archivedAt: staffMembers.archivedAt })
    .from(staffMembers)
    .where(eq(staffMembers.id, staffMemberId))
  if (person === undefined) return false
  const here = await stx.tx
    .select({ endedAt: roleAssignments.endedAt })
    .from(roleAssignments)
    .where(
      and(
        eq(roleAssignments.staffMemberId, staffMemberId),
        eq(roleAssignments.venueId, stx.venueId),
      ),
    )
  const endedHere = here.length > 0 && here.every(({ endedAt }) => endedAt !== null)
  if (!forGood) return endedHere
  if (person.archivedAt === null) return false
  return endedHere || removesEverywhere(await standingOf(stx))
}

/** Stops the shared devices (locked already) and logs each at its own venue. */
export async function stopDevices(stx: ServiceTx, deviceIds: readonly string[]): Promise<number> {
  if (deviceIds.length === 0) return 0
  const stopped = await stx.tx
    .update(sharedDevices)
    .set({ revokedAt: stx.now, ...stx.provenance })
    .where(and(inArray(sharedDevices.id, [...deviceIds]), isNull(sharedDevices.revokedAt)))
    .returning({ id: sharedDevices.id, venueId: sharedDevices.venueId })
  for (const device of stopped) {
    await logAt(stx, device.venueId, {
      kind: 'device.changed',
      toState: 'revoked',
      details: { deviceId: device.id },
    })
  }
  return stopped.length
}

/** Takes the account off the alert recipients of these venues, each logged there; how many had it. */
export async function leaveAlertLists(
  stx: ServiceTx,
  venueIds: readonly string[],
  userId: string,
): Promise<number> {
  const can = stx.proof('people.remove')
  let left = 0
  for (const venueId of venueIds) {
    if (!(await dropAlertRecipientIn(stx.tx, can, venueId, userId))) continue
    left += 1
    await logAt(stx, venueId, {
      kind: 'settings.changed',
      reason: 'alerts',
      details: { keys: 'alertRecipientUserIds' },
    })
  }
  return left
}

/** What an account lost here, as the Log and the answer say it. */
interface AccountEnded {
  readonly signIn: 'none' | 'ended' | 'kept'
  readonly phonesEnded: number
  /** The person's own phones, which signed in to it (#1280); `phonesEnded` are its alert devices. */
  readonly ownPhonesEnded: number
  readonly alertListsLeft: number
  readonly devicesStopped: number
}

/**
 * Ends what an account has in the whole organisation (#1252): the person's own phones and a code for
 * one that nobody has used yet, its installed devices, its place on every venue's alert list, and the
 * browsers it shares (locked already), whatever roles the person had (D212). Called once the person's
 * row says they left, or that the account isn't theirs.
 */
async function endAccountHere(
  stx: ServiceTx,
  staffMemberId: string,
  account: StaffAccount | null,
  venueIds: readonly string[],
  devices: readonly string[],
  reason: 'person_left' | 'account_unlinked',
): Promise<AccountEnded> {
  const ownPhonesEnded = await endOwnPhonesAndCodes(stx, staffMemberId, reason)
  if (account === null) {
    return { signIn: 'none', phonesEnded: 0, ownPhonesEnded, alertListsLeft: 0, devicesStopped: 0 }
  }
  return {
    signIn: (await membershipIsEnded(stx, account)) ? 'ended' : 'kept',
    ownPhonesEnded,
    phonesEnded: await endPhonesOf(stx, account.userId),
    alertListsLeft: await leaveAlertLists(stx, venueIds, account.userId),
    devicesStopped: await stopDevices(stx, devices),
  }
}

/**
 * `staff.unassign`: the person no longer works at this venue. With the role end their place among
 * this venue's alert recipients and the browsers of theirs that are shared devices here (#1252);
 * the web app then signs those browsers out. Their account, its devices and every other venue stay.
 * Somebody who still has a role for the whole organisation works here all the same, so they keep
 * their place among the recipients and those browsers.
 */
export async function unassignStaff(
  stx: ServiceTx,
  command: { readonly staffMemberId: string },
): Promise<ServiceResult> {
  const account = await accountOfStaff(stx, command.staffMemberId)
  const everywhere = worksEverywhere(await rolesHeld(stx.tx, command.staffMemberId))
  const devices =
    account === null || everywhere ? [] : await markedDevicesOf(stx, account.userId, [stx.venueId])
  const found = await manageableMember(stx, command.staffMemberId, {
    key: 'people.remove',
    deviceIds: devices,
    hereOnly: true,
  })
  if (!found.ok) {
    return (await leftBefore(stx, command.staffMemberId, false))
      ? accepted(null, { details: { staffMemberId: command.staffMemberId } })
      : found.result
  }
  const ended = await endAssignments(stx, found.member.id, { venueId: stx.venueId })
  const alertListsLeft =
    account === null || everywhere ? 0 : await leaveAlertLists(stx, [stx.venueId], account.userId)
  const devicesStopped = await stopDevices(stx, devices)
  let before = found.held
  for (const role of ended) {
    const after = before.filter((one) => !isThat(role)(one))
    await logRole(roleLogsOf(stx), 'ended', {
      staffMemberId: found.member.id,
      role,
      before,
      after,
      details: { alertListsLeft, devicesStopped },
    })
    before = after
  }
  return accepted(null, { details: { staffMemberId: found.member.id } })
}

/**
 * `staff.archive`: the person leaves the organisation. Every role they have ends, the PIN is cleared,
 * and the row is kept 18 months while `record` entries name them.
 *
 * Their access ends in this same transaction, whole or not at all (D141, #1252): the membership of
 * their account gives nothing from the commit on (`endedAccounts`), its installed devices stop
 * ringing, it leaves every venue's alert recipients, and the browsers it shares stop being shared
 * devices. The web app then deletes the sign-ins (`finishLeaving`), which open nothing meanwhile.
 * An owner or admin loses all of that like anybody else; the last owner who can sign in stays.
 *
 * Somebody removed from their only venue is still a live person with no role: they are removed for
 * good from the venue of their last role, or from any venue by whoever may remove people everywhere.
 */
export async function archiveStaff(
  stx: ServiceTx,
  command: { readonly staffMemberId: string },
): Promise<ServiceResult> {
  const venueIds = stx.liveVenues.map(({ id }) => id)
  const owners = await watchOwners(stx, command.staffMemberId)
  const account = await accountOfStaff(stx, command.staffMemberId)
  const devices = account === null ? [] : await markedDevicesOf(stx, account.userId)
  const found = await manageableMember(stx, command.staffMemberId, {
    key: 'people.remove',
    deviceIds: devices,
    forGood: true,
  })
  if (!found.ok) {
    return (await leftBefore(stx, command.staffMemberId, true))
      ? accepted(null, { details: { staffMemberId: command.staffMemberId } })
      : found.result
  }
  const { member, held } = found
  await stx.tx
    .update(staffMembers)
    .set({
      archivedAt: stx.now,
      pinHmac: null,
      pinSealed: null,
      pinSetAt: null,
      pinSeenBy: [],
      retainUntil: recordRetainUntil(stx.now),
      ...stx.provenance,
    })
    .where(eq(staffMembers.id, member.id))
  const endedRoles = await endAssignments(stx, member.id)
  if (await owners.lastOneGone()) return refused(null, 'last_owner')
  for (const role of endedRoles) {
    await logRole(roleLogsOf(stx), 'ended', {
      staffMemberId: member.id,
      role,
      before: held,
      after: [],
    })
  }
  const ended = await endAccountHere(stx, member.id, account, venueIds, devices, 'person_left')
  await stx.log({
    kind: 'staff.changed',
    toState: 'archived',
    details: { staffMemberId: member.id, ...ended },
  })
  if (member.pinHmac !== null) {
    await stx.log({
      kind: 'pin.changed',
      toState: 'cleared',
      details: { staffMemberId: member.id },
    })
  }
  return accepted(null, { details: { staffMemberId: member.id } })
}

/**
 * `staff.link_account`: the person's own sign-in (optional; D122 §7), or none. The account must
 * be a member of the organisation and no other person's.
 */
export async function linkStaffAccount(
  stx: ServiceTx,
  command: { readonly staffMemberId: string; readonly userId: string | null },
): Promise<ServiceResult> {
  const account = await accountOfStaff(stx, command.staffMemberId)
  const replaced = account !== null && account.userId !== command.userId
  const venueIds = stx.liveVenues.map(({ id }) => id)
  const owners = replaced ? await watchOwners(stx, command.staffMemberId) : null
  const devices = replaced ? await markedDevicesOf(stx, account.userId) : []
  const found = await manageableMember(stx, command.staffMemberId, {
    key: 'people.phone',
    deviceIds: devices,
  })
  if (!found.ok) return found.result
  const { member } = found
  if (member.userId === command.userId) {
    return accepted(null, { details: { staffMemberId: member.id } })
  }
  if (command.userId !== null) {
    const [membership] = await stx.tx
      .select({ id: authMember.id, email: authUser.email })
      .from(authMember)
      .innerJoin(authUser, eq(authUser.id, authMember.userId))
      .where(
        and(eq(authMember.organizationId, stx.tenantId), eq(authMember.userId, command.userId)),
      )
    if (membership === undefined) return refused(null, 'account_unknown')
    // A paired tablet's own account (#311) is a device's, never a person's sign-in: refused
    // whether the device is live, removed or gone with a purged venue (its email marks it), so a
    // device's account can't come back as a person.
    if (isDeviceAccountEmail(membership.email)) return refused(null, 'account_unknown')
    // So is the account made for somebody's own phones (#1280), also for that somebody: once it is
    // unlinked it has ended, and the next phone gets a new one.
    if (isPhoneAccountEmail(membership.email)) return refused(null, 'account_unknown')
    const [device] = await stx.tx
      .select({ id: sharedDevices.id })
      .from(sharedDevices)
      .where(eq(sharedDevices.accountUserId, command.userId))
    if (device !== undefined) return refused(null, 'account_unknown')
    const [other] = await stx.tx
      .select({ id: staffMembers.id })
      .from(staffMembers)
      .where(
        and(
          eq(staffMembers.userId, command.userId),
          isNull(staffMembers.archivedAt),
          ne(staffMembers.id, member.id),
        ),
      )
    if (other !== undefined) return refused(null, 'account_taken')
  }
  await stx.tx
    .update(staffMembers)
    .set({ userId: command.userId, ...stx.provenance })
    .where(eq(staffMembers.id, member.id))
  if ((await owners?.lastOneGone()) === true) return refused(null, 'last_owner')
  if (replaced) {
    await keepAccountEnded(stx, {
      userId: account.userId,
      displayName: member.displayName,
      retainUntil: recordRetainUntil(stx.now),
    })
  }
  const ended = replaced
    ? await endAccountHere(stx, member.id, account, venueIds, devices, 'account_unlinked')
    : null
  await stx.log({
    kind: 'staff.changed',
    toState: command.userId === null ? 'account_unlinked' : 'account_linked',
    details: { staffMemberId: member.id, ...ended },
  })
  return accepted(null, {
    details: { staffMemberId: member.id, ...(ended === null ? {} : { signIn: ended.signIn }) },
  })
}

// --- PINs -------------------------------------------------------------------------------------

/** Writes another PIN for a person whose row is locked; false when every draw was taken. */
async function drawAnother(
  stx: ServiceTx,
  member: Pick<Member, 'id' | 'pinHmac'>,
  details: ResultDetails = {},
): Promise<boolean> {
  const written = await writeNewPin(
    stx,
    member.id,
    (pin) =>
      stx.tx
        .update(staffMembers)
        .set({ ...pin, ...stx.provenance })
        .where(eq(staffMembers.id, member.id)),
    member.pinHmac,
  )
  if (!written) return false
  await stx.log({
    kind: 'pin.changed',
    toState: member.pinHmac === null ? 'issued' : 'reset',
    details: { staffMemberId: member.id, ...details },
  })
  return true
}

/**
 * The answer of a command that gave a person a role (the permissions plan, §5): where they hold more
 * than before and somebody who holds less has been shown their PIN, they get another one, and
 * `newPin` tells the page to show it. Taking the role away again leaves the new PIN.
 */
export async function givenMore(
  stx: ServiceTx,
  member: Member,
  before: readonly HeldAssignment[],
  after: readonly HeldAssignment[],
): Promise<ServiceResult> {
  const details = { staffMemberId: member.id }
  if (member.pinHmac === null || !holdsMore(stx.tenantId, before, after))
    return accepted(null, { details })
  const { id, pinSeenBy } = member
  const seen = (await shownToLess(stx.tx, stx.tenantId, [{ id, pinSeenBy, held: after }])).get(id)
  if (seen === undefined) return accepted(null, { details })
  const drawn = await drawAnother(stx, member, {
    because: 'given_more',
    ...listDetails('seenBy', seen),
  })
  return drawn
    ? accepted(null, { details: { ...details, newPin: true } })
    : refused(null, 'pins_exhausted')
}

/** `pin.reset` ("New PIN"): Restro draws another PIN for the person. */
export async function resetPin(
  stx: ServiceTx,
  command: { readonly staffMemberId: string },
): Promise<ServiceResult> {
  const found = await manageableMember(stx, command.staffMemberId, {
    key: 'people.pin',
  })
  if (!found.ok) return found.result
  const { member } = found
  if (!(await drawAnother(stx, member))) return refused(null, 'pins_exhausted')
  return accepted(null, { details: { staffMemberId: member.id } })
}

/** People of this venue whose PIN the actor may see and change, locked; or the refusal. */
async function peopleWithPins(
  stx: ServiceTx,
  staffMemberIds: readonly string[],
): Promise<{ ok: true; members: Member[] } | { ok: false; result: ServiceResult }> {
  const wanted = [...new Set(staffMemberIds)]
  const { members: found } = await lockStaffRows(stx, wanted)
  const members = [...found.values()].filter(({ archivedAt }) => archivedAt === null)
  const people = [...(await rolesHeldBy(stx.tx, wanted)).values()]
  const here = people.every((held) => [stx.venueId, null].some((at) => placesOf(held).has(at)))
  if (members.length !== wanted.length || !here) {
    return { ok: false, result: refused(null, 'staff_missing') }
  }
  const refusal = powerRefusal(await standingOf(stx), {
    asks: [{ key: 'people.pin', at: new Set(people.flatMap((held) => [...placesOf(held)])) }],
    people,
  })
  return refusal === null ? { ok: true, members } : { ok: false, result: refusedBy(refusal) }
}

/** `pin.reset_many`: another PIN for each of these people, all of them or nobody. */
export async function resetPins(
  stx: ServiceTx,
  command: { readonly staffMemberIds: readonly string[] },
): Promise<ServiceResult> {
  const found = await peopleWithPins(stx, command.staffMemberIds)
  if (!found.ok) return found.result
  for (const member of found.members) {
    if (!(await drawAnother(stx, member))) return refused(null, 'pins_exhausted')
  }
  return accepted(null, { details: { count: found.members.length } })
}

/**
 * `pin.reveal`: checks the people are this venue's staff the actor may manage, marks on each PIN who
 * is shown it, and logs whose they are; the worker's reveal endpoint opens the sealed PINs only after
 * this is accepted, and only those that still carry the mark.
 */
export async function revealPins(
  stx: ServiceTx,
  command: { readonly staffMemberIds: readonly string[] },
): Promise<ServiceResult> {
  const found = await peopleWithPins(stx, command.staffMemberIds)
  if (!found.ok) return found.result
  const ids = found.members.map(({ id }) => id).sort()
  await markShown(stx, ids)
  await stx.log({
    kind: 'pin.revealed',
    details: {
      count: ids.length,
      ...(ids.length === 1
        ? { staffMemberId: String(ids[0]) }
        : listDetails('staffMemberIds', ids)),
    },
  })
  return accepted(null, { details: { count: ids.length } })
}

// --- shared devices ---------------------------------------------------------------------------

/**
 * The one permission a tablet gets by marking that whoever marks it needn't hold: what is waiting
 * about money, which every tablet shows and the Staff role Restro ships doesn't contain. Marking is
 * for a staff account only, so asking for it would leave nobody who could. It goes when marking goes
 * (#1281), which leaves pairing with a code; pairing asks for all of them.
 */
const NOT_ASKED_OF_A_MARKER = 'payments.todo_see' satisfies PermissionKey

/** Of what a tablet's role contains, what somebody has to hold to mark their own browser as one. */
export const askedOfAMarker = <K extends string>(keys: readonly K[]): K[] =>
  keys.filter((key) => key !== NOT_ASKED_OF_A_MARKER)

/**
 * `device.mark_shared`: the actor's own browser session becomes a shared device of the venue.
 * Restro's team can't, though it may make a tablet's code (`device.code_issue`): the browser it is
 * signed in with is its own way in to every organisation, never a bar's device.
 * Only a staff-only account may (RR-O35, Martin 11-06): an owner's, an admin's or a manager's would
 * ring with the money alerts and show the tips on the bar's screen (RR-92); they get
 * `staff_account_required`. The owner still sees and stops every shared device in Settings.
 */
export async function markSharedDevice(
  stx: ServiceTx,
  command: { readonly name: string },
): Promise<ServiceResult> {
  if (stx.actor.kind !== 'user') return refused(null, 'own_session_required')
  if (!holdsStaffRightsOnly(stx.permissions)) return refused(null, 'staff_account_required')
  const id = newId('dv')
  const roleId = await organizationRoleOf(stx, 'shared_tablet', (entry) =>
    appendOrganizationLogEntry(stx.tx, stx, entry),
  )
  // It asks what pairing asks: everything the tablet will hold, held by whoever makes it one.
  const { roles: found } = await lockStaffRows(stx, [roleId])
  const asked = askedOfAMarker(found.get(roleId)?.permissions ?? [])
  if (!(await holdsHere(stx, asked))) return refused(null, 'permission_not_held')
  const [row] = await stx.tx
    .insert(sharedDevices)
    .values({
      id,
      tenantId: stx.tenantId,
      venueId: stx.venueId,
      name: command.name,
      sessionId: stx.actor.sessionId,
      roleId,
      roleHolder: 'tablet',
      ...stx.provenance,
    })
    .onConflictDoNothing()
    .returning({ id: sharedDevices.id })
  if (row === undefined) return refused(null, 'already_shared')
  await stx.log({ kind: 'device.changed', toState: 'shared', details: { deviceId: id } })
  return accepted(null, { details: { deviceId: id } })
}

/**
 * `device.revoke`: the browser is no shared device any more, and its sign-in is over (#1252): the
 * web app deletes the session, and refuses it meanwhile (`signInStandingOf`). Done from another one.
 */
export async function revokeSharedDevice(
  stx: ServiceTx,
  command: { readonly deviceId: string },
): Promise<ServiceResult> {
  const { devices } = await lockStaffRows(stx, [command.deviceId])
  const device = devices.get(command.deviceId)
  if (device === undefined || device.venueId !== stx.venueId) return refused(null, 'device_missing')
  if (device.revokedAt !== null) return accepted(null, { details: { deviceId: device.id } })
  await stx.tx
    .update(sharedDevices)
    .set({ revokedAt: stx.now, ...stx.provenance })
    .where(eq(sharedDevices.id, device.id))
  await stx.log({ kind: 'device.changed', toState: 'revoked', details: { deviceId: device.id } })
  return accepted(null, { details: { deviceId: device.id } })
}

// --- a tablet's role --------------------------------------------------------------------------

/** A role as a tablet is given it: its id, a venue's Staff or Manager by kind, or the shipped one. */
export const TabletRoleSchema = z.union([
  idSchema('rl'),
  z.enum(['shared_tablet', 'staff', 'manager']),
])
export type TabletRole = z.infer<typeof TabletRoleSchema>

/** The roles a shared tablet may hold by `holder`: never the Owner's or Admin's (D212). */
const TABLET_HOLDERS: readonly (string | null)[] = ['tablet', 'any']

/** Whether a role can be a tablet's at this venue at all, whoever picks it. */
export const fitsATablet = (
  role: Pick<Role, 'kind' | 'holder' | 'venueId' | 'archivedAt'>,
  venueId: string,
): boolean =>
  role.archivedAt === null &&
  (role.venueId === null || role.venueId === venueId) &&
  TABLET_HOLDERS.includes(role.holder) &&
  role.kind !== 'venue_owner'

/**
 * The role a tablet is to hold, locked, or the refusal: one that fits a tablet, and whose
 * permissions the actor holds at this venue themselves. `alongside` are the other rows the command
 * locks, which go in the same call.
 */
export async function tabletRoleFor(
  stx: ServiceTx,
  ref: TabletRole,
  alongside: readonly string[] = [],
): Promise<
  | { ok: true; roleId: string; locked: Awaited<ReturnType<typeof lockStaffRows>> }
  | { ok: false; result: ServiceResult }
> {
  let id: string | null = ref
  if (ref === 'shared_tablet') {
    id = await organizationRoleOf(stx, 'shared_tablet', (entry) =>
      appendOrganizationLogEntry(stx.tx, stx, entry),
    )
  } else if (ref === 'staff' || ref === 'manager') id = await roleIdOf(stx, ref)
  const locked = await lockStaffRows(stx, [...(id === null ? [] : [id]), ...alongside])
  const role = id === null ? undefined : locked.roles.get(id)
  if (role === undefined || !fitsATablet(role, stx.venueId)) {
    return { ok: false, result: refused(null, 'role_missing') }
  }
  if (!(await holdsHere(stx, role.permissions))) {
    return { ok: false, result: refused(null, 'permission_not_held') }
  }
  return { ok: true, roleId: role.id, locked }
}

/** `device.set_role`: what a tablet paired with a code may do with nobody named, from now on. */
export async function setDeviceRole(
  stx: ServiceTx,
  command: { readonly deviceId: string; readonly roleId: TabletRole },
): Promise<ServiceResult> {
  const picked = await tabletRoleFor(stx, command.roleId, [command.deviceId])
  if (!picked.ok) return picked.result
  const device = picked.locked.devices.get(command.deviceId)
  if (
    device === undefined ||
    device.venueId !== stx.venueId ||
    device.revokedAt !== null ||
    device.accountUserId === null
  ) {
    return refused(null, 'device_missing')
  }
  if (device.roleId === picked.roleId) {
    return accepted(null, { details: { deviceId: device.id } })
  }
  const [role] = await stx.tx
    .select({ holder: roles.holder })
    .from(roles)
    .where(eq(roles.id, picked.roleId))
  await stx.tx
    .update(sharedDevices)
    .set({
      roleId: picked.roleId,
      roleHolder: role?.holder ?? null,
      updatedAt: stx.now,
      ...stx.provenance,
    })
    .where(eq(sharedDevices.id, device.id))
  await stx.log({
    kind: 'device.changed',
    toState: 'role_changed',
    details: {
      deviceId: device.id,
      fromRoleId: device.roleId ?? 'none',
      roleId: picked.roleId,
    },
  })
  return accepted(null, { details: { deviceId: device.id } })
}

// --- Telegram ids -----------------------------------------------------------------------------

/**
 * Writes (or clears) a person's Telegram user id, which lets them press Done in the venue's group
 * (#87, #83). Refused when another live person of the organisation has that id.
 */
async function writeTelegramId(
  stx: ServiceTx,
  member: Member,
  telegramUserId: string | null,
): Promise<ServiceResult> {
  if (member.telegramUserId === telegramUserId) {
    return accepted(null, { details: { staffMemberId: member.id, changed: false } })
  }
  if (telegramUserId !== null) {
    const [other] = await stx.tx
      .select({ id: staffMembers.id })
      .from(staffMembers)
      .where(
        and(
          eq(staffMembers.telegramUserId, telegramUserId),
          isNull(staffMembers.archivedAt),
          ne(staffMembers.id, member.id),
        ),
      )
    if (other !== undefined) return refused(null, 'telegram_taken')
  }
  await stx.tx
    .update(staffMembers)
    .set({ telegramUserId, ...stx.provenance })
    .where(eq(staffMembers.id, member.id))
  await stx.log({
    kind: 'staff.changed',
    toState: telegramUserId === null ? 'telegram_unlinked' : 'telegram_linked',
    details: { staffMemberId: member.id },
  })
  return accepted(null, { details: { staffMemberId: member.id, changed: true } })
}

/** `staff.link_telegram`: unlinks a person's Telegram id from the settings (linking is the worker's). */
export async function linkStaffTelegram(
  stx: ServiceTx,
  command: { readonly staffMemberId: string; readonly telegramUserId: null },
): Promise<ServiceResult> {
  const found = await manageableMember(stx, command.staffMemberId, {
    key: 'people.edit',
  })
  if (!found.ok) return found.result
  return writeTelegramId(stx, found.member, command.telegramUserId)
}

/**
 * The worker's side of `staff.link_telegram`: the person pressed Start on the link the owner made
 * for them (a signed code the worker checked). The person must still work at this venue.
 */
export async function telegramLinkPerson(
  stx: ServiceTx,
  command: {
    readonly staffMemberId: string
    readonly telegramUserId: string
    /** When the link was made: a link older than the person's current link is spent (RR-9). */
    readonly linkIssuedAt?: Date
  },
): Promise<ServiceResult> {
  const { members } = await lockStaffRows(stx, [command.staffMemberId])
  const member = members.get(command.staffMemberId)
  if (member === undefined || member.archivedAt !== null) return refused(null, 'staff_missing')
  const at = venuesOf(await rolesHeld(stx.tx, member.id))
  if (!at.has(stx.venueId)) return refused(null, 'staff_missing')
  if (
    command.linkIssuedAt !== undefined &&
    member.telegramUserId !== command.telegramUserId &&
    (await personLinkSpent(stx, member.id, [...at], command.linkIssuedAt))
  ) {
    return refused(null, 'link_spent')
  }
  return writeTelegramId(stx, member, command.telegramUserId)
}

/**
 * True when this person's Telegram was linked or unlinked since the link was made, at any of their
 * venues (RR-9). The Log is what outlives a worker's restart, so no new column is needed.
 */
async function personLinkSpent(
  stx: ServiceTx,
  staffMemberId: string,
  venueIds: readonly string[],
  issuedAt: Date,
): Promise<boolean> {
  const rows = await stx.tx
    .select({ seq: logEntries.seq })
    .from(logEntries)
    .where(
      and(
        inArray(logEntries.venueId, [...venueIds]),
        gte(logEntries.at, issuedAt),
        eq(logEntries.kind, 'staff.changed'),
        inArray(logEntries.toState, ['telegram_linked', 'telegram_unlinked']),
        sql`${logEntries.details}->>'staffMemberId' = ${staffMemberId}`,
      ),
    )
    .limit(1)
  return rows.length > 0
}
