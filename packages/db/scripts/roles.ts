// `pnpm db:roles`: creates or updates the login roles the apps connect as, `restro_app` (the web
// app and the worker), `restro_purge` (the worker's purge job only, D83) and, where its password
// is set, `restro_backup` (the worker's database backup only, D143), and makes their privileges
// exactly what src/table-access.ts lists. Run it after every `pnpm db:migrate`;
// it is idempotent. Connects as the migration owner (DATABASE_URL_OWNER); the passwords come
// from DATABASE_APP_PASSWORD, DATABASE_PURGE_PASSWORD and DATABASE_BACKUP_PASSWORD (the last is
// optional: without it a missing restro_backup is not created, an existing one is only checked)
// and are sent to Postgres only as SCRAM
// verifiers. Owner-only code: never imported by the package's entry points.
//
// What it guarantees for each role (and checks before committing, all in one transaction):
// - the role can log in and is not superuser, BYPASSRLS, CREATEROLE, CREATEDB or REPLICATION,
//   inherits nothing and is a member of no other role (restro_backup alone has BYPASSRLS, and
//   only SELECT: its sessions are read-only too);
// - it owns no table in `restro` and cannot CREATE there; it may CONNECT to the database and use
//   `restro`; restro_app may also use and create in `pgboss` (pg-boss's own tables);
// - on every table in `restro` it holds exactly the privileges in TABLE_ACCESS (`app`, or
//   `purge`; never TRUNCATE, REFERENCES or TRIGGER), and no role other than the owner and these
//   two holds any;
// - every session of the role starts with its `statement_timeout` and
//   `idle_in_transaction_session_timeout` (ALTER ROLE ... SET). They are set on the role rather
//   than in the connection string because a session pooler such as Supabase's ignores startup parameters
//   (T46), while Postgres applies a role's own settings itself when a session starts;
// - it fails if a table exists in `restro` that TABLE_ACCESS does not list, so a new table
//   cannot ship without someone deciding what each role may do with it;
// - it may EXECUTE exactly the routines ROUTINE_ACCESS gives it, and nobody else but the owner
//   holds EXECUTE on any routine in `restro`.
import pg from 'pg'

import {
  APP_ROLE,
  APP_SCHEMA,
  APP_SCHEMA_PRIVILEGES,
  BACKUP_ROLE,
  BACKUP_SCHEMA_PRIVILEGES,
  PURGE_ROLE,
  PURGE_SCHEMA_PRIVILEGES,
  ROUTINE_ACCESS,
  TABLE_ACCESS,
  type TableAccess,
  type TablePrivilege,
} from '../src/table-access.ts'
import { assertUsablePassword, scramSha256Verifier } from './lib/scram.ts'
import { assertSafeTarget, describeTarget, requireEnv } from './lib/target.ts'

const ALL_TABLE_PRIVILEGES = [
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'TRUNCATE',
  'REFERENCES',
  'TRIGGER',
] as const
const ALL_SCHEMA_PRIVILEGES = ['USAGE', 'CREATE'] as const
const RELATION_KINDS = ['r', 'p', 'v', 'm', 'f']
const LOCK_NAME = 'restro:db:roles'

/** One of the roles this script owns: where its password comes from and what it may do. */
interface RoleSpec {
  readonly name: string
  /** The environment variable holding its password. */
  readonly passwordEnv: string
  /** Set to `1`, re-sets an existing role's password (see `upsertRole`). */
  readonly rotateEnv: string
  /** Its table privileges, from one table's TABLE_ACCESS entry. */
  readonly privilegesOf: (access: TableAccess) => readonly TablePrivilege[]
  readonly schemaPrivileges: Record<string, readonly string[]>
  /**
   * Session defaults, set with ALTER ROLE ... SET (T46). A statement running longer than the
   * first is cancelled; a session idle inside an open transaction for longer than the second is
   * ended. Values are stored, and compared, exactly as written here.
   */
  readonly settings: Readonly<Record<string, string>>
  /** True for the one role that must read every tenant's rows (D143). Every other role has none. */
  readonly bypassRls?: boolean
  /** True: without its password the role is not created, and an existing one keeps its password. */
  readonly optional?: boolean
}

const ROLES: readonly RoleSpec[] = [
  {
    name: APP_ROLE,
    passwordEnv: 'DATABASE_APP_PASSWORD',
    rotateEnv: 'DATABASE_APP_PASSWORD_ROTATE',
    privilegesOf: (access) => access.app,
    schemaPrivileges: APP_SCHEMA_PRIVILEGES,
    settings: { statement_timeout: '30s', idle_in_transaction_session_timeout: '60s' },
  },
  {
    name: PURGE_ROLE,
    passwordEnv: 'DATABASE_PURGE_PASSWORD',
    rotateEnv: 'DATABASE_PURGE_PASSWORD_ROTATE',
    privilegesOf: (access) => access.purge ?? [],
    schemaPrivileges: PURGE_SCHEMA_PRIVILEGES,
    // A purge deletes a whole venue's rows in one transaction: longer statements, same idle rule.
    settings: { statement_timeout: '5min', idle_in_transaction_session_timeout: '60s' },
  },
  {
    // The backup (D143): reads everything, changes nothing. `pg_dump` runs long statements and
    // sits idle between tables, and its sessions are read-only whatever the client asks for.
    name: BACKUP_ROLE,
    passwordEnv: 'DATABASE_BACKUP_PASSWORD',
    rotateEnv: 'DATABASE_BACKUP_PASSWORD_ROTATE',
    privilegesOf: () => ['SELECT'],
    schemaPrivileges: BACKUP_SCHEMA_PRIVILEGES,
    settings: {
      statement_timeout: '30min',
      idle_in_transaction_session_timeout: '30min',
      default_transaction_read_only: 'on',
    },
    bypassRls: true,
    optional: true,
  },
]

const ROLE_NAMES = ROLES.map((role) => role.name)

const tableAccess: Record<string, TableAccess> = TABLE_ACCESS

const routineAccess: Record<string, readonly string[]> = ROUTINE_ACCESS

interface RoleRow {
  rolsuper: boolean
  rolcreaterole: boolean
  rolcreatedb: boolean
  rolreplication: boolean
  rolbypassrls: boolean
  rolinherit: boolean
  rolcanlogin: boolean
}

type Client = pg.Client

function id(client: Client, name: string): string {
  return client.escapeIdentifier(name)
}

/**
 * Creates the role, or brings an existing one back to the required attributes. An existing
 * role keeps its password unless `rotatePassword` is set: every ALTER ROLE … PASSWORD stores a
 * new SCRAM salt, and a pooler that caches the old verifier (Supabase's Supavisor does) then refuses
 * logins until its cache refreshes, even when the password is the same. Staging has no pooler since
 * D216; the opt-in stays so that a slip in a setting never locks the apps out.
 */
async function upsertRole(
  client: Client,
  spec: RoleSpec,
  password: string | undefined,
  rotatePassword: boolean,
): Promise<'created' | 'updated'> {
  const role = id(client, spec.name)
  const verifier =
    password === undefined ? null : client.escapeLiteral(scramSha256Verifier(password))
  const { rows } = await client.query<RoleRow>(
    `select rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls, rolinherit,
            rolcanlogin
     from pg_catalog.pg_roles where rolname = $1`,
    [spec.name],
  )
  const current = rows[0]
  if (!current) {
    if (verifier === null) throw new Error(`${spec.passwordEnv} is needed to create ${spec.name}.`)
    // BYPASSRLS can be given only by an owner that holds it (the hosted owner does).
    const bypass = spec.bypassRls ? 'bypassrls' : 'nobypassrls'
    await client.query(
      `create role ${role} with login noinherit nocreatedb nocreaterole ${bypass} password ${verifier}`,
    )
    return 'created'
  }
  // Name only the attributes that must change: a non-superuser owner (staging's `restro_owner`, Supabase's `postgres`)
  // may not even mention SUPERUSER, REPLICATION or BYPASSRLS in ALTER ROLE.
  const fixes: string[] = []
  if (current.rolsuper) fixes.push('nosuperuser')
  if (current.rolreplication) fixes.push('noreplication')
  if (current.rolbypassrls && !spec.bypassRls) fixes.push('nobypassrls')
  if (!current.rolbypassrls && spec.bypassRls) fixes.push('bypassrls')
  if (current.rolcreaterole) fixes.push('nocreaterole')
  if (current.rolcreatedb) fixes.push('nocreatedb')
  if (current.rolinherit) fixes.push('noinherit')
  if (!current.rolcanlogin) fixes.push('login')
  const changes = rotatePassword && verifier !== null ? [...fixes, `password ${verifier}`] : fixes
  if (changes.length > 0) await client.query(`alter role ${role} with ${changes.join(' ')}`)
  return 'updated'
}

/** Sets the session defaults of the role (see `RoleSpec.settings`). Takes effect on new sessions. */
async function applyRoleSettings(client: Client, spec: RoleSpec): Promise<void> {
  for (const [name, value] of Object.entries(spec.settings)) {
    // `name` and `value` are constants of this file; neither comes from outside.
    await client.query(
      `alter role ${id(client, spec.name)} set ${id(client, name)} = ${client.escapeLiteral(value)}`,
    )
  }
}

/** Grantees other than the object's owner and our roles, from an ACL column. */
async function otherGrantees(
  client: Client,
  query: string,
  params: unknown[],
): Promise<{ object: string; grantee: string }[]> {
  const { rows } = await client.query<{ object: string; grantee: string }>(query, [
    ...params,
    ROLE_NAMES,
  ])
  return rows
}

const OTHER_SCHEMA_GRANTEES = `
  select n.nspname as object, coalesce(g.rolname, 'PUBLIC') as grantee
  from pg_catalog.pg_namespace n
  cross join lateral pg_catalog.aclexplode(n.nspacl) a
  left join pg_catalog.pg_roles g on g.oid = a.grantee
  where n.nspname = any($1::text[]) and a.grantee <> n.nspowner
    and coalesce(g.rolname, 'PUBLIC') <> all($2::text[])
  group by 1, 2`

const OTHER_TABLE_GRANTEES = `
  select c.relname as object, coalesce(g.rolname, 'PUBLIC') as grantee
  from pg_catalog.pg_class c
  cross join lateral pg_catalog.aclexplode(c.relacl) a
  left join pg_catalog.pg_roles g on g.oid = a.grantee
  where c.relnamespace = $1::regnamespace and c.relkind = any($2::"char"[])
    and a.grantee <> c.relowner and coalesce(g.rolname, 'PUBLIC') <> all($3::text[])
  group by 1, 2`

// `object` is the routine's regprocedure text (schema-qualified, quoted as needed), so it can be
// used as is in a REVOKE.
const OTHER_ROUTINE_GRANTEES = `
  select p.oid::pg_catalog.regprocedure::text as object, coalesce(g.rolname, 'PUBLIC') as grantee
  from pg_catalog.pg_proc p
  cross join lateral pg_catalog.aclexplode(p.proacl) a
  left join pg_catalog.pg_roles g on g.oid = a.grantee
  where p.pronamespace = $1::regnamespace and a.grantee <> p.proowner
    and coalesce(g.rolname, 'PUBLIC') <> all($2::text[])
  group by 1, 2`

function granteeSql(client: Client, grantee: string): string {
  return grantee === 'PUBLIC' ? 'public' : id(client, grantee)
}

/** Every schema any of our roles may use. */
const ALL_SCHEMAS = [...new Set(ROLES.flatMap((role) => Object.keys(role.schemaPrivileges)))]

async function grantSchemas(client: Client, roles: readonly RoleSpec[]): Promise<void> {
  const { rows } = await client.query<{ nspname: string }>(
    'select nspname from pg_catalog.pg_namespace where nspname = any($1::text[])',
    [ALL_SCHEMAS],
  )
  const missing = ALL_SCHEMAS.filter((name) => !rows.some((row) => row.nspname === name))
  if (missing.length > 0) {
    throw new Error(`Schema(s) ${missing.join(', ')} missing: run pnpm db:migrate first.`)
  }
  for (const spec of roles) {
    const role = id(client, spec.name)
    for (const schema of ALL_SCHEMAS) {
      await client.query(`revoke all on schema ${id(client, schema)} from ${role}`)
      const privileges = spec.schemaPrivileges[schema] ?? []
      if (privileges.length > 0) {
        await client.query(
          `grant ${privileges.join(', ')} on schema ${id(client, schema)} to ${role}`,
        )
      }
    }
  }
  const others = await otherGrantees(client, OTHER_SCHEMA_GRANTEES, [ALL_SCHEMAS])
  for (const { object, grantee } of others) {
    await client.query(
      `revoke all on schema ${id(client, object)} from ${granteeSql(client, grantee)}`,
    )
  }
}

async function grantTables(client: Client, roles: readonly RoleSpec[]): Promise<void> {
  const { rows } = await client.query<{ relname: string }>(
    `select relname from pg_catalog.pg_class
     where relnamespace = $1::regnamespace and relkind = any($2::"char"[]) order by relname`,
    [APP_SCHEMA, RELATION_KINDS],
  )
  const inDatabase = rows.map((row) => row.relname)
  const unlisted = inDatabase.filter((name) => !(name in tableAccess))
  if (unlisted.length > 0) {
    throw new Error(
      `Table(s) ${unlisted.map((name) => `${APP_SCHEMA}.${name}`).join(', ')} are not listed in ` +
        'packages/db/src/table-access.ts. Decide what the roles may do with them there.',
    )
  }
  const missing = Object.keys(tableAccess).filter((name) => !inDatabase.includes(name))
  if (missing.length > 0) {
    throw new Error(`Table(s) ${missing.join(', ')} do not exist yet: run pnpm db:migrate first.`)
  }
  for (const spec of roles) {
    const role = id(client, spec.name)
    for (const [name, access] of Object.entries(tableAccess)) {
      const table = `${id(client, APP_SCHEMA)}.${id(client, name)}`
      await client.query(`revoke all on table ${table} from ${role}`)
      const privileges = spec.privilegesOf(access)
      if (privileges.length > 0) {
        await client.query(`grant ${privileges.join(', ')} on table ${table} to ${role}`)
      }
    }
  }
  const others = await otherGrantees(client, OTHER_TABLE_GRANTEES, [APP_SCHEMA, RELATION_KINDS])
  for (const { object, grantee } of others) {
    await client.query(
      `revoke all on table ${id(client, APP_SCHEMA)}.${id(client, object)} from ${granteeSql(client, grantee)}`,
    )
  }
  // Sequences belong to identity columns, which need no privilege to insert; routines are for
  // the owner only. EXECUTE is granted to PUBLIC by default, so take it back from everyone
  // (trigger functions need no EXECUTE).
  const schema = id(client, APP_SCHEMA)
  await client.query(`revoke all on all routines in schema ${schema} from public`)
  for (const spec of roles) {
    const role = id(client, spec.name)
    await client.query(`revoke all on all sequences in schema ${schema} from ${role}`)
    await client.query(`revoke all on all routines in schema ${schema} from ${role}`)
  }
  const otherRoutineGrantees = await otherGrantees(client, OTHER_ROUTINE_GRANTEES, [APP_SCHEMA])
  for (const { object, grantee } of otherRoutineGrantees) {
    await client.query(`revoke all on function ${object} from ${granteeSql(client, grantee)}`)
  }
  // The backup role reads the sequences too (`pg_dump` carries their position), and every table
  // of the schemas it uses besides `restro`, whose tables are TABLE_ACCESS's.
  const backup = roles.find((spec) => spec.name === BACKUP_ROLE)
  if (backup !== undefined) {
    const role = id(client, backup.name)
    for (const name of Object.keys(backup.schemaPrivileges)) {
      const inSchema = id(client, name)
      if (name !== APP_SCHEMA) {
        await client.query(`revoke all on all tables in schema ${inSchema} from ${role}`)
        await client.query(`grant select on all tables in schema ${inSchema} to ${role}`)
      }
      await client.query(`revoke all on all sequences in schema ${inSchema} from ${role}`)
      await client.query(`grant select on all sequences in schema ${inSchema} to ${role}`)
    }
  }
  // Then the few routines a role may call (ROUTINE_ACCESS), each to its listed roles only.
  for (const [signature, grantees] of Object.entries(routineAccess)) {
    for (const grantee of grantees) {
      await client.query(
        `grant execute on function ${schema}.${signature} to ${id(client, grantee)}`,
      )
    }
  }
}

/** Re-reads the catalog and throws if anything differs from what this script promises. */
async function verify(client: Client, roles: readonly RoleSpec[]): Promise<void> {
  const problems: string[] = []

  for (const spec of roles) {
    const role = await client.query<RoleRow>(
      `select rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls, rolinherit,
              rolcanlogin
       from pg_catalog.pg_roles where rolname = $1`,
      [spec.name],
    )
    const attributes = role.rows[0]
    if (!attributes) {
      problems.push(`role ${spec.name} does not exist`)
    } else {
      for (const [name, value] of Object.entries(attributes)) {
        const wanted =
          name === 'rolcanlogin' || (name === 'rolbypassrls' && spec.bypassRls === true)
        if (value !== wanted) problems.push(`${spec.name}.${name} is ${value}, expected ${wanted}`)
      }
    }

    // Session defaults. A setting scoped to one database (ALTER ROLE ... IN DATABASE) would win
    // over the role-wide one, so it counts as a problem too.
    const settings = await client.query<{ database: string | null; setconfig: string[] }>(
      `select d.datname as database, s.setconfig
       from pg_catalog.pg_db_role_setting s
       join pg_catalog.pg_roles r on r.oid = s.setrole
       left join pg_catalog.pg_database d on d.oid = s.setdatabase
       where r.rolname = $1`,
      [spec.name],
    )
    const roleWide = new Map<string, string>()
    for (const { database, setconfig } of settings.rows) {
      for (const entry of setconfig) {
        const at = entry.indexOf('=')
        const name = entry.slice(0, at)
        if (!Object.hasOwn(spec.settings, name)) continue
        if (database === null) roleWide.set(name, entry.slice(at + 1))
        else
          problems.push(`${spec.name} has ${name} set for database ${database}; reset it by hand`)
      }
    }
    for (const [name, wanted] of Object.entries(spec.settings)) {
      const actual = roleWide.get(name)
      if (actual !== wanted)
        problems.push(`${spec.name} ${name} is ${actual ?? 'not set'}, expected ${wanted}`)
    }

    const memberships = await client.query<{ rolname: string }>(
      `select r.rolname from pg_catalog.pg_auth_members m
       join pg_catalog.pg_roles r on r.oid = m.roleid
       join pg_catalog.pg_roles a on a.oid = m.member
       where a.rolname = $1`,
      [spec.name],
    )
    for (const { rolname } of memberships.rows) {
      problems.push(
        `${spec.name} is a member of ${rolname}; revoke it by hand (it could act as it)`,
      )
    }

    const owned = await client.query<{ object: string }>(
      `select 'schema ' || nspname as object from pg_catalog.pg_namespace
       where nspname = $2 and pg_has_role($1, nspowner, 'MEMBER')
       union all
       select 'relation ' || relname from pg_catalog.pg_class
       where relnamespace = $2::regnamespace and pg_has_role($1, relowner, 'MEMBER')`,
      [spec.name, APP_SCHEMA],
    )
    for (const { object } of owned.rows) {
      problems.push(`${spec.name} owns ${object} in ${APP_SCHEMA}`)
    }

    const schemaGrants = await client.query<{
      schema: string
      privilege: string
      granted: boolean
    }>(
      `select s.nsp as schema, p.privilege, has_schema_privilege($1, s.nsp, p.privilege) as granted
       from unnest($2::text[]) as s(nsp) cross join unnest($3::text[]) as p(privilege)`,
      [spec.name, ALL_SCHEMAS, ALL_SCHEMA_PRIVILEGES],
    )
    for (const { schema, privilege, granted } of schemaGrants.rows) {
      const wanted = spec.schemaPrivileges[schema]?.includes(privilege) ?? false
      if (granted !== wanted) {
        problems.push(`${spec.name}: ${privilege} on schema ${schema}: ${granted}`)
      }
    }

    const tableGrants = await client.query<{
      relname: string
      privilege: string
      granted: boolean
    }>(
      `select c.relname, p.privilege, has_table_privilege($1, c.oid, p.privilege) as granted
       from pg_catalog.pg_class c cross join unnest($4::text[]) as p(privilege)
       where c.relnamespace = $2::regnamespace and c.relkind = any($3::"char"[])`,
      [spec.name, APP_SCHEMA, RELATION_KINDS, ALL_TABLE_PRIVILEGES],
    )
    for (const { relname, privilege, granted } of tableGrants.rows) {
      const access = tableAccess[relname]
      const wanted: readonly string[] = access ? spec.privilegesOf(access) : []
      if (granted !== wanted.includes(privilege)) {
        problems.push(`${spec.name}: ${privilege} on ${APP_SCHEMA}.${relname}: ${granted}`)
      }
    }

    // EXECUTE on exactly the routines ROUTINE_ACCESS gives this role (directly or via PUBLIC).
    const routineGrants = await client.query<{ signature: string; granted: boolean }>(
      `select p.proname || '(' || pg_catalog.oidvectortypes(p.proargtypes) || ')' as signature,
              has_function_privilege($1, p.oid, 'EXECUTE') as granted
       from pg_catalog.pg_proc p where p.pronamespace = $2::regnamespace`,
      [spec.name, APP_SCHEMA],
    )
    for (const { signature, granted } of routineGrants.rows) {
      const wanted = routineAccess[signature]?.includes(spec.name) ?? false
      if (granted !== wanted) {
        problems.push(`${spec.name}: EXECUTE on ${APP_SCHEMA}.${signature}: ${granted}`)
      }
    }
    if (spec.name === BACKUP_ROLE) {
      // Reads every table and sequence of its schemas, writes none (restro's tables are above).
      const extra = await client.query<{ object: string; ok: boolean }>(
        `select n.nspname || '.' || c.relname as object,
                case when c.relkind = 'S'
                  then has_sequence_privilege($1, c.oid, 'SELECT')
                  else has_table_privilege($1, c.oid, 'SELECT')
                    and not has_table_privilege($1, c.oid, 'INSERT')
                    and not has_table_privilege($1, c.oid, 'UPDATE')
                    and not has_table_privilege($1, c.oid, 'DELETE')
                end as ok
         from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
         where n.nspname = any($2::text[]) and c.relkind = any($3::"char"[])
           and (n.nspname <> $4 or c.relkind = 'S')`,
        [spec.name, Object.keys(spec.schemaPrivileges), [...RELATION_KINDS, 'S'], APP_SCHEMA],
      )
      for (const { object, ok } of extra.rows) {
        if (!ok) problems.push(`${spec.name} cannot read ${object}, or can write it`)
      }
    }
    for (const [signature, grantees] of Object.entries(routineAccess)) {
      if (
        grantees.includes(spec.name) &&
        !routineGrants.rows.some((r) => r.signature === signature)
      )
        problems.push(`${APP_SCHEMA}.${signature} does not exist: run pnpm db:migrate first`)
    }
  }

  const strangers = [
    ...(await otherGrantees(client, OTHER_SCHEMA_GRANTEES, [ALL_SCHEMAS])),
    ...(await otherGrantees(client, OTHER_TABLE_GRANTEES, [APP_SCHEMA, RELATION_KINDS])),
    ...(await otherGrantees(client, OTHER_ROUTINE_GRANTEES, [APP_SCHEMA])),
  ]
  for (const { object, grantee } of strangers) {
    problems.push(`${grantee} still holds privileges on ${object} (granted by another role?)`)
  }

  if (problems.length > 0) {
    throw new Error(`Role check failed, nothing was changed:\n- ${problems.join('\n- ')}`)
  }
}

async function main(): Promise<void> {
  const url = requireEnv(
    'DATABASE_URL_OWNER',
    'It is the migration owner connection (local: postgres://postgres:postgres@localhost:54329/restro).',
  )
  const passwords = new Map<string, string>()
  for (const spec of ROLES) {
    // An optional role's password may be left out (see RoleSpec.optional).
    if (spec.optional && !process.env[spec.passwordEnv]?.trim()) continue
    const password = requireEnv(
      spec.passwordEnv,
      `It is the password ${spec.name} gets; the matching connection string must carry the same one.`,
    )
    assertUsablePassword(password)
    passwords.set(spec.name, password)
  }
  assertSafeTarget(url, 'db:roles')

  const client = new pg.Client({ connectionString: url, application_name: 'restro-db-roles' })
  await client.connect()
  try {
    await client.query('begin')
    await client.query('select pg_advisory_xact_lock(hashtext($1))', [LOCK_NAME])
    const session = await client.query<{ owner: string; database: string }>(
      'select current_user as owner, current_database() as database',
    )
    const { owner, database } = session.rows[0] ?? { owner: '', database: '' }
    if (ROLE_NAMES.includes(owner)) {
      throw new Error(`DATABASE_URL_OWNER logs in as ${owner}; it must be the migration owner.`)
    }

    // Every role with a password, and an optional one without a password that already exists
    // (checked, its password kept). An optional role that is neither is left out.
    const roles: RoleSpec[] = []
    for (const spec of ROLES) {
      if (passwords.has(spec.name)) {
        roles.push(spec)
        continue
      }
      const exists = await client.query('select 1 from pg_catalog.pg_roles where rolname = $1', [
        spec.name,
      ])
      if (exists.rowCount) roles.push(spec)
    }

    const outcomes: string[] = []
    for (const spec of roles) {
      // Explicit opt-in: only then does an existing role get its password re-set (see upsertRole).
      const rotatePassword = process.env[spec.rotateEnv] === '1'
      const outcome = await upsertRole(client, spec, passwords.get(spec.name), rotatePassword)
      await applyRoleSettings(client, spec)
      await client.query(
        `revoke all on database ${id(client, database)} from ${id(client, spec.name)}`,
      )
      await client.query(
        `grant connect on database ${id(client, database)} to ${id(client, spec.name)}`,
      )
      outcomes.push(
        `${spec.name} ${outcome}` +
          `${outcome === 'updated' ? (rotatePassword ? ' (password rotated)' : ' (password kept)') : ''}` +
          ` [${Object.entries(spec.settings)
            .map(([name, value]) => `${name} = ${value}`)
            .join(', ')}]`,
      )
    }
    await grantSchemas(client, roles)
    await grantTables(client, roles)
    await verify(client, roles)
    await client.query('commit')
    console.log(
      `db:roles: ${outcomes.join('; ')} on ${describeTarget(url)}; privileges match ` +
        `src/table-access.ts (${Object.keys(tableAccess).length} tables).`,
    )
  } catch (error) {
    await client.query('rollback').catch(() => undefined)
    throw error
  } finally {
    await client.end()
  }
}

main().catch((error: unknown) => {
  console.error(`db:roles failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
