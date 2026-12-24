// What a database holds, written down so that two of them can be compared: every table with its
// number of rows and a checksum over them, every sequence with where it stands, and the definition
// of everything else in the schemas (columns, constraints, indexes, row-level security, policies,
// triggers, routines, types). Used by the one-time copy (../copy-database.ts).
//
// Only names, counts and checksums ever leave the database. A checksum is the sum of a hash of each
// row, so the order the rows come back in does not matter.
import type pg from 'pg'

export interface TablePicture {
  rows: string
  checksum: string
}

export interface DatabasePicture {
  /** By `schema.table`. */
  tables: ReadonlyMap<string, TablePicture>
  /** By `kind schema.name`: the md5 of the definition. A sequence's is where it stands. */
  definitions: ReadonlyMap<string, string>
}

/** Both sides print values the same way, whatever their servers' own settings. */
const SAME_WORDS = [
  `set local search_path = pg_catalog`,
  `set local timezone = 'UTC'`,
  `set local datestyle = 'ISO, YMD'`,
  `set local intervalstyle = 'postgres'`,
  `set local bytea_output = 'hex'`,
  `set local extra_float_digits = 1`,
  `set local statement_timeout = 0`,
  `set local idle_in_transaction_session_timeout = 0`,
  // A table whose rows this login may not all see fails with an error (42501), instead of being
  // counted in part.
  `set local row_security = off`,
]

/** Call first, inside the transaction the picture is taken in. */
export async function speakAlike(client: pg.Client): Promise<void> {
  for (const statement of SAME_WORDS) await client.query(statement)
}

/**
 * Brackets and white space are left out of the comparison: Postgres writes an expression it read
 * from a dump with other, equal brackets (`a and (b and c)` comes back as `a and b and c`).
 */
const DEFINITIONS = `
  with spaces as (select oid, nspname from pg_namespace where nspname = any($1::text[])),
  things(kind, name, definition) as (
    select 'table', s.nspname || '.' || c.relname,
      concat_ws('|', c.relkind, c.relrowsecurity, c.relforcerowsecurity, c.relpersistence,
        c.reloptions::text,
        case when c.relkind in ('v', 'm') then pg_get_viewdef(c.oid) end)
    from pg_class c join spaces s on s.oid = c.relnamespace
    where c.relkind in ('r', 'p', 'v', 'm', 'f')
    union all
    select 'column', s.nspname || '.' || c.relname || '.' || a.attname,
      concat_ws('|', format_type(a.atttypid, a.atttypmod), a.attnotnull, a.attidentity,
        a.attgenerated, pg_get_expr(d.adbin, d.adrelid))
    from pg_attribute a
    join pg_class c on c.oid = a.attrelid
    join spaces s on s.oid = c.relnamespace
    left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
    where a.attnum > 0 and not a.attisdropped and c.relkind in ('r', 'p', 'v', 'm', 'f')
    union all
    select 'constraint', s.nspname || '.' || coalesce(c.relname, '') || '.' || k.conname,
      concat_ws('|', k.convalidated, pg_get_constraintdef(k.oid))
    from pg_constraint k
    join spaces s on s.oid = k.connamespace
    left join pg_class c on c.oid = k.conrelid
    union all
    select 'index', s.nspname || '.' || c.relname,
      concat_ws('|', i.indisvalid, i.indisunique, pg_get_indexdef(i.indexrelid))
    from pg_index i
    join pg_class c on c.oid = i.indexrelid
    join spaces s on s.oid = c.relnamespace
    union all
    select 'policy', p.schemaname || '.' || p.tablename || '.' || p.policyname,
      concat_ws('|', p.permissive, p.roles::text, p.cmd, p.qual, p.with_check)
    from pg_policies p where p.schemaname = any($1::text[])
    union all
    select 'trigger', s.nspname || '.' || c.relname || '.' || t.tgname,
      concat_ws('|', t.tgenabled, pg_get_triggerdef(t.oid))
    from pg_trigger t
    join pg_class c on c.oid = t.tgrelid
    join spaces s on s.oid = c.relnamespace
    where not t.tgisinternal
    union all
    select 'routine', s.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
      concat_ws('|', p.prokind, p.prosecdef, p.proconfig::text,
        case when p.prokind in ('f', 'p') then pg_get_functiondef(p.oid) end)
    from pg_proc p join spaces s on s.oid = p.pronamespace
    union all
    select 'type', s.nspname || '.' || t.typname,
      concat_ws('|', t.typtype,
        (select string_agg(e.enumlabel, ',' order by e.enumsortorder)
           from pg_enum e where e.enumtypid = t.oid))
    from pg_type t join spaces s on s.oid = t.typnamespace
    where t.typtype in ('e', 'd', 'r')
  )
  select kind || ' ' || name as name, md5(translate(definition, E'() \\n', '')) as definition
  from things`

const RELATIONS = `
  select n.nspname as schema, c.relname as name, c.relkind = 'S' as sequence
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = any($1::text[]) and c.relkind in ('r', 'p', 'm', 'S')
  order by 1, 2`

/** Everything in `schemas`, seen from the transaction `client` is in (after `speakAlike`). */
export async function takePicture(
  client: pg.Client,
  schemas: readonly string[],
): Promise<DatabasePicture> {
  const definitions = new Map<string, string>()
  const written = await client.query<{ name: string; definition: string }>(DEFINITIONS, [schemas])
  for (const { name, definition } of written.rows) definitions.set(name, definition)

  const tables = new Map<string, TablePicture>()
  const relations = await client.query<{ schema: string; name: string; sequence: boolean }>(
    RELATIONS,
    [schemas],
  )
  for (const { schema, name, sequence } of relations.rows) {
    const relation = `${client.escapeIdentifier(schema)}.${client.escapeIdentifier(name)}`
    if (sequence) {
      const stands = await client.query<{ at: string }>(
        `select last_value || '|' || is_called as at from ${relation}`,
      )
      definitions.set(`sequence ${schema}.${name}`, stands.rows[0]?.at ?? '')
      continue
    }
    const counted = await client.query<{ rows: string; checksum: string }>(
      `select count(*)::text as rows,
         coalesce(sum(('x' || substr(h, 1, 16))::bit(64)::bigint::numeric), 0)::text || ':' ||
         coalesce(sum(('x' || substr(h, 17, 16))::bit(64)::bigint::numeric), 0)::text as checksum
       from (select md5(t::text) as h from ${relation} t) x`,
    )
    const row = counted.rows[0]
    if (row === undefined) throw new Error('A count came back empty.')
    tables.set(`${schema}.${name}`, row)
  }
  return { tables, definitions }
}

/** Every difference between two pictures: names and row counts only. Empty when they are equal. */
export function differences(from: DatabasePicture, to: DatabasePicture): string[] {
  const found: string[] = []
  for (const [name, was] of from.tables) {
    const now = to.tables.get(name)
    if (now === undefined) found.push(`table ${name} is missing`)
    else if (now.rows !== was.rows) {
      found.push(`table ${name} has ${now.rows} rows, the old database has ${was.rows}`)
    } else if (now.checksum !== was.checksum) {
      found.push(`table ${name} has as many rows (${was.rows}) but not the same content`)
    }
  }
  for (const name of to.tables.keys()) {
    if (!from.tables.has(name)) found.push(`table ${name} is not in the old database`)
  }
  for (const [name, was] of from.definitions) {
    const now = to.definitions.get(name)
    if (now === undefined) found.push(`${name} is missing`)
    else if (now !== was) found.push(`${name} is not the same`)
  }
  for (const name of to.definitions.keys()) {
    if (!from.definitions.has(name)) found.push(`${name} is not in the old database`)
  }
  return found
}
