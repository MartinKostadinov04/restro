// Real people for a test that fakes only the session: core reads who may do what from their rows
// (D212), whatever the session says about them.

import { newId } from '@restro/core'
import { roleRows } from '@restro/core/role-rows-testing'
import type pg from 'pg'

/** As the session names a role. Several roles of one person are written with a comma. */
const ROLES = ['owner', 'admin', 'member', 'member,owner', 'member,admin'] as const

/** One person of the organisation for each role; `.get(role)` is their account. */
export async function addPeople(
  owner: pg.Pool,
  tenantId: string,
): Promise<ReadonlyMap<string, string>> {
  await owner.query(
    `insert into restro.auth_organization (id, name, slug) values ($1, 'Test organisation', $2)
     on conflict do nothing`,
    [tenantId, tenantId.toLowerCase().replaceAll('_', '-')],
  )
  const people = new Map<string, string>()
  for (const role of ROLES) {
    const userId = `person-${newId('us').slice(3)}`
    people.set(role, userId)
    await owner.query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
      userId,
      'Tester',
      `${userId}@example.test`,
    ])
    await owner.query(
      'insert into restro.auth_member (id, organization_id, user_id, role) values ($1, $2, $3, $4)',
      [`mb-${userId}`, tenantId, userId, 'member'],
    )
    const held = role === 'member,owner' ? 'owner' : role === 'member,admin' ? 'admin' : role
    if (held !== 'member') await roleRows(owner, tenantId).holdEverywhere(userId, held)
  }
  return people
}

/** Removes what `addPeople` made, before the organisation's own rows go. */
export async function removePeople(owner: pg.Pool, tenantId: string): Promise<void> {
  const { rows } = await owner.query<{ id: string }>(
    'delete from restro.auth_member where organization_id = $1 returning user_id as id',
    [tenantId],
  )
  for (const table of ['role_assignments', 'staff_members', 'roles']) {
    await owner.query(`delete from restro.${table} where tenant_id = $1`, [tenantId])
  }
  await owner.query('delete from restro.auth_organization where id = $1', [tenantId])
  await owner.query('delete from restro.auth_user where id = any($1)', [rows.map(({ id }) => id)])
}
