// What the Staff and roles section draws (#87, plan `2026-10-27-settings-staff-roles-plan.md`),
// made from core's `readStaffSettings` and `readVenueAccess` by plain functions. Plain data, safe
// for the browser: our ids and public fields only (rule 3). No PIN, HMAC or seal is ever read.
import {
  type DEFAULT_ROLE_KINDS,
  type PinFallSettings,
  readPinFallSettings,
  readStaffSettings,
  type StaffSettings,
  type TabletRoleView,
  type TeamKey,
} from '@restro/core/service'
import { authMember, authUser } from '@restro/db'
import { eq } from 'drizzle-orm'

import { getAuthDb, getPool } from '../db'
import { signedInActor } from '../staff/acting'
import {
  isDeviceAccountEmail,
  type PendingDevice,
  pairedDeviceIdsOf,
  pendingDevicesOf,
} from '../staff/device-pairing'

/** One role of this venue: what a person's row calls it, and what a new person may be given. */
export interface StaffRoleView {
  /** What a command names it by: its id, or for a default role the venue lacks yet, its kind. */
  readonly ref: string
  readonly name: string
  readonly defaultKind: (typeof DEFAULT_ROLE_KINDS)[number] | null
  readonly people: number
  /** True when the actor holds all it does, so may give it. */
  readonly givable: boolean
}

/** What leaving would end for a person, for the words that say so (#1252). */
export interface StaffLeavingView {
  readonly id: string
  readonly name: string
  /** They have their own sign-in. */
  readonly hasAccount: boolean
  /** A venue they have or had a role at has a Telegram group, which Restro takes nobody out of. */
  readonly telegramGroup: boolean
}

/** Somebody who works at no venue. */
export interface StaffWithoutRoleView extends StaffLeavingView {
  /** Their roles for the whole organisation (Owner, Admin); none when they have no role at all. */
  readonly organizationRoles: readonly { readonly name: string; readonly kind: string | null }[]
  /** Whether the actor holds all they do, so may give them a role here. */
  readonly manageable: boolean
  /** False when the actor may not remove them for good: the row only gives a role. */
  readonly removable: boolean
}

/** One person working at the venue. */
export interface StaffPersonView extends StaffLeavingView {
  /** The roles they have at this venue, each by its `ref`. */
  readonly roleRefs: readonly string[]
  /** They hold a role for the whole organisation too: off this venue, their account keeps it all. */
  readonly everywhere: boolean
  readonly hasPin: boolean
  /** False when the person holds rights the actor doesn't: the row shows no controls. */
  readonly manageable: boolean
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
  /** The role a paired tablet holds; null on a browser marked shared. */
  readonly role: TabletRoleView | null
}

/** Everything the Staff and roles section draws. */
export interface StaffView {
  readonly venueId: string
  readonly venueName: string
  readonly roles: readonly StaffRoleView[]
  readonly people: readonly StaffPersonView[]
  /** People with no role at any venue, to give one here or remove for good. */
  readonly withoutRole: readonly StaffWithoutRoleView[]
  /** This venue has a Telegram group linked for its alerts. */
  readonly telegramGroup: boolean
  readonly accounts: readonly StaffAccountView[]
  readonly devices: readonly StaffDeviceView[]
  /** Codes made for a tablet and not used yet (#311): never the code itself. */
  readonly pendingDevices: readonly PendingDevice[]
  /** What the actor holds here of the team's permissions: each control asks for its own. */
  readonly may: readonly TeamKey[]
  /** The roles the actor may give a tablet; empty without `devices.add`. */
  readonly tabletRoles: readonly TabletRoleView[]
  /** True for Restro's team: it holds every right and never shares a device. */
  readonly operator: boolean
  /**
   * Where the PIN falls on a shared device (D141, #324): where each reservation action falls at
   * this venue, and whether the venue has reservation settings to write at all.
   */
  readonly pinFall: PinFallSettings
  /** The actor holds `booking_settings.pin` here: they may move a line of `pinFall`. */
  readonly mayMovePinFall: boolean
  /** The signed-in person's email, for the password again. */
  readonly email: string
}

/** An account of the organisation as read. */
interface AccountRow {
  readonly userId: string
  readonly name: string
  readonly email: string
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
    })
    .from(authMember)
    .innerJoin(authUser, eq(authUser.id, authMember.userId))
    .where(eq(authMember.organizationId, tenantId))
  return peopleAccounts(rows)
}

/** The section's view from the service read side. */
export async function buildStaffView(input: {
  readonly tenantId: string
  readonly venueId: string
  readonly venueName: string
  readonly settings: StaffSettings
  readonly operator: boolean
  readonly email: string
  readonly pinFall: PinFallSettings
  readonly mayMovePinFall: boolean
  readonly pendingDevices?: readonly PendingDevice[]
  readonly pairedDeviceIds?: ReadonlySet<string>
}): Promise<StaffView> {
  const { settings } = input
  const accounts = await organizationAccounts(input.tenantId)
  const count = new Map<string, number>()
  for (const person of settings.staff) {
    for (const id of person.roleIds) count.set(id, (count.get(id) ?? 0) + 1)
  }
  const roles: StaffRoleView[] = settings.roles.map((role) => ({
    ref: role.id ?? role.defaultKind ?? '',
    name: role.name,
    defaultKind: role.defaultKind,
    // The owners hold their role for the whole organisation, not at this venue.
    people:
      role.defaultKind === 'owner'
        ? settings.owners
        : role.id === null
          ? 0
          : (count.get(role.id) ?? 0),
    givable: input.operator || settings.coveredRoles.has(role.id ?? role.defaultKind ?? ''),
  }))
  const leaving = (
    person: StaffSettings['staff'][number] | StaffSettings['withoutRole'][number],
  ): StaffLeavingView => ({
    id: person.id,
    name: person.displayName,
    hasAccount: person.hasAccount,
    telegramGroup: person.telegramGroup,
  })
  const people = settings.staff.map((person): StaffPersonView => {
    const manageable = input.operator || settings.coveredPeople.has(person.id)
    return {
      ...leaving(person),
      roleRefs: person.roleIds,
      everywhere: settings.everywhere.has(person.id),
      // Only the row's PIN and eye read it, and only these have them.
      hasPin: manageable && settings.may.includes('people.pin') && person.hasPin,
      manageable,
    }
  })
  return {
    venueId: input.venueId,
    venueName: input.venueName,
    roles,
    people,
    withoutRole: settings.withoutRole.map((person) => ({
      ...leaving(person),
      organizationRoles: person.organizationRoles,
      manageable: input.operator || settings.coveredPeople.has(person.id),
      removable: person.removable,
    })),
    telegramGroup: settings.telegramGroup,
    // Names and addresses of the accounts are for whoever may add a person's phone.
    accounts:
      settings.may.includes('people.phone') && settings.may.includes('people.see')
        ? accounts
            .filter((account) => !settings.hiddenAccounts.has(account.userId))
            .map((account) => ({
              ...account,
              linkedTo: settings.accountHolders.get(account.userId) ?? null,
            }))
        : [],
    devices: settings.devices.map((device) => ({
      id: device.id,
      name: device.name,
      since: device.createdAt.toISOString(),
      isThisSession: device.isThisSession,
      paired: input.pairedDeviceIds?.has(device.id) ?? false,
      role: device.role,
    })),
    pendingDevices: settings.may.includes('devices.see') ? (input.pendingDevices ?? []) : [],
    may: settings.may,
    tabletRoles: settings.tabletRoles,
    operator: input.operator,
    pinFall: input.pinFall,
    mayMovePinFall: input.mayMovePinFall,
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
  readonly mayMovePinFall?: boolean
}): Promise<StaffView | null> {
  const actor = await signedInActor(input)
  const operator = actor.kind === 'operator'
  const read = await readStaffSettings(getPool(), {
    tenantId: input.tenantId,
    venueId: input.venueId,
    actor,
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
    operator,
    pinFall,
    mayMovePinFall: input.mayMovePinFall ?? false,
    email: input.email,
    pendingDevices,
    pairedDeviceIds,
  })
}
