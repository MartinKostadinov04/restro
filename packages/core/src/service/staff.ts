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
// - **Who may manage whom.** Nobody hands out more than they hold: a role, an assignment or a
//   copy may carry only permissions the actor holds at the venue, and a person can be renamed,
//   moved, given a new PIN or have their PIN shown only by someone holding `settings.roles` and
//   every permission that person holds, at every venue the person works at. Removing them or changing
//   the account they sign in with also asks for everything their roles in the organisation hold
//   (D212), and of an owner only an owner may do it (`mayEndRolesOf`); so do the name,
//   the PIN and the Telegram of somebody with a role for the whole organisation, and taking
//   permissions out of a role, for everybody who has it. Restro's team holds every permission
//   everywhere (D211), so none of this stops it.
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
  venues,
} from '@restro/db'
import { and, asc, eq, gte, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm'
import { z } from 'zod'
import { PERMISSION_LIST_VERSION, type ShippedRole, shippedRole, type VenueKey } from '../access'
import { dropAlertRecipientIn } from '../apply/ordering-settings'
import { idSchema, newId } from '../ids'
import { sealStaffPin } from '../seal/staff-pin'
import { serviceDate } from '../service-day'
import { newPermissionsOfRole, standingIn } from './access'
import { oldPermissionsOfRoles } from './access/convert'
import type { ServiceTx } from './definition'
import { isDeviceAccountEmail } from './device-account'
import { postgresCode } from './engine'
import {
  accountOfStaff,
  endPhonesOf,
  keepAccountEnded,
  lockLiveVenuesOf,
  markedDevicesOf,
  mayRemoveWithoutRole,
  membershipIsEnded,
  peopleWithoutRole,
  runsOrganisation,
  type StaffAccount,
} from './leaving'
import {
  appendLogEntry,
  appendOrganizationLogEntry,
  type LogEntryInput,
  listDetails,
  recordRetainUntil,
} from './log'
import { mayEndRoles } from './organization/sender'
import { holdOwners, lockOrganizationRow } from './owners'
import {
  DEFAULT_ROLE_KINDS,
  holdsStaffRightsOnly,
  isDefaultRoleKind,
  PERMISSIONS,
  type Permission,
  PermissionSchema,
} from './permissions'
import { generatePin, pinHmac } from './pins'
import { accepted, refused, type ServiceResult } from './results'
import { type HeldAssignment, logRole, type RoleLogs, rolesHeld } from './roles-held'
import { defaultKindOf, makeVenueRoles, organizationRoleOf, SHIPPED_KIND } from './shipped-roles'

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

/** Postgres's `deadlock_detected`. */
const DEADLOCK = '40P01'

/** Postgres's `unique_violation`. */
const UNIQUE_VIOLATION = '23505'

type Role = typeof roles.$inferSelect
type Member = typeof staffMembers.$inferSelect

// --- helpers ----------------------------------------------------------------------------------

/** What a role holds, as the permissions these commands still speak of. */
function roleHolds(role: Pick<Role, 'kind' | 'permissions'>): Permission[] {
  return oldPermissionsOfRoles([{ kind: role.kind, keys: role.permissions }])
}

/** A role the club may tick and untick in place: one it made, or a venue's Staff or Manager. */
const isEditable = ({ kind }: Pick<Role, 'kind'>) =>
  kind === null || kind === 'staff' || kind === 'manager'

/** The actor as they stand now, inside this transaction. */
function standingOf(stx: ServiceTx) {
  const { tenantId, actor, signedInAt, now } = stx
  return standingIn(stx.tx, { tenantId, actor, signedInAt, now })
}

/** Nobody gives a role, a tick or a tablet what they don't hold at this venue themselves (D212). */
async function holdsHere(stx: ServiceTx, keys: readonly string[]): Promise<boolean> {
  return (await standingOf(stx)).holdsAllOf([{ venueId: stx.venueId, keys }])
}

/**
 * The id of the role a command names; a default role is created first if the venue lacks it. Called
 * before any row lock: two commands creating them at once meet on the unique index, and the second
 * waits for the first.
 */
async function roleIdOf(stx: ServiceTx, ref: string): Promise<string | null> {
  if (!isDefaultRoleKind(ref)) return ref
  await makeVenueRoles(stx, stx.venue)
  const [role] = await stx.tx
    .select({ id: roles.id })
    .from(roles)
    .where(
      and(
        eq(roles.venueId, stx.venueId),
        eq(roles.kind, SHIPPED_KIND[ref]),
        isNull(roles.archivedAt),
      ),
    )
  return role?.id ?? null
}

/**
 * Locks roles, staff members and shared devices of this command, in the fixed order (rank
 * `staff`, then by key: `dv_` before `rl_` before `sm_`), and returns the rows found.
 */
async function lockStaffRows(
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

/** A live role this venue's settings edit, or null. */
function liveRoleHere(stx: ServiceTx, role: Role | undefined): Role | null {
  return role !== undefined && role.venueId === stx.venueId && role.archivedAt === null
    ? role
    : null
}

/**
 * What a person holds at each venue they work at. A role for the whole organisation is at no venue
 * and is not here: `mayEndRolesOf` asks about those.
 */
async function assignmentsOf(
  stx: ServiceTx,
  staffMemberId: string,
): Promise<Map<string, { roleId: string; keys: string[] }>> {
  const at = new Map<string, HeldAssignment[]>()
  for (const held of await rolesHeld(stx.tx, staffMemberId)) {
    if (held.venueId !== null) at.set(held.venueId, [...(at.get(held.venueId) ?? []), held])
  }
  return new Map(
    [...at].map(([venueId, held]) => [
      venueId,
      { roleId: held[0]?.roleId ?? '', keys: held.flatMap(({ permissions }) => permissions) },
    ]),
  )
}

/**
 * Whether the actor may manage this person: the permission of what they do, and everything the
 * person holds, at every venue the person works at. A deleted venue gives nobody a permission of
 * its own, so there both have to be covered by what the actor holds for the whole organisation.
 */
async function mayManage(
  stx: ServiceTx,
  assignments: ReadonlyMap<string, { readonly keys: readonly string[] }>,
  key: VenueKey,
): Promise<boolean> {
  const standing = await standingOf(stx)
  const deleted = await stx.tx
    .select({ id: venues.id })
    .from(venues)
    .where(isNotNull(venues.archivedAt))
  const gone = new Set<string>(deleted.map(({ id }) => id))
  return [...assignments].every(([venueId, { keys }]) =>
    gone.has(venueId)
      ? standing.holdsAllOf([{ venueId, keys: [key, ...keys] }])
      : standing.access.holds(key, { venueId }) && standing.holdsAllOf([{ venueId, keys }]),
  )
}

/**
 * A live staff member of this venue the actor may manage, locked; or the refusal. "Of this venue"
 * means a live assignment here: an owner manages their own staff (D122 §7).
 */
async function manageableMember(
  stx: ServiceTx,
  staffMemberId: string,
  {
    key,
    deviceIds = [],
    forGood = false,
    endsAccess = false,
    reachesIdentity = false,
  }: {
    /** The permission of the command, asked at every venue the person works at. */
    readonly key: VenueKey
    /** Shared devices the command will stop: locked with the person, in the fixed order. */
    readonly deviceIds?: readonly string[]
    /** Removing for good: a person with no role left anywhere counts too, by its own rule. */
    readonly forGood?: boolean
    /** It takes the person's roles or their sign-in away: `mayEndRolesOf` is asked as well. */
    readonly endsAccess?: boolean
    /**
     * It shows or changes what says who they are (their name, their PIN, their Telegram):
     * `mayEndRolesOf` is asked about somebody with a role for the whole organisation, whatever role
     * they have here.
     */
    readonly reachesIdentity?: boolean
  },
): Promise<
  | { ok: true; member: Member; assignments: Map<string, { roleId: string; keys: string[] }> }
  | { ok: false; result: ServiceResult }
> {
  const { members } = await lockStaffRows(stx, [...deviceIds, staffMemberId])
  const member = members.get(staffMemberId)
  if (member === undefined || member.archivedAt !== null) {
    return { ok: false, result: refused(null, 'staff_missing') }
  }
  const assignments = await assignmentsOf(stx, staffMemberId)
  if (!assignments.has(stx.venueId)) {
    const refusal = forGood
      ? await removableWithoutRole(stx, member)
      : refused(null, 'staff_missing')
    if (refusal !== null) return { ok: false, result: refusal }
  } else if (!(await mayManage(stx, assignments, key))) {
    return { ok: false, result: refused(null, 'permission_denied') }
  }
  if (
    (endsAccess && !(await mayEndRolesOf(stx, member.id))) ||
    (reachesIdentity && !(await mayReachIdentityOf(stx, member.id)))
  ) {
    return { ok: false, result: refused(null, 'permission_denied') }
  }
  return { ok: true, member, assignments }
}

/**
 * Whether the actor may take away the organisation's roles this person has, or their sign-in
 * (`mayEndRoles`). Read once the person's row is locked, so a role given while this waited counts.
 */
async function mayEndRolesOf(stx: ServiceTx, staffMemberId: string): Promise<boolean> {
  const held = await rolesHeld(stx.tx, staffMemberId)
  if (held.length === 0) return true
  return mayEndRoles(await standingOf(stx), held)
}

/**
 * Whether the actor may rename the person, see or change their PIN, or cut their Telegram off, as
 * far as the organisation's roles go: somebody with one for the whole organisation is out of the
 * hands of whoever could not end it, also with a small role at this venue.
 */
async function mayReachIdentityOf(stx: ServiceTx, staffMemberId: string): Promise<boolean> {
  return !(await worksEverywhere(stx, staffMemberId)) || mayEndRolesOf(stx, staffMemberId)
}

/**
 * A live person with no role at this venue whom the actor may remove for good, locked; or the
 * refusal (`mayRemoveWithoutRole`). Their row is locked, so nobody gives them a role meanwhile.
 * Somebody with a role for the whole organisation works at every venue, so whoever runs the
 * organisation may ask from any; `mayEndRolesOf` then compares the roles themselves.
 */
async function removableWithoutRole(stx: ServiceTx, member: Member): Promise<ServiceResult | null> {
  const runs = await runsOrganisation(stx.tx, stx.tenantId, stx.actor)
  const { access, holdsAllOf } = await standingOf(stx)
  const may = access.holds('people.remove', { venueId: stx.venueId })
  const last = (await peopleWithoutRole(stx.tx, member.id)).get(member.id)
  if (last === undefined) {
    if (!(await worksEverywhere(stx, member.id))) return refused(null, 'staff_missing')
    return runs && may ? null : refused(null, 'permission_denied')
  }
  const answer = mayRemoveWithoutRole(last, {
    venueId: stx.venueId,
    may,
    holdsAll: (keys) => holdsAllOf([{ venueId: stx.venueId, keys }]),
    runsOrganisation: runs,
  })
  return answer === 'yes' ? null : refused(null, answer)
}

/** Appends a Log entry at another venue of the tenant (its own service day). */
async function logAt(stx: ServiceTx, venueId: string, entry: LogEntryInput): Promise<void> {
  if (venueId === stx.venueId) {
    await stx.log(entry)
    return
  }
  const [venue] = await stx.tx
    .select({ timezone: venues.timezone, serviceDayEndsAt: venues.serviceDayEndsAt })
    .from(venues)
    .where(eq(venues.id, venueId))
  if (venue === undefined) return
  await appendLogEntry(
    stx.tx,
    {
      tenantId: stx.tenantId,
      venueId,
      serviceDate: serviceDate(stx.now, venue.timezone, venue.serviceDayEndsAt),
      provenance: stx.provenance,
      via: stx.via,
    },
    entry,
  )
}

/** The organisation's roles that ended with the person, each in the Logs it reaches (D212). */
async function logRolesEnded(
  stx: ServiceTx,
  venueIds: readonly string[],
  staffMemberId: string,
  before: readonly HeldAssignment[],
  ended: readonly Pick<HeldAssignment, 'roleId' | 'venueId'>[],
): Promise<void> {
  const { tenantId, provenance, via } = stx
  const logs: RoleLogs<{ id: string }> = {
    venues: venueIds.map((id) => ({ id })),
    log: async (entry) => {
      await appendOrganizationLogEntry(stx.tx, { tenantId, provenance, via }, entry)
    },
    logAt: (venue, entry) => logAt(stx, venue.id, entry),
  }
  for (const role of ended) {
    await logRole(logs, 'ended', { staffMemberId, role, before, after: [] })
  }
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
  write: (pin: { pinHmac: string; pinSealed: string; pinSetAt: Date }) => Promise<unknown>,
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
      await write({ pinHmac: hmac, pinSealed: sealed, pinSetAt: stx.now })
      await stx.tx.execute(sql`release savepoint staff_pin`)
      return true
    } catch (error) {
      if (postgresCode(error) !== UNIQUE_VIOLATION) throw error
      await stx.tx.execute(sql`rollback to savepoint staff_pin`)
    }
  }
  return false
}

/** True when another live role of the venue shows this name (case aside). */
async function roleNameTaken(
  stx: ServiceTx,
  name: string,
  except: string | null,
): Promise<boolean> {
  const shown = sql`case when ${roles.kind} = 'venue_owner' then ${shippedRole('venue_owner').name} else ${roles.name} end`
  const rows = await stx.tx
    .select({ id: roles.id })
    .from(roles)
    .where(
      and(
        eq(roles.venueId, stx.venueId),
        isNull(roles.archivedAt),
        sql`lower(${shown}) = lower(${name})`,
        ...(except === null ? [] : [ne(roles.id, except)]),
      ),
    )
  return rows.length > 0
}

/**
 * Whether the actor may take permissions out of this role (the permissions plan, §5): only if
 * nobody who has it holds more than they do. Read once the role is locked.
 */
async function mayTakeOutOf(stx: ServiceTx, role: Role): Promise<boolean> {
  const holders = await stx.tx
    .selectDistinct({ id: roleAssignments.staffMemberId })
    .from(roleAssignments)
    .where(and(eq(roleAssignments.roleId, role.id), isNull(roleAssignments.endedAt)))
    .orderBy(asc(roleAssignments.staffMemberId))
  for (const { id } of holders) {
    if (!(await mayEndRolesOf(stx, id))) return false
  }
  return true
}

/** Ends the person's live roles at this venue, or every one they have; what ended. */
async function endAssignments(
  stx: ServiceTx,
  staffMemberId: string,
  venueId: string | null,
): Promise<{ readonly roleId: string; readonly venueId: string | null }[]> {
  return stx.tx
    .update(roleAssignments)
    .set({ endedAt: stx.now, updatedAt: stx.now, ...stx.provenance })
    .where(
      and(
        eq(roleAssignments.staffMemberId, staffMemberId),
        isNull(roleAssignments.endedAt),
        ...(venueId === null ? [] : [eq(roleAssignments.venueId, venueId)]),
      ),
    )
    .returning({ roleId: roleAssignments.roleId, venueId: roleAssignments.venueId })
}

/** Gives a person a role at this venue. */
async function assignHere(stx: ServiceTx, staffMemberId: string, role: Role): Promise<void> {
  await stx.tx.insert(roleAssignments).values({
    id: newId('ra'),
    tenantId: stx.tenantId,
    staffMemberId,
    roleId: role.id,
    roleHolder: role.holder,
    venueId: stx.venueId,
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
  if (!(await holdsHere(stx, source.permissions))) return refused(null, 'permission_not_held')
  if (await roleNameTaken(stx, command.name, null)) return refused(null, 'role_name_taken')
  const id = newId('rl')
  await stx.tx.insert(roles).values({
    id,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    name: command.name,
    permissions: newPermissionsOfRole(holds),
    catalogueSeen: PERMISSION_LIST_VERSION,
    madeFrom: source.kind ?? source.madeFrom,
    ...stx.provenance,
  })
  await stx.log({
    kind: 'role.changed',
    toState: 'created',
    details: { roleId: id, fromRoleId: source.id },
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
  const addedKeys = (keys ?? []).filter((key) => !role.permissions.includes(key))
  if (!(await holdsHere(stx, addedKeys))) return refused(null, 'permission_not_held')
  if (removed.length > 0 && !(await mayTakeOutOf(stx, role))) {
    return refused(null, 'permission_denied')
  }
  const renamed = command.name !== undefined && command.name !== role.name
  // The three default names stay as Restro ships them (#366).
  if (renamed && editableDefault) return refused(null, 'role_read_only')
  if (renamed && (await roleNameTaken(stx, command.name ?? '', role.id))) {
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
  await stx.log({
    kind: 'role.changed',
    toState: 'updated',
    details: {
      roleId: role.id,
      renamed,
      holdsCount: after.length,
      ...listDetails('holds', after),
      ...listDetails('added', added),
      ...listDetails('removed', removed),
    },
  })
  return accepted(null, { details: { roleId: role.id } })
}

/**
 * `role.reset`: puts a default role back as Restro ships it (#366), no longer marked as edited, so
 * a permission shipped later reaches it.
 * The Owner role is never edited, so there is nothing to reset on it.
 */
export async function resetRole(
  stx: ServiceTx,
  command: { readonly roleId: string },
): Promise<ServiceResult> {
  const roleId = await roleIdOf(stx, command.roleId)
  const { roles: found } = await lockStaffRows(stx, roleId === null ? [] : [roleId])
  const role = liveRoleHere(stx, roleId === null ? undefined : found.get(roleId))
  if (role === null) return refused(null, 'role_missing')
  if (role.kind === null || !isEditable(role)) return refused(null, 'role_read_only')

  const before = roleHolds(role)
  const keys = [...shippedRole(role.kind as ShippedRole).permissions]
  const after = oldPermissionsOfRoles([{ kind: role.kind, keys }])
  const added = after.filter((permission) => !before.includes(permission))
  const removed = before.filter((permission) => !after.includes(permission))
  // Nobody hands out what they don't hold, or takes from somebody who holds more, by a reset.
  const addedKeys = keys.filter((key) => !role.permissions.includes(key))
  if (!(await holdsHere(stx, addedKeys))) return refused(null, 'permission_not_held')
  if (removed.length > 0 && !(await mayTakeOutOf(stx, role))) {
    return refused(null, 'permission_denied')
  }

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
  await stx.log({
    kind: 'role.changed',
    toState: 'reset',
    details: {
      roleId: role.id,
      holdsCount: after.length,
      ...listDetails('holds', after),
      ...listDetails('added', added),
      ...listDetails('removed', removed),
    },
  })
  return accepted(null, { details: { roleId: role.id } })
}

/** `role.archive`: retires a venue's own role nobody holds any more. */
export async function archiveRole(
  stx: ServiceTx,
  command: { readonly roleId: string },
): Promise<ServiceResult> {
  const { roles: found } = await lockStaffRows(stx, [command.roleId])
  const role = liveRoleHere(stx, found.get(command.roleId))
  if (role === null) return refused(null, 'role_missing')
  if (defaultKindOf(role.kind) !== null) return refused(null, 'role_read_only')
  const [held] = await stx.tx
    .select({ id: roleAssignments.id })
    .from(roleAssignments)
    .where(and(eq(roleAssignments.roleId, role.id), isNull(roleAssignments.endedAt)))
    .limit(1)
  const [onTablet] = await stx.tx
    .select({ id: sharedDevices.id })
    .from(sharedDevices)
    .where(and(eq(sharedDevices.roleId, role.id), isNull(sharedDevices.revokedAt)))
    .limit(1)
  if (held !== undefined || onTablet !== undefined) return refused(null, 'role_in_use')
  await stx.tx
    .update(roles)
    .set({
      archivedAt: stx.now,
      version: role.version + 1,
      updatedAt: stx.now,
      ...stx.provenance,
    })
    .where(eq(roles.id, role.id))
  await stx.log({ kind: 'role.changed', toState: 'archived', details: { roleId: role.id } })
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
  if (role === null) return refused(null, 'role_missing')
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
  await assignHere(stx, id, role)
  await stx.log({ kind: 'staff.changed', toState: 'added', details: { staffMemberId: id } })
  await stx.log({
    kind: 'assignment.changed',
    toState: 'assigned',
    details: { staffMemberId: id, roleId: role.id },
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
    reachesIdentity: true,
  })
  if (!found.ok) return found.result
  if (found.member.displayName === command.displayName) {
    return accepted(null, { details: { staffMemberId: found.member.id } })
  }
  await stx.tx
    .update(staffMembers)
    .set({ displayName: command.displayName, ...stx.provenance })
    .where(eq(staffMembers.id, found.member.id))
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
  if (role === null) return refused(null, 'role_missing')
  const member = members.get(command.staffMemberId)
  if (member === undefined || member.archivedAt !== null) return refused(null, 'staff_missing')
  if (!(await holdsHere(stx, role.permissions))) return refused(null, 'permission_not_held')
  const assignments = await assignmentsOf(stx, member.id)
  if (!(await mayManage(stx, assignments, 'people.give_role'))) {
    return refused(null, 'permission_denied')
  }

  const current = assignments.get(stx.venueId)
  if (current?.roleId === role.id) return accepted(null, { details: { staffMemberId: member.id } })
  await endAssignments(stx, member.id, stx.venueId)
  await assignHere(stx, member.id, role)
  await stx.log({
    kind: 'assignment.changed',
    toState: 'assigned',
    details: {
      staffMemberId: member.id,
      roleId: role.id,
      ...(current === undefined ? {} : { fromRoleId: current.roleId }),
    },
  })
  return accepted(null, { details: { staffMemberId: member.id } })
}

/**
 * True when this person's work at this venue has ended already, so asking again is the same
 * removal: accepted, with nothing left to write (#1252). `forGood`: they left the organisation;
 * whoever runs it may have removed them from a venue they never worked at, and may ask again there.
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
  return endedHere || runsOrganisation(stx.tx, stx.tenantId, stx.actor)
}

/** Stops the shared devices (locked already) and logs each at its own venue. */
async function stopDevices(stx: ServiceTx, deviceIds: readonly string[]): Promise<number> {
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
async function leaveAlertLists(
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

/**
 * Every live venue of the organisation, locked before any person's row, or null when two commands
 * begun at two venues wait for each other: this one gives way and is asked again. A sign-in may be
 * marking a device, adding a phone or being ticked for alerts at any venue, and each of those holds
 * its venue's row.
 */
async function lockAllVenues(stx: ServiceTx): Promise<string[] | null> {
  try {
    return await lockLiveVenuesOf(stx)
  } catch (error) {
    if (postgresCode(error) === DEADLOCK) return null
    throw error
  }
}

/** What an account lost here, as the Log and the answer say it. */
interface AccountEnded {
  readonly signIn: 'none' | 'ended' | 'kept'
  readonly phonesEnded: number
  readonly alertListsLeft: number
  readonly devicesStopped: number
}

/**
 * Ends what an account has in the whole organisation (#1252): its installed devices, its place on
 * every venue's alert list, and the browsers it shares (locked already), whatever roles the person
 * had (D212). Called once the person's row says they left, or that the account isn't theirs.
 */
async function endAccountHere(
  stx: ServiceTx,
  account: StaffAccount | null,
  venueIds: readonly string[],
  devices: readonly string[],
): Promise<AccountEnded> {
  if (account === null) {
    return { signIn: 'none', phonesEnded: 0, alertListsLeft: 0, devicesStopped: 0 }
  }
  return {
    signIn: (await membershipIsEnded(stx, account)) ? 'ended' : 'kept',
    phonesEnded: await endPhonesOf(stx, account.userId),
    alertListsLeft: await leaveAlertLists(stx, venueIds, account.userId),
    devicesStopped: await stopDevices(stx, devices),
  }
}

/** True for somebody with a role for the whole organisation. */
async function worksEverywhere(stx: ServiceTx, staffMemberId: string): Promise<boolean> {
  return (await rolesHeld(stx.tx, staffMemberId)).some(({ venueId }) => venueId === null)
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
  const everywhere = await worksEverywhere(stx, command.staffMemberId)
  const devices =
    account === null || everywhere ? [] : await markedDevicesOf(stx, account.userId, true)
  const found = await manageableMember(stx, command.staffMemberId, {
    key: 'people.remove',
    deviceIds: devices,
  })
  if (!found.ok) {
    return (await leftBefore(stx, command.staffMemberId, false))
      ? accepted(null, { details: { staffMemberId: command.staffMemberId } })
      : found.result
  }
  // Linked to another account, or given a role for the whole organisation, while this waited for
  // the person's row: asked again, it reads both.
  if (found.member.userId !== (account?.userId ?? null)) return refused(null, 'busy')
  if ((await worksEverywhere(stx, found.member.id)) !== everywhere) return refused(null, 'busy')
  const current = found.assignments.get(stx.venueId)
  await endAssignments(stx, found.member.id, stx.venueId)
  const alertListsLeft =
    account === null || everywhere ? 0 : await leaveAlertLists(stx, [stx.venueId], account.userId)
  const devicesStopped = await stopDevices(stx, devices)
  await stx.log({
    kind: 'assignment.changed',
    toState: 'ended',
    details: {
      staffMemberId: found.member.id,
      roleId: current?.roleId ?? null,
      alertListsLeft,
      devicesStopped,
    },
  })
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
 * good from the venue of their last role, or from any venue by whoever runs the organisation.
 */
export async function archiveStaff(
  stx: ServiceTx,
  command: { readonly staffMemberId: string },
): Promise<ServiceResult> {
  const venueIds = await lockAllVenues(stx)
  if (venueIds === null) return refused(null, 'busy')
  const owners = await holdOwners(stx, command.staffMemberId)
  const account = await accountOfStaff(stx, command.staffMemberId)
  const devices = account === null ? [] : await markedDevicesOf(stx, account.userId, false)
  const found = await manageableMember(stx, command.staffMemberId, {
    key: 'people.remove',
    deviceIds: devices,
    forGood: true,
    endsAccess: true,
  })
  if (!found.ok) {
    return (await leftBefore(stx, command.staffMemberId, true))
      ? accepted(null, { details: { staffMemberId: command.staffMemberId } })
      : found.result
  }
  const { member } = found
  const held = await rolesHeld(stx.tx, member.id)
  await stx.tx
    .update(staffMembers)
    .set({
      archivedAt: stx.now,
      pinHmac: null,
      pinSealed: null,
      pinSetAt: null,
      retainUntil: recordRetainUntil(stx.now),
      ...stx.provenance,
    })
    .where(eq(staffMembers.id, member.id))
  const endedRoles = await endAssignments(stx, member.id, null)
  if (await owners.lastOneGone()) return refused(null, 'last_owner')
  await logRolesEnded(stx, venueIds, member.id, held, endedRoles)
  const ended = await endAccountHere(stx, account, venueIds, devices)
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
  const venueIds = replaced ? await lockAllVenues(stx) : []
  if (venueIds === null) return refused(null, 'busy')
  const owners = replaced ? await holdOwners(stx, command.staffMemberId) : null
  // Whoever gives an account to a person waits here for the others doing it, so the check below
  // that nobody else has it can't be overtaken.
  if (command.userId !== null && stx.rows.claim('organization', [stx.tenantId]).length > 0) {
    await lockOrganizationRow(stx.tx, stx.tenantId)
  }
  const devices = replaced ? await markedDevicesOf(stx, account.userId, false) : []
  const found = await manageableMember(stx, command.staffMemberId, {
    key: 'people.phone',
    deviceIds: devices,
    endsAccess: true,
  })
  if (!found.ok) return found.result
  const { member } = found
  // Linked or unlinked while this waited for the person's row: asked again, it reads both.
  if (member.userId !== (account?.userId ?? null)) return refused(null, 'busy')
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
  const ended = replaced ? await endAccountHere(stx, account, venueIds, devices) : null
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

/** `pin.reset` ("New PIN"): Restro draws another PIN for the person. */
export async function resetPin(
  stx: ServiceTx,
  command: { readonly staffMemberId: string },
): Promise<ServiceResult> {
  const found = await manageableMember(stx, command.staffMemberId, {
    key: 'people.pin',
    reachesIdentity: true,
  })
  if (!found.ok) return found.result
  const { member } = found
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
  if (!written) return refused(null, 'pins_exhausted')
  await stx.log({
    kind: 'pin.changed',
    toState: member.pinHmac === null ? 'issued' : 'reset',
    details: { staffMemberId: member.id },
  })
  return accepted(null, { details: { staffMemberId: member.id } })
}

/**
 * `pin.reveal`: checks the people are this venue's staff the actor may manage and logs one reveal;
 * the worker's reveal endpoint opens their sealed PINs only after this is accepted.
 */
export async function revealPins(
  stx: ServiceTx,
  command: { readonly staffMemberIds: readonly string[] },
): Promise<ServiceResult> {
  const wanted = [...new Set(command.staffMemberIds)].sort()
  const live = await stx.tx
    .select({ id: staffMembers.id })
    .from(staffMembers)
    .where(and(inArray(staffMembers.id, wanted), isNull(staffMembers.archivedAt)))
  if (live.length !== wanted.length) return refused(null, 'staff_missing')
  for (const staffMemberId of wanted) {
    const assignments = await assignmentsOf(stx, staffMemberId)
    if (!assignments.has(stx.venueId)) return refused(null, 'staff_missing')
    if (
      !(await mayManage(stx, assignments, 'people.pin')) ||
      !(await mayReachIdentityOf(stx, staffMemberId))
    ) {
      return refused(null, 'permission_denied')
    }
  }
  await stx.log({
    kind: 'pin.revealed',
    details: {
      count: wanted.length,
      ...(wanted.length === 1 ? { staffMemberId: wanted[0] } : {}),
    },
  })
  return accepted(null, { details: { count: wanted.length } })
}

// --- shared devices ---------------------------------------------------------------------------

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
    details: { deviceId: device.id, roleId: picked.roleId },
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
    reachesIdentity: true,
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
  const assignments = await assignmentsOf(stx, member.id)
  if (!assignments.has(stx.venueId)) {
    return refused(null, 'staff_missing')
  }
  if (
    command.linkIssuedAt !== undefined &&
    member.telegramUserId !== command.telegramUserId &&
    (await personLinkSpent(stx, member.id, [...assignments.keys()], command.linkIssuedAt))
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
