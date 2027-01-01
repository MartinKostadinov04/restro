// What the roles page draws of the organisation's roles and of the PINs that were seen (#1279),
// from core's `readTeamRoles` and `readSeenPins`. Plain data, safe for the browser: core answers
// only with what this viewer may be told, and nothing is added to it here but the names of the
// venues it names and their switched-off modules. A read that fails is `null`, which the screen
// says, never an empty list.
import {
  isPermissionKey,
  PERMISSION_LIST,
  type PermissionKey,
  readModules,
  VENUE_MODULES,
  type VenueModule,
} from '@restro/core'
import {
  readSeenPins,
  readTeamRoles,
  type SeenPin,
  type Standing,
  type TeamKey,
  type TeamRole,
} from '@restro/core/service'

import { getPool } from '../db'
import { heldAt } from '../held-keys'
import { logError } from '../log'
import { signedInActor } from '../staff/acting'
import { listVenues } from '../venues'

/** One role as the browser gets it: core's, with the refused ticks as a plain record. */
export type TeamRoleView = Omit<TeamRole, 'viewer'> & {
  readonly viewer: Omit<TeamRole['viewer'], 'cantAdd'> & {
    readonly cantAdd: Partial<Record<PermissionKey, TeamRole['usedAt']>>
  }
}

/** A venue the reader may be told of. */
export interface TeamVenueView {
  readonly id: string
  readonly name: string
  readonly modulesOff: readonly VenueModule[]
}

export interface TeamView {
  /** Null when the roles couldn't be read; empty for somebody without `roles.see`. */
  readonly roles: readonly TeamRoleView[] | null
  /** Null when the list couldn't be read; empty for somebody without `people.see`. */
  readonly seenPins: readonly SeenPin[] | null
  readonly venues: readonly TeamVenueView[]
  /** The roles, by `ref`, the reader may copy here: core's own rule for `role.duplicate`. */
  readonly copyable: readonly string[]
}

export const NO_TEAM: TeamView = { roles: [], seenPins: [], venues: [], copyable: [] }

function plainRole(role: TeamRole): TeamRoleView {
  const cantAdd = Object.fromEntries(role.viewer.cantAdd) as TeamRoleView['viewer']['cantAdd']
  return { ...role, viewer: { ...role.viewer, cantAdd } }
}

/** Whether they hold all a copy of it would give: at this venue, and what is the organisation's there. */
function holdsAll(standing: Standing, venueId: string, role: TeamRoleView): boolean {
  const keys = role.permissions.filter((key) => key !== 'owner.owners' && isPermissionKey(key))
  const wide = keys.filter((key) => PERMISSION_LIST[key].place === 'org')
  return standing.holdsAllOf([
    { venueId, keys },
    ...(wide.length === 0 ? [] : [{ venueId: null, keys: wide }]),
  ])
}

/** Logs a read that failed and answers null. */
function failed(event: string) {
  return (error: unknown) => {
    logError(event, error)
    return null
  }
}

export async function loadTeamView(input: {
  readonly tenantId: string
  readonly venueId: string
  readonly userId: string
  readonly sessionId: string
  /** What the reader holds of the team's permissions: a part they don't see is not read. */
  readonly may: readonly TeamKey[]
  readonly standing: Standing
}): Promise<TeamView> {
  const { tenantId, venueId, may, standing } = input
  const actor = await signedInActor(input)
  const read = { tenantId, venueId, actor }
  const [roles, seenPins, venues] = await Promise.all([
    may.includes('roles.see')
      ? readTeamRoles(getPool(), read)
          .then((answer) => (answer.ok ? answer.team.roles.map(plainRole) : null))
          .catch(failed('team_roles_read_failed'))
      : Promise.resolve([]),
    may.includes('people.see')
      ? readSeenPins(getPool(), read)
          .then((answer) => (answer.ok ? answer.people : null))
          .catch(failed('team_pins_read_failed'))
      : Promise.resolve([]),
    listVenues(tenantId),
  ])
  // This venue, and those where they see people: the ones core names to them.
  const known = venues.filter(
    (venue) => venue.id === venueId || heldAt(standing, venue.id, ['people.see']).length > 0,
  )
  return {
    roles,
    seenPins,
    venues: known.map((venue) => {
      const on = readModules(venue.settings)
      return {
        id: venue.id,
        name: venue.name,
        modulesOff: VENUE_MODULES.filter((module) => !on[module]),
      }
    }),
    copyable:
      roles === null || !may.includes('roles.edit')
        ? []
        : roles.filter((role) => holdsAll(standing, venueId, role)).map(({ ref }) => ref),
  }
}
