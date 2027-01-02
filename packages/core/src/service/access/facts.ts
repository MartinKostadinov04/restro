// What the database says of whoever acts, read in one statement (the permissions plan, §3): the
// person behind the sign-in, the roles they have and where, the shared tablet the sign-in is, and
// whether it is Restro's team's. Everything that decides access is worked out from these facts
// (`standing.ts` in the new permissions, `grants.ts` in the ones the unmoved checks still ask), so
// the two can't disagree and a page asks once.
//
// A role is held through `role_assignments` and nothing else (D212). A membership (`auth_member`)
// says only that the account may sign in to the organisation: its `role` column gives nothing.
//
// A page may pass on what it has read (`factsOf`). A write never does: it asks again inside its own
// transaction, once its locks are taken.

import {
  authMember,
  type DbPool,
  operators,
  roleAssignments,
  roles,
  sharedDevices,
  staffMembers,
  tenants,
  venues,
  withTenant,
} from '@restro/db'
import type { WriteTx } from '@restro/db/write'
import { and, eq, isNull, or, type SQL, sql } from 'drizzle-orm'

import type { HeldRole } from '../../access/closed'
import { countedKeys } from '../../access/closure'
import type { ServiceActor } from '../context'
import { PIN_STILL_THEIRS } from '../shared-device'

export type { HeldRole } from '../../access/closed'

/** The read side of a transaction: the check never writes. */
export type ReadOnly = Pick<WriteTx, 'select'>

/**
 * What `auth_member.role` says of a membership that has ended (#1252). The app may not delete a
 * membership row (D83), so the web app marks it once the person has left (`finishLeaving`).
 */
export const LEFT_ROLE = 'left'

/** Somebody who came through a sign-in: an account's own, or a PIN on a shared tablet's. */
export type SignedIn =
  | { readonly userId: string; readonly sessionId: string }
  | { readonly staffMemberId: string; readonly sessionId: string }

/** The shared tablet a sign-in is. */
export interface TabletFacts {
  readonly id: string
  readonly venueId: string
  readonly name: string
  /** What its own role contains, which is what it may do with nobody named. */
  readonly keys: readonly string[]
  /** Who last typed a PIN on it and when they last acted; null for nobody, or somebody who left. */
  readonly person: {
    readonly staffMemberId: string
    readonly name: string
    readonly at: Date
  } | null
}

/** One sign-in in one organisation, as the database says it is now. */
export interface ActorFacts {
  readonly tenantId: string
  readonly who: SignedIn
  /** The account has a live grant of Restro's team (D211). */
  readonly team: boolean
  /** The account has a membership of the organisation, ended or not. */
  readonly member: boolean
  /** That membership has ended (see `endedAccounts` in `grants.ts`). */
  readonly ended: boolean
  /** The live shared tablet the session is, or null for a person's own sign-in. */
  readonly tablet: TabletFacts | null
  /** The session was a shared tablet and is none now: a tablet never becomes a person's sign-in. */
  readonly tabletStopped: boolean
  /** Their entry in the team: by the account, or the one the PIN named. Null when they left. */
  readonly person: {
    readonly id: string
    readonly userId: string | null
    readonly name: string
  } | null
  /** The live roles that person has, each with where. */
  readonly roles: readonly HeldRole[]
}

/** The facts read here, so that only those can be passed on. */
const READ_HERE = new WeakSet<ActorFacts>()

interface RoleRow {
  readonly kind: string | null
  readonly venueId: string | null
  readonly keys: readonly string[]
}

export function heldRole({ kind, venueId, keys: stored }: RoleRow): HeldRole[] {
  const keys = countedKeys(stored)
  switch (kind) {
    case 'owner':
      return venueId === null ? [{ kind, venueId }] : []
    case 'admin':
      return venueId === null ? [{ kind, venueId, keys }] : []
    case 'shared_tablet':
      // A tablet's role is never a person's; the database refuses the row too.
      return []
    case 'venue_owner':
    case 'manager':
    case 'staff':
      return [{ kind, venueId, keys }]
    default:
      return [{ kind: null, venueId, keys }]
  }
}

/**
 * The live roles everybody of the organisation has at a live venue, by account, those for the whole
 * organisation included: for who may be told something, asked of many people at once
 * (`rolesHold`). They are the roles each of them would act with after signing in, so nobody is
 * told what they could not open.
 */
export async function rolesOfEverybodyAt(
  tx: ReadOnly,
  at: { readonly tenantId: string; readonly venueId: string },
): Promise<ReadonlyMap<string, readonly HeldRole[]>> {
  const rows = await tx
    .select({
      userId: authMember.userId,
      kind: roles.kind,
      venueId: roleAssignments.venueId,
      keys: roles.permissions,
    })
    .from(staffMembers)
    .innerJoin(
      authMember,
      and(
        eq(authMember.organizationId, staffMembers.tenantId),
        eq(authMember.userId, staffMembers.userId),
      ),
    )
    .innerJoin(
      roleAssignments,
      and(
        eq(roleAssignments.tenantId, staffMembers.tenantId),
        eq(roleAssignments.staffMemberId, staffMembers.id),
        isNull(roleAssignments.endedAt),
        or(isNull(roleAssignments.venueId), eq(roleAssignments.venueId, at.venueId)),
      ),
    )
    .innerJoin(
      roles,
      and(
        eq(roles.tenantId, roleAssignments.tenantId),
        eq(roles.id, roleAssignments.roleId),
        isNull(roles.archivedAt),
      ),
    )
    .innerJoin(
      venues,
      and(
        eq(venues.tenantId, staffMembers.tenantId),
        eq(venues.id, at.venueId),
        isNull(venues.archivedAt),
      ),
    )
    .where(and(eq(staffMembers.tenantId, at.tenantId), isNull(staffMembers.archivedAt)))
  const held = new Map<string, HeldRole[]>()
  for (const { userId, ...row } of rows) {
    held.set(userId, [...(held.get(userId) ?? []), ...heldRole(row)])
  }
  return held
}

interface TabletRow {
  readonly id: string
  readonly venueId: string
  readonly name: string
  readonly keys: readonly string[] | null
  readonly personId: string | null
  readonly personName: string | null
  readonly personAt: string | null
}

function tabletFacts(row: TabletRow | null): TabletFacts | null {
  if (row === null) return null
  const { id, venueId, name, personId, personName, personAt } = row
  const person =
    personId === null || personName === null || personAt === null
      ? null
      : { staffMemberId: personId, name: personName, at: new Date(personAt) }
  return { id, venueId, name, keys: countedKeys(row.keys ?? []), person }
}

/**
 * A question inside the statement. Drizzle leaves the table's name out of columns that stand
 * directly in the list of a select from one table, and these are of other tables.
 */
const asked = <T>(question: SQL): SQL<T> => sql<T>`${question}`

/** Reads the facts of a sign-in in the organisation, in one statement. */
export async function readFacts(
  tx: ReadOnly,
  tenantId: string,
  signedIn: SignedIn,
): Promise<ActorFacts> {
  const { sessionId } = signedIn
  const who: SignedIn =
    'userId' in signedIn
      ? { userId: signedIn.userId, sessionId }
      : { staffMemberId: signedIn.staffMemberId, sessionId }
  const userId = sql`${'userId' in who ? who.userId : null}::text`
  const isThem =
    'userId' in who
      ? sql`${staffMembers.userId} = ${who.userId}`
      : sql`${staffMembers.id} = ${who.staffMemberId}`
  const ownPerson = sql`${staffMembers.tenantId} = ${tenants.id} and ${isThem} and ${staffMembers.archivedAt} is null`
  const ownSession = sql`${sharedDevices.tenantId} = ${tenants.id} and ${sharedDevices.sessionId} = ${sessionId}`

  const [row] = await tx
    .select({
      team: asked<boolean>(sql`exists (
        select 1 from ${operators}
        where ${operators.userId} = ${userId} and ${operators.revokedAt} is null)`),
      membership: asked<string | null>(sql`(
        select ${authMember.role} from ${authMember}
        where ${authMember.organizationId} = ${tenants.id} and ${authMember.userId} = ${userId}
        limit 1)`),
      leftBefore: asked<boolean>(sql`exists (
        select 1 from ${staffMembers}
        where ${staffMembers.tenantId} = ${tenants.id} and ${staffMembers.userId} = ${userId}
          and ${staffMembers.archivedAt} is not null)`),
      tablet: asked<TabletRow | null>(sql`(
        select jsonb_build_object(
          'id', ${sharedDevices.id}, 'venueId', ${sharedDevices.venueId},
          'name', ${sharedDevices.name}, 'keys', to_jsonb(${roles.permissions}),
          'personId', ${staffMembers.id}, 'personName', ${staffMembers.displayName},
          'personAt', ${sharedDevices.personAt})
        from ${sharedDevices}
        left join ${roles} on ${roles.tenantId} = ${sharedDevices.tenantId}
          and ${roles.id} = ${sharedDevices.roleId} and ${roles.archivedAt} is null
        left join ${staffMembers} on ${staffMembers.tenantId} = ${sharedDevices.tenantId}
          and ${staffMembers.id} = ${sharedDevices.personStaffMemberId}
          and ${staffMembers.archivedAt} is null and ${PIN_STILL_THEIRS}
        where ${ownSession} and ${sharedDevices.revokedAt} is null
        limit 1)`),
      wasTablet: asked<boolean>(sql`exists (select 1 from ${sharedDevices} where ${ownSession})`),
      person: asked<ActorFacts['person']>(sql`(
        select jsonb_build_object('id', ${staffMembers.id}, 'userId', ${staffMembers.userId},
          'name', ${staffMembers.displayName})
        from ${staffMembers} where ${ownPerson} limit 1)`),
      roles: asked<RoleRow[]>(sql`(
        select coalesce(jsonb_agg(jsonb_build_object('kind', ${roles.kind},
          'venueId', ${roleAssignments.venueId}, 'keys', to_jsonb(${roles.permissions}))), '[]')
        from ${staffMembers}
        join ${roleAssignments} on ${roleAssignments.tenantId} = ${staffMembers.tenantId}
          and ${roleAssignments.staffMemberId} = ${staffMembers.id}
          and ${roleAssignments.endedAt} is null
        join ${roles} on ${roles.tenantId} = ${roleAssignments.tenantId}
          and ${roles.id} = ${roleAssignments.roleId} and ${roles.archivedAt} is null
        where ${ownPerson})`),
    })
    .from(tenants)
    .where(eq(tenants.id, tenantId))

  const membership = row?.membership ?? null
  const person = row?.person ?? null
  const tablet = tabletFacts(row?.tablet ?? null)
  const left = row?.leftBefore === true || membership === LEFT_ROLE
  const facts: ActorFacts = {
    tenantId,
    who,
    team: row?.team === true,
    member: membership !== null,
    ended: membership !== null && person === null && left,
    tablet,
    tabletStopped: tablet === null && row?.wasTablet === true,
    person,
    roles: (row?.roles ?? []).flatMap(heldRole),
  }
  READ_HERE.add(facts)
  return facts
}

/** The same outside a transaction, for a page that will pass the facts on to what it draws. */
export async function loadFacts(
  pool: DbPool,
  tenantId: string,
  signedIn: SignedIn,
): Promise<ActorFacts> {
  return withTenant(pool, tenantId, (tx) => readFacts(tx, tenantId, signedIn))
}

/** An actor who came through a sign-in, so there is something to read of them. */
export type SignedInActor = Extract<ServiceActor, { readonly kind: 'user' | 'operator' | 'staff' }>

function sameSignIn(a: SignedIn, b: SignedIn): boolean {
  if (a.sessionId !== b.sessionId) return false
  if ('userId' in a) return 'userId' in b && a.userId === b.userId
  return 'staffMemberId' in b && a.staffMemberId === b.staffMemberId
}

/**
 * The facts of this actor: `known`, when they were read here for the same sign-in in the same
 * organisation, or else read now.
 */
export async function factsOf(
  tx: ReadOnly,
  tenantId: string,
  actor: SignedInActor,
  known?: ActorFacts,
): Promise<ActorFacts> {
  const signedIn: SignedIn =
    actor.kind === 'staff'
      ? { staffMemberId: actor.staffMemberId, sessionId: actor.sessionId }
      : { userId: actor.userId, sessionId: actor.sessionId }
  const usable =
    known !== undefined &&
    READ_HERE.has(known) &&
    known.tenantId === tenantId &&
    sameSignIn(known.who, signedIn)
  return usable ? known : readFacts(tx, tenantId, signedIn)
}
