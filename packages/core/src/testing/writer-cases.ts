// What the generated tests of a writer's permission share: a person who holds exactly these
// permissions, and everything an organisation has stored, to show that a refused write left it alone.

import { PERMISSION_LIST_VERSION } from '../access'
import { newId } from '../ids'
import { roleRows } from './role-rows'
import type { ServiceWorld } from './service-world'

/** Somebody signed in, as a write names them. */
interface SignedInPerson {
  readonly kind: 'user'
  readonly userId: string
  readonly sessionId: string
}

/** In place of a venue: a role held for the whole organisation. */
export const EVERYWHERE = 'everywhere'

/** Somebody with a role at each place that holds exactly these permissions. */
export async function personWith(
  world: ServiceWorld,
  at: Readonly<Record<string, readonly string[]>>,
): Promise<SignedInPerson> {
  const rows = roleRows(world.owner, world.tenantId)
  const userId = await world.addUser('member')
  const staffMemberId = await rows.personOf(userId)
  for (const [place, permissions] of Object.entries(at)) {
    const venueId = place === EVERYWHERE ? null : place
    const roleId = newId('rl')
    await world.owner.query(
      `insert into restro.roles
         (id, tenant_id, venue_id, name, permissions, kind, catalogue_seen, source, actor, job_id)
       values ($1, $2, $3, $4, $5, null, $6, 'restro', 'system', 'test-seed')`,
      [roleId, world.tenantId, venueId, roleId, [...permissions], PERMISSION_LIST_VERSION],
    )
    await rows.holdAtVenue(staffMemberId, venueId, roleId)
  }
  return { kind: 'user', userId, sessionId: `ses-${userId}` }
}

/** Reads every row these organisations have, in every table that belongs to one, as digests. */
export async function storedOf(
  world: ServiceWorld,
  tenantIds: readonly string[] = [world.tenantId],
): Promise<() => Promise<Record<string, unknown>[]>> {
  const { rows } = await world.owner.query<{ name: string }>(
    `select c.table_name as name from information_schema.columns c
       join information_schema.tables t using (table_schema, table_name)
      where c.table_schema = 'restro' and c.column_name = 'tenant_id'
        and t.table_type = 'BASE TABLE' order by 1`,
  )
  const names = rows.map(({ name }) => name)
  // The list is read from the database: one that came back short would compare nothing.
  for (const name of ['areas', 'assets', 'job_runs', 'nodes', 'tables', 'tags', 'venues']) {
    if (!names.includes(name)) throw new Error(`the organisation's rows leave out ${name}`)
  }
  const digests = names.map(
    (name) =>
      `select '${name}' as name, md5(string_agg(t::text, '|' order by t::text)) as digest
         from restro."${name}" t where t.tenant_id = any($1)`,
  )
  // An organisation's own row names itself by its id.
  const own = `select 'tenants' as name, md5(string_agg(t::text, '|' order by t::text)) as digest
                 from restro.tenants t where t.id = any($1)`
  // The earlier address names say `organization_id`, as Better Auth's own tables do.
  const slugs = `select 'organization_slug_history' as name,
                        md5(string_agg(t::text, '|' order by t::text)) as digest
                   from restro.organization_slug_history t where t.organization_id = any($1)`
  const everything = [...digests, own, slugs].join(' union all ')
  return async () => (await world.owner.query(everything, [tenantIds])).rows
}
