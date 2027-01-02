'use server'

// The Staff and roles section's server actions (#87): thin wrappers over the #72 staff commands.
// Each names the one permission it asks (`action`), finds that the venue is theirs (`scope.ts`),
// and calls the service write path, which asks the same permission and the sign-in of the last 15
// minutes again and writes the `record` Log entry. A PIN is drawn by Restro and shown only
// through `pin.reveal` (logged) and the worker's reveal endpoint: the add and new-PIN results
// carry it once, for the screen to show for 30 seconds; nothing here stores or logs it.
import { idSchema } from '@restro/core'
import {
  DEFAULT_ROLE_KINDS,
  MAX_REVEALED_PINS,
  type PersonPermissions,
  type PhoneCodeState,
  PIN_FALL_ACTIONS,
  readPersonPermissions,
  readPhoneCodeState,
  readTeamRoles,
  TabletRoleSchema,
  TICKABLE_PERMISSIONS,
} from '@restro/core/service'
import { z } from 'zod'
import { action, type Refusal } from '@/server/action'
import { revalidateVenueScreens } from '@/server/revalidate-venue'

import { standingToShow } from '../composer/access'
import { getPool } from '../db'
import { heldAt } from '../held-keys'
import { revealConfig, revealPinsFor } from '../reveal'
import { signedInActor } from '../staff/acting'
import {
  type AddDeviceResult,
  addDevice,
  cancelDevice,
  deviceAccountOf,
  signOutDeviceAccount,
} from '../staff/device-pairing'
import { settleMemberships, signOutStoppedDevices } from '../staff/leaving'
import {
  cancelPhoneCode,
  dropEndedSignIns,
  endOwnPhone,
  type IssuedPhoneCode,
  issuePhoneCode,
} from '../staff/own-phones'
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

/** How many phones the person agreed to end with a change (`phones_would_end`). */
const endsPhones = z.int().nonnegative().max(10_000).optional()

const OnPerson = z.strictObject({ venueId, staffMemberId })
const LeavingPerson = z.strictObject({ venueId, staffMemberId, endsPhones })
const OnPhone = z.strictObject({ venueId, phoneId: idSchema('pn') })
const OnPhoneCode = z.strictObject({ venueId, codeId: idSchema('pc') })
const AddPerson = z.strictObject({ venueId, displayName: name, roleId: roleRef })
const RenamePerson = z.strictObject({ venueId, staffMemberId, displayName: name })
/** Where a role is given or ended: every venue of the organisation, or these. */
const where = z.union([z.literal('organization'), z.array(venueId).min(1).max(200)])
const GiveRole = z.strictObject({ venueId, staffMemberId, roleId: roleRef, where, endsPhones })
const EndRole = z.strictObject({ venueId, staffMemberId, roleId, where, endsPhones })
const NewPins = z.strictObject({
  venueId,
  staffMemberIds: z.array(staffMemberId).min(1).max(MAX_REVEALED_PINS),
})
const DuplicateRole = z.strictObject({
  venueId,
  fromRoleId: roleRef,
  name: z.string().trim().min(1).max(40),
})
const tick = z.array(z.enum(TICKABLE_PERMISSIONS as [string, ...string[]])).max(500)
const SaveRole = z.strictObject({
  venueId,
  // A default role too, named by its kind while the venue has no row for it yet.
  roleId: roleRef,
  version: z.int().positive(),
  name: z.string().trim().min(1).max(40).optional(),
  add: tick,
  remove: tick,
  exactly: z.literal(true).optional(),
  endsPhones,
})
const ResetRole = z.strictObject({ venueId, roleId: roleRef, endsPhones })
const OnRole = z.strictObject({ venueId, roleId })
/** One line of "Where the PIN falls" (D141, #324): one action, moved one way or the other. */
const PinFall = z.strictObject({
  venueId,
  action: z.enum(PIN_FALL_ACTIONS),
  fall: z.enum(['tap', 'pin']),
})
const MarkDevice = z.strictObject({ venueId, name: z.string().trim().min(1).max(40) })
const OnDevice = z.strictObject({ venueId, deviceId })
const AddTablet = z.strictObject({
  venueId,
  name: z.string().trim().min(1).max(40),
  roleId: TabletRoleSchema.optional(),
})
const SetTabletRole = z.strictObject({ venueId, deviceId, roleId: TabletRoleSchema })

/** The refusals of the actions that answer a PIN or a code, as every other change says them. */
const refusedPin = (why: readonly Refusal[]) => refusedSettings(why) as PinResult
/** A PIN that may not be shown answers as one that could not be read, whatever the reason. */
const refusedReveal = (why: readonly Refusal[]): PinResult => {
  const said = refusedPin(why)
  const kept = ['sign_in_again', 'venue_missing', 'invalid', 'failed']
  return said.ok || kept.includes(said.error) ? said : { ok: false, error: 'pin_unavailable' }
}
/** A tablet's code has its own word for a role that doesn't include it (`err.owner_only`). */
const refusedCode = (why: readonly Refusal[]) =>
  (why.includes('not_allowed')
    ? { ok: false, error: 'owner_only' }
    : refusedSettings(why)) as AddDeviceResult & SettingsResult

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
async function revealPins(scope: SettingsScope, ids: readonly string[]) {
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
  return reveal(ids)
}

async function revealPin(scope: SettingsScope, id: string): Promise<string | null> {
  return (await revealPins(scope, [id])).get(id) ?? null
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
      if (result.details.ownPhonesEnded !== undefined) await dropEndedSignIns()
      revalidateVenueScreens(scope.venueId)
    }
    return result
  })
}

/**
 * Adds a person with a role at this venue and a PIN, which the answer carries once. The command asks
 * `people.give_role` too: the role comes with the person.
 */
export const addPersonAction = action(
  {
    permission: 'people.edit',
    input: AddPerson,
    venue: (input) => input.venueId,
    refused: refusedPin,
    event: 'owner_settings_action_failed',
  },
  async ({ input }) => {
    const result = await inSettingsScope(input.venueId, async (scope) => {
      const added = await runSettingsCommand(
        scope,
        { type: 'staff.add', displayName: input.displayName, roleId: input.roleId },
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
  },
)

/** Shows a person's PIN again (`pin.reveal`, logged). */
export const revealPinAction = action(
  {
    permission: 'people.pin',
    input: OnPerson,
    venue: (input) => input.venueId,
    refused: refusedReveal,
    event: 'owner_settings_action_failed',
  },
  async ({ input }) => {
    const result = await inSettingsScope(input.venueId, async (scope) => {
      const pin = await revealPin(scope, input.staffMemberId)
      return pin === null
        ? ({ ok: false, error: 'pin_unavailable' } as const)
        : ({ ok: true, details: {}, staffMemberId: input.staffMemberId, pin } as const)
    })
    return result as PinResult
  },
)

/** Gives a person another PIN; the old one stops at once and the new one comes back once. */
export const newPinAction = action(
  {
    permission: 'people.pin',
    input: OnPerson,
    venue: (input) => input.venueId,
    refused: refusedPin,
    event: 'owner_settings_action_failed',
  },
  async ({ input }) => {
    const result = await inSettingsScope(input.venueId, async (scope) => {
      const done = await runSettingsCommand(
        scope,
        { type: 'pin.reset', staffMemberId: input.staffMemberId },
        { service: staffServiceOptions() },
      )
      if (!done.ok) return done
      revalidateVenueScreens(scope.venueId)
      return {
        ok: true,
        details: done.details,
        staffMemberId: input.staffMemberId,
        pin: await revealPin(scope, input.staffMemberId),
      } as const
    })
    return result as PinResult
  },
)

/** Renames a person. */
export const renamePersonAction = action(
  {
    permission: 'people.edit',
    input: RenamePerson,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> => {
    const { venueId: venue, ...rest } = input
    return change({ venueId: venue }, { type: 'staff.rename', ...rest })
  },
)

/** What giving a role answers: with `pin` when it drew another one, to show once. */
export type GivenRole =
  | {
      readonly ok: true
      readonly details: ResultDetails
      readonly pin?: string | null
      /** With `pin`: whether their role shows this person's PIN, so what a missing one means. */
      readonly seesPin?: boolean
    }
  | { readonly ok: false; readonly error: string; readonly details?: ResultDetails }

/** What a person holds, as core tells this viewer. */
async function readPerson(scope: SettingsScope, id: string) {
  return readPersonPermissions(getPool(), {
    tenantId: scope.tenantId,
    venueId: scope.venueId,
    staffMemberId: id,
    actor: await signedInActor(scope),
  })
}

/** True when the viewer holds `people.pin` wherever the person has a role. */
async function seesPinOf(scope: SettingsScope, id: string): Promise<boolean> {
  const [read, standing] = await Promise.all([readPerson(scope, id), standingToShow()])
  if (!read.ok || read.person.rolesElsewhere) return false
  return read.person.roles.every(
    ({ venue }) => heldAt(standing, venue?.id ?? scope.venueId, ['people.pin']).length > 0,
  )
}

/**
 * Gives a person one more role, at venues or for the whole organisation. When they hold more with it
 * and somebody who holds less had been shown their PIN, they have another one from now on (#1278):
 * it comes back once, or as null for somebody who may not see it.
 */
export const giveRoleAction = action(
  {
    permission: 'people.see',
    input: GiveRole,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<GivenRole> => {
    const { venueId: venue, ...rest } = input
    const result = await inSettingsScope(venue, async (scope) => {
      const given = await runSettingsCommand(
        scope,
        { type: 'staff.give_role', ...rest },
        { service: staffServiceOptions() },
      )
      if (!given.ok) return given
      if (given.details.ownPhonesEnded !== undefined) await dropEndedSignIns()
      revalidateVenueScreens(scope.venueId)
      if (given.details.newPin !== true) return given
      const pin = await revealPin(scope, input.staffMemberId)
      return {
        ...given,
        pin,
        seesPin: pin !== null || (await seesPinOf(scope, input.staffMemberId)),
      }
    })
    return result as GivenRole
  },
)

/** Ends one role of a person; their other roles stay. */
export const endRoleAction = action(
  {
    permission: 'people.see',
    input: EndRole,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> => {
    const { venueId: venue, ...rest } = input
    return change(
      { venueId: venue },
      { type: 'staff.end_role', ...rest },
      { after: (scope) => signOutStoppedDevices(scope.tenantId) },
    )
  },
)

export type PersonRead = PersonPermissions

/** A person's roles and what they can do through each. */
export type PersonResult =
  | { readonly ok: true; readonly details: ResultDetails; readonly person: PersonPermissions }
  | { readonly ok: false; readonly error: string }

export const readPersonAction = action(
  {
    permission: 'people.see',
    input: OnPerson,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<PersonResult> => {
    const result = await inSettingsScope(input.venueId, async (scope) => {
      const read = await readPerson(scope, input.staffMemberId)
      return read.ok
        ? { ok: true, details: {}, person: read.person }
        : ({ ok: false, error: read.code } as const)
    })
    return result as PersonResult
  },
)

/** New PINs for several people at once, shown together: all get one, or nobody does. */
export type NewPinsResult =
  | {
      readonly ok: true
      readonly details: ResultDetails
      readonly pins: readonly { readonly staffMemberId: string; readonly pin: string | null }[]
    }
  | { readonly ok: false; readonly error: string }

export const newPinsAction = action(
  {
    permission: 'people.pin',
    input: NewPins,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<NewPinsResult> => {
    const result = await inSettingsScope(input.venueId, async (scope) => {
      const done = await runSettingsCommand(
        scope,
        { type: 'pin.reset_many', staffMemberIds: input.staffMemberIds },
        { service: staffServiceOptions() },
      )
      if (!done.ok) return done
      revalidateVenueScreens(scope.venueId)
      const pins = await revealPins(scope, input.staffMemberIds)
      return {
        ...done,
        pins: input.staffMemberIds.map((id) => ({ staffMemberId: id, pin: pins.get(id) ?? null })),
      }
    })
    return result as NewPinsResult
  },
)

/**
 * The person no longer works at this venue (they keep other venues). A browser of theirs that was
 * this venue's shared device is signed out (#1252); their own sign-ins stay.
 */
export const removeFromVenueAction = action(
  {
    permission: 'people.remove',
    input: LeavingPerson,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> => {
    const { venueId: venue, ...rest } = input
    return change(
      { venueId: venue },
      { type: 'staff.unassign', ...rest },
      { after: (scope) => signOutStoppedDevices(scope.tenantId) },
    )
  },
)

/**
 * The person leaves the organisation (D141, #1252): every venue, their PIN, and what their own
 * account has here, all ended by the command; then they are signed out. When that last part fails
 * the answer is `failed` though they are already out, and removing them again finishes it.
 */
export const removeForGoodAction = action(
  {
    permission: 'people.remove',
    input: LeavingPerson,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> => {
    const { venueId: venue, ...rest } = input
    return change(
      { venueId: venue },
      { type: 'staff.archive', ...rest },
      { after: (scope) => settleMemberships(scope.tenantId) },
    )
  },
)

/**
 * Takes a person's own account from them. It ends here as if its person had left (#1252) and is
 * signed out; `signIn` in the answer says so. No screen gives it back: from then on they sign in with
 * a phone, by a code (#1280).
 */
export const unlinkAccountAction = action(
  {
    permission: 'people.phone',
    input: OnPerson,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> =>
    change(
      input,
      { type: 'staff.link_account', staffMemberId: input.staffMemberId, userId: null },
      { after: (scope) => settleMemberships(scope.tenantId) },
    ),
)

/**
 * "Add a phone" (#1280): a one-time code for one person's own phone, shown once, valid ten minutes,
 * in place of one they may still have. Nothing here stores or logs the code.
 */
export const addPhoneAction = action(
  {
    permission: 'people.phone',
    input: OnPerson,
    venue: (input) => input.venueId,
    refused: refusedSettings as (why: readonly Refusal[]) => IssuedPhoneCode & SettingsResult,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<IssuedPhoneCode> => {
    let issued: IssuedPhoneCode = { ok: false, error: 'failed' }
    const result = await inSettingsScope(input.venueId, async (scope): Promise<SettingsResult> => {
      issued = await issuePhoneCode(scope, input.staffMemberId)
      return issued.ok ? { ok: true, details: {} } : { ok: false, error: issued.error }
    })
    return result.ok ? issued : { ok: false, error: result.error }
  },
)

/** Takes back a phone's code nobody has used yet. */
export const cancelPhoneCodeAction = action(
  {
    permission: 'people.phone',
    input: OnPhoneCode,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> =>
    inSettingsScope(input.venueId, (scope) => cancelPhoneCode(scope, input.codeId)),
)

/** What became of a phone's code, for the dialog that waits for the phone. */
export type PhoneCodeRead =
  | { readonly ok: true; readonly details: ResultDetails; readonly state: PhoneCodeState }
  | { readonly ok: false; readonly error: string }

export const readPhoneCodeAction = action(
  {
    // The read itself asks `people.phone`. Asked here it would want a fresh sign-in too, and the
    // dialog would hear nothing more once that grew old, with the code still good.
    permission: 'people.see',
    input: OnPhoneCode,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<PhoneCodeRead> => {
    const result = await inSettingsScope(input.venueId, async (scope) => {
      const read = await readPhoneCodeState(scope.pool, {
        tenantId: scope.tenantId,
        venueId: scope.venueId,
        actor: await signedInActor(scope),
        codeId: input.codeId,
      })
      return read.ok
        ? { ok: true, details: {}, state: read.state }
        : ({ ok: false, error: read.code } as const)
    })
    return result as PhoneCodeRead
  },
)

/** Ends one of a person's phones, with what was set up from it. */
export const endPhoneAction = action(
  {
    permission: 'people.phone',
    input: OnPhone,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> =>
    inSettingsScope(input.venueId, async (scope) => {
      const result = await endOwnPhone(scope, input.phoneId)
      if (result.ok) revalidateVenueScreens(scope.venueId)
      return result
    }),
)

/** Copies a role: the organisation's when the viewer may change those, else this venue's. */
export const duplicateRoleAction = action(
  {
    permission: 'roles.edit',
    input: DuplicateRole,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> => {
    const { venueId: venue, ...rest } = input
    return change({ venueId: venue }, { type: 'role.duplicate', ...rest })
  },
)

/**
 * Whether the person could put a save back: they still may change the role, may add what it took out
 * and, where it added something, may take that out again. Their own role can end all three.
 */
async function mayPutBack(venue: string, details: ResultDetails): Promise<boolean> {
  const listed = (part: string) =>
    Object.entries(details)
      .filter(([key]) => new RegExp(`^${part}\\d*$`).test(key))
      .flatMap(([, value]) => String(value).split(','))
      .filter(Boolean)
  const result = await inSettingsScope(venue, async (scope) => {
    const read = await readTeamRoles(getPool(), {
      tenantId: scope.tenantId,
      venueId: scope.venueId,
      actor: await signedInActor(scope),
    })
    const role = read.ok ? read.team.roles.find(({ ref }) => ref === details.roleId) : undefined
    const may =
      role !== undefined &&
      role.viewer.cantEditAt === null &&
      listed('removed').every((key) => !role.viewer.cantAdd.has(key as never)) &&
      (listed('added').length === 0 || !role.viewer.holderHoldsMore)
    return { ok: true, details: { may } } as const
  })
  return result.ok && (result.details as { may?: unknown }).may === true
}

/**
 * Ticks, unticks and renames a role in one write. The Owner role and the default names are refused
 * by the command itself (`role_read_only`), and a version that isn't the role's any more as
 * `role_changed`: the page is then read again, so the screen shows the role as it is now, as it is
 * for a role that is gone.
 */
export const saveRoleAction = action(
  {
    permission: 'roles.edit',
    input: SaveRole,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> => {
    const { venueId: venue, ...rest } = input
    const result = await change({ venueId: venue }, { type: 'role.save', ...rest })
    if (!result.ok) {
      if (result.error === 'role_changed' || result.error === 'role_missing') {
        revalidateVenueScreens(venue)
      }
      return result
    }
    const undoable = await mayPutBack(venue, result.details)
    return { ...result, details: { ...result.details, undoable } }
  },
)

/** Puts a default role back as Restro ships it (#366). */
export const resetRoleAction = action(
  {
    permission: 'roles.edit',
    input: ResetRole,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> => {
    const { venueId: venue, ...rest } = input
    return change({ venueId: venue }, { type: 'role.reset', ...rest })
  },
)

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
export const archiveRoleAction = action(
  {
    permission: 'roles.edit',
    input: OnRole,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> =>
    change(input, { type: 'role.archive', roleId: input.roleId }),
)

/** Makes this browser a shared device (a venue's own account only: the core refuses Restro's team). */
export async function markSharedDeviceAction(input: unknown): Promise<SettingsResult> {
  const parsed = MarkDevice.safeParse(input)
  if (!parsed.success) return INVALID
  return change(parsed.data, { type: 'device.mark_shared', name: parsed.data.name })
}

/**
 * Stops a device being shared; done from another session. Either kind is signed out at its next
 * request. A tablet paired with a code also asks for `devices.add` (#311), and its account's
 * sessions go with it. A browser marked shared loses its own session alone (#1252): the account on
 * it is a person's, who stays signed in everywhere else.
 */
export const revokeSharedDeviceAction = action(
  {
    permission: 'devices.remove',
    input: OnDevice,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input, access }): Promise<SettingsResult> =>
    inSettingsScope(input.venueId, async (scope) => {
      const account = await deviceAccountOf(scope.tenantId, input.deviceId)
      if (account !== null && access.check('devices.add', { venueId: scope.venueId }) === null) {
        return { ok: false, error: 'owner_only' }
      }
      const result = await runSettingsCommand(
        scope,
        { type: 'device.revoke', deviceId: input.deviceId },
        { service: staffServiceOptions() },
      )
      if (result.ok) {
        if (account !== null) await signOutDeviceAccount(account)
        await signOutStoppedDevices(scope.tenantId)
        revalidateVenueScreens(scope.venueId)
      }
      return result
    }),
)

/**
 * "Add a device" (D153, #311): a one-time code for a tablet with the role it will hold, shown once,
 * valid five minutes. Nothing here stores or logs the code.
 */
export const addDeviceAction = action(
  {
    permission: 'devices.add',
    input: AddTablet,
    venue: (input) => input.venueId,
    refused: refusedCode,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<AddDeviceResult> => {
    let added: AddDeviceResult = { ok: false, error: 'failed' }
    const result = await inSettingsScope(input.venueId, async (scope): Promise<SettingsResult> => {
      added = await addDevice(scope, input.name, input.roleId)
      if (!added.ok) return { ok: false, error: added.error }
      revalidateVenueScreens(scope.venueId)
      return { ok: true, details: {} }
    })
    return result.ok ? added : { ok: false, error: result.error }
  },
)

/** Gives a paired tablet another role, which works at its next request. */
export const setDeviceRoleAction = action(
  {
    permission: 'devices.add',
    input: SetTabletRole,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> =>
    change(input, { type: 'device.set_role', deviceId: input.deviceId, roleId: input.roleId }),
)

/** Takes back a code no tablet has used yet. */
export const cancelDeviceCodeAction = action(
  {
    permission: 'devices.add',
    input: OnDevice,
    venue: (input) => input.venueId,
    refused: refusedCode,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> =>
    inSettingsScope(input.venueId, async (scope) => {
      const result = await cancelDevice(scope, input.deviceId)
      if (result.ok) revalidateVenueScreens(scope.venueId)
      return result
    }),
)
