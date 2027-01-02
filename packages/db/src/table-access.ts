// The security posture of every table in schema `restro`, in one reviewable list.
//
// - `tenancy` says how rows are isolated. `tenant` and `tenant-root` tables must have FORCE ROW
//   LEVEL SECURITY with policies on app.tenant_id (`SELECT restro.enable_tenant_rls(...)` in the
//   migration); `tenant-or-system` adds rows with a NULL tenant that every tenant may read;
//   `system` tables hold no tenant data at all and have no tenant_id column.
// - `app` lists the only table privileges the app role (`restro_app`) holds. `pnpm db:roles`
//   revokes everything else and fails if a table exists in the database but not here.
// - `purge` lists the only table privileges the purge role (`restro_purge`) holds (D83): the
//   worker's purge job connects as it to erase a purged venue's data, a binned menu, a removed
//   POS instance's data and old versions, and to write the tombstones and the purge log. It is
//   the only role with DELETE on venue data; absent = nothing. It is held to row-level security
//   like the app role (it scopes every transaction to one tenant).
//
// Adding a table (tests/rls-guard.test.ts and tests/app-role.test.ts fail until all agree):
//   1. Define it in src/schema.ts with `restro.table(...)`; a tenant table gets a NOT NULL
//      `tenant_id` referencing tenants.id.
//   2. `pnpm db:generate` writes the CREATE TABLE migration.
//   3. `pnpm db:generate --custom --name=<table>_rls` and put one line in it:
//        SELECT restro.enable_tenant_rls('restro.<table>');
//      (or hand-written policies like templates', all testing app.tenant_id).
//   4. Add the table here with its tenancy and the fewest app privileges that work.
//   5. `pnpm db:migrate && pnpm db:roles`, then `pnpm test`.
// Never use `drizzle-kit push`: it would drop the hand-written policies. Policies call no
// functions today; `pnpm db:roles` revokes EXECUTE on every routine in `restro`, so a policy
// that needs one must also get an explicit grant in scripts/roles.ts.
//
// This file must stay free of runtime imports: scripts/roles.ts loads it directly with Node.

/** The login role the web app and the worker connect as. Never owner, never BYPASSRLS. */
export const APP_ROLE = 'restro_app'

/**
 * The login role the worker's purge job connects as (D83): the only role with DELETE on venue
 * data. Never owner, never BYPASSRLS; nothing but the purge job may use it.
 */
export const PURGE_ROLE = 'restro_purge'

/**
 * The login role the worker's database backup connects as (ticket #320, D143): SELECT on every
 * table and sequence of `restro` and `drizzle`, nothing else, and BYPASSRLS, because a dump that
 * is held to row-level security is structurally valid and empty. The only role with BYPASSRLS;
 * nothing but the backup job may use it.
 */
export const BACKUP_ROLE = 'restro_backup'

/** The schema that holds every Restro table. */
export const APP_SCHEMA = 'restro'

/** The schema pg-boss keeps its queue tables in. Created by the migration owner. */
export const JOB_QUEUE_SCHEMA = 'pgboss'

/** Table privileges that `pnpm db:roles` may grant. TRUNCATE (which ignores RLS) is not one. */
export type TablePrivilege = 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE'

/** How a table's rows are kept apart between tenants. */
export type Tenancy = 'tenant-root' | 'tenant' | 'tenant-or-system' | 'system'

/** One table's isolation and the two roles' privileges on it. */
export interface TableAccess {
  readonly tenancy: Tenancy
  readonly app: readonly TablePrivilege[]
  /** The purge role's privileges; left out = none. */
  readonly purge?: readonly TablePrivilege[]
}

/** What the purge role holds on a table whose rows a purge erases: read to find them, delete. */
const PURGED = ['SELECT', 'DELETE'] as const

/** Every table in schema `restro`, keyed by its Postgres name. */
export const TABLE_ACCESS = {
  // Rows are visible only while they are the current tenant (RLS on `id`). Tenants are created
  // inside their own tenant scope; deleting one is an operator task, not an app action.
  tenants: { tenancy: 'tenant-root', app: ['SELECT', 'INSERT', 'UPDATE'], purge: ['SELECT'] },
  // Archived by the app (`archived_at`); the row itself goes only with the purge.
  venues: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  // Immutable rows: no UPDATE, no DELETE.
  templates: { tenancy: 'tenant-or-system', app: ['SELECT', 'INSERT'] },
  // Upserted by the worker through withSystem().
  worker_heartbeats: { tenancy: 'system', app: ['SELECT', 'INSERT', 'UPDATE'] },

  // The menu document and its sources (brief S2-01). Every one is tenant-scoped with FORCE RLS
  // (migration 0004). The app role may DELETE only `placements`, `field_values` and
  // `source_links`, through `apply()`, as the action itself (unplace, clear a field, unlink).
  // Erasing venue data, or anything in bulk, is only the purge job's, through its dedicated
  // role (D83, made precise by Martin 10-12).
  // Status and last check change; credentials are replaced; never deleted by the app (disable
  // instead); a removed instance's data goes with the purge.
  integrations: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  // Renamed, mapped to one of our venues.
  barsy_venues: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  // Several per venue (migration 0019): named, ordered, binned (`deleted_at`) and set live by
  // the app; a binned menu is erased by the purge.
  menus: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  // Status and revision change; nodes are archived, never deleted by the app.
  nodes: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  placements: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'], purge: PURGED },
  // An item a person took out of a menu (#824): placed there again, the row is closed
  // (`cleared_at`), never deleted by the app.
  placement_removals: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  field_values: {
    tenancy: 'tenant',
    app: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
    purge: PURGED,
  },
  // Tier 1 is append-only: a changed object is a new row.
  source_records: { tenancy: 'tenant', app: ['SELECT', 'INSERT'], purge: PURGED },
  // The link lifecycle (active / missing / deleted, last seen) updates rows; unlink deletes one.
  source_links: {
    tenancy: 'tenant',
    app: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
    purge: PURGED,
  },
  // Append-only changelog (rule 2); only a purge removes a purged venue's rows.
  events: { tenancy: 'tenant', app: ['SELECT', 'INSERT'], purge: PURGED },
  job_runs: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  // The first connector's till layer under `tables` (migration 0020).
  places: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  assets: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },

  // Areas and tables (migration 0020; D95). Renamed, reordered, hidden and archived by the app;
  // erased by the purge. Menu routes are rows per area or table, cleared by an update.
  areas: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  tables: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  menu_routes: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },

  // Old address names (migration 0022; D84): added on a rename, never changed; a venue's go
  // with its purge; an organisation's stay (organisations are not purged).
  venue_slug_history: { tenancy: 'tenant', app: ['SELECT', 'INSERT'], purge: PURGED },
  organization_slug_history: { tenancy: 'system', app: ['SELECT', 'INSERT'] },

  // What was published (brief S3-01a; migration 0008). Snapshot bodies never change: UPDATE is
  // only for a held row's decision, and a trigger refuses any other change. Only the purge
  // removes old versions (D96) and a purged venue's rows.
  snapshots: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  // One row per menu + venue, moved by every publish and rollback.
  publish_pointers: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  // Written once per item, never changed.
  item_first_published: { tenancy: 'tenant', app: ['SELECT', 'INSERT'], purge: PURGED },

  // A venue's tag list (brief S3-06; migration 0010). Renamed, recoloured, reordered and archived
  // (`archived_at`), never deleted by the app: items and old snapshots still name a tag by its id.
  tags: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  // A venue's attributes and its translations of the POS's option headings (migration 0103; #1447):
  // renamed, translated and reordered, never deleted by the app; erased with the venue.
  attributes: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  option_headings: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },

  // The organisation's saved Styles (migration 0053; D129, My styles): written only by `apply()`,
  // removed by setting `removed_at` (the toast's Undo clears it), never deleted by the app. They
  // belong to the organisation, not to a venue, so a venue's purge leaves them; the purge role
  // holds nothing here (organisations are not purged, as `organization_slug_history` has it).
  design_styles: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'] },

  // The purge's own records (migration 0023; D83): the app reads, only the purge writes. A
  // tombstone or a log line is never changed or removed.
  tombstones: { tenancy: 'system', app: ['SELECT'], purge: ['SELECT', 'INSERT'] },
  purge_log: { tenancy: 'tenant', app: ['SELECT'], purge: ['SELECT', 'INSERT'] },

  // A venue's bars (migration 0028; D124 §1): menu-side, written by `apply()`, archived by the
  // app, erased by the purge.
  bars: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },

  // Service data (migration 0028; D122 §9; ticket #66): written only by `applyService`. Rows are
  // reused, emptied or ended by an update, never deleted by the app; the purge erases them when
  // their retention ends (31 days, 18 months, or with the venue). The Log and the notes are
  // append-only.
  sittings: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  table_orders: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  sent_orders: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  sent_order_notes: { tenancy: 'tenant', app: ['SELECT', 'INSERT'], purge: PURGED },
  locks: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  bill_readings: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  log_entries: { tenancy: 'tenant', app: ['SELECT', 'INSERT'], purge: PURGED },
  waiter_calls: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  alerts: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  pauses: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  service_days: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  // What each item sold on a closed day (D144; #359): written by `service_day.close`, and written
  // again whole when a late answer settles an order of that night (#659), so it takes UPDATE.
  // Never deleted or swept; erased with the venue.
  night_items: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  staff_members: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  // The roles before the organisation's (D122 §7), kept as they were on the day of the conversion
  // until step 10 of the permissions plan. The app neither reads nor writes them.
  venue_roles: { tenancy: 'tenant', app: [], purge: PURGED },
  staff_assignments: { tenancy: 'tenant', app: [], purge: PURGED },
  // The organisation's roles and who has them (migration 0093, D212): archived and ended, never
  // deleted by the app. An assignment at a venue is erased with the venue, a person's with the
  // person; a role with the venue whose page edits it, as `venue_roles` was. The organisation's
  // own roles have no venue and are never erased.
  roles: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  role_assignments: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  shared_devices: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  // A bar tablet's one-time pairing codes (migration 0074, D153): marked when used, expired,
  // locked or cancelled, never deleted by the app; erased with the venue.
  device_pairing_codes: {
    tenancy: 'tenant',
    app: ['SELECT', 'INSERT', 'UPDATE'],
    purge: PURGED,
  },
  // A person's own phones and the one-time codes for them (migration 0106, D212, #1280): a phone is
  // ended and a code marked, never deleted by the app; both are erased with the person, and a code
  // with the venue it was made at too.
  person_phones: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  person_phone_codes: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  push_subscriptions: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  // Restro's admin team (D122 §7): the app only reads it; granting is an operator task.
  operators: { tenancy: 'system', app: ['SELECT'] },

  // Service data for paying (migration 0030; D127 §Records; ticket #104): written only by
  // `applyService`, never deleted by the app; the purge erases a payment's rows when its 18 months
  // end, or with the venue. The steps are append-only (D127 3.9).
  payments: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  payment_lines: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  payment_steps: { tenancy: 'tenant', app: ['SELECT', 'INSERT'], purge: PURGED },
  // One guest's card in a group payment (#543; D160 §3): erased with its payment.
  payment_holds: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  // The refunds the venue made in its provider's dashboard (#222): written by `applyService`,
  // erased with their payment.
  payment_refunds: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  payment_accounts: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  // The provider's notices: platform-level, no tenant (the worker maps the account to a venue).
  // The web app and the worker share the app role, so the route's insert-only reach is pinned
  // by dependency-cruiser (`notice-route-records-only`), not by a grant. The app never deletes
  // one; the purge role erases them 18 months after they were received (#166; D111, D127), the
  // one system table it may delete from.
  provider_notices: { tenancy: 'system', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },

  // Reservations (migration 0046; D134, D135, D137, D138, D140, D141; ticket #323): written only
  // by `applyService`, never deleted by the app. Every one of them is an update where another
  // system would delete: a spot is released by `released_at`, a plan and a spot are removed by
  // `removed_at`, a guest is archived and erased by clearing his details (D83, D140). The purge
  // role erases a venue's rows with the venue, and the night's rows when their retention ends.
  floor_plans: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  spots: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  venue_spot_kinds: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  reservations: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  reservation_spots: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  reservation_settings: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  reservation_nights: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  // The venue's guest records and a manager's private notes about them (D140). Erasing a guest is
  // an UPDATE that empties the row, so the app needs no DELETE here either; the purge erases the
  // rows with the venue.
  guests: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  guest_private_notes: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },

  // Song requests (migration 0068; D162 to D174; ticket #521): written only by `applyService`,
  // never deleted by the app. A withdrawal, a refusal, a release and the night's sweep are each a
  // status on the request, never a deleted row, so the app needs no DELETE here either. The purge
  // role erases a venue's rows with the venue and the night's rows when their retention ends.
  song_prices: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  song_settings: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  song_nights: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  song_requests: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  song_supports: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  song_awaiting: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  song_cooldowns: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  // Restro's own record of the music service's tracks (D173): platform-level, no tenant and no
  // venue, because a song is the same song everywhere. Written by the music search's own narrow
  // module (SR-2, #522), pinned by dependency-cruiser as the notice route is, not by a grant; the
  // app never deletes one, and the purge role drops a song nothing refers to once D174's retention
  // runs out. The second system table it may delete from.
  songs: { tenancy: 'system', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  // What the music search has spent of the service's daily allowance, one row per the service's
  // own quota day (migration 0070; D182, #522): platform-level, no tenant, no venue, because the
  // key and the ration are the whole platform's. The app upserts it through `withSystem` before
  // each rationed call and never deletes one; the purge role drops the days gone by, which is the
  // third system table it may delete from (Martin's yes, 11-30).
  music_searches: { tenancy: 'system', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },
  // One venue's share of that same ration (migration 0080; #963): tenant data, unlike the row
  // above, because it counts what one venue's guests did and not what the platform's key spent.
  // The app upserts it before each rationed call and never deletes one; the purge erases the rows
  // with the venue (`VENUE_SERVICE_TABLES` in the worker's purge job), and there is no age sweep.
  music_venue_searches: { tenancy: 'tenant', app: ['SELECT', 'INSERT', 'UPDATE'], purge: PURGED },

  // The guest events (migration 0045; D142; ticket #335): what a guest's phone did, append-only
  // and free of personal data. Written only by `recordEvents()` in `@restro/core/events`, so the
  // app role has no UPDATE and no DELETE; the purge erases a venue's rows when their retention
  // class runs out (31 days or 18 months, as the Log's), or with the venue.
  guest_events: { tenancy: 'tenant', app: ['SELECT', 'INSERT'], purge: PURGED },

  // Better Auth (apps/web talks to these through its own pool on the app role). They are not
  // tenant-scoped: a person signs in before any tenant is known, and the organisation id is the
  // tenant id (see schema.ts). The app role can read every row of them, password hashes
  // included; that is what "not tenant-scoped" means, so keep Better Auth's endpoints narrow.
  // DELETE is granted only where a flow we keep needs it: `auth_session` (sign-out, revoking a
  // session, clearing expired ones) and `auth_verification` (single-use tokens are consumed by
  // deleting them). Users, accounts, passkeys, organisations, members and invitations are never
  // deleted by the app: a passkey ends by `revoked_at`, and removing a person or an organisation
  // is an operator task (apps/web switches off Better Auth's endpoints that would delete them). The
  // purge role holds no privilege on any of them; its only reach into them is three pinned
  // routines (ROUTINE_ACCESS below): `purge_device_accounts` (#863), which erases a purged venue's
  // tablet accounts, `purge_orphan_device_accounts` (#935), which erases the tablet accounts a
  // refused pairing left behind, and `purge_phone_accounts` (#1280), which erases the account a
  // person's own phone signed in with once the person is erased, and nobody else's.
  auth_user: { tenancy: 'system', app: ['SELECT', 'INSERT', 'UPDATE'] },
  auth_session: { tenancy: 'system', app: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] },
  auth_account: { tenancy: 'system', app: ['SELECT', 'INSERT', 'UPDATE'] },
  auth_passkey: { tenancy: 'system', app: ['SELECT', 'INSERT', 'UPDATE'] },
  auth_verification: { tenancy: 'system', app: ['SELECT', 'INSERT', 'DELETE'] },
  auth_organization: { tenancy: 'system', app: ['SELECT', 'INSERT', 'UPDATE'] },
  auth_member: { tenancy: 'system', app: ['SELECT', 'INSERT', 'UPDATE'] },
  auth_invitation: { tenancy: 'system', app: ['SELECT', 'INSERT', 'UPDATE'] },
} as const satisfies Record<string, TableAccess>

/** Name of a table in schema `restro`. */
export type RestroTableName = keyof typeof TABLE_ACCESS

/**
 * The only tables the app role may DELETE from (D83, Martin 10-12): the three row kinds
 * `apply()` removes as the action itself, and Better Auth's session and verification rows.
 * Pinned by src/table-access.test.ts; widening it is a guardrail change.
 */
export const APP_DELETE_TABLES = [
  'auth_session',
  'auth_verification',
  'field_values',
  'placements',
  'source_links',
] as const

/**
 * The only routines in `restro` a role may EXECUTE, by signature, with their grantees; `pnpm
 * db:roles` revokes EXECUTE on every other routine. Today four, all pinned SECURITY DEFINER
 * functions (tests/rls-guard.test.ts): D121's guest lookup (migration 0029), for the app role;
 * and, for the purge role alone, which otherwise touches no `auth_*` table, the venue purge's
 * erasing of its tablets' own accounts (migration 0075, #863), the daily erasing of the tablet
 * accounts a refused pairing left behind (migration 0077, #935), and that of the accounts of erased
 * people's own phones (migration 0106, #1280). Adding one is a guardrail change.
 * The key is `name(argument types)` as Postgres prints them (`oidvectortypes`).
 */
export const ROUTINE_ACCESS = {
  'guest_table_by_code_hash(text)': [APP_ROLE],
  'purge_device_accounts(text, text)': [PURGE_ROLE],
  'purge_orphan_device_accounts(text)': [PURGE_ROLE],
  'purge_phone_accounts(text)': [PURGE_ROLE],
} as const satisfies Record<string, readonly string[]>

/** Schema privileges of the app role. It may never CREATE in `restro`. */
export const APP_SCHEMA_PRIVILEGES = {
  [APP_SCHEMA]: ['USAGE'],
  // pg-boss creates and migrates its own tables at worker start (`createSchema: false`).
  [JOB_QUEUE_SCHEMA]: ['USAGE', 'CREATE'],
} as const satisfies Record<string, readonly ('USAGE' | 'CREATE')[]>

/** Schema privileges of the purge role: it only uses `restro`, and never the queue schema. */
export const PURGE_SCHEMA_PRIVILEGES = {
  [APP_SCHEMA]: ['USAGE'],
} as const satisfies Record<string, readonly ('USAGE' | 'CREATE')[]>

/**
 * Schema privileges of the backup role: it reads `restro` and the migration journal in `drizzle`
 * (without which a restored database would apply every migration again). Never the queue schema:
 * pg-boss creates tables there at run time, which no grant made beforehand could cover.
 */
export const BACKUP_SCHEMA_PRIVILEGES = {
  [APP_SCHEMA]: ['USAGE'],
  drizzle: ['USAGE'],
} as const satisfies Record<string, readonly ('USAGE' | 'CREATE')[]>
