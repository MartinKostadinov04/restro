// A role at a venue for an end-to-end test's person (D157: a member of the organisation without a
// role at a venue opens none of its screens). A staff member for the account, a role at the venue
// holding `permissions`, and the assignment that joins them, written as the database owner the way
// the other e2e seeds write staff. Idempotent: a rerun keeps the rows and sets the role's rights
// again. Refuses unless NODE_ENV is development and the database is on this machine.
import { newId } from '@restro/core'
import pg from 'pg'

import { assertDevEnvironment } from './guard'

const SEED = ['restro', 'system', 'e2e-seed'] as const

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

/** Gives the person `roleName` at the venue, holding `permissions`. */
export async function holdRoleAtVenue(owner: pg.Pool, person: VenueRoleOfPerson): Promise<void> {
  const { tenantId, venueId, userId } = person
  const found = await owner.query<{ id: string }>(
    'select id from restro.staff_members where tenant_id = $1 and user_id = $2',
    [tenantId, userId],
  )
  let staffId = found.rows[0]?.id
  if (staffId === undefined) {
    staffId = newId('sm')
    await owner.query(
      `insert into restro.staff_members (id, tenant_id, display_name, user_id, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [staffId, tenantId, person.displayName, userId, ...SEED],
    )
  }
  const assigned = await owner.query<{ role_id: string }>(
    `select role_id from restro.staff_assignments
      where tenant_id = $1 and staff_member_id = $2 and venue_id = $3`,
    [tenantId, staffId, venueId],
  )
  const roleId = assigned.rows[0]?.role_id
  if (roleId !== undefined) {
    await owner.query(
      'update restro.venue_roles set permissions = $3::jsonb where tenant_id = $1 and id = $2',
      [tenantId, roleId, JSON.stringify(person.permissions)],
    )
    await owner.query(
      `update restro.staff_assignments set ended_at = null
        where tenant_id = $1 and staff_member_id = $2 and venue_id = $3`,
      [tenantId, staffId, venueId],
    )
    return
  }
  const newRole = newId('rl')
  await owner.query(
    `insert into restro.venue_roles (id, tenant_id, venue_id, name, permissions, source, actor, job_id)
     values ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)`,
    [newRole, tenantId, venueId, person.roleName, JSON.stringify(person.permissions), ...SEED],
  )
  await owner.query(
    `insert into restro.staff_assignments (tenant_id, staff_member_id, venue_id, role_id, source, actor, job_id)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [tenantId, staffId, venueId, newRole, ...SEED],
  )
}
