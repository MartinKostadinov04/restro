// Making and ending an owner (D212; the permissions plan, §2). An owner is three rows: the person,
// the organisation's Owner role and the assignment between them. One handler makes whichever of
// them is missing, in one transaction, so it can be repeated and repairs whatever an earlier try
// or another tool left half made.

import {
  authMember,
  authUser,
  roleAssignments,
  roles,
  sharedDevices,
  staffMembers,
} from '@restro/db'
import { and, asc, eq, isNull } from 'drizzle-orm'

import { PERMISSION_LIST_VERSION, shippedRole } from '../../access'
import { newId } from '../../ids'
import { isDeviceAccountEmail } from '../device-pairing'
import { endedAccounts, holdsOperatorGrant } from '../grants'
import { listDetails } from '../log'
import { hasOwnerWhoCanSignIn, ownersOf } from '../owners'
import { accepted, refused, type ServiceResult } from '../results'
import type { OrganizationTx } from './definition'

interface NewOwner {
  /** Their account, already a member of the organisation. */
  readonly userId: string
  /** What the person is called, if the organisation has no person for the account yet. */
  readonly displayName: string
}

/**
 * `owner.first`: nobody's permission is asked, so it never adds an owner to an organisation that
 * already has a different one.
 */
export async function makeFirstOwner(
  otx: OrganizationTx,
  command: NewOwner,
): Promise<ServiceResult> {
  const owners = await ownersOf(otx.tx, otx.tenantId)
  if (owners.some(({ userId }) => userId !== command.userId)) return refused(null, 'owner_exists')
  return addOwner(otx, command)
}

/** `owner.add`: the person, the Owner role and the assignment, each made if it is missing. */
export async function addOwner(otx: OrganizationTx, command: NewOwner): Promise<ServiceResult> {
  if (!(await mayBeAPerson(otx, command.userId))) return refused(null, 'account_unknown')
  const staffMemberId = await personOf(otx, command)
  const roleId = await ownerRoleOf(otx)
  const before = await rolesHeld(otx, staffMemberId)
  if (!before.some((held) => held.roleId === roleId)) {
    await otx.tx.insert(roleAssignments).values({
      id: newId('ra'),
      tenantId: otx.tenantId,
      staffMemberId,
      roleId,
      roleHolder: 'owner',
      venueId: null,
      ...otx.provenance,
    })
    await logRoles(otx, 'assigned', { staffMemberId, roleId, before })
  }
  return accepted(null, { details: { staffMemberId, roleId } })
}

/** `owner.remove`: an owner may remove themselves too, as long as another one can sign in. */
export async function removeOwner(
  otx: OrganizationTx,
  command: { readonly staffMemberId: string },
): Promise<ServiceResult> {
  const { staffMemberId } = command
  const [person] = await otx.tx
    .select({ id: staffMembers.id })
    .from(staffMembers)
    .where(and(eq(staffMembers.id, staffMemberId), isNull(staffMembers.archivedAt)))
    .for('update')
  if (person === undefined) return refused(null, 'staff_missing')
  const before = await rolesHeld(otx, staffMemberId)
  const owner = before.find(({ kind }) => kind === 'owner')
  if (owner === undefined) return refused(null, 'owner_missing')
  await otx.tx
    .update(roleAssignments)
    .set({ endedAt: otx.now, updatedAt: otx.now, ...otx.provenance })
    .where(eq(roleAssignments.id, owner.id))
  if (!(await hasOwnerWhoCanSignIn(otx.tx, otx.tenantId))) return refused(null, 'last_owner')
  await logRoles(otx, 'ended', { staffMemberId, roleId: owner.roleId, before })
  return accepted(null, { details: { staffMemberId, roleId: owner.roleId } })
}

/**
 * Whether the account may be a person of this organisation: a member who has not left, not a
 * tablet's own account, and not on Restro's team (D212: the team's access is never a club's role).
 */
async function mayBeAPerson(otx: OrganizationTx, userId: string): Promise<boolean> {
  const { tx, tenantId } = otx
  const [membership] = await tx
    .select({ email: authUser.email })
    .from(authMember)
    .innerJoin(authUser, eq(authUser.id, authMember.userId))
    .where(and(eq(authMember.organizationId, tenantId), eq(authMember.userId, userId)))
  if (membership === undefined || isDeviceAccountEmail(membership.email)) return false
  const [device] = await tx
    .select({ id: sharedDevices.id })
    .from(sharedDevices)
    .where(eq(sharedDevices.accountUserId, userId))
  if (device !== undefined) return false
  if ((await endedAccounts(tx, tenantId, [userId])).has(userId)) return false
  return !(await holdsOperatorGrant(tx, userId))
}

async function personOf(otx: OrganizationTx, owner: NewOwner): Promise<string> {
  const [person] = await otx.tx
    .select({ id: staffMembers.id })
    .from(staffMembers)
    .where(and(eq(staffMembers.userId, owner.userId), isNull(staffMembers.archivedAt)))
    .orderBy(asc(staffMembers.id))
    .limit(1)
    .for('update')
  if (person !== undefined) return person.id
  const id = newId('sm')
  await otx.tx.insert(staffMembers).values({
    id,
    tenantId: otx.tenantId,
    displayName: owner.displayName,
    userId: owner.userId,
    ...otx.provenance,
  })
  await otx.log({ kind: 'staff.changed', toState: 'added', details: { staffMemberId: id } })
  return id
}

async function ownerRoleOf(otx: OrganizationTx): Promise<string> {
  const [role] = await otx.tx
    .select({ id: roles.id })
    .from(roles)
    .where(and(eq(roles.kind, 'owner'), isNull(roles.archivedAt)))
  if (role !== undefined) return role.id
  const id = newId('rl')
  const { kind, name, permissions } = shippedRole('owner')
  await otx.tx.insert(roles).values({
    id,
    tenantId: otx.tenantId,
    kind,
    name,
    permissions: [...permissions],
    catalogueSeen: PERMISSION_LIST_VERSION,
    ...otx.provenance,
  })
  await otx.log({ kind: 'role.changed', toState: 'created', details: { roleId: id } })
  return id
}

interface HeldAssignment {
  readonly id: string
  readonly roleId: string
  readonly kind: string | null
  readonly venueId: string | null
}

async function rolesHeld(otx: OrganizationTx, staffMemberId: string): Promise<HeldAssignment[]> {
  return otx.tx
    .select({
      id: roleAssignments.id,
      roleId: roleAssignments.roleId,
      kind: roles.kind,
      venueId: roleAssignments.venueId,
    })
    .from(roleAssignments)
    .innerJoin(roles, eq(roles.id, roleAssignments.roleId))
    .where(and(eq(roleAssignments.staffMemberId, staffMemberId), isNull(roleAssignments.endedAt)))
    .orderBy(asc(roleAssignments.id))
}

/**
 * A role held for the whole organisation began or ended: once in the organisation's Log with every
 * role the person holds, and once in the Log of each venue it reaches with those that reach it.
 */
async function logRoles(
  otx: OrganizationTx,
  toState: 'assigned' | 'ended',
  change: {
    readonly staffMemberId: string
    readonly roleId: string
    readonly before: readonly HeldAssignment[]
  },
): Promise<void> {
  const { staffMemberId, roleId, before } = change
  const after = await rolesHeld(otx, staffMemberId)
  const entry = (venueId: string | null) => {
    const named = (held: readonly HeldAssignment[]) =>
      held
        .filter((one) => venueId === null || one.venueId === null || one.venueId === venueId)
        .map((one) => (one.venueId === null ? one.roleId : `${one.roleId}:${one.venueId}`))
    return {
      kind: 'assignment.changed',
      toState,
      details: {
        staffMemberId,
        roleId,
        ...listDetails('rolesBefore', named(before)),
        ...listDetails('rolesAfter', named(after)),
      },
    } as const
  }
  await otx.log(entry(null))
  for (const venue of otx.venues) await otx.logAt(venue, entry(venue.id))
}
