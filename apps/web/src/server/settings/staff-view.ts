// What the Staff and roles section draws (#87, plan `2026-10-27-settings-staff-roles-plan.md`),
// made from core's `readStaffSettings` and `readVenueAccess` by plain functions. Plain data, safe
// for the browser: our ids and public fields only (rule 3). No PIN, HMAC or seal is ever read.
import {
  DEFAULT_ROLE_KINDS,
  DEFAULT_ROLE_PERMISSIONS,
  type Permission,
  type PinFallSettings,
  readPinFallSettings,
  readStaffSettings,
  type StaffSettings,
} from '@restro/core/service'
import { authMember, authUser } from '@restro/db'
import { eq } from 'drizzle-orm'

import { getAuthDb, getPool } from '../db'
import { canDeleteVenue, canManageIntegration } from '../roles'
import {
  isDeviceAccountEmail,
  type PendingDevice,
  pairedDeviceIdsOf,
  pendingDevicesOf,
} from '../staff/device-pairing'
import { isOperator } from '../staff/service'

/** One role as the screen draws it. */
export interface StaffRoleView {
  /** What a command names it by: its id, or for a default role the venue lacks yet, its kind. */
  readonly ref: string
  readonly name: string
  readonly defaultKind: (typeof DEFAULT_ROLE_KINDS)[number] | null
  /** The Owner role only: it holds every ability and nothing comes off it (#366). */
  readonly readOnly: boolean
  readonly permissions: readonly Permission[]
  /** A default role the venue has ticked itself: Reset puts back what Restro ships (#366). */
  readonly edited: boolean
  /** Abilities Restro added after the venue's edit: unticked, and marked as new (#366). */
  readonly newPermissions: readonly Permission[]
  /** What this default role holds as Restro ships it, for the Reset confirm; empty on own roles. */
  readonly shipped: readonly Permission[]
  readonly people: number
}

/** What leaving would end for a person, for the words that say so (#1252). */
export interface StaffLeavingView {
  readonly id: string
  readonly name: string
  /** The account linked, or null. */
  readonly accountId: string | null
  /** The account is an owner's or admin's of the organisation: leaving ends nothing of it. */
  readonly accountKept: boolean
  /** A venue they have or had a role at has a Telegram group, which Restro takes nobody out of. */
  readonly telegramGroup: boolean
}

/** One person working at the venue. */
export interface StaffPersonView extends StaffLeavingView {
  /** The role's `ref`. */
  readonly roleRef: string
  readonly hasPin: boolean
  /** False when the person holds rights the actor doesn't: the row shows no controls. */
  readonly manageable: boolean
  /** The role the actor would need to manage this person (for the line under the name). */
  readonly neededRole: string | null
}

/** An account of the organisation a person can be linked to. */
export interface StaffAccountView {
  readonly userId: string
  readonly name: string
  readonly email: string
  /** The person it is linked to already, or null. */
  readonly linkedTo: string | null
}

/** A shared device of the venue. */
export interface StaffDeviceView {
  readonly id: string
  readonly name: string
  readonly since: string
  readonly isThisSession: boolean
  /** Paired with a one-time code (#311), rather than a staff account's browser marked shared. */
  readonly paired: boolean
}

/** Everything the Staff and roles section draws. */
export interface StaffView {
  readonly venueId: string
  readonly venueName: string
  readonly roles: readonly StaffRoleView[]
  readonly people: readonly StaffPersonView[]
  /** People with no role at any venue whom the actor may remove for good, or give a role here. */
  readonly withoutRole: readonly StaffLeavingView[]
  /** This venue has a Telegram group linked for its alerts. */
  readonly telegramGroup: boolean
  readonly accounts: readonly StaffAccountView[]
  readonly devices: readonly StaffDeviceView[]
  /** Codes made for a tablet and not used yet (#311): never the code itself. */
  readonly pendingDevices: readonly PendingDevice[]
  /** True for the organisation's owner, who adds and removes paired tablets (#311). */
  readonly canPairDevices: boolean
  /** What the actor holds: a tick the actor doesn't hold can't be given. */
  readonly held: readonly Permission[]
  /** True for Restro's admin team: it may give any right and never shares a device. */
  readonly operator: boolean
  /**
   * Where the PIN falls on a shared device (D141, #324): where each reservation action falls at
   * this venue, and whether the venue has reservation settings to write at all.
   */
  readonly pinFall: PinFallSettings
  /** The signed-in person's email, for the password again. */
  readonly email: string
}

/** An account of the organisation as read. */
interface AccountRow {
  readonly userId: string
  readonly name: string
  readonly email: string
  readonly role: string
}

/**
 * The people's accounts among the organisation's, by name: a paired tablet's own account (#311) is
 * a device's, never a person's, so it is in no list of people, no count and no picker.
 */
export function peopleAccounts(rows: readonly AccountRow[]): AccountRow[] {
  return rows
    .filter((row) => !isDeviceAccountEmail(row.email))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

/** The people's accounts of the organisation, by name. */
async function organizationAccounts(tenantId: string): Promise<AccountRow[]> {
  const rows = await getAuthDb()
    .select({
      userId: authUser.id,
      name: authUser.name,
      email: authUser.email,
      role: authMember.role,
    })
    .from(authMember)
    .innerJoin(authUser, eq(authUser.id, authMember.userId))
    .where(eq(authMember.organizationId, tenantId))
  return peopleAccounts(rows)
}

/** The default role that holds everything `needed` does, lowest first, or null if none does. */
function coveringRole(
  needed: readonly Permission[],
  roles: readonly StaffRoleView[],
): string | null {
  for (const kind of DEFAULT_ROLE_KINDS) {
    const role = roles.find((candidate) => candidate.defaultKind === kind)
    if (role !== undefined && needed.every((permission) => role.permissions.includes(permission))) {
      return role.name
    }
  }
  return null
}

/** The section's view from the service read side. */
export async function buildStaffView(input: {
  readonly tenantId: string
  readonly venueId: string
  readonly venueName: string
  readonly settings: StaffSettings
  readonly held: readonly Permission[]
  readonly operator: boolean
  readonly email: string
  readonly pinFall: PinFallSettings
  readonly pendingDevices?: readonly PendingDevice[]
  readonly pairedDeviceIds?: ReadonlySet<string>
  readonly canPairDevices?: boolean
}): Promise<StaffView> {
  const { settings } = input
  const count = new Map<string, number>()
  for (const person of settings.staff) {
    count.set(person.roleId, (count.get(person.roleId) ?? 0) + 1)
  }
  const accounts = await organizationAccounts(input.tenantId)
  const owners = accounts.filter((account) => canDeleteVenue(account.role)).length
  const roles: StaffRoleView[] = settings.roles.map((role) => ({
    ref: role.id ?? role.defaultKind ?? '',
    name: role.name,
    defaultKind: role.defaultKind,
    readOnly: role.readOnly,
    permissions: role.permissions,
    edited: role.edited,
    newPermissions: role.newPermissions,
    shipped: role.defaultKind === null ? [] : [...DEFAULT_ROLE_PERMISSIONS[role.defaultKind]],
    // The owners are the organisation's own accounts, not staff rows, so the Owner role counts them.
    people:
      role.defaultKind === 'owner' ? owners : role.id === null ? 0 : (count.get(role.id) ?? 0),
  }))
  const linkedTo = new Map<string, string>()
  for (const person of [...settings.staff, ...settings.withoutRole]) {
    if (person.accountUserId !== null) linkedTo.set(person.accountUserId, person.displayName)
  }
  // `canManageIntegration` is "an owner or admin", the roles core's leaving leaves alone.
  const kept = new Set(
    accounts.flatMap((account) => (canManageIntegration(account.role) ? [account.userId] : [])),
  )
  const leaving = (person: StaffSettings['withoutRole'][number]): StaffLeavingView => ({
    id: person.id,
    name: person.displayName,
    accountId: person.accountUserId,
    accountKept: person.accountUserId !== null && kept.has(person.accountUserId),
    telegramGroup: person.telegramGroup,
  })
  const held = new Set(input.held)
  const people = settings.staff.map((person): StaffPersonView => {
    const role = roles.find((candidate) => candidate.ref === person.roleId)
    const needs = role?.permissions ?? []
    const manageable = input.operator || needs.every((permission) => held.has(permission))
    return {
      ...leaving(person),
      roleRef: person.roleId,
      hasPin: person.hasPin,
      manageable,
      neededRole: manageable ? null : coveringRole(needs, roles),
    }
  })
  return {
    venueId: input.venueId,
    venueName: input.venueName,
    roles,
    people,
    withoutRole: settings.withoutRole.map(leaving),
    telegramGroup: settings.telegramGroup,
    accounts: accounts.map(({ role: _role, ...account }) => ({
      ...account,
      linkedTo: linkedTo.get(account.userId) ?? null,
    })),
    devices: settings.devices.map((device) => ({
      id: device.id,
      name: device.name,
      since: device.createdAt.toISOString(),
      isThisSession: device.isThisSession,
      paired: input.pairedDeviceIds?.has(device.id) ?? false,
    })),
    pendingDevices: input.pendingDevices ?? [],
    canPairDevices: input.canPairDevices ?? false,
    held: input.held,
    operator: input.operator,
    pinFall: input.pinFall,
    email: input.email,
  }
}

/** The section's view for the signed-in person, or null when it can't be read. */
export async function loadStaffView(input: {
  readonly tenantId: string
  readonly venueId: string
  readonly venueName: string
  readonly userId: string
  readonly sessionId: string
  readonly email: string
  readonly held: readonly Permission[]
  /** The person's role in the organisation: its owner pairs tablets (#311). */
  readonly role: string
}): Promise<StaffView | null> {
  const operator = await isOperator(input.userId)
  const read = await readStaffSettings(getPool(), {
    tenantId: input.tenantId,
    venueId: input.venueId,
    actor: operator
      ? { kind: 'operator', userId: input.userId }
      : { kind: 'user', userId: input.userId, sessionId: input.sessionId },
  }).catch(() => null)
  if (read === null || !read.ok) return null
  const [pinFall, pendingDevices, pairedDeviceIds] = await Promise.all([
    readPinFallSettings(getPool(), { tenantId: input.tenantId, venueId: input.venueId }),
    pendingDevicesOf(input.tenantId, input.venueId),
    pairedDeviceIdsOf(input.tenantId, input.venueId),
  ])
  return buildStaffView({
    tenantId: input.tenantId,
    venueId: input.venueId,
    venueName: input.venueName,
    settings: read.settings,
    held: input.held,
    operator,
    pinFall,
    email: input.email,
    pendingDevices,
    pairedDeviceIds,
    canPairDevices: canDeleteVenue(input.role),
  })
}
