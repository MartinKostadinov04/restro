// A role at a venue for an end-to-end test's person (D157: a member of the organisation without a
// role at a venue opens none of its screens). A staff member for the account, a role at the venue
// holding `permissions`, and the assignment that joins them, written as the database owner.
// Idempotent: a rerun keeps the rows and sets the role's rights again. Refuses unless NODE_ENV is development and the database is on this machine.
import { roleRows } from '@restro/core/service/role-rows-testing'
import pg from 'pg'

import { assertDevEnvironment } from './guard'

/**
 * The rights of a role that reads a venue's screens and changes nothing on them: more than Staff's
 * (so the sign-in is not staff-only, D157), none that writes the menu, the design, the tables or a
 * setting. The Log is the one it adds.
 */
export const READS_ONLY: readonly string[] = ['log.view']

export interface VenueRoleOfPerson {
  readonly tenantId: string
  readonly venueId: string
  readonly userId: string
  /** The staff member's name, as the venue's roles screen shows it. */
  readonly displayName: string
  /** The role's name at the venue; never a default role's. */
  readonly roleName: string
  readonly permissions: readonly string[]
}

/** The owner's pool for a seed script, refused outside a developer's own machine. */
export function seedOwnerPool(script: string): pg.Pool {
  const url = process.env.DATABASE_URL_OWNER
  if (!url) throw new Error(`${script} needs DATABASE_URL_OWNER (see .env.example).`)
  assertDevEnvironment({ ...process.env, DATABASE_URL: url }, script)
  return new pg.Pool({ connectionString: url, max: 1 })
}

/**
 * A plain member's role at each of the venues: it reads their screens and changes nothing
 * (`READS_ONLY`). Opens and closes its own owner pool.
 */
export async function readerAtVenues(
  script: string,
  person: { tenantId: string; userId: string; displayName: string },
  venueIds: readonly string[],
): Promise<void> {
  const owner = seedOwnerPool(script)
  try {
    for (const venueId of venueIds)
      await holdRoleAtVenue(owner, {
        ...person,
        venueId,
        roleName: 'Reader',
        permissions: READS_ONLY,
      })
  } finally {
    await owner.end()
  }
}

/**
 * Removes every role that belongs to one venue, and who holds it, before a seed deletes the venues
 * themselves. The organisation's own owner and admin stay.
 */
export async function clearVenueRoles(owner: pg.Pool, tenantId: string): Promise<void> {
  for (const table of ['role_assignments', 'roles']) {
    await owner.query(`delete from restro.${table} where tenant_id = $1 and venue_id is not null`, [
      tenantId,
    ])
  }
}

/** Gives the person `roleName` at the venue, holding `permissions`. */
export async function holdRoleAtVenue(owner: pg.Pool, person: VenueRoleOfPerson): Promise<void> {
  const { tenantId, venueId, permissions } = person
  const rows = roleRows(owner, tenantId, 'e2e-seed')
  const staffId = await rows.personOf(person.userId, person.displayName)
  const held = await owner.query<{ id: string; role_id: string }>(
    `select id, role_id from restro.role_assignments
      where tenant_id = $1 and staff_member_id = $2 and venue_id = $3
      order by created_at desc limit 1`,
    [tenantId, staffId, venueId],
  )
  const [assignment] = held.rows
  if (assignment === undefined) {
    const roleId = await rows.venueRole({ venueId, name: person.roleName, permissions })
    await rows.holdAtVenue(staffId, venueId, roleId)
    return
  }
  await rows.setPermissions(assignment.role_id, permissions)
  await owner.query('update restro.role_assignments set ended_at = null where id = $1', [
    assignment.id,
  ])
}
