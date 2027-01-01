// What somebody may do right now, answered in the new permissions (the permissions plan, §3 and
// §7), from the facts of their sign-in (`facts.ts`): every role of the person in the organisation
// and how they reached us, and the organisation's venues with their modules. The actor comes
// already named (`staff/acting.ts` in the web app names a signed-in account); nothing here believes
// more of them than the database says, as `resolveGrants` does from the same facts.

import { type DbPool, venues, withTenant } from '@restro/db'
import { isNull } from 'drizzle-orm'

import {
  type Access,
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
  makeAccess,
  makeHeld,
  makeNoAccess,
  makeRestroAccess,
  makeRestroHeld,
  type RestroAccessInput,
} from '../../access/closed'
import { readModules } from '../../modules'
import { isFreshSignIn, type ServiceActor } from '../context'
import { fallOf, type PinFallAction, readPinActions } from '../reservations/pin-fall'
import { type ActorFacts, factsOf, heldRole, type ReadOnly } from './facts'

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

/** A live venue, as it was read under the organisation's own id. */
interface LiveVenue {
  readonly id: string
  readonly settings: unknown
}

export interface StandingInput {
  readonly tenantId: string
  readonly actor: ServiceActor
  /** When the person last entered their password; without it a sign-in counts as old. */
  readonly signedInAt?: Date | undefined
  readonly now?: Date
  /** What the same request has already read of the actor. A write never passes it. */
  readonly facts?: ActorFacts | undefined
  /**
   * The one venue it is about, where the same request has already read it: null where the
   * organisation has no such live venue. Left out, every venue is read. A write never passes it.
   */
  readonly venue?: LiveVenue | null | undefined
  /**
   * A reservation action the venue may move between a tap and a PIN (D141), and what it asks: where
   * the venue has it on one tap, a shared tablet may do it with nobody named.
   */
  readonly movable?:
    | {
        readonly venueId: string
        readonly action: PinFallAction
        readonly keys: readonly PermissionKey[]
      }
    | undefined
  /** On a shared tablet with a PIN, ask only the person's roles, not what the tablet may too. */
  readonly rolesOnly?: boolean
}

/**
 * What working tonight's reservations gave a tablet with nobody named, all of it together: a tablet
 * whose role holds these takes the booking book too where the venue put that on one tap.
 */
const DOOR: readonly PermissionKey[] = [
  'bookings.see',
  'bookings.arrive',
  'bookings.no_show',
  'bookings.tables',
  'bookings.waiting',
  'booking_money.till',
  'guests.see',
]
/** The booking book's actions that were part of it, at a PIN unless the venue moves them. */
const WITH_THE_DOOR: ReadonlySet<PermissionKey> = new Set([
  'bookings.take',
  'bookings.edit',
  'bookings.cancel',
  'bookings.online',
])

/** The asked keys a tablet holding `tabletKeys` may use with nobody named, the venue's tap given. */
async function onOneTapOf(
  tx: ReadOnly,
  movable: NonNullable<StandingInput['movable']>,
  tabletKeys: readonly string[],
): Promise<ReadonlySet<PermissionKey>> {
  const fall = fallOf(await readPinActions(tx, movable.venueId), movable.action)
  if (fall !== 'tap') return new Set()
  const held = new Set(tabletKeys)
  const door = DOOR.every((key) => held.has(key))
  return new Set(movable.keys.filter((key) => held.has(key) || (door && WITH_THE_DOOR.has(key))))
}

async function liveVenues(tx: ReadOnly): Promise<LiveVenue[]> {
  return tx
    .select({ id: venues.id, settings: venues.settings })
    .from(venues)
    .where(isNull(venues.archivedAt))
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
  /** For a tablet with nobody named: what it may do with every module on. */
  readonly unmoduled?: Access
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
  // A module that is off must not hide that a tablet with nobody named doesn't hold it anyway.
  const tabletLacks = reasons.includes('module_off') && about.unmoduled?.holds(key, where) === false
  if (reasons.length === 0 || (held !== null && !inRoles) || tabletLacks) {
    reasons.push('not_allowed')
  }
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

const withEveryModule = ({ venueId, modules }: AccessVenue): AccessVenue => ({
  venueId,
  modules: Object.fromEntries(
    Object.keys(modules).map((name) => [name, true]),
  ) as AccessVenue['modules'],
})

/** A person of the organisation, from the roles they have and how they reached us. */
export function standingOfPerson(input: AccessInput, fresh: boolean): Standing {
  const { tenantId, venues: places, roles, wayIn } = input
  const knownAt = 'venueId' in wayIn ? { venueId: wayIn.venueId } : 'everywhere'
  const about = { tenantId, access: makeAccess(input), fresh, knownAt } as const
  // The tablet's own account is nobody: it has no role to look at.
  if (wayIn.way === 'tablet') {
    const unmoduled = makeAccess({ ...input, venues: places.map(withEveryModule) })
    return standing({ ...about, level: 'tap', held: null, unmoduled }, places)
  }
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

/** What compares two people: what somebody's own roles hold, and nothing that opens anything. */
export type Power = Pick<Standing, 'whyNot' | 'holdsAllOf'>

/**
 * The power the roles of a person of the organisation give, as if they had just signed in, for
 * comparing them with somebody else while neither is here (the permissions plan, §5).
 */
export function powerOfRoles({
  tenantId,
  venueIds,
  roles,
}: {
  readonly tenantId: string
  /** The live venues. */
  readonly venueIds: readonly string[]
  /** As they are stored. */
  readonly roles: readonly {
    readonly kind: string | null
    readonly venueId: string | null
    readonly permissions: readonly string[]
  }[]
}): Power {
  const { whyNot, holdsAllOf } = standingOfPerson(
    {
      tenantId,
      venues: venueIds.map((venueId) => ({ venueId, modules: readModules({}) })),
      roles: roles.flatMap(({ permissions, ...role }) => heldRole({ ...role, keys: permissions })),
      wayIn: { way: 'session', fresh: true },
      who: { kind: 'person', staffMemberId: '', userId: null },
    },
    true,
  )
  return { whyNot, holdsAllOf }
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
  const live =
    input.venue === undefined ? await liveVenues(tx) : input.venue === null ? [] : [input.venue]
  const places = live.map(({ id, settings }) => ({ venueId: id, modules: readModules(settings) }))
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
      const { team, tablet } = await factsOf(tx, tenantId, actor, input.facts)
      if (!team || tablet !== null) return unknown
      return standingOfRestro({ tenantId, venues: places, fresh, userId: actor.userId })
    }
    case 'staff': {
      const { tablet, person, roles } = await factsOf(tx, tenantId, actor, input.facts)
      if (tablet === null || person === null) return unknown
      return standingOfPerson(
        {
          tenantId,
          venues: places,
          roles,
          wayIn: {
            way: 'tablet_pin',
            venueId: tablet.venueId,
            keys: input.rolesOnly === true ? [] : tablet.keys,
          },
          who: { kind: 'person', staffMemberId: person.id, userId: person.userId },
        },
        fresh,
      )
    }
    case 'user': {
      const { userId } = actor
      const facts = await factsOf(tx, tenantId, actor, input.facts)
      const { tablet, person, roles } = facts
      if (!facts.member) return unknown
      if (tablet !== null) {
        return standingOfPerson(
          {
            tenantId,
            venues: places,
            roles: [],
            wayIn: { way: 'tablet', venueId: tablet.venueId, keys: tablet.keys },
            ...(input.movable?.venueId === tablet.venueId
              ? { onOneTap: await onOneTapOf(tx, input.movable, tablet.keys) }
              : {}),
            who: { kind: 'person', staffMemberId: null, userId },
          },
          fresh,
        )
      }
      if (facts.ended) return unknown
      return standingOfPerson(
        {
          tenantId,
          venues: places,
          roles,
          wayIn: { way: 'session', fresh },
          who: { kind: 'person', staffMemberId: person?.id ?? null, userId },
        },
        fresh,
      )
    }
  }
}
