// What somebody may do right now, read from the roles that decide today and answered in the new
// permissions (the permissions plan, §3 and §7). One read for a whole request: every role of the
// person in the organisation, its venues with their modules, and how they reached us. The actor
// comes already named (`staff/acting.ts` in the web app names a signed-in account); nothing here
// believes more of them than the database says, as `resolveGrants` does.

import {
  authMember,
  type DbPool,
  staffAssignments,
  staffMembers,
  venueRoles,
  venues,
  withTenant,
} from '@restro/db'
import { and, eq, isNull } from 'drizzle-orm'

import {
  type Access,
  PERMISSION_KEYS,
  PERMISSION_LIST,
  type PermissionKey,
  type SignInLevel,
  signInReaches,
  type Where,
} from '../../access'
import {
  type AccessInput,
  type AccessVenue,
  type Held,
  type HeldRole,
  makeAccess,
  makeHeld,
  makeNoAccess,
  makeRestroAccess,
  makeRestroHeld,
  type RestroAccessInput,
} from '../../access/closed'
import { readModules } from '../../modules'
import { isFreshSignIn, type ServiceActor } from '../context'
import {
  endedAccounts,
  operatorMayAct,
  type ReadOnly,
  rolesOfMembership,
  sharedDeviceVenueOf,
} from '../grants'
import { roleGrants } from '../permissions'
import { newPermissionsOfRole } from './convert'

/** One reason a check says no. */
export type WhyNot =
  /** The organisation has no such venue, or it was deleted. */
  | 'venue_missing'
  | 'module_off'
  /** Nobody the venue knows: somebody who left, a stranger, or a tablet of another venue. */
  | 'actor_unknown'
  /** A shared tablet with nobody named: a PIN is enough. */
  | 'pin_required'
  /** A shared tablet, for something no PIN opens. */
  | 'own_sign_in_required'
  /** Their own sign-in, but not confirmed in the last 15 minutes. */
  | 'sign_in_again'
  /** No role of theirs has it there. */
  | 'not_allowed'

/** A role somebody has: where, and what it contains. */
export interface RoleThere {
  /** Null: for the whole organisation. */
  readonly venueId: string | null
  readonly keys: readonly string[]
}

/** Somebody in one organisation, now. */
export interface Standing {
  readonly access: Access
  /**
   * Everything that stands in the way, not only the first, because today's screens do not all say
   * the same one first. Empty exactly when the check passes.
   */
  whyNot<K extends PermissionKey>(key: K, where: Where<K>): readonly WhyNot[]
  /**
   * Whether their own roles contain everything these roles do, each at its own place: what is held
   * for the whole organisation has to be held for the whole organisation. It compares what is held,
   * for the rules about power over other people (the permissions plan, §5): how they signed in and
   * which modules are on make no difference. At a venue that was deleted only what they hold for
   * the whole organisation counts.
   */
  holdsAllOf(roles: readonly RoleThere[]): boolean
}

export interface StandingInput {
  readonly tenantId: string
  readonly actor: ServiceActor
  /** When the person last entered their password; without it a sign-in counts as old. */
  readonly signedInAt?: Date | undefined
  readonly now?: Date
}

/** What the shipped Admin role has: every permission of an organisation but the owner's own. */
const ADMIN_KEYS = PERMISSION_KEYS.filter((key) =>
  (PERMISSION_LIST[key].roles as readonly string[]).includes('admin'),
)

/** The roles a person has through the team, at each venue. */
async function venueRolesOf(tx: ReadOnly, staffMemberId: string): Promise<HeldRole[]> {
  const rows = await tx
    .select({
      venueId: staffAssignments.venueId,
      permissions: venueRoles.permissions,
      knownPermissions: venueRoles.knownPermissions,
      defaultKind: venueRoles.defaultKind,
    })
    .from(staffAssignments)
    .innerJoin(venueRoles, eq(venueRoles.id, staffAssignments.roleId))
    .where(
      and(
        eq(staffAssignments.staffMemberId, staffMemberId),
        eq(venueRoles.venueId, staffAssignments.venueId),
        isNull(staffAssignments.endedAt),
        isNull(venueRoles.archivedAt),
      ),
    )
  return rows.map((role) => ({
    kind: null,
    venueId: role.venueId,
    keys: newPermissionsOfRole(roleGrants(role)),
  }))
}

async function liveVenues(tx: ReadOnly): Promise<AccessVenue[]> {
  const rows = await tx
    .select({ venueId: venues.id, settings: venues.settings })
    .from(venues)
    .where(isNull(venues.archivedAt))
  return rows.map(({ venueId, settings }) => ({ venueId, modules: readModules(settings) }))
}

/** How strong a sign-in is, `null` where there is no person of the organisation or of Restro's team. */
type Level = SignInLevel | null

interface About {
  readonly tenantId: string
  readonly access: Access
  readonly level: Level
  /** Whether they entered their password lately, on whatever screen this is. */
  readonly fresh: boolean
  /** What their roles contain, or null where nobody is named and there is no role to look at. */
  readonly held: Held | null
  /** Where they are somebody at all: a tablet is known only at its own venue. */
  readonly knownAt: 'everywhere' | 'nowhere' | { readonly venueId: string }
}

const isKnown = ({ knownAt }: About, venueId: string | null) =>
  typeof knownAt === 'object'
    ? venueId === null || venueId === knownAt.venueId
    : knownAt === 'everywhere'

function whyNot(
  about: About,
  places: readonly AccessVenue[],
  key: PermissionKey,
  where: Where<PermissionKey>,
): WhyNot[] {
  const { access, level, fresh, held } = about
  if (access.holds(key, where)) return []
  const { module, signIn, place } = PERMISSION_LIST[key]
  const reasons: WhyNot[] = []
  let inRoles = held?.holds(key, where) ?? false
  if (place !== 'org') {
    const venue = places.find(({ venueId }) => venueId === where.venueId)
    if (venue === undefined) {
      reasons.push('venue_missing')
      // No role is held at a venue that isn't there: only what is held for all of them counts.
      inRoles = held?.holdsEverywhere(key) ?? false
    } else if (module !== null && !venue.modules[module]) reasons.push('module_off')
  }
  if (!reasons.includes('venue_missing') && !isKnown(about, where.venueId)) {
    reasons.push('actor_unknown')
  }
  if (level !== null && !signInReaches(level, signIn)) {
    if (signIn === 'pin') reasons.push('pin_required')
    else if (level !== 'own') reasons.push('own_sign_in_required')
    if (signIn === 'fresh' && !fresh) reasons.push('sign_in_again')
  }
  if (reasons.length === 0 || (held !== null && !inRoles)) reasons.push('not_allowed')
  return reasons
}

function holdsAllOf({ tenantId, held }: About, roles: readonly RoleThere[]): boolean {
  if (held === null) return false
  const venueIds = roles.flatMap(({ venueId }) => venueId ?? [])
  return held.covers(
    makeHeld({ tenantId, venueIds, roles: roles.map((role) => ({ kind: null, ...role })) }),
  )
}

const standing = (about: About, places: readonly AccessVenue[]): Standing => ({
  access: about.access,
  whyNot: (key, where) => whyNot(about, places, key, where),
  holdsAllOf: (roles) => holdsAllOf(about, roles),
})

/** A person of the organisation, from the roles they have and how they reached us. */
export function standingOfPerson(input: AccessInput, fresh: boolean): Standing {
  const { tenantId, venues: places, roles, wayIn } = input
  const knownAt = 'venueId' in wayIn ? { venueId: wayIn.venueId } : 'everywhere'
  const about = { tenantId, access: makeAccess(input), fresh, knownAt } as const
  // The tablet's own account is nobody: it has no role to look at.
  if (wayIn.way === 'tablet') return standing({ ...about, level: 'tap', held: null }, places)
  const own = fresh ? 'fresh' : 'own'
  const venueIds = places.map(({ venueId }) => venueId)
  return standing(
    {
      ...about,
      level: wayIn.way === 'session' ? own : 'pin',
      held: makeHeld({ tenantId, venueIds, roles }),
    },
    places,
  )
}

/** A person of Restro's team, in an organisation they may act in. */
export function standingOfRestro(input: RestroAccessInput): Standing {
  const { tenantId, venues: places, fresh } = input
  const venueIds = places.map(({ venueId }) => venueId)
  return standing(
    {
      tenantId,
      access: makeRestroAccess(input),
      level: fresh ? 'fresh' : 'own',
      fresh,
      held: makeRestroHeld({ tenantId, venueIds }),
      knownAt: 'everywhere',
    },
    places,
  )
}

/** Reads what the actor may do in the organisation. */
export async function readStanding(pool: DbPool, input: StandingInput): Promise<Standing> {
  return withTenant(pool, input.tenantId, (tx) => standingIn(tx, input))
}

/** The same inside a transaction the caller holds: what is true once its locks are taken. */
export async function standingIn(tx: ReadOnly, input: StandingInput): Promise<Standing> {
  const { tenantId, actor } = input
  const places = await liveVenues(tx)
  const fresh = isFreshSignIn(input.signedInAt, input.now ?? new Date())
  const nothing = (knownAt: About['knownAt']) =>
    standing(
      {
        tenantId,
        access: makeNoAccess(tenantId),
        level: null,
        fresh,
        held: makeHeld({ tenantId, venueIds: [], roles: [] }),
        knownAt,
      },
      places,
    )
  const unknown = nothing('nowhere')

  switch (actor.kind) {
    case 'guest':
    case 'system':
    case 'integration':
      // They are who they say, and hold no permission.
      return nothing('everywhere')
    case 'operator': {
      if (!(await operatorMayAct(tx, tenantId, actor))) return unknown
      return standingOfRestro({ tenantId, venues: places, fresh, userId: actor.userId })
    }
    case 'staff': {
      const tabletAt = await sharedDeviceVenueOf(tx, tenantId, actor.sessionId)
      if (tabletAt === null) return unknown
      const [member] = await tx
        .select({ id: staffMembers.id, userId: staffMembers.userId })
        .from(staffMembers)
        .where(and(eq(staffMembers.id, actor.staffMemberId), isNull(staffMembers.archivedAt)))
      if (member === undefined) return unknown
      return standingOfPerson(
        {
          tenantId,
          venues: places,
          roles: await venueRolesOf(tx, member.id),
          wayIn: { way: 'tablet_pin', venueId: tabletAt },
          who: { kind: 'person', staffMemberId: member.id, userId: member.userId },
        },
        fresh,
      )
    }
    case 'user': {
      const { userId } = actor
      const [membership] = await tx
        .select({ role: authMember.role })
        .from(authMember)
        .where(and(eq(authMember.organizationId, tenantId), eq(authMember.userId, userId)))
      if (membership === undefined) return unknown
      const tabletAt = await sharedDeviceVenueOf(tx, tenantId, actor.sessionId)
      if (tabletAt !== null) {
        return standingOfPerson(
          {
            tenantId,
            venues: places,
            roles: [],
            wayIn: { way: 'tablet', venueId: tabletAt },
            who: { kind: 'person', staffMemberId: null, userId },
          },
          fresh,
        )
      }
      const [member] = await tx
        .select({ id: staffMembers.id })
        .from(staffMembers)
        .where(and(eq(staffMembers.userId, userId), isNull(staffMembers.archivedAt)))
      const whole = rolesOfMembership(membership.role)
      if (whole.length === 0 && member === undefined) {
        if ((await endedAccounts(tx, tenantId, [userId])).size > 0) return unknown
      }
      const roles: HeldRole[] = [
        ...whole.map(
          (kind): HeldRole =>
            kind === 'owner' ? { kind, venueId: null } : { kind, venueId: null, keys: ADMIN_KEYS },
        ),
        ...(member === undefined ? [] : await venueRolesOf(tx, member.id)),
      ]
      return standingOfPerson(
        {
          tenantId,
          venues: places,
          roles,
          wayIn: { way: 'session', fresh },
          who: { kind: 'person', staffMemberId: member?.id ?? null, userId },
        },
        fresh,
      )
    }
  }
}
