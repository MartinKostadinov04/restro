// Set-up of the tests about who may change whom (D212; the permissions plan, §5): an organisation
// with two venues, roles written in single permissions, people with any number of them, and what
// everybody holds, read straight from the rows. That last one is the tests' own account of it: it
// shares no code with what the commands compare, so the two can disagree.
import { randomUUID } from 'node:crypto'

import { isPermissionKey, PERMISSION_KEYS, PERMISSION_LIST, type PermissionKey } from '../access'
import { NO_OPEN_PAYMENTS, testSlug } from '../apply/test-database'
import { newId } from '../ids'
import { prepareDeletedVenue, prepareVenue } from './prepare-venue'
import { roleRows } from './role-rows'
import { openServiceWorld } from './service-world'

/** Somebody signed in with an account of their own, as the service path names them. */
export interface Account {
  readonly kind: 'user' | 'operator'
  readonly userId: string
  readonly sessionId: string
}
/** A venue, or null for the whole organisation. */
type At = string | null
/** What somebody holds: one `place|permission` for each. */
export type Holdings = ReadonlySet<string>

const PROVENANCE = ['restro', 'system', 'test-seed'] as const
const EVERYWHERE = 'everywhere'

export async function openTeamRows(name: string) {
  const world = await openServiceWorld(name)
  const { owner, tenantId, venueId: first } = world
  const second = (
    await prepareVenue(world.app, tenantId, { name: 'Second', slug: testSlug(`${name}-b`) })
  ).id
  const rows = roleRows(owner, tenantId)

  /** A role holding exactly these, of one venue or of the organisation. */
  async function role(
    keys: readonly PermissionKey[],
    { venueId = null, kind = null }: { venueId?: At; kind?: string | null } = {},
  ): Promise<`rl_${string}`> {
    const id = newId('rl') as `rl_${string}`
    await owner.query(
      `insert into restro.roles
         (id, tenant_id, venue_id, name, permissions, kind, catalogue_seen, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, 1, $7, $8, $9)`,
      [id, tenantId, venueId, `Role ${id.slice(3, 15)}`, [...keys], kind, ...PROVENANCE],
    )
    return id
  }

  /** Somebody with a sign-in of their own and these roles. */
  async function person(...held: readonly (readonly [role: string, at: At])[]) {
    const userId = await world.addUser('member')
    const id = (await rows.personOf(userId)) as `sm_${string}`
    for (const [roleId, at] of held) await rows.holdAtVenue(id, at, roleId)
    return { id, userId, as: { kind: 'user', userId, sessionId: randomUUID() } satisfies Account }
  }

  /** Somebody with these roles and no account: they use the tablet, or a phone added with a code. */
  async function withoutAccount(...held: readonly (readonly [role: string, at: At])[]) {
    const them = await person(...held)
    await owner.query('update restro.staff_members set user_id = null where id = $1', [them.id])
    return them
  }

  /** An owner or an admin of the organisation, who can sign in. */
  async function everywhere(kind: 'owner' | 'admin') {
    const userId = await world.addUser(kind)
    const id = (await rows.personOf(userId)) as `sm_${string}`
    await owner.query(
      `insert into restro.auth_account (id, account_id, provider_id, user_id, password)
       values ($1, $2, 'credential', $2, 'a-hash')`,
      [`ac-${userId}`, userId],
    )
    return { id, userId, as: { kind: 'user', userId, sessionId: randomUUID() } satisfies Account }
  }

  /** A tablet paired with a code, on the shipped tablet role. */
  async function tablet(venueId: string): Promise<`dv_${string}`> {
    const sessionId = randomUUID()
    const id = await rows.tablet(venueId, sessionId)
    await owner.query(
      `update restro.shared_devices set account_user_id = $2, credential_hash = $3 where id = $1`,
      [id, await world.addUser('member'), 'a'.repeat(64)],
    )
    return id as `dv_${string}`
  }

  /** One more venue, to be deleted and brought back. */
  async function thirdVenue() {
    const { id } = await prepareVenue(world.app, tenantId, {
      name: 'Gone',
      slug: testSlug(`${name}-c`),
    })
    return {
      id: id as `vn_${string}`,
      remove: () => prepareDeletedVenue(world.app, tenantId, id, NO_OPEN_PAYMENTS),
      bringBack: () =>
        owner.query('update restro.venues set archived_at = null where id = $1', [id]),
    }
  }

  async function operator(): Promise<Account> {
    const userId = await world.addUser()
    await world.addOperator(userId)
    return { kind: 'operator', userId, sessionId: randomUUID() }
  }

  /** What everybody holds now: people by their id, tablets by theirs. */
  async function holdings(): Promise<Map<string, Holdings>> {
    const { rows: found } = await owner.query<{
      who: string
      at: At
      kind: string | null
      permissions: string[]
    }>(
      `select a.staff_member_id as who, a.venue_id as at, r.kind, r.permissions
         from restro.role_assignments a join restro.roles r on r.id = a.role_id
         join restro.staff_members s on s.id = a.staff_member_id
        where a.tenant_id = $1 and a.ended_at is null and s.archived_at is null
       union all
       select d.id, d.venue_id, r.kind, r.permissions
         from restro.shared_devices d join restro.roles r on r.id = d.role_id
        where d.tenant_id = $1 and d.revoked_at is null`,
      [tenantId],
    )
    const all = new Map<string, Set<string>>()
    for (const { who, at, kind, permissions } of found) {
      const held = all.get(who) ?? new Set<string>()
      all.set(who, held)
      const keys =
        kind === 'owner'
          ? PERMISSION_KEYS.filter((key) => PERMISSION_LIST[key].place !== 'restro')
          : permissions.filter(isPermissionKey)
      for (const key of keys) {
        const { place } = PERMISSION_LIST[key]
        if (place === 'org' ? at !== null : place !== 'venue') continue
        // Held everywhere is held at each venue as well, and is more than holding it at each.
        for (const where of at === null ? [EVERYWHERE, first, second] : [at]) {
          held.add(`${where}|${key}`)
        }
      }
    }
    return all
  }

  /** Every row a people or role command could have written, to show that a refusal wrote none. */
  async function rowsNow(): Promise<string> {
    const { rows: found } = await owner.query<{ state: string }>(
      `select jsonb_build_array(
          (select jsonb_agg(to_jsonb(r) order by r.id) from restro.roles r where r.tenant_id = $1),
          (select jsonb_agg(to_jsonb(a) order by a.id) from restro.role_assignments a where a.tenant_id = $1),
          (select jsonb_agg(to_jsonb(s) order by s.id) from restro.staff_members s where s.tenant_id = $1),
          (select jsonb_agg(to_jsonb(d) order by d.id) from restro.shared_devices d where d.tenant_id = $1),
          (select jsonb_agg(to_jsonb(c) order by c.id) from restro.person_phone_codes c where c.tenant_id = $1),
          (select jsonb_agg(to_jsonb(p) order by p.id) from restro.person_phones p where p.tenant_id = $1),
          (select count(*) from restro.log_entries l where l.tenant_id = $1))::text as state`,
      [tenantId],
    )
    return found[0]?.state ?? ''
  }

  const logOf = async (detail: string, value: string) =>
    (
      await owner.query<{
        kind: string
        to_state: string
        venue_id: At
        details: Record<string, unknown>
      }>(
        `select kind, to_state, venue_id, details from restro.log_entries
          where tenant_id = $1 and details ->> $2 = $3 order by seq`,
        [tenantId, detail, value],
      )
    ).rows

  return {
    ...world,
    first,
    second,
    rows,
    role,
    person,
    withoutAccount,
    everywhere,
    tablet,
    thirdVenue,
    operator,
    holdings,
    rowsNow,
    logOf,
  }
}
