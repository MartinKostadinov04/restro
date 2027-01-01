'use server'

// The Staff and roles section's server actions (#87): thin wrappers over the #72 staff commands.
// Each checks its input with Zod, finds who is asking and that the venue is theirs (`scope.ts`),
// and calls the service write path, which checks `settings.roles` and the sign-in of the last 15
// minutes again and writes the `record` Log entry. A PIN is drawn by Restro and shown only
// through `pin.reveal` (logged) and the worker's reveal endpoint: the add and new-PIN results
// carry it once, for the screen to show for 30 seconds; nothing here stores or logs it.
import { idSchema } from '@restro/core'
import {
  DEFAULT_ROLE_KINDS,
  isFreshSignIn,
  PERMISSIONS,
  PIN_FALL_ACTIONS,
} from '@restro/core/service'
import { z } from 'zod'
import { action } from '@/server/action'
import { revalidateVenueScreens } from '@/server/revalidate-venue'

import { revealConfig, revealPinsFor } from '../reveal'
import { canDeleteVenue } from '../roles'
import { requireTenant } from '../session'
import {
  type AddDeviceResult,
  addDevice,
  cancelDevice,
  deviceAccountOf,
  signOutDeviceAccount,
} from '../staff/device-pairing'
import { settleMemberships, signOutStoppedDevices } from '../staff/leaving'
import { staffServiceOptions } from '../staff/service'
import {
  INVALID,
  inSettingsScope,
  type ResultDetails,
  refusedSettings,
  runSettingsCommand,
  type SettingsResult,
  type SettingsScope,
} from './scope'

const venueId = idSchema('vn')
const staffMemberId = idSchema('sm')
const roleId = idSchema('rl')
const deviceId = idSchema('dv')
/** A role as a command names it: its id, or a default role's kind. */
const roleRef = z.union([roleId, z.enum(DEFAULT_ROLE_KINDS)])
const name = z.string().trim().min(1).max(60)

const OnPerson = z.strictObject({ venueId, staffMemberId })
const AddPerson = z.strictObject({ venueId, displayName: name, roleId: roleRef })
const RenamePerson = z.strictObject({ venueId, staffMemberId, displayName: name })
const AssignRole = z.strictObject({ venueId, staffMemberId, roleId: roleRef })
const LinkAccount = z.strictObject({
  venueId,
  staffMemberId,
  userId: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/)
    .nullable(),
})
const CopyRole = z.strictObject({
  venueId,
  fromRoleId: roleRef,
  name: z.string().trim().min(1).max(40),
})
const UpdateRole = z.strictObject({
  venueId,
  // A default role too (#366), named by its kind while the venue has no row for it yet.
  roleId: roleRef,
  name: z.string().trim().min(1).max(40).optional(),
  permissions: z.array(z.enum(PERMISSIONS)).max(PERMISSIONS.length).optional(),
})
const ResetRole = z.strictObject({ venueId, roleId: roleRef })
const OnRole = z.strictObject({ venueId, roleId })
/** One line of "Where the PIN falls" (D141, #324): one action, moved one way or the other. */
const PinFall = z.strictObject({
  venueId,
  action: z.enum(PIN_FALL_ACTIONS),
  fall: z.enum(['tap', 'pin']),
})
const MarkDevice = z.strictObject({ venueId, name: z.string().trim().min(1).max(40) })
const OnDevice = z.strictObject({ venueId, deviceId })

/** A result that may carry a PIN, for the screen to show once. */
export type PinResult =
  | {
      readonly ok: true
      readonly details: ResultDetails
      readonly staffMemberId: string
      readonly pin: string | null
    }
  | { readonly ok: false; readonly error: string }

/**
 * The PIN of one person, from the worker's reveal endpoint: it applies `pin.reveal` (the right, the
 * sign-in of the last 15 minutes and one `record` Log entry, "PIN shown") and only then opens the
 * sealed copy. Null when nothing could be shown.
 */
async function revealPin(scope: SettingsScope, id: string): Promise<string | null> {
  const reveal = revealPinsFor(revealConfig(), {
    tenantId: scope.tenantId,
    venueId: scope.venueId,
    actor: {
      userId: scope.userId,
      sessionId: scope.sessionId,
      signedInAt: scope.signedInAt,
      operator: scope.operator,
    },
  })
  return (await reveal([id])).get(id) ?? null
}

/**
 * Runs one command for a venue and refreshes the venue's pages when it was accepted. `after`: what
 * the accepted command still owes outside its transaction; a throw there answers `failed`.
 */
async function change(
  input: { readonly venueId: string },
  command: unknown,
  options: { readonly after?: (scope: SettingsScope) => Promise<void> } = {},
): Promise<SettingsResult> {
  return inSettingsScope(input.venueId, async (scope) => {
    const result = await runSettingsCommand(scope, command, {
      service: staffServiceOptions(),
    })
    if (result.ok) {
      await options.after?.(scope)
      revalidateVenueScreens(scope.venueId)
    }
    return result
  })
}

/** Adds a person with a role at this venue and a PIN, which the answer carries once. */
export async function addPersonAction(input: unknown): Promise<PinResult> {
  const parsed = AddPerson.safeParse(input)
  if (!parsed.success) return { ok: false, error: 'invalid' }
  const result = await inSettingsScope(parsed.data.venueId, async (scope) => {
    const added = await runSettingsCommand(
      scope,
      { type: 'staff.add', displayName: parsed.data.displayName, roleId: parsed.data.roleId },
      { service: staffServiceOptions() },
    )
    if (!added.ok) return added
    const id = String(added.details.staffMemberId ?? '')
    revalidateVenueScreens(scope.venueId)
    return {
      ok: true,
      details: added.details,
      staffMemberId: id,
      pin: await revealPin(scope, id),
    } as const
  })
  return result as PinResult
}

/** Shows a person's PIN again (`pin.reveal`, logged). */
export async function revealPinAction(input: unknown): Promise<PinResult> {
  const parsed = OnPerson.safeParse(input)
  if (!parsed.success) return { ok: false, error: 'invalid' }
  const result = await inSettingsScope(parsed.data.venueId, async (scope) => {
    // The worker refuses a stale sign-in without saying why: ask for the password here.
    if (!isFreshSignIn(scope.signedInAt, new Date())) {
      return { ok: false, error: 'sign_in_again' } as const
    }
    const pin = await revealPin(scope, parsed.data.staffMemberId)
    return pin === null
      ? ({ ok: false, error: 'pin_unavailable' } as const)
      : ({ ok: true, details: {}, staffMemberId: parsed.data.staffMemberId, pin } as const)
  })
  return result as PinResult
}

/** Gives a person another PIN; the old one stops at once and the new one comes back once. */
export async function newPinAction(input: unknown): Promise<PinResult> {
  const parsed = OnPerson.safeParse(input)
  if (!parsed.success) return { ok: false, error: 'invalid' }
  const result = await inSettingsScope(parsed.data.venueId, async (scope) => {
    const done = await runSettingsCommand(
      scope,
      { type: 'pin.reset', staffMemberId: parsed.data.staffMemberId },
      { service: staffServiceOptions() },
    )
    if (!done.ok) return done
    revalidateVenueScreens(scope.venueId)
    return {
      ok: true,
      details: done.details,
      staffMemberId: parsed.data.staffMemberId,
      pin: await revealPin(scope, parsed.data.staffMemberId),
    } as const
  })
  return result as PinResult
}

/** Renames a person. */
export async function renamePersonAction(input: unknown): Promise<SettingsResult> {
  const parsed = RenamePerson.safeParse(input)
  if (!parsed.success) return INVALID
  const { venueId: venue, ...rest } = parsed.data
  return change({ venueId: venue }, { type: 'staff.rename', ...rest })
}

/** Gives a person another role at this venue. */
export async function assignRoleAction(input: unknown): Promise<SettingsResult> {
  const parsed = AssignRole.safeParse(input)
  if (!parsed.success) return INVALID
  const { venueId: venue, ...rest } = parsed.data
  return change({ venueId: venue }, { type: 'staff.assign', ...rest })
}

/**
 * The person no longer works at this venue (they keep other venues). A browser of theirs that was
 * this venue's shared device is signed out (#1252); their own sign-ins stay.
 */
export async function removeFromVenueAction(input: unknown): Promise<SettingsResult> {
  const parsed = OnPerson.safeParse(input)
  if (!parsed.success) return INVALID
  return change(
    parsed.data,
    { type: 'staff.unassign', staffMemberId: parsed.data.staffMemberId },
    { after: (scope) => signOutStoppedDevices(scope.tenantId) },
  )
}

/**
 * The person leaves the organisation (D141, #1252): every venue, their PIN, and what their own
 * account has here, all ended by the command; then they are signed out. When that last part fails
 * the answer is `failed` though they are already out, and removing them again finishes it.
 */
export async function removeForGoodAction(input: unknown): Promise<SettingsResult> {
  const parsed = OnPerson.safeParse(input)
  if (!parsed.success) return INVALID
  return change(
    parsed.data,
    { type: 'staff.archive', staffMemberId: parsed.data.staffMemberId },
    { after: (scope) => settleMemberships(scope.tenantId) },
  )
}

/**
 * Links a person to an account of the organisation (their own phone), or unlinks. The account they
 * had until then ends here as if its person had left (#1252), and is signed out; `signIn` in the
 * answer says so. An account linked again is a member again.
 */
export async function linkAccountAction(input: unknown): Promise<SettingsResult> {
  const parsed = LinkAccount.safeParse(input)
  if (!parsed.success) return INVALID
  const { venueId: venue, ...rest } = parsed.data
  return change(
    { venueId: venue },
    { type: 'staff.link_account', ...rest },
    { after: (scope) => settleMemberships(scope.tenantId) },
  )
}

/** Makes a venue's own role from a default role or another of its own. */
export async function copyRoleAction(input: unknown): Promise<SettingsResult> {
  const parsed = CopyRole.safeParse(input)
  if (!parsed.success) return INVALID
  const { venueId: venue, ...rest } = parsed.data
  return change({ venueId: venue }, { type: 'role.copy', ...rest })
}

/**
 * Changes what a role may do, and renames a venue's own role. The venue's Staff and Manager roles
 * are ticked here in place (#366); the Owner role and the three default names are refused by the
 * command itself (`role_read_only`).
 */
export async function updateRoleAction(input: unknown): Promise<SettingsResult> {
  const parsed = UpdateRole.safeParse(input)
  if (!parsed.success) return INVALID
  const { venueId: venue, ...rest } = parsed.data
  return change({ venueId: venue }, { type: 'role.update', ...rest })
}

/** Puts a default role back as Restro ships it (#366). */
export async function resetRoleAction(input: unknown): Promise<SettingsResult> {
  const parsed = ResetRole.safeParse(input)
  if (!parsed.success) return INVALID
  const { venueId: venue, roleId: role } = parsed.data
  return change({ venueId: venue }, { type: 'role.reset', roleId: role })
}

/**
 * Moves one reservation action to one tap or behind a PIN (D141, #324). `settings.reservations`,
 * so it needs the person's own sign-in; a venue with no reservation settings yet is refused
 * `settings_missing`, which the screen says in words rather than writing a turn time nobody chose.
 */
export const setPinFallAction = action(
  {
    permission: 'booking_settings.pin',
    input: PinFall,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> => {
    const { venueId: venue, action, fall } = input
    return change(
      { venueId: venue },
      { type: 'reservation_settings.set', pinActions: { [action]: fall } },
    )
  },
)

/** Retires a venue's own role nobody holds. */
export async function archiveRoleAction(input: unknown): Promise<SettingsResult> {
  const parsed = OnRole.safeParse(input)
  if (!parsed.success) return INVALID
  return change(parsed.data, { type: 'role.archive', roleId: parsed.data.roleId })
}

/** Makes this browser a shared device (a venue's own account only: the core refuses Restro's team). */
export async function markSharedDeviceAction(input: unknown): Promise<SettingsResult> {
  const parsed = MarkDevice.safeParse(input)
  if (!parsed.success) return INVALID
  return change(parsed.data, { type: 'device.mark_shared', name: parsed.data.name })
}

/** True when the signed-in person owns the organisation (pairing a tablet is the owner's, #311). */
async function isOwner(): Promise<boolean> {
  return canDeleteVenue((await requireTenant()).organization.role)
}

/**
 * Stops a device being shared; done from another session. Either kind is signed out at its next
 * request. A tablet paired with a code is the owner's to remove (#311), and its account's sessions
 * go with it. A browser marked shared loses its own session alone (#1252): the account on it is a
 * person's, who stays signed in everywhere else.
 */
export async function revokeSharedDeviceAction(input: unknown): Promise<SettingsResult> {
  const parsed = OnDevice.safeParse(input)
  if (!parsed.success) return INVALID
  return inSettingsScope(parsed.data.venueId, async (scope) => {
    const account = await deviceAccountOf(scope.tenantId, parsed.data.deviceId)
    if (account !== null && !(await isOwner())) return { ok: false, error: 'owner_only' }
    const result = await runSettingsCommand(
      scope,
      { type: 'device.revoke', deviceId: parsed.data.deviceId },
      { service: staffServiceOptions() },
    )
    if (result.ok) {
      if (account !== null) await signOutDeviceAccount(account)
      await signOutStoppedDevices(scope.tenantId)
      revalidateVenueScreens(scope.venueId)
    }
    return result
  })
}

/**
 * "Add a device" (D153, #311): a one-time code for a tablet, shown once, valid five minutes. The
 * owner's own sign-in of the last 15 minutes; nothing here stores or logs the code.
 */
export async function addDeviceAction(input: unknown): Promise<AddDeviceResult> {
  const parsed = MarkDevice.safeParse(input)
  if (!parsed.success) return { ok: false, error: 'invalid' }
  let added: AddDeviceResult = { ok: false, error: 'failed' }
  const result = await inSettingsScope(
    parsed.data.venueId,
    async (scope): Promise<SettingsResult> => {
      if (!(await isOwner())) return { ok: false, error: 'owner_only' }
      added = await addDevice(scope, parsed.data.name)
      if (!added.ok) return { ok: false, error: added.error }
      revalidateVenueScreens(scope.venueId)
      return { ok: true, details: {} }
    },
  )
  return result.ok ? added : { ok: false, error: result.error }
}

/** Takes back a code no tablet has used yet. */
export async function cancelDeviceCodeAction(input: unknown): Promise<SettingsResult> {
  const parsed = OnDevice.safeParse(input)
  if (!parsed.success) return INVALID
  return inSettingsScope(parsed.data.venueId, async (scope) => {
    if (!(await isOwner())) return { ok: false, error: 'owner_only' }
    const result = await cancelDevice(scope, parsed.data.deviceId)
    if (result.ok) revalidateVenueScreens(scope.venueId)
    return result
  })
}
