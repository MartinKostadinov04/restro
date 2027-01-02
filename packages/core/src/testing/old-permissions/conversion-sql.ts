// The SQL of the migration that moves the roles of the venues to the organisation's (the
// permissions plan, §7), written from the same rules as `convert.ts`: `TODAY` in `list.ts`. The migration holds this text exactly, and `conversion-sql.test.ts` runs it and
// compares what it makes with `newPermissionsOfRole`. All of it goes with the old tables.

import {
  PERMISSION_KEYS,
  PERMISSION_LIST,
  type PermissionKey,
  type ShippedRole,
  shippedRole,
} from '../../access'
import { DEFAULT_ROLE_KINDS } from '../../service/permissions'
import {
  DEFAULT_ROLE_PERMISSIONS,
  holdsStaffRightsOnly,
  PERMISSIONS,
  type Permission,
  TODAY,
  type TodayRule,
} from './list'

const BREAKPOINT = '--> statement-breakpoint'

/** The version of the list the migration was written with: a permission added later is not in it. */
const LIST_VERSION = 1

/** Every tenant table the conversion reads or writes, in the order the app takes its locks. */
const TENANT_TABLES = [
  'venues',
  'tenants',
  'venue_roles',
  'roles',
  'staff_members',
  'staff_assignments',
  'role_assignments',
  'shared_devices',
] as const

const text = (value: string): string => `'${value.replaceAll("'", "''")}'`

const textArray = (values: readonly string[]): string =>
  values.length === 0 ? `'{}'::text[]` : `ARRAY[${values.map(text).join(', ')}]::text[]`

/** What a role must hold for a permission with this rule, over `old.held`; null = never here. */
function condition(rule: TodayRule): string | null {
  if (typeof rule === 'object') {
    return 'anyOf' in rule
      ? `old.held && ${textArray(rule.anyOf)}`
      : `old.held @> ${textArray(rule.allOf)}`
  }
  if (rule === 'beyond_staff') {
    const staffAndQueue = PERMISSIONS.filter(
      (key) => key === 'songs.queue' || holdsStaffRightsOnly([key]),
    )
    return `cardinality(old.held) > 0 AND NOT old.held <@ ${textArray(staffAndQueue)}`
  }
  if (rule === 'not_only_dj') {
    const queue: Permission = 'songs.queue'
    const dj: readonly Permission[] = [queue, 'ordering.pause']
    return `cardinality(old.held) > 0 AND NOT (old.held <@ ${textArray(dj)} AND old.held @> ${textArray([queue])})`
  }
  return null
}

/** The new permissions of a role, in the list's order, over `old.held`. */
function newPermissions(): string {
  const byCondition = new Map<string, string[]>()
  // A permission added later stands anywhere in the list, so only the ones there then are counted.
  const then = PERMISSION_KEYS.filter((key) => PERMISSION_LIST[key].since <= LIST_VERSION)
  then.forEach((key, at) => {
    const rule = TODAY[key]
    const when = rule === undefined ? null : condition(rule)
    if (when === null) return
    byCondition.set(when, [...(byCondition.get(when) ?? []), `(${String(at)}, ${text(key)})`])
  })
  const parts = [...byCondition].map(
    ([when, keys]) =>
      `    SELECT given.at, given.key FROM (VALUES ${keys.join(', ')}) AS given(at, key)\n      WHERE ${when}`,
  )
  return `ARRAY(\n    SELECT every_key.key FROM (\n${parts.join('\n    UNION ALL\n')}\n    ) AS every_key ORDER BY every_key.at\n  )`
}

/** What a venue's role held in its old row: the code's own set for one nobody edited. */
function heldToday(): string {
  const shipped = DEFAULT_ROLE_KINDS.map((kind) => {
    const unedited =
      kind === 'owner' ? '' : ` AND jsonb_typeof(vr.known_permissions) IS DISTINCT FROM 'array'`
    return `    WHEN vr.default_kind = ${text(kind)}${unedited}\n      THEN ${textArray(DEFAULT_ROLE_PERMISSIONS[kind])}`
  })
  return `CASE\n${shipped.join('\n')}\n    ELSE ARRAY(\n      SELECT tick.key FROM jsonb_array_elements_text(vr.permissions) AS tick(key)\n        WHERE tick.key = ANY (${textArray(PERMISSIONS)})\n    )\n  END`
}

/** Whether a membership's stored roles name this one: a comma-separated list, trimmed, in any case. */
const membershipHas = (role: string): string =>
  `EXISTS (SELECT 1 FROM unnest(string_to_array(am.role, ',')) AS part(role) WHERE lower(btrim(part.role)) = ${text(role)})`

const newId = (prefix: string): string =>
  `${text(prefix)} || replace(gen_random_uuid()::text, '-', '')`

/** Who made the rows that no person made. */
const PROVENANCE = `'restro', 'system', 'permissions-conversion'`

/**
 * What stops the migration, before anything is written: each names the organisation, its clubs and
 * the case, never a person. Nothing here is put right by the migration.
 */
const SELF_CHECK = `DO $$
DECLARE
  found text;
BEGIN
  SELECT string_agg(
      problem.tenant_id || ' (' || coalesce((
        SELECT string_agg(v.name, ', ' ORDER BY v.id) FROM "restro"."venues" v
          WHERE v.tenant_id = problem.tenant_id AND v.archived_at IS NULL
      ), 'no venue') || '): ' || problem.what,
      '; ' ORDER BY problem.at, problem.tenant_id)
    INTO found
    FROM (
      SELECT 1 AS at, t.id AS tenant_id, 'the organisation has no owner' AS what
        FROM "restro"."tenants" t
        WHERE NOT EXISTS (
          SELECT 1 FROM "restro"."auth_member" am
            WHERE am.organization_id = t.id AND ${membershipHas('owner')}
        )
      UNION ALL
      SELECT DISTINCT 2, sm.tenant_id, 'two people of the organisation have the same account'
        FROM "restro"."staff_members" sm
        WHERE sm.user_id IS NOT NULL AND sm.archived_at IS NULL
        GROUP BY sm.tenant_id, sm.user_id
        HAVING count(*) > 1
      UNION ALL
      SELECT DISTINCT 3, place.tenant_id, 'an account of Restro''s team is a member of the organisation'
        FROM (
          SELECT am.organization_id AS tenant_id, am.user_id FROM "restro"."auth_member" am
            WHERE lower(btrim(am.role)) <> 'left'
          UNION ALL
          SELECT sm.tenant_id, sm.user_id FROM "restro"."staff_members" sm
            WHERE sm.archived_at IS NULL
        ) AS place
        JOIN "restro"."operators" o ON o.user_id = place.user_id AND o.revoked_at IS NULL
      UNION ALL
      SELECT DISTINCT 4, vr.tenant_id, 'a role has "reservations.manage" without "reservations.tonight"'
        FROM "restro"."venue_roles" vr
        CROSS JOIN LATERAL (SELECT ${heldToday().replaceAll('\n', '\n        ')} AS held) AS old
        WHERE vr.archived_at IS NULL
          AND 'reservations.manage' = ANY (old.held)
          AND NOT 'reservations.tonight' = ANY (old.held)
    ) AS problem;
  IF found IS NOT NULL THEN
    RAISE EXCEPTION 'The roles were not moved and nothing was changed. %', found;
  END IF;
END
$$;`

/** What a role Restro ships got only after this migration, although the permission was there. */
const LATER: Partial<Record<ShippedRole, readonly PermissionKey[]>> = {
  // 0104.
  shared_tablet: ['payments.todo_see', 'payments.see', 'records.night', 'records.past'],
}

const SHIPPED_FOR_ALL = `INSERT INTO "restro"."roles"
  (id, tenant_id, name, permissions, kind, catalogue_seen, source, actor, job_id)
SELECT ${newId('rl_')}, t.id, shipped.name, shipped.permissions, shipped.kind, ${String(LIST_VERSION)}, ${PROVENANCE}
  FROM "restro"."tenants" t
  CROSS JOIN (VALUES
${(['owner', 'admin', 'shared_tablet'] as const)
  .map((kind) => {
    const role = shippedRole(kind)
    const keys = role.permissions.filter(
      (key) => PERMISSION_LIST[key].since <= LIST_VERSION && !LATER[kind]?.includes(key),
    )
    return `    (${text(kind)}, ${text(role.name)}, ${textArray(keys)})`
  })
  .join(',\n')}
  ) AS shipped(kind, name, permissions);`

const VENUE_ROLES = `INSERT INTO "restro"."roles"
  (id, tenant_id, venue_id, name, permissions, kind, edited_at, catalogue_seen, archived_at, source, actor, job_id, created_at, updated_at)
SELECT vr.id, vr.tenant_id, vr.venue_id,
  CASE WHEN vr.default_kind = 'owner'
    THEN ${text(shippedRole('venue_owner').name)} || ' (' || btrim(left(btrim(v.name), 100)) || ')'
    ELSE vr.name END,
  ${newPermissions()},
  CASE vr.default_kind WHEN 'owner' THEN 'venue_owner' ELSE vr.default_kind END,
  CASE WHEN jsonb_typeof(vr.known_permissions) = 'array' THEN vr.updated_at END,
  ${String(LIST_VERSION)}, vr.archived_at, vr.source, vr.actor, vr.job_id, vr.created_at, vr.updated_at
  FROM "restro"."venue_roles" vr
  JOIN "restro"."venues" v ON v.tenant_id = vr.tenant_id AND v.id = vr.venue_id
  CROSS JOIN LATERAL (SELECT ${heldToday()} AS held) AS old;`

const VENUE_ASSIGNMENTS = `INSERT INTO "restro"."role_assignments"
  (id, tenant_id, staff_member_id, role_id, role_holder, venue_id, ended_at, source, actor, job_id, created_at, updated_at)
SELECT ${newId('ra_')}, sa.tenant_id, sa.staff_member_id, sa.role_id, 'any', sa.venue_id, sa.ended_at,
  sa.source, sa.actor, sa.job_id, sa.created_at, sa.updated_at
  FROM "restro"."staff_assignments" sa;`

const RUNS_IT = `(${membershipHas('owner')} OR ${membershipHas('admin')})`

const PEOPLE = `INSERT INTO "restro"."staff_members"
  (id, tenant_id, display_name, user_id, source, actor, job_id)
SELECT ${newId('sm_')}, am.organization_id, coalesce(nullif(btrim(left(btrim(u.name), 60)), ''), 'Owner'), am.user_id, ${PROVENANCE}
  FROM "restro"."auth_member" am
  JOIN "restro"."tenants" t ON t.id = am.organization_id
  JOIN "restro"."auth_user" u ON u.id = am.user_id
  WHERE ${RUNS_IT}
    AND NOT EXISTS (
      SELECT 1 FROM "restro"."staff_members" sm
        WHERE sm.tenant_id = am.organization_id AND sm.user_id = am.user_id AND sm.archived_at IS NULL
    );`

const WHOLE_ORGANISATION = `INSERT INTO "restro"."role_assignments"
  (id, tenant_id, staff_member_id, role_id, role_holder, source, actor, job_id)
SELECT ${newId('ra_')}, am.organization_id, sm.id, r.id, r.holder, ${PROVENANCE}
  FROM "restro"."auth_member" am
  JOIN "restro"."staff_members" sm
    ON sm.tenant_id = am.organization_id AND sm.user_id = am.user_id AND sm.archived_at IS NULL
  JOIN "restro"."roles" r
    ON r.tenant_id = am.organization_id
      AND r.kind = CASE WHEN ${membershipHas('owner')} THEN 'owner' ELSE 'admin' END
  WHERE ${RUNS_IT};`

const TABLETS = `UPDATE "restro"."shared_devices" d SET role_id = r.id, role_holder = r.holder
  FROM "restro"."roles" r
  WHERE r.tenant_id = d.tenant_id AND r.kind = 'shared_tablet' AND d.revoked_at IS NULL;`

const statements = (...all: readonly string[]): string => all.join(`${BREAKPOINT}\n`)

/**
 * The start of the migration, before its schema changes: the locks, then the check that stops it.
 * A tenant table's owner sees no row while row security is forced, so it is lifted first.
 */
export const CONVERSION_CHECK_SQL = statements(
  `SET LOCAL lock_timeout = '2s';`,
  ...TENANT_TABLES.map((table) => `ALTER TABLE "restro"."${table}" NO FORCE ROW LEVEL SECURITY;`),
  `LOCK TABLE "restro"."auth_member", "restro"."operators" IN SHARE MODE;`,
  SELF_CHECK,
)

/** The rest, after the schema changes: the rows, then the end of the old tables' writes. */
export const CONVERSION_SQL = statements(
  SHIPPED_FOR_ALL,
  VENUE_ROLES,
  VENUE_ASSIGNMENTS,
  PEOPLE,
  WHOLE_ORGANISATION,
  `ALTER TABLE "restro"."shared_devices" DISABLE TRIGGER "shared_devices_touch_updated_at";`,
  TABLETS,
  `ALTER TABLE "restro"."shared_devices" ENABLE TRIGGER "shared_devices_touch_updated_at";`,
  ...TENANT_TABLES.map((table) => `ALTER TABLE "restro"."${table}" FORCE ROW LEVEL SECURITY;`),
  // The app keeps no way to the old tables. The role may not exist yet: `pnpm db:roles` makes it
  // after the migrations of a new database, and grants nothing here either.
  `DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'restro_app') THEN
    REVOKE ALL ON "restro"."venue_roles", "restro"."staff_assignments" FROM restro_app;
  END IF;
END
$$;`,
  `SET LOCAL lock_timeout TO DEFAULT;`,
)
