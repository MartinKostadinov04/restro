// The reads of the roles page (the permissions plan, §5 and §7 step 8): the organisation's roles,
// with where each is used and what the viewer may do with it, and what one person holds with the
// role and the place each permission comes from. A viewer learns of people only at venues where they
// hold `people.see`; of the rest, only that it exists. A role at a deleted venue is shown to whoever
// sees people everywhere. The answers come from the same functions the
// commands refuse with (`power.ts`), as if the viewer had just signed in: a button asks for that
// itself when it is pressed.

import {
  authPasskey,
  authUser,
  type DbPool,
  personPhoneCodes,
  personPhones,
  roleAssignments,
  roles,
  sharedDevices,
  staffMembers,
  venues,
  withTenant,
} from '@restro/db'
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm'

import {
  countedKeys,
  isPermissionKey,
  PERMISSION_KEYS,
  PERMISSION_LIST,
  type PermissionKey,
  shippedRole,
} from '../access'
import { isPhoneAccountEmail } from '../phone-account'
import { type Standing, type StandingInput, standingIn } from './access'
import type { ReadOnly } from './grants'
import { holdsEverywhere, mayRemoveWithoutRole, peopleWithoutRole } from './leaving'
import { restroGiver } from './own-phones'
import { shownToLess } from './pin-marks'
import { givenByRole, mayAt, mayChangePerson, mayGive, type Place } from './power'
import { editedAt } from './role-use'
import type { HeldAssignment } from './roles-held'
import { SHIPPED_KIND } from './shipped-roles'
import { fitsAPerson } from './staff'
import { TICKABLE_PERMISSIONS } from './team'

/** One live role of one live person. */
export interface EverybodysRole extends HeldAssignment {
  readonly name: string
}

/** Every live person's roles; somebody with none is not in the answer. */
export async function rolesOfEverybody(tx: ReadOnly): Promise<Map<string, EverybodysRole[]>> {
  const rows = await tx
    .select({
      staffMemberId: roleAssignments.staffMemberId,
      id: roleAssignments.id,
      roleId: roleAssignments.roleId,
      venueId: roleAssignments.venueId,
      deleted: sql<boolean>`${venues.archivedAt} is not null`,
      kind: roles.kind,
      name: roles.name,
      permissions: roles.permissions,
    })
    .from(roleAssignments)
    .innerJoin(roles, eq(roles.id, roleAssignments.roleId))
    .innerJoin(staffMembers, eq(staffMembers.id, roleAssignments.staffMemberId))
    .leftJoin(venues, eq(venues.id, roleAssignments.venueId))
    .where(and(isNull(roleAssignments.endedAt), isNull(staffMembers.archivedAt)))
    .orderBy(asc(roleAssignments.id))
  const people = new Map<string, EverybodysRole[]>()
  for (const { staffMemberId, ...role } of rows) {
    people.set(staffMemberId, [...(people.get(staffMemberId) ?? []), role])
  }
  return people
}

/** Places as the viewer may be told them. */
export interface PlacesShown {
  readonly organization: boolean
  readonly venues: readonly { readonly id: string; readonly name: string }[]
  /** Some are venues the viewer doesn't see, or that were deleted: "other venues". */
  readonly others: boolean
}

/** One role of the organisation, as the viewer may be told of it. */
export interface TeamRole {
  /** Its id, or for a default role that nothing has made yet, its kind. */
  readonly ref: string
  /** Goes back with `role.save`. */
  readonly version: number
  readonly name: string
  /** Which role Restro ships it is, or null for one the club made. */
  readonly kind: string | null
  readonly permissions: readonly PermissionKey[]
  /** Changed since Restro shipped it. */
  readonly edited: boolean
  /** On the list since the club last saved it, and not in it. */
  readonly newPermissions: readonly PermissionKey[]
  /** The only venue it can be given at, for a role that is one venue's own. */
  readonly onlyAt: string | null
  readonly usedAt: PlacesShown
  /** The people who have it and the tablets that run on it, where the viewer sees them. */
  readonly people: number
  readonly tablets: number
  /** What the viewer may do with it. */
  readonly viewer: {
    /**
     * Where they lack the `roles.edit` it takes: at the role's own venue, or for the whole
     * organisation when the role is the organisation's. Null when they may edit it.
     */
    readonly cantEditAt: PlacesShown | null
    /** Somebody who has it holds more than they do, so they may add to it and take nothing out. */
    readonly holderHoldsMore: boolean
    /** What they may not add, with the places it is used where they lack it. */
    readonly cantAdd: ReadonlyMap<PermissionKey, PlacesShown>
    /** Where they may give it to somebody who holds nothing they don't. */
    readonly mayGiveAt: readonly string[]
    readonly mayGiveEverywhere: boolean
    readonly mayDelete: boolean
  }
}

export interface TeamRoles {
  readonly roles: readonly TeamRole[]
  /** Other venues have roles of their own that the viewer doesn't see. */
  readonly rolesElsewhere: boolean
}

/** One permission somebody holds, and the roles it comes from. */
export interface PermissionFrom {
  readonly key: PermissionKey
  readonly from: readonly { readonly roleId: string; readonly venueId: Place }[]
}

export interface PersonPermissions {
  readonly id: string
  readonly name: string
  readonly roles: readonly {
    readonly roleId: string
    readonly name: string
    readonly kind: string | null
    /** Null: for the whole organisation. */
    readonly venue: {
      readonly id: string
      readonly name: string
      /** It gives them nothing until the venue is brought back, and counts again then. */
      readonly deleted: boolean
    } | null
    /** Whether the viewer may end it (`staff.end_role`). */
    readonly mayEnd: boolean
  }[]
  readonly permissions: readonly PermissionFrom[]
  /** They have roles at venues the viewer doesn't see, or that were deleted. */
  readonly rolesElsewhere: boolean
  /** They hold nothing the viewer doesn't, anywhere: the viewer may change them. */
  readonly mayChange: boolean
  /** Their own phones (#1280), the newest first. */
  readonly phones: readonly PhoneShown[]
  /** They sign in with an account of their own, so their phones are theirs to add. */
  readonly ownAccount: boolean
  /** Whether the viewer may make a code for another phone here (`phone.code_issue`). */
  readonly mayAddPhone: boolean
  /** Whether the viewer may end one of their phones (`phone.end`). */
  readonly mayEndPhone: boolean
}

/** One of a person's own phones, as the viewer may be told of it. */
export interface PhoneShown {
  readonly id: string
  /** What the browser said it runs on, or null when it said nothing known. */
  readonly device: string | null
  readonly addedAt: Date
  /** Who gave the code; null for somebody the viewer doesn't see. */
  readonly givenBy: { readonly name: string } | 'restro' | null
}

/** What became of a code: still waiting, a phone was added with it, or it no longer works. */
export type PhoneCodeState = 'waiting' | 'added' | 'over'

/** Somebody whose PIN has been shown to a person who holds less than they do. */
export interface SeenPin {
  readonly id: string
  readonly name: string
  /** Whether the viewer may draw them another one (`pin.reset`, `pin.reset_many`). */
  readonly mayReset: boolean
}

type Refusal = { readonly ok: false; readonly code: 'venue_missing' | 'permission_denied' }

export type TeamReadInput = Pick<StandingInput, 'tenantId' | 'actor' | 'facts'> & {
  /** The venue the page is open at. */
  readonly venueId: string
}

interface Viewer {
  readonly standing: Standing
  /** The live venues where they see people, in name order. */
  readonly sees: readonly { readonly id: string; readonly name: string }[]
  /** Those, and the venue the page is open at: the ones they may be told the name of. */
  readonly knows: readonly { readonly id: string; readonly name: string }[]
  readonly live: readonly { readonly id: string; readonly name: string }[]
}

async function viewerOf(tx: ReadOnly, input: TeamReadInput): Promise<Viewer> {
  const now = new Date()
  const { tenantId, actor, facts } = input
  const standing = await standingIn(tx, { tenantId, actor, facts, signedInAt: now, now })
  const live = await tx
    .select({ id: venues.id, name: venues.name })
    .from(venues)
    .where(isNull(venues.archivedAt))
    .orderBy(asc(venues.name), asc(venues.id))
  const sees = live.filter(({ id }) => standing.access.holds('people.see', { venueId: id }))
  const knows = live.filter((venue) => venue.id === input.venueId || sees.includes(venue))
  return { standing, sees, knows, live }
}

function shown({ knows }: Viewer, places: Iterable<Place>): PlacesShown {
  const at = new Set(places)
  const seen = knows.filter(({ id }) => at.has(id))
  const organization = at.has(null)
  return { organization, venues: seen, others: at.size > seen.length + (organization ? 1 : 0) }
}

/** The organisation's roles, for somebody who holds `roles.see` at this venue. */
export async function readTeamRoles(
  pool: DbPool,
  input: TeamReadInput,
): Promise<{ readonly ok: true; readonly team: TeamRoles } | Refusal> {
  return withTenant(pool, input.tenantId, async (tx) => {
    const viewer = await viewerOf(tx, input)
    const { standing, sees, knows, live } = viewer
    const here = input.venueId
    const isLive = (venueId: Place) => venueId === null || live.some(({ id }) => id === venueId)
    if (!live.some(({ id }) => id === here)) return { ok: false, code: 'venue_missing' } as const
    if (!standing.access.holds('roles.see', { venueId: here })) {
      return { ok: false, code: 'permission_denied' } as const
    }
    const stored = await tx
      .select()
      .from(roles)
      .where(isNull(roles.archivedAt))
      .orderBy(asc(roles.createdAt), asc(roles.id))
    const people = await rolesOfEverybody(tx)
    const tablets = await tx
      .select({ roleId: sharedDevices.roleId, venueId: sharedDevices.venueId })
      .from(sharedDevices)
      .where(isNull(sharedDevices.revokedAt))

    const mayAdd = (key: PermissionKey, place: Place) =>
      standing.holdsAllOf(givenByRole([key], [place]))
    // People are counted where the viewer sees them; of the whole organisation, once they see any.
    const seen = (venueId: Place) =>
      venueId === null ? sees.length > 0 : sees.some(({ id }) => id === venueId)
    const view = (role: RoleShown): TeamRole => {
      const permissions = countedKeys(role.permissions)
      const given = [...people.values()].flat().filter(({ roleId }) => roleId === role.id)
      const holders = [...people.values()].filter((held) =>
        held.some(({ roleId }) => roleId === role.id),
      )
      // A tablet with no role at all is on none, also not on a default one nobody has made yet.
      const onIt = tablets.filter(({ roleId }) => roleId !== null && roleId === role.id)
      const used = new Set<Place>([...given, ...onIt].map(({ venueId }) => venueId))
      if (role.venueId !== null) used.add(role.venueId)
      const at = used.size === 0 ? new Set<Place>([here]) : used
      // A default role nobody has made yet is the organisation's too, but for the Owner's.
      const cantEdit = [editedAt(role)].filter((place) => !mayAt(standing, 'roles.edit', place))
      const mayEdit = role.kind !== 'owner' && cantEdit.length === 0
      const cantAdd = new Map<PermissionKey, PlacesShown>()
      for (const key of TICKABLE_PERMISSIONS) {
        if (permissions.includes(key)) continue
        // One for the whole organisation has to be held there, wherever the role is used.
        const places = PERMISSION_LIST[key].place === 'org' ? [null] : [...at]
        const missing = places.filter((place) => !mayAdd(key, place))
        if (missing.length > 0) cantAdd.set(key, shown(viewer, missing))
      }
      const mayGiveAt = (place: Place) =>
        fitsAPerson(role, place) &&
        mayAt(standing, place === null ? 'org_people.give' : 'people.give_role', place) &&
        mayGive(standing, [{ venueId: place, keys: permissions }])
      return {
        ref: role.id ?? role.ref,
        version: role.version,
        name: role.name,
        kind: role.kind,
        permissions: permissions.filter(isPermissionKey),
        edited: role.editedAt !== null,
        newPermissions:
          role.editedAt === null
            ? []
            : TICKABLE_PERMISSIONS.filter(
                (key) =>
                  PERMISSION_LIST[key].since > role.catalogueSeen && !permissions.includes(key),
              ),
        onlyAt: role.venueId,
        usedAt: shown(viewer, used),
        people: holders.filter((held) =>
          held.some(({ roleId, venueId }) => roleId === role.id && seen(venueId)),
        ).length,
        tablets: onIt.filter(({ venueId }) => seen(venueId)).length,
        viewer: {
          cantEditAt: cantEdit.length === 0 ? null : shown(viewer, cantEdit),
          holderHoldsMore: holders.some((held) => !mayChangePerson(standing, held)),
          cantAdd,
          mayGiveAt: knows.flatMap(({ id }) => (mayGiveAt(id) ? [id] : [])),
          mayGiveEverywhere: mayGiveAt(null),
          mayDelete: role.kind === null && mayEdit && given.length === 0 && onIt.length === 0,
        },
      }
    }

    // What `defaultRoleOf` would make: the Owner of this venue, and the organisation's others.
    const unmade = Object.entries(SHIPPED_KIND).flatMap(([ref, kind]): RoleShown[] => {
      const there = stored.some(
        (role) => role.kind === kind && (role.venueId === null || role.venueId === here),
      )
      return there ? [] : [{ ...unmadeRole(kind, ref === 'owner' ? here : null), ref }]
    })
    // This venue's own are this page's, whoever works here; another venue's are where they see people.
    const theirs = stored.filter(({ venueId }) => isLive(venueId))
    const mayShow = theirs.filter(
      ({ venueId }) => venueId === null || knows.some(({ id }) => id === venueId),
    )
    return {
      ok: true,
      team: {
        roles: [...mayShow.map((role) => ({ ...role, ref: role.id })), ...unmade].map(view),
        rolesElsewhere: mayShow.length < theirs.length,
      },
    } as const
  })
}

/** A role as the list shows it: a stored one, or a default one of this venue not made yet. */
type RoleShown = Pick<
  typeof roles.$inferSelect,
  | 'name'
  | 'kind'
  | 'permissions'
  | 'version'
  | 'editedAt'
  | 'catalogueSeen'
  | 'venueId'
  | 'holder'
  | 'archivedAt'
> & { readonly id: string | null; readonly ref: string }

const unmadeRole = (
  kind: (typeof SHIPPED_KIND)[keyof typeof SHIPPED_KIND],
  venueId: Place,
): Omit<RoleShown, 'ref'> => ({
  id: null,
  name: shippedRole(kind).name,
  kind,
  permissions: [...shippedRole(kind).permissions],
  version: 1,
  editedAt: null,
  catalogueSeen: 1,
  venueId,
  holder: 'any',
  archivedAt: null,
})

/**
 * Whether this viewer reaches a person who works nowhere from this venue: the Staff page lists them
 * to whoever may remove them, or may end a phone they still have.
 */
async function reachesWithoutRole(
  tx: ReadOnly,
  standing: Standing,
  venueId: string,
  staffMemberId: string,
  key: 'people.remove' | 'people.phone',
): Promise<boolean> {
  const last = (await peopleWithoutRole(tx, staffMemberId)).get(staffMemberId)
  if (last === undefined) return false
  const answer = mayRemoveWithoutRole(last, {
    venueId,
    may: standing.access.holds(key, { venueId }),
    holdsAll: (keys) => standing.holdsAllOf([{ venueId, keys }]),
    everywhere: holdsEverywhere(standing, key),
  })
  return answer === 'yes'
}

/** A person's live phones, the newest first, each with who gave it where the viewer sees them. */
async function phonesShown(
  tx: ReadOnly,
  staffMemberId: string,
  sees: (held: readonly EverybodysRole[]) => boolean,
  everybody: ReadonlyMap<string, readonly EverybodysRole[]>,
): Promise<PhoneShown[]> {
  const phones = await tx
    .select({
      id: personPhones.id,
      device: authPasskey.device,
      addedAt: personPhones.createdAt,
      givenBy: personPhones.givenBy,
      giver: staffMembers.displayName,
    })
    .from(personPhones)
    .innerJoin(authPasskey, eq(authPasskey.id, personPhones.passkeyId))
    .leftJoin(staffMembers, eq(staffMembers.id, personPhones.givenBy))
    .where(and(eq(personPhones.staffMemberId, staffMemberId), isNull(personPhones.revokedAt)))
    .orderBy(desc(personPhones.createdAt), desc(personPhones.id))
  return phones.map(({ givenBy, giver, ...phone }) => ({
    ...phone,
    givenBy:
      restroGiver(givenBy) !== null
        ? 'restro'
        : giver !== null && sees(everybody.get(givenBy) ?? [])
          ? { name: giver }
          : null,
  }))
}

/** What became of a code made here, for whoever may make one. */
export async function readPhoneCodeState(
  pool: DbPool,
  input: TeamReadInput & { readonly codeId: string },
): Promise<
  | { readonly ok: true; readonly state: PhoneCodeState }
  | Refusal
  | { readonly ok: false; readonly code: 'code_missing' }
> {
  return withTenant(pool, input.tenantId, async (tx) => {
    const { standing, live } = await viewerOf(tx, input)
    if (!live.some(({ id }) => id === input.venueId)) {
      return { ok: false, code: 'venue_missing' } as const
    }
    if (!standing.access.holds('people.phone', { venueId: input.venueId })) {
      return { ok: false, code: 'permission_denied' } as const
    }
    const [code] = await tx
      .select({
        endedAt: personPhoneCodes.endedAt,
        endReason: personPhoneCodes.endReason,
        late: sql<boolean>`${personPhoneCodes.expiresAt} <= now()`,
      })
      .from(personPhoneCodes)
      .where(
        and(eq(personPhoneCodes.id, input.codeId), eq(personPhoneCodes.venueId, input.venueId)),
      )
    if (code === undefined) return { ok: false, code: 'code_missing' } as const
    if (code.endReason === 'used') return { ok: true, state: 'added' } as const
    return { ok: true, state: code.endedAt !== null || code.late ? 'over' : 'waiting' } as const
  })
}

/** What one person holds and where from, for somebody who holds `people.see` at this venue. */
export async function readPersonPermissions(
  pool: DbPool,
  input: TeamReadInput & { readonly staffMemberId: string },
): Promise<
  | { readonly ok: true; readonly person: PersonPermissions }
  | Refusal
  | { readonly ok: false; readonly code: 'staff_missing' }
> {
  return withTenant(pool, input.tenantId, async (tx) => {
    const { standing, sees, live } = await viewerOf(tx, input)
    if (!live.some(({ id }) => id === input.venueId)) {
      return { ok: false, code: 'venue_missing' } as const
    }
    if (!sees.some(({ id }) => id === input.venueId)) {
      return { ok: false, code: 'permission_denied' } as const
    }
    const [member] = await tx
      .select({
        id: staffMembers.id,
        name: staffMembers.displayName,
        email: authUser.email,
      })
      .from(staffMembers)
      .leftJoin(authUser, eq(authUser.id, staffMembers.userId))
      .where(and(eq(staffMembers.id, input.staffMemberId), isNull(staffMembers.archivedAt)))
    const everybody = await rolesOfEverybody(tx)
    const all = everybody.get(input.staffMemberId) ?? []
    const held = all.filter(({ deleted }) => !deleted)
    const isVisible = ({ venueId, deleted }: EverybodysRole) =>
      !deleted && (venueId === null || sees.some(({ id }) => id === venueId))
    const visible = held.filter(isVisible)
    const mayChange = mayChangePerson(standing, all)
    // A role at a deleted venue asks for the permission in the whole organisation.
    const reaches = async (key: 'people.remove' | 'people.phone') =>
      (all.length === 0 || holdsEverywhere(standing, key)) &&
      (await reachesWithoutRole(tx, standing, input.venueId, input.staffMemberId, key))
    // Somebody who works only at venues the viewer doesn't see is nobody they may be told of; nor is
    // somebody who works nowhere, but to those whose Staff page lists them.
    const told =
      held.length === 0
        ? mayChange &&
          ((await reaches('people.remove')) ||
            ((await reaches('people.phone')) &&
              (await tx.$count(
                personPhones,
                and(
                  eq(personPhones.staffMemberId, input.staffMemberId),
                  isNull(personPhones.revokedAt),
                ),
              )) > 0))
        : visible.length > 0
    if (member === undefined || !told) return { ok: false, code: 'staff_missing' } as const
    const gone = standing.holdsAllOf([{ venueId: null, keys: ['people.see'] }])
      ? all.filter(({ deleted }) => deleted)
      : []
    const names = new Map((await tx.select().from(venues)).map(({ id, name }) => [id, name]))
    const counts = (key: PermissionKey, role: EverybodysRole) =>
      PERMISSION_LIST[key].place !== 'restro' &&
      (role.kind === 'owner' || countedKeys(role.permissions).includes(key)) &&
      (PERMISSION_LIST[key].place !== 'org' || role.venueId === null)
    const reached = (from: readonly EverybodysRole[]) =>
      live.filter(({ id }) => from.some(({ venueId }) => venueId === null || venueId === id))
    const mayEnd = (role: EverybodysRole) => {
      const rest = held.filter((one) => one !== role)
      const kept = new Set(reached(rest).map(({ id }) => id))
      const left = reached(held).filter(({ id }) => !kept.has(id))
      return (
        mayChange &&
        role.kind !== 'owner' &&
        mayAt(
          standing,
          role.venueId === null ? 'org_people.give' : 'people.give_role',
          role.venueId,
        ) &&
        (left.length === 0 ||
          [input.venueId, ...left.map(({ id }) => id)].every((id) =>
            mayAt(standing, 'people.remove', id),
          ))
      )
    }
    // As `phone.end` and `phone.code_issue` ask it: at every place the person works.
    const worksHere = all.some(({ venueId }) => venueId === null || venueId === input.venueId)
    const mayEndPhone =
      mayChange &&
      all.every(({ venueId }) => mayAt(standing, 'people.phone', venueId)) &&
      (worksHere || (await reaches('people.phone')))
    const ownAccount = member.email !== null && !isPhoneAccountEmail(member.email)
    return {
      ok: true,
      person: {
        id: member.id,
        name: member.name,
        phones: await phonesShown(tx, member.id, (roles) => roles.some(isVisible), everybody),
        ownAccount,
        mayAddPhone: mayEndPhone && worksHere && !ownAccount,
        mayEndPhone,
        roles: [...visible, ...gone].map((role) => ({
          roleId: role.roleId,
          name: role.name,
          kind: role.kind,
          venue:
            role.venueId === null
              ? null
              : {
                  id: role.venueId,
                  name: names.get(role.venueId) ?? '',
                  deleted: role.deleted,
                },
          mayEnd: mayEnd(role),
        })),
        permissions: PERMISSION_KEYS.flatMap((key) => {
          const from = visible.filter((role) => counts(key, role))
          return from.length === 0
            ? []
            : [{ key, from: from.map(({ roleId, venueId }) => ({ roleId, venueId })) }]
        }),
        rolesElsewhere: visible.length + gone.length < all.length,
        mayChange,
      },
    } as const
  })
}

/**
 * The people of this venue, or of the whole organisation, whose PIN has been shown to somebody who
 * holds less than they do: it stays theirs until somebody draws them another one. For whoever holds
 * `people.see` here. Who it was is in the Log.
 */
export async function readSeenPins(
  pool: DbPool,
  input: TeamReadInput,
): Promise<{ readonly ok: true; readonly people: readonly SeenPin[] } | Refusal> {
  return withTenant(pool, input.tenantId, async (tx) => {
    const { standing, sees, live } = await viewerOf(tx, input)
    if (!live.some(({ id }) => id === input.venueId)) {
      return { ok: false, code: 'venue_missing' } as const
    }
    if (!sees.some(({ id }) => id === input.venueId)) {
      return { ok: false, code: 'permission_denied' } as const
    }
    const roles = await rolesOfEverybody(tx)
    const marked = await tx
      .select({
        id: staffMembers.id,
        name: staffMembers.displayName,
        pinSeenBy: staffMembers.pinSeenBy,
      })
      .from(staffMembers)
      .where(and(isNull(staffMembers.archivedAt), sql`cardinality(${staffMembers.pinSeenBy}) > 0`))
      .orderBy(asc(staffMembers.displayName), asc(staffMembers.id))
    const people = marked
      .map((person) => ({ ...person, held: roles.get(person.id) ?? [] }))
      .filter(({ held }) =>
        held.some(({ venueId }) => venueId === null || venueId === input.venueId),
      )
    const seen = await shownToLess(tx, input.tenantId, people)
    return {
      ok: true,
      people: people.flatMap(({ id, name, held }) =>
        seen.has(id)
          ? [
              {
                id,
                name,
                mayReset:
                  mayChangePerson(standing, held) &&
                  held.every(({ venueId }) => mayAt(standing, 'people.pin', venueId)),
              },
            ]
          : [],
      ),
    } as const
  })
}
