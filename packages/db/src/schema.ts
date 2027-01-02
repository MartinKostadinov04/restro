// Drizzle schema for every table Restro owns. All of them live in the Postgres schema `restro`
// (never `public`). Row-level security, the RLS helper and the app role's privileges are not
// expressible here: they live in the SQL migrations (migrations/0001_tenant_rls.sql) and in
// src/table-access.ts, whose header says how to add a table.
import { sql } from 'drizzle-orm'
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  customType,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgSchema,
  primaryKey,
  text,
  time,
  timestamp,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core'

/** The Postgres schema that holds every Restro table. */
export const restro = pgSchema('restro')

/** A tenant: one customer organisation. Row visible only when it is the current tenant. */
export const tenants = restro.table(
  'tenants',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    /**
     * Organisation-wide settings that are not columns of their own (adjustments I1, D81).
     * `systems`: the POS systems the organisation chose in Settings › Integrations, as connector
     * kinds (`integrations.kind`); an instance can only be added for a chosen system, and a
     * system with instances cannot be unchosen. core/apply validates and writes it.
     */
    settings: jsonb('settings')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('tenants_id_format', sql`${t.id} ~ '^tn_[0-9A-Za-z]+$'`),
    check('tenants_settings_object', sql`jsonb_typeof(${t.settings}) = 'object'`),
  ],
)

/** A venue (one club) of a tenant. Tenant-isolated by row-level security. */
export const venues = restro.table(
  'venues',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    name: text('name').notNull(),
    /**
     * The readable part of the public menu address (`/m/<slug>-<public_id>`, D68). Cosmetic and
     * editable: it is not unique, and a stale one still finds the menu. The format is checked in
     * core (`isVenueSlug`) before every write.
     */
    slug: text('slug').notNull(),
    /**
     * The random code that finds the venue's menu (`/m/<slug>-<public_id>`, `v/<public_id>.json`,
     * D68): 12 characters of `a-z0-9` from `crypto` (core `newPublicId`), set when the venue is
     * created and never changed. Never derived from `id` (rule 3).
     */
    publicId: text('public_id').notNull(),
    /** IANA time zone the venue's day and schedules are counted in. */
    timezone: text('timezone').notNull().default('Europe/Sofia'),
    /** Local time at which the venue's service day ends (D45); the night before owns earlier hours. */
    serviceDayEndsAt: time('service_day_ends_at').notNull().default('07:00'),
    currency: text('currency').notNull().default('EUR'),
    defaultLocale: text('default_locale').notNull().default('bg_BG'),
    enabledLocales: text('enabled_locales').array().notNull().default(sql`'{bg_BG,en_US}'::text[]`),
    /**
     * Venue settings that are not columns of their own (S3-03). `design` is the venue's design
     * record (D129, core's `DesignRecordSchema`): the look of the guest menu, written only by
     * core's `apply()` (`setDesign`); the publisher turns it into the snapshot's theme and
     * `design` block. It replaced `theme` and `presentation` (migration 0051).
     */
    settings: jsonb('settings')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** Kept current by the `venues_touch_updated_at` trigger, whatever writes the row. */
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    /**
     * When the venue was deleted (D76, brief CF-18); null = live. Deleting a venue only archives
     * it: the row, its menu, tables and settings stay (history is append-only, rule 2) and the app
     * role has no DELETE on this table. Core's `archiveVenue` / `restoreVenue` are the only
     * writers; every other writer of one venue calls `lockLiveVenue` first, and every admin read
     * and worker job leaves archived venues out. The public code and the QR tokens stay, so a
     * restore brings the same addresses back.
     */
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    /**
     * The venue's live menu (D88, D90; migration 0019): the one guests see at the venue's address
     * and wherever no area or table route says otherwise (`menu_routes`). Null only while the
     * venue is being created, before its first menu exists. Core's menu writers set it; the
     * foreign key makes it a menu of this very venue, and purging that menu clears it (in the
     * database the key says `ON DELETE SET NULL (live_menu_id)`, a column list this builder
     * cannot express; migration 0019 writes it by hand).
     */
    liveMenuId: text('live_menu_id'),
    /**
     * Set by Unpublish (D86): the guest files were withdrawn and the venue shows as Draft until
     * the next publish clears it. Null = nothing withdrawn.
     */
    unpublishedAt: timestamp('unpublished_at', { withTimezone: true }),
  },
  (t) => [
    // The public code is the venue's global address (D68, replacing the unique slug of T61): unique
    // across all tenants. Row-level security hides other tenants' rows, which is why only the index
    // can tell that a drawn code is taken (`provisionVenue` draws again).
    uniqueIndex('venues_public_id_unique').on(t.publicId),
    check('venues_public_id_format', sql`${t.publicId} ~ '^[a-z0-9]{12}$'`),
    check('venues_settings_object', sql`jsonb_typeof(${t.settings}) = 'object'`),
    // Target of the composite foreign keys (tenant_id, venue_id) of the document tables.
    unique('venues_tenant_id_id_unique').on(t.tenantId, t.id),
    foreignKey({
      name: 'venues_live_menu_fk',
      columns: [t.tenantId, t.id, t.liveMenuId],
      foreignColumns: liveMenuTarget(),
    }).onDelete('set null'),
    check('venues_id_format', sql`${t.id} ~ '^vn_[0-9A-Za-z]+$'`),
    check('venues_default_locale_enabled', sql`${t.defaultLocale} = any(${t.enabledLocales})`),
    // The address name is unique within the organisation (D84, migration 0022): the guest address
    // is `/m/<organisation>/<venue>`. A venue in the bin keeps its name; a purged one frees it.
    unique('venues_tenant_id_slug_unique').on(t.tenantId, t.slug),
  ],
)

/**
 * The columns `venues_live_menu_fk` points at: `(tenant_id, venue_id, id)` of `menus`. A function
 * with a declared return type, because `venues` and `menus` reference each other (menus belong
 * to a venue; a venue names its live menu): TypeScript cannot infer two constants from each
 * other, while Drizzle only calls the table's config callback later, once both exist.
 */
function liveMenuTarget(): [AnyPgColumn, AnyPgColumn, AnyPgColumn] {
  return [menus.tenantId, menus.venueId, menus.id]
}

/**
 * A venue's earlier address names (D84): an old name keeps redirecting to the venue and stays
 * reserved in the organisation until the venue is purged (then the purge job deletes these rows).
 * Written by core's address writer when a venue is renamed.
 */
export const venueSlugHistory = restro.table(
  'venue_slug_history',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    slug: text('slug').notNull(),
    replacedAt: timestamp('replaced_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'venue_slug_history_pkey', columns: [t.tenantId, t.slug] }),
    foreignKey({
      name: 'venue_slug_history_venue_fk',
      columns: [t.tenantId, t.venueId],
      foreignColumns: [venues.tenantId, venues.id],
    }),
    index('venue_slug_history_venue_id_idx').on(t.venueId),
    check(
      'venue_slug_history_slug_format',
      sql`${t.slug} ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(${t.slug}) <= 63`,
    ),
  ],
)

/**
 * Organisations' earlier address names (D84): the organisation part of a guest address is
 * `auth_organization.slug`, unique platform-wide, so its old names are reserved platform-wide
 * too. A system table like `auth_organization` (no tenant scope: every organisation's history
 * must be checked when a slug is chosen). Written by the organisation's address action.
 */
export const organizationSlugHistory = restro.table(
  'organization_slug_history',
  {
    slug: text('slug').primaryKey(),
    organizationId: text('organization_id').notNull(),
    replacedAt: timestamp('replaced_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('organization_slug_history_organization_id_idx').on(t.organizationId),
    check(
      'organization_slug_history_organization_id',
      sql`${t.organizationId} ~ '^tn_[0-9A-Za-z]+$'`,
    ),
    check(
      'organization_slug_history_slug_format',
      sql`${t.slug} ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(${t.slug}) <= 63`,
    ),
  ],
)

/**
 * A template version (template as data). `tenant_id` null = a system template every tenant can
 * read. Rows are immutable: the app role has no UPDATE or DELETE on this table.
 */
export const templates = restro.table(
  'templates',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id').references(() => tenants.id, { onDelete: 'restrict' }),
    key: text('key').notNull(),
    version: integer('version').notNull(),
    definition: jsonb('definition').$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('templates_owner_key_version_unique').on(
      sql`coalesce(${t.tenantId}, '')`,
      t.key,
      t.version,
    ),
    check('templates_id_format', sql`${t.id} ~ '^tp_[0-9A-Za-z]+$'`),
    check('templates_version_positive', sql`${t.version} >= 1`),
    check('templates_definition_object', sql`jsonb_typeof(${t.definition}) = 'object'`),
  ],
)

// --- The purge (D83; adjustments V1) --------------------------------------------------------------
// A deleted venue is purged after 30 days (or at once), by the worker's purge job through its own
// database role, the only one with DELETE on venue data (src/table-access.ts). What it erases is
// gone; what it must never give back is kept here.

/**
 * Codes that must never be reissued (D83): the public codes and table tokens of purged venues.
 * A system table (no tenant scope): both kinds are unique across all tenants, and the generators
 * (`newPublicId`, `newTableToken`) check here before a code is used. Written by the purge role
 * only; the app role reads.
 */
export const tombstones = restro.table(
  'tombstones',
  {
    kind: text('kind').notNull(),
    value: text('value').notNull(),
    /** Which organisation the code belonged to, for the record. */
    organizationId: text('organization_id').notNull(),
    purgedAt: timestamp('purged_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'tombstones_pkey', columns: [t.kind, t.value] }),
    check('tombstones_kind', sql`${t.kind} in ('public_code', 'table_token')`),
    check('tombstones_value_length', sql`length(${t.value}) between 1 and 128`),
    check('tombstones_organization_id', sql`${t.organizationId} ~ '^tn_[0-9A-Za-z]+$'`),
  ],
)

/**
 * What the purge job erased, without content (D83): which venue, menu, instance or version set,
 * and how many rows of each table went. The subject's id is kept as text with no foreign key:
 * the row it names is gone. Tenant-scoped; written by the purge role, read by the admin.
 */
export const purgeLog = restro.table(
  'purge_log',
  {
    seq: bigint('seq', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    /** What was purged: a venue, a binned menu, a removed POS instance, old versions, tables. */
    kind: text('kind').notNull(),
    /** The purged thing's id (`vn_…`, `nd_…`, `in_…`), or the venue whose versions were purged. */
    subjectId: text('subject_id').notNull(),
    /**
     * Rows deleted per table, e.g. `{"nodes": 120, "snapshots": 4}`, and the paths of the files to
     * remove, each with 1; a later row with `files_of` = this `seq` says they are gone (#1546).
     * Never content.
     */
    counts: jsonb('counts').$type<Record<string, number>>().notNull().default({}),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('purge_log_tenant_id_at_idx').on(t.tenantId, t.at),
    check(
      'purge_log_kind',
      sql`${t.kind} in ('venue', 'menu', 'instance', 'versions', 'tables', 'service')`,
    ),
    check('purge_log_subject_id', sql`${t.subjectId} ~ '^[a-z]{2}_[0-9A-Za-z]+$'`),
    check('purge_log_counts_object', sql`jsonb_typeof(${t.counts}) = 'object'`),
  ],
)

/** Liveness of each worker process. System table: no tenant; the app role may upsert. */
export const workerHeartbeats = restro.table('worker_heartbeats', {
  workerId: text('worker_id').primaryKey(),
  lastBeatAt: timestamp('last_beat_at', { withTimezone: true }).notNull().defaultNow(),
  version: text('version').notNull(),
})

// --- Authentication (Better Auth) -------------------------------------------------------------
// Better Auth's tables, in schema `restro` with an `auth_` prefix. They are not tenant-scoped
// (a person signs in before any tenant is known) and carry no `tenant_id`: table-access.ts
// declares them `system`, so the app role can read and write them without a tenant set. The
// organisation id IS the tenant id (`tn_…`, check below); apps/web builds Better Auth over these
// objects with its own pool on the app role. Column names follow Better Auth's fields (core
// tables plus the `organization` plugin); do not rename them casually.

/** A person who can sign in to the venue admin. */
export const authUser = restro.table('auth_user', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique('auth_user_email_unique'),
  emailVerified: boolean('email_verified').notNull().default(false),
  image: text('image'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

/** A sign-in session; `activeOrganizationId` is the tenant the person is working in. */
export const authSession = restro.table(
  'auth_session',
  {
    id: text('id').primaryKey(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    token: text('token').notNull().unique('auth_session_token_unique'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    userId: text('user_id')
      .notNull()
      .references(() => authUser.id, { onDelete: 'cascade' }),
    activeOrganizationId: text('active_organization_id'),
    /**
     * How it was made: with a password, a passkey, or by pairing a shared tablet. Null on a session
     * from before this was kept (migration 0093).
     */
    madeBy: text('made_by'),
    /**
     * The passkey it was made with (D212, #1280), and no other session has one. Every request asks
     * whether that passkey still counts, so a session never outlives it.
     */
    passkeyId: text('passkey_id').references((): AnyPgColumn => authPasskey.id, {
      onDelete: 'cascade',
    }),
  },
  (t) => [
    index('auth_session_user_id_idx').on(t.userId),
    index('auth_session_passkey_id_idx').on(t.passkeyId).where(sql`${t.passkeyId} is not null`),
    check(
      'auth_session_passkey',
      sql`(${t.madeBy} is not distinct from 'passkey') = (${t.passkeyId} is not null)`,
    ),
    check(
      'auth_session_made_by',
      sql`${t.madeBy} is null or ${t.madeBy} in ('password', 'passkey', 'tablet')`,
    ),
  ],
)

/** A way to sign in (for us: the email + password pair). `password` is a scrypt hash. */
export const authAccount = restro.table(
  'auth_account',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => authUser.id, { onDelete: 'cascade' }),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: timestamp('access_token_expires_at', { withTimezone: true }),
    refreshTokenExpiresAt: timestamp('refresh_token_expires_at', { withTimezone: true }),
    scope: text('scope'),
    password: text('password'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('auth_account_user_id_idx').on(t.userId)],
)

/** The devices a passkey is made on that a list can name (#1280); any other has no kind. */
export const PASSKEY_DEVICES = ['iPhone', 'iPad', 'Android', 'Mac', 'Windows'] as const

/**
 * A passkey: the public half of a key that a phone or computer keeps behind its own lock (D212,
 * #1280). It belongs to the account, as a password does, because a sign-in finds it before any
 * organisation is known; whose phone it is, and who let it in, is in `person_phones`. It ends by
 * `revoked_at` and is never deleted by the app, and an ended one signs nobody in. A phone maker may
 * copy it to the same person's other devices, so ending it ends every copy.
 */
export const authPasskey = restro.table(
  'auth_passkey',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => authUser.id, { onDelete: 'cascade' }),
    /** The phone's name for the key (base64url), which a sign-in sends. */
    credentialId: text('credential_id').notNull().unique('auth_passkey_credential_id_unique'),
    /** The public key in COSE form, base64url. */
    publicKey: text('public_key').notNull(),
    /** How often the key has signed, where the phone counts; most passkeys always say 0. */
    counter: bigint('counter', { mode: 'number' }).notNull().default(0),
    /** How the browser may reach it, as the browser said. */
    transports: text('transports').array().notNull().default(sql`'{}'::text[]`),
    /** The address name (RP ID) it was made for: it works nowhere else. */
    rpId: text('rp_id').notNull(),
    /** What it was made on, for the list; null when the browser didn't say. */
    device: text('device'),
    /** Whether the maker may copy it to other devices, and whether it has. */
    copyable: boolean('copyable').notNull(),
    copied: boolean('copied').notNull(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('auth_passkey_user_id_idx').on(t.userId),
    check(
      'auth_passkey_credential_id',
      sql`${t.credentialId} ~ '^[A-Za-z0-9_-]+$' and length(${t.credentialId}) <= 1400`,
    ),
    check(
      'auth_passkey_public_key',
      sql`${t.publicKey} ~ '^[A-Za-z0-9_-]+$' and length(${t.publicKey}) <= 2000`,
    ),
    check('auth_passkey_counter', sql`${t.counter} between 0 and 4294967295`),
    check('auth_passkey_rp_id', sql`length(${t.rpId}) between 1 and 253`),
    check(
      'auth_passkey_device',
      sql`${t.device} is null or ${t.device} in ('iPhone', 'iPad', 'Android', 'Mac', 'Windows')`,
    ),
  ],
)

/** Single-use tokens: a code's pointer (#311, #1280) and a passkey's challenge (#1280). */
export const authVerification = restro.table(
  'auth_verification',
  {
    id: text('id').primaryKey(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('auth_verification_identifier_idx').on(t.identifier)],
)

/**
 * A customer organisation: the same thing as a tenant. Its id is the tenant id (`tn_…`), made by
 * `newId('tn')`, and `provisionTenant` (core/apply) creates the matching `tenants` row when the
 * organisation is created. There is deliberately no foreign key to `tenants`: that table is
 * tenant-scoped (row-level security), this one is not.
 */
export const authOrganization = restro.table(
  'auth_organization',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    slug: text('slug').notNull().unique('auth_organization_slug_unique'),
    logo: text('logo'),
    metadata: text('metadata'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('auth_organization_id_is_tenant_id', sql`${t.id} ~ '^tn_[0-9A-Za-z]+$'`)],
)

/** A user's membership of an organisation, with a role (owner, admin, member). */
export const authMember = restro.table(
  'auth_member',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id')
      .notNull()
      .references(() => authOrganization.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => authUser.id, { onDelete: 'cascade' }),
    role: text('role').notNull().default('member'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('auth_member_organization_id_idx').on(t.organizationId),
    index('auth_member_user_id_idx').on(t.userId),
    unique('auth_member_organization_id_user_id_unique').on(t.organizationId, t.userId),
  ],
)

/** An invitation to join an organisation (the admin is invite-only; the UI comes later). */
export const authInvitation = restro.table(
  'auth_invitation',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id')
      .notNull()
      .references(() => authOrganization.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    role: text('role'),
    status: text('status').notNull().default('pending'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    inviterId: text('inviter_id')
      .notNull()
      .references(() => authUser.id, { onDelete: 'cascade' }),
  },
  (t) => [
    index('auth_invitation_organization_id_idx').on(t.organizationId),
    index('auth_invitation_email_idx').on(t.email),
  ],
)

// --- The menu document and its sources (brief S2-01) ------------------------------------------
// Every table below is tenant-scoped: a NOT NULL tenant_id, FORCE row-level security (migration
// 0004) and composite foreign keys `(tenant_id, x_id) -> (tenant_id, id)`. Postgres checks a
// foreign key without row-level security, so a plain key could point at another tenant's row;
// the composite key cannot. barsy ids live only in integrations, barsy_venues, source_records,
// source_links and places, never in nodes or field_values (rule 3). Only `@restro/core/apply`
// writes nodes, placements, field_values, source_links and events (rule 1).

/** Edition layers: edition:<id> (the other layers are listed in the checks). */
const EDITION_LAYER_PATTERN = sql.raw(`'^edition:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'`)
/**
 * Sources other than `manual`: till:<integration>, the role of whichever connector feeds a
 * venue's till (brief CF-03). The vendor is the integration's `kind`, never part of a source.
 */
const SOURCE_PATTERN = sql.raw(`'^till:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'`)
/**
 * Actors other than `system`: user:<id>, integration:<id> or operator:<id> (an account of Restro's
 * team, D211). Never personal data.
 */
const ACTOR_PATTERN = sql.raw(`'^(user|integration|operator):[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'`)
/** Scopes other than `master`: venue:<our vn_ id> (never a barsy bid). */
const VENUE_SCOPE_PATTERN = sql.raw(`'^venue:vn_[0-9A-Za-z]+$'`)
/** SHA-256 as 64 lower-case hex characters. */
const SHA256_PATTERN = sql.raw(`'^[0-9a-f]{64}$'`)
/** External types and other names: the change sets' name pattern. */
const NAME_PATTERN = sql.raw(`'^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$'`)

/**
 * Sort keys compare by byte order, never by a language's collation (`Zz` < `a0` must hold): the
 * column is `text COLLATE "C"` whatever the database's default collation is.
 */
const byteOrderText = customType<{ data: string }>({
  dataType: () => 'text COLLATE "C"',
})

/** What an integration is configured with (stored snake_case, like every stored value). */
export interface IntegrationConfig {
  /** Which barsy price feeds `price` (`actual_price` or `current_price`): an open decision. */
  price_source?: string
  /** The barsy article-detail key mapped to allergens. */
  allergen_detail_key?: string
  /** The language barsy text without a language tag is stored in (a key of `LOCALES`). */
  default_locale?: string
  /** The mapping version barsy writes record (doc "Barsy to canonical mapping"). */
  mapping_version?: number
  /**
   * Whether a sync that changed something publishes the menu on its own (doc "Publish policy").
   * Absent means true. S3-04 turns this into a setting of the Integration tab.
   */
  publish_after_sync?: boolean
  /**
   * What the instance's service connector declares its POS lets Restro do (D122 §3), snake_case
   * (`notes_reach_ticket`, `first_items_open_bill`…): written by every complete floor reading
   * (core's `applyFloor`, #78) and read through core's `readServiceCapabilities`, where missing
   * means not declared. Any connector with a floor reading gets it.
   */
  service_capabilities?: Record<string, boolean>
}

/**
 * A configured connection to one barsy installation. `credentials_sealed` is written by the web
 * app sealed with the worker's public key, so only the worker can open it (D55).
 */
export const integrations = restro.table(
  'integrations',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    kind: text('kind').notNull(),
    /**
     * The instance's name in the admin (adjustments I1, D81): what the owner calls this
     * connection, e.g. the system's name and a city, so several instances of one system can be
     * told apart. Trimmed, 1–80 characters. Migration 0018 named existing rows "<kind> – <host>",
     * and a BEFORE INSERT trigger gives a row inserted without a name that same default.
     */
    name: text('name').notNull(),
    host: text('host').notNull(),
    credentialsSealed: text('credentials_sealed'),
    status: text('status').notNull().default('new'),
    statusDetail: text('status_detail'),
    lastCheckedAt: timestamp('last_checked_at', { withTimezone: true }),
    config: jsonb('config').$type<IntegrationConfig>().notNull().default({}),
    /**
     * When the instance was removed in Settings › Integrations (adjustments I1, D81; migration
     * 0027); null = in use. A removed instance is hidden from the admin and never synced, but the
     * row, its credentials and what it synced stay (nothing is erased from app code; the purge
     * job clears a removed instance's data later, D91). Core's `removeIntegration` is the only
     * writer, and refuses while a venue still links to the instance.
     */
    removedAt: timestamp('removed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('integrations_tenant_id_id_unique').on(t.tenantId, t.id),
    check('integrations_id_format', sql`${t.id} ~ '^in_[0-9A-Za-z]+$'`),
    check('integrations_kind', sql`${t.kind} in ('barsy', 'sim')`),
    check(
      'integrations_name_length',
      sql`char_length(${t.name}) between 1 and 80 and ${t.name} = btrim(${t.name})`,
    ),
    check('integrations_status', sql`${t.status} in ('new', 'connected', 'error')`),
    check('integrations_config_object', sql`jsonb_typeof(${t.config}) = 'object'`),
  ],
)

/** A venue of a barsy installation (`bid`), optionally mapped to one of our venues. */
export const barsyVenues = restro.table(
  'barsy_venues',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    integrationId: text('integration_id').notNull(),
    bid: integer('bid').notNull(),
    name: text('name').notNull(),
    venueId: text('venue_id'),
    /** The catalogue root this venue's menu is read from (D56); null until chosen. */
    catalogueRootCatId: integer('catalogue_root_cat_id'),
    /**
     * The catalogue (item set) this venue sells from, as the till lists it; venues can share one
     * (T71). Written whenever the venue list is read; null until then (brief CF-16).
     */
    catalogueId: integer('catalogue_id'),
    /**
     * Which till price this venue's menu shows (`actual_price` or `current_price`): per venue,
     * because prices differ per venue (D73). Null: the integration's `config.price_source`.
     */
    priceSource: text('price_source'),
    /**
     * The menu roots the till designates for this venue (D88; migration 0024): the category its
     * public menu starts at (`public_cat_id`) and the one its till tree starts at (`cat_id`), as
     * the venue list reports them; null until read, or when the till has none. The sync keeps one
     * menu per root that is in the tree (`menu_root` links). `catalogue_root_cat_id` above is the
     * picker of before (D56), no longer read by the sync; it goes with the picker.
     */
    publicCatId: integer('public_cat_id'),
    treeCatId: integer('tree_cat_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'barsy_venues_pkey', columns: [t.integrationId, t.bid] }),
    // Target of places' composite foreign key.
    unique('barsy_venues_tenant_id_integration_id_bid_unique').on(
      t.tenantId,
      t.integrationId,
      t.bid,
    ),
    // A venue of ours maps to at most one barsy venue.
    unique('barsy_venues_venue_id_unique').on(t.venueId),
    foreignKey({
      name: 'barsy_venues_integration_fk',
      columns: [t.tenantId, t.integrationId],
      foreignColumns: [integrations.tenantId, integrations.id],
    }),
    foreignKey({
      name: 'barsy_venues_venue_fk',
      columns: [t.tenantId, t.venueId],
      foreignColumns: [venues.tenantId, venues.id],
    }),
    // Named for the till role, not the vendor (D67: no new vendor words outside a connector).
    check(
      'till_venue_price_source',
      sql`${t.priceSource} is null or ${t.priceSource} in ('actual_price', 'current_price')`,
    ),
    check('till_venue_catalogue_id', sql`${t.catalogueId} is null or ${t.catalogueId} >= 0`),
    check('till_venue_public_cat_id', sql`${t.publicCatId} is null or ${t.publicCatId} >= 0`),
    check('till_venue_tree_cat_id', sql`${t.treeCatId} is null or ${t.treeCatId} >= 0`),
  ],
)

/**
 * A node of a menu document: menu, section, item, modifier group, option or special. Menus and
 * items have no parent (items appear in sections through placements); every other node has one.
 * The app never deletes a node: `status` archives it.
 */
export const nodes = restro.table(
  'nodes',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    nodeType: text('node_type').notNull(),
    parentId: text('parent_id'),
    /**
     * Order among siblings (sections, modifier groups, options): a fractional key compared by
     * byte order. Exactly the nodes with a parent have one.
     */
    sortKey: byteOrderText('sort_key'),
    status: text('status').notNull().default('active'),
    /** Goes up by one with each change set that changes the node's values, status or links. */
    revision: integer('revision').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('nodes_tenant_id_id_unique').on(t.tenantId, t.id),
    foreignKey({
      name: 'nodes_parent_fk',
      columns: [t.tenantId, t.parentId],
      foreignColumns: [t.tenantId, t.id],
    }),
    index('nodes_parent_id_idx').on(t.parentId),
    check('nodes_id_format', sql`${t.id} ~ '^nd_[0-9A-Za-z]+$'`),
    check(
      'nodes_node_type',
      sql`${t.nodeType} in ('menu', 'section', 'item', 'modifier_group', 'option', 'special')`,
    ),
    check('nodes_status', sql`${t.status} in ('active', 'hidden', 'archived')`),
    check('nodes_revision_positive', sql`${t.revision} >= 1`),
    check(
      'nodes_parent_by_type',
      sql`(${t.nodeType} in ('menu', 'item')) = (${t.parentId} is null)`,
    ),
    check('nodes_not_own_parent', sql`${t.parentId} <> ${t.id}`),
    check('nodes_sort_key_with_parent', sql`(${t.parentId} is null) = (${t.sortKey} is null)`),
    check('nodes_sort_key_format', sql`${t.sortKey} ~ '^[A-Za-z][0-9A-Za-z]*$'`),
  ],
)

/**
 * A menu of a venue: several per venue, exactly one of them live (`venues.live_menu_id`; D88,
 * D90, migration 0019). Its id is its root node's id: a menu is its root node. Each menu has its
 * own draft and published versions (`snapshots`, `publish_pointers`); a venue's template, design
 * and guest features are shared by all its menus. A hand-made venue's owner adds, renames,
 * reorders and bins menus (`deleted_at`); a POS venue's menus are the roots its till designates.
 */
export const menus = restro.table(
  'menus',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    templateKey: text('template_key').notNull(),
    templateVersion: integer('template_version').notNull(),
    rootNodeId: text('root_node_id').notNull(),
    /** The header name guests see (D92); null = the venue's name. Trimmed, 1–120 characters. */
    name: text('name'),
    /** Order among the venue's menus (Settings › Menus): a fractional key compared by byte order. */
    sortKey: byteOrderText('sort_key').notNull().default('a0'),
    /**
     * When the owner moved the menu to the venue's bin (D91); null = in use. A binned menu is
     * never the live one, is left out of every list and is purged after 30 days (D83).
     */
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** Kept current by the `menus_touch_updated_at` trigger. */
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Target of the composite foreign keys (tenant_id, menu_id) of the publish tables.
    unique('menus_tenant_id_id_unique').on(t.tenantId, t.id),
    // Target of `venues_live_menu_fk` and `menu_routes_menu_fk`: a menu of that same venue.
    unique('menus_tenant_id_venue_id_id_unique').on(t.tenantId, t.venueId, t.id),
    index('menus_venue_id_idx').on(t.venueId, t.sortKey),
    foreignKey({
      name: 'menus_venue_fk',
      columns: [t.tenantId, t.venueId],
      foreignColumns: [venues.tenantId, venues.id],
    }),
    foreignKey({
      name: 'menus_root_node_fk',
      columns: [t.tenantId, t.rootNodeId],
      foreignColumns: [nodes.tenantId, nodes.id],
    }),
    check('menus_id_is_root_node', sql`${t.id} = ${t.rootNodeId}`),
    check('menus_template_version_positive', sql`${t.templateVersion} >= 1`),
    check(
      'menus_name_length',
      sql`${t.name} is null or (char_length(${t.name}) between 1 and 120 and ${t.name} = btrim(${t.name}))`,
    ),
    check('menus_sort_key_format', sql`${t.sortKey} ~ '^[A-Za-z][0-9A-Za-z]*$'`),
  ],
)

/** An item shown in a section at a fractional sort key (layout lives apart from the schema). */
export const placements = restro.table(
  'placements',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    itemId: text('item_id').notNull(),
    sectionId: text('section_id').notNull(),
    sortKey: byteOrderText('sort_key').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'placements_pkey', columns: [t.sectionId, t.itemId] }),
    index('placements_item_id_idx').on(t.itemId),
    foreignKey({
      name: 'placements_item_fk',
      columns: [t.tenantId, t.itemId],
      foreignColumns: [nodes.tenantId, nodes.id],
    }),
    foreignKey({
      name: 'placements_section_fk',
      columns: [t.tenantId, t.sectionId],
      foreignColumns: [nodes.tenantId, nodes.id],
    }),
    check('placements_sort_key_format', sql`${t.sortKey} ~ '^[A-Za-z][0-9A-Za-z]*$'`),
  ],
)

/**
 * A person took this item out of this menu (#824): while the record is open (`cleared_at` null), a
 * POS read does not place the item in that menu again, however long ago it was. `placements` can
 * only say where an item is, and the change log forgets after two months (D96).
 *
 * One row per item and menu, written only by `apply()`, in the change set that takes the item's last
 * placement in the menu away. Placing the item there again, whoever does it, sets `cleared_at`; a
 * later removal opens the same row again. So nothing here is deleted by app code, only by the purge
 * (D83). The provenance (rule 2) is the removal's own, and always a person's.
 */
export const placementRemovals = restro.table(
  'placement_removals',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    itemId: text('item_id').notNull(),
    /** The root of the section's tree: the menu's own node. */
    menuId: text('menu_id').notNull(),
    removedAt: timestamp('removed_at', { withTimezone: true }).notNull().defaultNow(),
    /** When the item was placed in the menu again; null while it is out. */
    clearedAt: timestamp('cleared_at', { withTimezone: true }),
    layer: text('layer').notNull(),
    source: text('source').notNull(),
    actor: text('actor').notNull(),
    jobId: text('job_id').notNull(),
    changeSetId: text('change_set_id').notNull(),
    /** Kept current by the `placement_removals_touch_updated_at` trigger. */
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'placement_removals_pkey', columns: [t.itemId, t.menuId] }),
    index('placement_removals_menu_id_idx').on(t.menuId),
    foreignKey({
      name: 'placement_removals_item_fk',
      columns: [t.tenantId, t.itemId],
      foreignColumns: [nodes.tenantId, nodes.id],
    }),
    foreignKey({
      name: 'placement_removals_menu_fk',
      columns: [t.tenantId, t.menuId],
      foreignColumns: [nodes.tenantId, nodes.id],
    }),
    check('placement_removals_layer', sql`${t.layer} = 'manual'`),
    check('placement_removals_source', sql`${t.source} = 'manual'`),
    check('placement_removals_actor', sql`${t.actor} = 'system' or ${t.actor} ~ ${ACTOR_PATTERN}`),
    check('placement_removals_job_id', sql`length(${t.jobId}) between 1 and 128`),
    check('placement_removals_change_set_id', sql`${t.changeSetId} ~ '^cs_[0-9A-Za-z]+$'`),
  ],
)

/**
 * Tier 1: one object exactly as a source returned it. `raw` is the exact body slice (lossless:
 * barsy prices are JSON floats), `payload` its parsed form. Append-only: a new row only when the
 * content hash changes.
 */
export const sourceRecords = restro.table(
  'source_records',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    integrationId: text('integration_id').notNull(),
    externalType: text('external_type').notNull(),
    externalId: text('external_id').notNull(),
    scope: text('scope').notNull(),
    contentHash: text('content_hash').notNull(),
    raw: text('raw').notNull(),
    payload: jsonb('payload').notNull(),
    fetchedAt: timestamp('fetched_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('source_records_tenant_id_id_unique').on(t.tenantId, t.id),
    foreignKey({
      name: 'source_records_integration_fk',
      columns: [t.tenantId, t.integrationId],
      foreignColumns: [integrations.tenantId, integrations.id],
    }),
    index('source_records_external_idx').on(
      t.integrationId,
      t.externalType,
      t.externalId,
      t.scope,
      t.fetchedAt,
    ),
    check('source_records_id_format', sql`${t.id} ~ '^sr_[0-9A-Za-z]+$'`),
    check('source_records_external_type', sql`${t.externalType} ~ ${NAME_PATTERN}`),
    check(
      'source_records_scope',
      sql`${t.scope} = 'master' or ${t.scope} ~ ${VENUE_SCOPE_PATTERN}`,
    ),
    check('source_records_content_hash', sql`${t.contentHash} ~ ${SHA256_PATTERN}`),
  ],
)

/** Our node <-> an external object (barsy article 102751). Never leaves the backend (rule 3). */
export const sourceLinks = restro.table(
  'source_links',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    integrationId: text('integration_id').notNull(),
    externalType: text('external_type').notNull(),
    externalId: text('external_id').notNull(),
    nodeId: text('node_id').notNull(),
    state: text('state').notNull().default('active'),
    /**
     * When `state` last changed (set by `apply()` on every transition; creation counts). The
     * sync's "missing for 7 days → deleted" step reads it.
     */
    stateChangedAt: timestamp('state_changed_at', { withTimezone: true }).notNull().defaultNow(),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    lastHash: text('last_hash'),
  },
  (t) => [
    primaryKey({
      name: 'source_links_pkey',
      columns: [t.integrationId, t.externalType, t.externalId],
    }),
    // One link per source per node.
    unique('source_links_node_id_integration_id_unique').on(t.nodeId, t.integrationId),
    foreignKey({
      name: 'source_links_integration_fk',
      columns: [t.tenantId, t.integrationId],
      foreignColumns: [integrations.tenantId, integrations.id],
    }),
    foreignKey({
      name: 'source_links_node_fk',
      columns: [t.tenantId, t.nodeId],
      foreignColumns: [nodes.tenantId, nodes.id],
    }),
    check('source_links_state', sql`${t.state} in ('active', 'missing', 'deleted')`),
    check('source_links_external_type', sql`${t.externalType} ~ ${NAME_PATTERN}`),
    check('source_links_external_id', sql`length(${t.externalId}) between 1 and 128`),
    check('source_links_last_hash', sql`${t.lastHash} ~ ${SHA256_PATTERN}`),
  ],
)

/**
 * Tier 2: one value per node x field x layer x scope, with its provenance (rule 2: layer, source
 * and job are NOT NULL). An override is a row in layer `override` with its `basis`. A row with
 * `valid = false` holds a rejected write and its reason, for a slot that had no good value: a
 * rejected write never replaces a good one.
 */
export const fieldValues = restro.table(
  'field_values',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    nodeId: text('node_id').notNull(),
    fieldKey: text('field_key').notNull(),
    layer: text('layer').notNull(),
    scope: text('scope').notNull(),
    value: jsonb('value').notNull(),
    valueHash: text('value_hash').notNull(),
    source: text('source').notNull(),
    jobId: text('job_id').notNull(),
    actor: text('actor').notNull(),
    observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
    sourceRecordId: text('source_record_id'),
    mappingVersion: integer('mapping_version'),
    basis: jsonb('basis'),
    valid: boolean('valid').notNull().default(true),
    rejectReason: text('reject_reason'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: 'field_values_pkey',
      columns: [t.nodeId, t.fieldKey, t.layer, t.scope],
    }),
    foreignKey({
      name: 'field_values_node_fk',
      columns: [t.tenantId, t.nodeId],
      foreignColumns: [nodes.tenantId, nodes.id],
    }),
    foreignKey({
      name: 'field_values_source_record_fk',
      columns: [t.tenantId, t.sourceRecordId],
      foreignColumns: [sourceRecords.tenantId, sourceRecords.id],
    }),
    check('field_values_field_key', sql`${t.fieldKey} ~ '^[a-z][a-z0-9_]{0,63}$'`),
    check(
      'field_values_layer',
      sql`${t.layer} in ('till', 'manual', 'override') or ${t.layer} ~ ${EDITION_LAYER_PATTERN}`,
    ),
    check('field_values_scope', sql`${t.scope} = 'master' or ${t.scope} ~ ${VENUE_SCOPE_PATTERN}`),
    check('field_values_source', sql`${t.source} = 'manual' or ${t.source} ~ ${SOURCE_PATTERN}`),
    check('field_values_actor', sql`${t.actor} = 'system' or ${t.actor} ~ ${ACTOR_PATTERN}`),
    check('field_values_job_id', sql`length(${t.jobId}) between 1 and 128`),
    check('field_values_value_hash', sql`${t.valueHash} ~ ${SHA256_PATTERN}`),
    // Each source writes its own layers: a till -> till, manual -> the rest.
    check(
      'field_values_layer_matches_source',
      sql`(${t.layer} = 'till') = (${t.source} like 'till:%')`,
    ),
    check('field_values_venue_scope_till_only', sql`${t.scope} = 'master' or ${t.layer} = 'till'`),
    check(
      'field_values_basis_on_overrides',
      sql`(${t.layer} = 'override') = (${t.basis} is not null)`,
    ),
    check(
      'field_values_till_provenance',
      sql`${t.layer} <> 'till' or (${t.sourceRecordId} is not null and ${t.mappingVersion} is not null)`,
    ),
    check('field_values_mapping_version_positive', sql`${t.mappingVersion} >= 1`),
    check('field_values_reject_reason', sql`${t.valid} = (${t.rejectReason} is null)`),
  ],
)

/**
 * The change-set ops an `events` row can record (`op`): the same names as `ChangeSetOp['op']` in
 * @restro/core (a core test keeps the two lists equal). Duplicated here because this package
 * cannot import core.
 */
export const EVENT_OPS = [
  'setField',
  'clearField',
  'createNode',
  'setPlacement',
  'removePlacement',
  'moveNode',
  'setNodeStatus',
  'linkSource',
  'unlinkSource',
  'setLinkState',
  'setDesign',
  'setStyle',
  'setStyleStatus',
] as const

/**
 * Append-only changelog (rule 2): one row per change, old -> new (null = nothing). The app role
 * may only SELECT and INSERT. `seq` is an identity column, so inserting needs no privilege on
 * its sequence.
 *
 * `op` says what kind of change the row records. `setField` and `clearField` rows are changes of
 * a field value: `field_key` is the field, `layer` and `scope` the slot. The structural ops
 * (`createNode`, `setNodeStatus`, `setPlacement`, `removePlacement`, `moveNode`, `linkSource`,
 * `unlinkSource`, `setLinkState`) fill the same columns with a reserved key naming what changed
 * (`node`, `status`, `placement`, `parent`, `link`), the layer of their source (`manual` or
 * `till`), scope `master`, and JSON in `old_value` / `new_value` that names only our
 * own ids and never an external id (rule 3): `{section, sort_key}` for a placement,
 * `{parent, sort_key}` for a move, `{type, parent, status}` for a new node,
 * `{source, external_type}` for a link, `{source, external_type, state}` for a link-state
 * change (`source` is `till:<integration>`), the status text for a status change. `node_id` is
 * the node that changed (the item, for a placement).
 *
 * `setDesign` (D129, migration 0051) is about a venue, not a node: `node_id` is null (and only
 * there, `events_node_only_for_document_ops`), `field_key` is `design`, the layer `manual`, the
 * scope the venue's (`venue:<vn_ id>`, which is how the purge finds it), and the old and new
 * values are the design record before (null for the first) and after.
 */
export const events = restro.table(
  'events',
  {
    seq: bigint('seq', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    /**
     * The node that changed; null for the rows that are not about the document: `setDesign` (a
     * venue's design) and `setStyle` / `setStyleStatus` (one of the organisation's saved Styles).
     */
    nodeId: text('node_id'),
    /** What kind of change this row records; rows from before the column count as `setField`. */
    op: text('op').notNull().default('setField'),
    fieldKey: text('field_key').notNull(),
    layer: text('layer').notNull(),
    scope: text('scope').notNull(),
    oldValue: jsonb('old_value'),
    newValue: jsonb('new_value'),
    source: text('source').notNull(),
    actor: text('actor').notNull(),
    jobId: text('job_id').notNull(),
    changeSetId: text('change_set_id').notNull(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'events_node_fk',
      columns: [t.tenantId, t.nodeId],
      foreignColumns: [nodes.tenantId, nodes.id],
    }),
    index('events_node_id_seq_idx').on(t.nodeId, t.seq),
    check(
      'events_op',
      sql`${t.op} in ('setField', 'clearField', 'createNode', 'setPlacement', 'removePlacement', 'moveNode', 'setNodeStatus', 'linkSource', 'unlinkSource', 'setLinkState', 'setDesign', 'setStyle', 'setStyleStatus')`,
    ),
    check(
      'events_node_only_for_document_ops',
      sql`(${t.op} in ('setDesign', 'setStyle', 'setStyleStatus')) = (${t.nodeId} is null)`,
    ),
    // A saved Style is the organisation's, so its row carries the master scope and the manual layer.
    check(
      'events_style_scope',
      sql`${t.op} not in ('setStyle', 'setStyleStatus') or (${t.scope} = 'master' and ${t.fieldKey} in ('style', 'style_status') and ${t.layer} = 'manual')`,
    ),
    check(
      'events_design_scope',
      sql`${t.op} <> 'setDesign' or (${t.scope} ~ ${VENUE_SCOPE_PATTERN} and ${t.fieldKey} = 'design' and ${t.layer} = 'manual')`,
    ),
    check('events_field_key', sql`${t.fieldKey} ~ '^[a-z][a-z0-9_]{0,63}$'`),
    check(
      'events_layer',
      sql`${t.layer} in ('till', 'manual', 'override') or ${t.layer} ~ ${EDITION_LAYER_PATTERN}`,
    ),
    check('events_scope', sql`${t.scope} = 'master' or ${t.scope} ~ ${VENUE_SCOPE_PATTERN}`),
    check('events_source', sql`${t.source} = 'manual' or ${t.source} ~ ${SOURCE_PATTERN}`),
    check('events_actor', sql`${t.actor} = 'system' or ${t.actor} ~ ${ACTOR_PATTERN}`),
    check('events_job_id', sql`length(${t.jobId}) between 1 and 128`),
    check('events_change_set_id', sql`${t.changeSetId} ~ '^cs_[0-9A-Za-z]+$'`),
    check('events_is_a_change', sql`${t.oldValue} is not null or ${t.newValue} is not null`),
  ],
)

/**
 * What a run records beside its counters (`job_runs.details`): the lines of text it wrote down
 * (what it skipped, and why) and the writes `apply()` refused. Our ids only: `nodeRef` is a node
 * id (`nd_…`), never a barsy id, and is null when the op named a node that does not exist.
 */
export interface JobRunDetails {
  notes: string[]
  refused: { nodeRef: string | null; fieldKey?: string; code: string }[]
  /**
   * The venue of ours (`vn_…`) a run was for, so the history of the whole installation can say
   * which venue each pull belonged to (CF-09b). Absent on runs recorded before it existed and on
   * runs that belong to no venue (the connection check).
   */
  venue_id?: string
  /** True when a full pull did not conclude absence. Absent on runs recorded before it existed. */
  deletionCheckSkipped?: boolean
  /**
   * Set when a complete full pull found nothing, or far fewer items than the menu holds, so its
   * absence conclusion was held and nothing was hidden (T62): why, how many items it would have
   * hidden and how many were on the menu. Absent when nothing was held.
   */
  absence_held?: {
    reason: 'empty_read' | 'too_many_missing'
    would_hide: number
    active: number
  }
  /**
   * Set when a full menu read also read the tables and held their absence conclusion back (an
   * empty or sharply smaller table list): why, how many tables it would have marked missing and how
   * many were stored. Kept apart from `absence_held`, which is the menu's (#1157). The table read
   * of its own says its hold in `absence_held`. Absent when nothing was held.
   */
  tables_held?: {
    reason: 'empty_read' | 'too_many_missing'
    would_hide: number
    active: number
  }
  /**
   * Set when a complete menu read was adopted although it changed the menu a lot (D191): how many
   * items it took away, how many it added and how many were on the menu before. Absent otherwise.
   */
  menu_changed_a_lot?: {
    hidden: number
    added: number
    active: number
  }
  /**
   * What the run has to say, as fixed codes (and a count where one belongs) that the run history
   * words in the reader's language, never as the worker's own text (#942; the floor read writes
   * these and leaves `notes` empty). Absent on runs that write text notes instead.
   */
  note_codes?: RunNoteCode[]
  /**
   * Set on the runs of "Fill in from a file" (D208). An upload (kind `enrichment`) names the menu
   * and the items it means to change, our ids only: `events` has no index on the job, so Undo finds
   * what the run wrote through them. An Undo (kind `enrichment_undo`) names the run it takes back,
   * and in `not_allowed` the items that still hold a value its person may not change.
   */
  enrichment?:
    | { menu_id: string; item_ids: string[] }
    | { menu_id: string; undoes: string; not_allowed?: string[] }
}

/** One coded note of a run (`job_runs.details.note_codes`): a fixed code, and a count if it has one. */
export interface RunNoteCode {
  code: string
  count?: number
}

/** One run of a job (full pull, incremental pull, photo fetch, …) with its counters. */
export const jobRuns = restro.table(
  'job_runs',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    integrationId: text('integration_id'),
    kind: text('kind').notNull(),
    status: text('status').notNull().default('queued'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    counters: jsonb('counters').$type<Record<string, number>>().notNull().default({}),
    /** What went wrong, for people. Never query parameters, credentials or personal data. */
    errorSummary: text('error_summary'),
    /** The same, structured for the Integration tab. Null on runs recorded before it existed. */
    details: jsonb('details').$type<JobRunDetails>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'job_runs_integration_fk',
      columns: [t.tenantId, t.integrationId],
      foreignColumns: [integrations.tenantId, integrations.id],
    }),
    check('job_runs_id_format', sql`${t.id} ~ '^jb_[0-9A-Za-z]+$'`),
    check('job_runs_kind', sql`${t.kind} ~ '^[a-z][a-z0-9_]{0,63}$'`),
    check('job_runs_status', sql`${t.status} in ('queued', 'running', 'completed', 'failed')`),
    check('job_runs_counters_object', sql`jsonb_typeof(${t.counters}) = 'object'`),
    check(
      'job_runs_details_object',
      sql`${t.details} is null or jsonb_typeof(${t.details}) = 'object'`,
    ),
  ],
)

// --- Areas and tables (adjustments T1; D94, D95) ---------------------------------------------
// The platform's own model of where guests sit: a venue has areas (halls, a terrace), an area has
// tables. A hand-made venue's owner creates, renames and deletes them; a POS venue's come from the
// till through its connector, which mirrors them (`places` for the first connector) and may only
// rename, reorder and hide them. Guests only ever see a table's `tb_` id and its QR token (rule 3).
// Tenant-scoped like every table here; only `@restro/core/apply` writes them.

/** An area of a venue. `source_key` is the till's own key for it (its hall id) when it came from a till. */
export const areas = restro.table(
  'areas',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    /** The name guests and staff see: the owner's, or our name over the till's. Trimmed, 1–60. */
    name: text('name').notNull(),
    /** Order among the venue's areas: a fractional key compared by byte order. */
    sortKey: byteOrderText('sort_key').notNull(),
    /** A hidden area and its tables get no codes and no guest page (D95). */
    hidden: boolean('hidden').notNull().default(false),
    /**
     * The key the till reports for this area (its hall id, as text), so a sync finds it again
     * whatever it is called; null = the owner's own area. Never shown to guests.
     */
    sourceKey: text('source_key'),
    /** Set when the owner deleted the area (hand-made venues, D95); purged later (D83). */
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** Kept current by the `areas_touch_updated_at` trigger. */
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('areas_tenant_id_id_unique').on(t.tenantId, t.id),
    foreignKey({
      name: 'areas_venue_fk',
      columns: [t.tenantId, t.venueId],
      foreignColumns: [venues.tenantId, venues.id],
    }),
    index('areas_venue_id_idx').on(t.venueId, t.sortKey),
    // One area per till hall and venue.
    uniqueIndex('areas_venue_id_source_key_unique')
      .on(t.venueId, t.sourceKey)
      .where(sql`${t.sourceKey} is not null`),
    check('areas_id_format', sql`${t.id} ~ '^ar_[0-9A-Za-z]+$'`),
    check(
      'areas_name_length',
      sql`char_length(${t.name}) between 1 and 60 and ${t.name} = btrim(${t.name})`,
    ),
    check('areas_sort_key_format', sql`${t.sortKey} ~ '^[A-Za-z][0-9A-Za-z]*$'`),
    check(
      'areas_source_key_length',
      sql`${t.sourceKey} is null or length(${t.sourceKey}) between 1 and 128`,
    ),
  ],
)

/**
 * A bar of a venue (`br_`; D122 §2, D124 §1): the counter that serves some of its tables, where
 * their sent orders print and whose ordering staff can pause. Read from the POS's floor and never
 * edited in Restro; a venue whose POS has no bars, or can't say, has none. Menu-side: only
 * `apply()` writes it (the write-target guard pins this).
 */
export const bars = restro.table(
  'bars',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    /** The POS's name for the bar. Trimmed, 1–60 characters. */
    name: text('name').notNull(),
    /** The key the POS reports for this bar, so a reading finds it again. Backend only (rule 3). */
    sourceKey: text('source_key').notNull(),
    /** Set when a complete floor reading no longer shows the bar; never deleted by the app. */
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** Kept current by the `bars_touch_updated_at` trigger. */
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('bars_tenant_id_id_unique').on(t.tenantId, t.id),
    foreignKey({
      name: 'bars_venue_fk',
      columns: [t.tenantId, t.venueId],
      foreignColumns: [venues.tenantId, venues.id],
    }),
    uniqueIndex('bars_venue_id_source_key_unique').on(t.venueId, t.sourceKey),
    check('bars_id_format', sql`${t.id} ~ '^br_[0-9A-Za-z]+$'`),
    check(
      'bars_name_length',
      sql`char_length(${t.name}) between 1 and 60 and ${t.name} = btrim(${t.name})`,
    ),
    check('bars_source_key_length', sql`length(${t.sourceKey}) between 1 and 128`),
  ],
)

/**
 * A table's tag (D194 §2): `not_assigned` (a POS table nobody has sorted yet), `guest` (a real table
 * in the room) or `payment` (a POS table only Restro uses to take payments, D122 §8).
 */
export const TABLE_TAGS = ['not_assigned', 'guest', 'payment'] as const

/** One table tag. */
export type TableTag = (typeof TABLE_TAGS)[number]

/**
 * A table (or a seat, a bar spot) of an area. `number` is what staff know it by (the till's
 * number, or the owner's); `name` is our name over it, shown to guests when set (D95). The QR
 * token on its sticker is unique across all tenants, and a purged token is tombstoned, never
 * reissued (D83).
 */
export const venueTables = restro.table(
  'tables',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    areaId: text('area_id').notNull(),
    /** Our name for it, or null (guests then see `number`). Trimmed, 1–40 characters. */
    name: text('name'),
    /** The till's number or label, or the owner's; null only when `name` is set. Trimmed, 1–40. */
    number: text('number'),
    /** Order among the area's tables: a fractional key compared by byte order. */
    sortKey: byteOrderText('sort_key').notNull(),
    /** A hidden table gets no code and no guest page (D95: non-public and placeholder places). */
    hidden: boolean('hidden').notNull().default(false),
    /** The QR token on its sticker (the guest files' token pattern), or null when it has no code. */
    qrToken: text('qr_token'),
    /**
     * SHA-256 of the code, lower-case hex: what a guest's code is looked up by (D122 §9,
     * `restro.guest_table_by_code_hash`). Set exactly when the table has a code. No slow hash:
     * the code has at least 128 random bits.
     */
    qrCodeHash: text('qr_code_hash'),
    /**
     * The code sealed with the worker's public key (D55), so stickers can be printed again; only
     * the worker opens it. Null until the code is sealed (#70: the plain `qr_token` then goes).
     */
    qrCodeSealed: text('qr_code_sealed'),
    /**
     * The bar that serves it, read from the POS's floor (D122 §7); null where the POS has no bars
     * or can't say (D124 §1). Written by `apply()`.
     */
    barId: text('bar_id'),
    /**
     * The table's tag (D194 §2; `TABLE_TAGS`): `not_assigned` is where every POS table starts (no
     * code, not reachable by guests, not a payment table), `guest` a real table (the only tag that
     * may carry a code), `payment` a payment table of its bar (D122 §8: never a code, never opened
     * for phones). A hand-made venue's tables are all `guest` (D194 §12), hence the default. Only
     * the owner changes it, through core/apply's `setTableTagIn`; the POS's own flags set none.
     */
    tag: text('tag', { enum: TABLE_TAGS }).notNull().default('guest'),
    /**
     * The New badge (D194 §3): set on a POS table read for the first time, cleared by the first
     * row action on it. Not a tag.
     */
    isNew: boolean('is_new').notNull().default(false),
    /**
     * Derived from the tag (`tag = 'payment'`), stored by Postgres and never written: the readers of
     * the payment-table pool (D122 §8) and the guest lookup keep their one boolean.
     */
    isPaymentTable: boolean('is_payment_table').notNull().generatedAlwaysAs(sql`tag = 'payment'`),
    /**
     * Rises each time the table's code is re-issued, so a location pass of an older code dies at
     * once (D122 §9). Service-side: only `applyService` writes it, never `apply()`.
     */
    codeGeneration: integer('code_generation').notNull().default(1),
    /** Set when the owner deleted the table (hand-made venues, D95); purged later (D83). */
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** Kept current by the `tables_touch_updated_at` trigger. */
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('tables_tenant_id_id_unique').on(t.tenantId, t.id),
    unique('tables_qr_token_unique').on(t.qrToken),
    unique('tables_qr_code_hash_unique').on(t.qrCodeHash),
    foreignKey({
      name: 'tables_venue_fk',
      columns: [t.tenantId, t.venueId],
      foreignColumns: [venues.tenantId, venues.id],
    }),
    foreignKey({
      name: 'tables_area_fk',
      columns: [t.tenantId, t.areaId],
      foreignColumns: [areas.tenantId, areas.id],
    }),
    foreignKey({
      name: 'tables_bar_fk',
      columns: [t.tenantId, t.barId],
      foreignColumns: [bars.tenantId, bars.id],
    }),
    index('tables_area_id_idx').on(t.areaId, t.sortKey),
    index('tables_bar_id_idx').on(t.barId).where(sql`${t.barId} is not null`),
    check('tables_id_format', sql`${t.id} ~ '^tb_[0-9A-Za-z]+$'`),
    check(
      'tables_name_length',
      sql`${t.name} is null or (char_length(${t.name}) between 1 and 40 and ${t.name} = btrim(${t.name}))`,
    ),
    check(
      'tables_number_length',
      sql`${t.number} is null or (char_length(${t.number}) between 1 and 40 and ${t.number} = btrim(${t.number}))`,
    ),
    check('tables_has_label', sql`${t.name} is not null or ${t.number} is not null`),
    check('tables_code_generation_positive', sql`${t.codeGeneration} >= 1`),
    // A payment table never carries a code a guest could scan (D122 §8).
    check('tables_payment_table_no_code', sql`not ${t.isPaymentTable} or ${t.qrCodeHash} is null`),
    check('tables_tag', sql`${t.tag} in ('not_assigned', 'guest', 'payment')`),
    // Only a Guest table carries a code (D194 §2). Named to sort after `tables_payment_table_no_code`:
    // Postgres tests checks by name, so a payment table with a code still names that one.
    check('tables_tag_code_guest_only', sql`${t.qrCodeHash} is null or ${t.tag} = 'guest'`),
    check('tables_sort_key_format', sql`${t.sortKey} ~ '^[A-Za-z][0-9A-Za-z]*$'`),
    check(
      'tables_qr_token_format',
      sql`${t.qrToken} is null or ${t.qrToken} ~ '^[A-Za-z0-9_-]{8,128}$'`,
    ),
    check(
      'tables_qr_code_hash_format',
      sql`${t.qrCodeHash} is null or ${t.qrCodeHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'tables_qr_code_sealed_format',
      sql`${t.qrCodeSealed} is null or (${t.qrCodeSealed} ~ '^rs1\\.' and length(${t.qrCodeSealed}) <= 1024)`,
    ),
    // A code is the hash plus its plain or sealed form; no form without the hash, no hash alone.
    check(
      'tables_qr_code_complete',
      sql`(${t.qrCodeHash} is null) = (${t.qrToken} is null and ${t.qrCodeSealed} is null)`,
    ),
  ],
)

/**
 * Menu routing (D95; adjustments M2): which menu an area or a table shows. The venue's live menu
 * (`venues.live_menu_id`) is the default; a row here for an area overrides it for that area, a
 * row for a table overrides the area. One row per area or table, with exactly one of the two
 * set; `menu_id` null means "no choice of its own" (inherit), so clearing a route is an update.
 * The publisher resolves the dictionary into the guest files (rule 4): an unpublished or binned
 * menu falls back to the next level up.
 */
export const menuRoutes = restro.table(
  'menu_routes',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    areaId: text('area_id'),
    tableId: text('table_id'),
    menuId: text('menu_id'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('menu_routes_area_id_unique').on(t.areaId).where(sql`${t.areaId} is not null`),
    uniqueIndex('menu_routes_table_id_unique').on(t.tableId).where(sql`${t.tableId} is not null`),
    index('menu_routes_venue_id_idx').on(t.venueId),
    foreignKey({
      name: 'menu_routes_venue_fk',
      columns: [t.tenantId, t.venueId],
      foreignColumns: [venues.tenantId, venues.id],
    }),
    foreignKey({
      name: 'menu_routes_area_fk',
      columns: [t.tenantId, t.areaId],
      foreignColumns: [areas.tenantId, areas.id],
    }),
    foreignKey({
      name: 'menu_routes_table_fk',
      columns: [t.tenantId, t.tableId],
      foreignColumns: [venueTables.tenantId, venueTables.id],
    }),
    // The chosen menu is a menu of this very venue; purging it clears the choice (in the
    // database: `ON DELETE SET NULL (menu_id)`, written by hand in migration 0021).
    foreignKey({
      name: 'menu_routes_menu_fk',
      columns: [t.tenantId, t.venueId, t.menuId],
      foreignColumns: [menus.tenantId, menus.venueId, menus.id],
    }).onDelete('set null'),
    check('menu_routes_one_target', sql`(${t.areaId} is null) <> (${t.tableId} is null)`),
  ],
)

/** A barsy place (a table) of a barsy venue. Guests only ever see its `tb_` id and QR token. */
export const places = restro.table(
  'places',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    integrationId: text('integration_id').notNull(),
    bid: integer('bid').notNull(),
    /** barsy's `place_id` and `place_num`, kept as text: lossless whatever barsy sends. */
    placeId: text('place_id').notNull(),
    placeNum: text('place_num'),
    salonName: text('salon_name'),
    /** The till's hall id and its order among halls (D95: halls keyed by id); null until read. */
    salonId: text('salon_id'),
    salonWeight: integer('salon_weight'),
    isPublic: boolean('is_public').notNull(),
    /**
     * Whether the POS marks this table its own payment or virtual table, as the last floor read
     * said; null where the POS has no such mark. A hint the Table manager may show, never a tag
     * (D194 §4).
     */
    paymentFlag: boolean('payment_flag'),
    state: text('state').notNull().default('active'),
    /**
     * Since when complete floor reads have not listed this table, and how many in a row (D195);
     * null and 0 while it is listed. Written by the floor read (#960).
     */
    missingSince: timestamp('missing_since', { withTimezone: true }),
    missingReads: integer('missing_reads').notNull().default(0),
    /**
     * The platform table this place is mirrored into (`tables`, migration 0020); null while the
     * place's till venue serves no venue of ours. The table holds the QR token and the name the
     * manager chose (migration 0025 moved them there from this row).
     */
    tableId: text('table_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('places_integration_id_bid_place_id_unique').on(t.integrationId, t.bid, t.placeId),
    unique('places_table_id_unique').on(t.tableId),
    foreignKey({
      name: 'places_barsy_venue_fk',
      columns: [t.tenantId, t.integrationId, t.bid],
      foreignColumns: [barsyVenues.tenantId, barsyVenues.integrationId, barsyVenues.bid],
    }),
    // A purged table (D83) leaves the place without one; the next read makes a new table if the
    // place's till venue serves a venue (in the database: `ON DELETE SET NULL (table_id)`,
    // written by hand in migration 0026, since a plain SET NULL would null the tenant too).
    foreignKey({
      name: 'places_table_fk',
      columns: [t.tenantId, t.tableId],
      foreignColumns: [venueTables.tenantId, venueTables.id],
    }).onDelete('set null'),
    check('places_id_format', sql`${t.id} ~ '^tb_[0-9A-Za-z]+$'`),
    check('places_state', sql`${t.state} in ('active', 'missing', 'deleted')`),
  ],
)

/**
 * The photo variants made for one asset (brief S3-01b): the width in pixels of the webp file each
 * variant name uses, `a/<as_ id>/w<width>.webp` in the publish store. Never wider than the
 * original, so two names can share one file (a 300 px original has 300, 300, 300).
 */
export interface AssetVariants {
  thumb: number
  card: number
  full: number
}

/** An image or file in the asset store; values point to it by its `as_` id, never by URL. */
export const assets = restro.table(
  'assets',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    origin: text('origin').notNull(),
    /** Where it came from (the connector's picture it was fetched for); backend only. */
    originRef: text('origin_ref'),
    checksum: text('checksum'),
    contentType: text('content_type'),
    width: integer('width'),
    height: integer('height'),
    storageKey: text('storage_key'),
    status: text('status').notNull().default('pending'),
    /** The webp variants made for the publish store; null until the `asset-variants` job ran. */
    variants: jsonb('variants').$type<AssetVariants>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('assets_id_format', sql`${t.id} ~ '^as_[0-9A-Za-z]+$'`),
    check(
      'assets_variants_object',
      sql`${t.variants} is null or jsonb_typeof(${t.variants}) = 'object'`,
    ),
    check('assets_origin', sql`${t.origin} in ('upload', 'connector')`),
    check('assets_status', sql`${t.status} in ('pending', 'stored', 'failed')`),
    check('assets_checksum', sql`${t.checksum} ~ ${SHA256_PATTERN}`),
    check('assets_dimensions_positive', sql`${t.width} > 0 and ${t.height} > 0`),
    check(
      'assets_stored_is_complete',
      sql`${t.status} <> 'stored' or (${t.checksum} is not null and ${t.storageKey} is not null and ${t.contentType} is not null)`,
    ),
  ],
)

// --- What was published (brief S3-01a) ----------------------------------------------------------
// Tenant-scoped like the document tables (FORCE row-level security, composite foreign keys).
// Only `@restro/core/apply` writes them (rule 1). A snapshot body never changes: a trigger
// (migration 0008) lets an update move `status` from `held` to `published` or `rejected` and
// record who decided, nothing else; the app role cannot delete a snapshot.

/** A snapshot's state: live history (`published`), waiting for a person (`held`), or turned down. */
export const SNAPSHOT_STATUSES = ['published', 'held', 'rejected'] as const

/** Why a snapshot row exists: a person pressed Publish, a sync published, or a rollback. */
export const SNAPSHOT_REASONS = ['manual', 'auto_sync', 'rollback'] as const

/**
 * Why an automatic publish was held (`snapshots.held_reason`): V11, with the counts the publish
 * dialog shows and the items (our `nd_` ids) the publish would hide.
 */
export interface SnapshotHeldReason {
  code: 'V11'
  hidden: number
  previously_visible: number
  hidden_item_ids: string[]
}

/**
 * One version of a menu for one venue: the `menu-snapshot/1` JSON (`body`) and how it came to
 * be. `version` counts up per menu + venue across every row (held, rejected and rollback rows
 * included), so it never repeats. A `rollback` row has no body of its own: it records that the
 * pointer moved back to `restores_snapshot_id`.
 */
export const snapshots = restro.table(
  'snapshots',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    menuId: text('menu_id').notNull(),
    venueId: text('venue_id').notNull(),
    version: integer('version').notNull(),
    /** SHA-256 of the body without its `snapshot` header (a rollback row: its target's hash). */
    hash: text('hash').notNull(),
    body: jsonb('body').$type<Record<string, unknown>>(),
    status: text('status').notNull(),
    reason: text('reason').notNull(),
    /** Who published: `system`, `user:<id>`, `integration:<id>` or `operator:<id>` (never personal data). */
    actor: text('actor').notNull(),
    heldReason: jsonb('held_reason').$type<SnapshotHeldReason>(),
    /** A rollback row: the earlier snapshot the pointer moved back to. */
    restoresSnapshotId: text('restores_snapshot_id'),
    /** A held row: who approved or rejected it, and when. */
    decidedBy: text('decided_by'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    /** A short code for the decision: `superseded` for a held row a later publish replaced. */
    decisionNote: text('decision_note'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
  },
  (t) => [
    // Target of the pointer's and the rollback rows' foreign keys: a snapshot of this menu + venue.
    unique('snapshots_tenant_id_menu_id_venue_id_id_unique').on(
      t.tenantId,
      t.menuId,
      t.venueId,
      t.id,
    ),
    unique('snapshots_menu_id_venue_id_version_unique').on(t.menuId, t.venueId, t.version),
    foreignKey({
      name: 'snapshots_menu_fk',
      columns: [t.tenantId, t.menuId],
      foreignColumns: [menus.tenantId, menus.id],
    }),
    foreignKey({
      name: 'snapshots_venue_fk',
      columns: [t.tenantId, t.venueId],
      foreignColumns: [venues.tenantId, venues.id],
    }),
    foreignKey({
      name: 'snapshots_restores_fk',
      columns: [t.tenantId, t.menuId, t.venueId, t.restoresSnapshotId],
      foreignColumns: [t.tenantId, t.menuId, t.venueId, t.id],
    }),
    check('snapshots_id_format', sql`${t.id} ~ '^sn_[0-9A-Za-z]+$'`),
    check('snapshots_version_positive', sql`${t.version} >= 1`),
    check('snapshots_hash', sql`${t.hash} ~ ${SHA256_PATTERN}`),
    check('snapshots_status', sql`${t.status} in ('published', 'held', 'rejected')`),
    check('snapshots_reason', sql`${t.reason} in ('manual', 'auto_sync', 'rollback')`),
    check('snapshots_actor', sql`${t.actor} = 'system' or ${t.actor} ~ ${ACTOR_PATTERN}`),
    check(
      'snapshots_decided_by',
      sql`${t.decidedBy} is null or ${t.decidedBy} = 'system' or ${t.decidedBy} ~ ${ACTOR_PATTERN}`,
    ),
    // Exactly the rollback rows have no body and name what they restore.
    check('snapshots_body_unless_rollback', sql`(${t.reason} = 'rollback') = (${t.body} is null)`),
    check(
      'snapshots_restores_on_rollback',
      sql`(${t.reason} = 'rollback') = (${t.restoresSnapshotId} is not null)`,
    ),
    check('snapshots_body_object', sql`${t.body} is null or jsonb_typeof(${t.body}) = 'object'`),
    check(
      'snapshots_rollback_published',
      sql`${t.reason} <> 'rollback' or ${t.status} = 'published'`,
    ),
    check(
      'snapshots_published_at',
      sql`(${t.status} = 'published') = (${t.publishedAt} is not null)`,
    ),
    // Only an automatic publish is ever held (V11), and a held or rejected row says why.
    check(
      'snapshots_held_reason',
      sql`(${t.heldReason} is null or (${t.reason} = 'auto_sync' and jsonb_typeof(${t.heldReason}) = 'object')) and (${t.status} = 'published' or ${t.heldReason} is not null)`,
    ),
    check('snapshots_decision', sql`(${t.decidedBy} is null) = (${t.decidedAt} is null)`),
    check(
      'snapshots_decision_note',
      sql`${t.decisionNote} is null or (${t.decidedBy} is not null and ${t.decisionNote} ~ '^[a-z][a-z0-9_]{0,63}$')`,
    ),
  ],
)

/** The snapshot a menu + venue shows now (`current.json`). One row per menu + venue. */
export const publishPointers = restro.table(
  'publish_pointers',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    menuId: text('menu_id').notNull(),
    venueId: text('venue_id').notNull(),
    currentSnapshotId: text('current_snapshot_id').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'publish_pointers_pkey', columns: [t.menuId, t.venueId] }),
    foreignKey({
      name: 'publish_pointers_menu_fk',
      columns: [t.tenantId, t.menuId],
      foreignColumns: [menus.tenantId, menus.id],
    }),
    foreignKey({
      name: 'publish_pointers_venue_fk',
      columns: [t.tenantId, t.venueId],
      foreignColumns: [venues.tenantId, venues.id],
    }),
    // The pointer can only name a snapshot of the same menu + venue.
    foreignKey({
      name: 'publish_pointers_snapshot_fk',
      columns: [t.tenantId, t.menuId, t.venueId, t.currentSnapshotId],
      foreignColumns: [snapshots.tenantId, snapshots.menuId, snapshots.venueId, snapshots.id],
    }),
  ],
)

/**
 * When an item first appeared on a published menu for a venue: feeds the resolver's
 * `firstPublishedAt` (the "new" badge). Written once per item, never changed.
 */
export const itemFirstPublished = restro.table(
  'item_first_published',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    nodeId: text('node_id').notNull(),
    menuId: text('menu_id').notNull(),
    venueId: text('venue_id').notNull(),
    firstPublishedAt: timestamp('first_published_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({
      name: 'item_first_published_pkey',
      columns: [t.menuId, t.venueId, t.nodeId],
    }),
    foreignKey({
      name: 'item_first_published_node_fk',
      columns: [t.tenantId, t.nodeId],
      foreignColumns: [nodes.tenantId, nodes.id],
    }),
    foreignKey({
      name: 'item_first_published_menu_fk',
      columns: [t.tenantId, t.menuId],
      foreignColumns: [menus.tenantId, menus.id],
    }),
    foreignKey({
      name: 'item_first_published_venue_fk',
      columns: [t.tenantId, t.venueId],
      foreignColumns: [venues.tenantId, venues.id],
    }),
  ],
)

// --- Tags (brief S3-06, D60) --------------------------------------------------------------------
// A venue's own list of tags ("Signature", "Spicy", "Local"). Items hold tag ids in their `tags`
// field (a manual-layer value written through apply()); this table is the vocabulary those ids
// point into, so it is a side table like `places`, not part of the menu document. Tenant-scoped
// like every table here (FORCE row-level security, composite foreign keys). Only
// `@restro/core/apply` writes it. A tag is archived, never deleted: old snapshots and the items
// that hold its id stay readable.

/** A venue-defined tag: names in the venue's languages and a colour token (never a raw colour). */
export const tags = restro.table(
  'tags',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    /** `LocalizedText`: the name per language (core validates the languages). */
    label: jsonb('label').$type<Record<string, string>>().notNull(),
    /** One of the theme's accent token names (core's `TAG_COLORS`); the database checks the shape. */
    color: text('color').notNull(),
    /** Order among the venue's tags: a fractional key compared by byte order. */
    sortKey: byteOrderText('sort_key').notNull(),
    /** Set while the tag is archived: hidden from pickers and left out of new snapshots. */
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** Kept current by the `tags_touch_updated_at` trigger. */
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Target of composite foreign keys that may point at a tag later.
    unique('tags_tenant_id_id_unique').on(t.tenantId, t.id),
    foreignKey({
      name: 'tags_venue_fk',
      columns: [t.tenantId, t.venueId],
      foreignColumns: [venues.tenantId, venues.id],
    }),
    index('tags_venue_id_idx').on(t.venueId, t.sortKey),
    check('tags_id_format', sql`${t.id} ~ '^tg_[0-9A-Za-z]+$'`),
    check(
      'tags_label_object',
      sql`jsonb_typeof(${t.label}) = 'object' and ${t.label} <> '{}'::jsonb`,
    ),
    check('tags_color_format', sql`${t.color} ~ '^[a-z][a-z0-9_]{0,31}$'`),
    check('tags_sort_key_format', sql`${t.sortKey} ~ '^[A-Za-z][0-9A-Za-z]*$'`),
  ],
)

// --- Attributes (#1447) -------------------------------------------------------------------------
// What a venue says about its items beyond the fields every venue has ("Region", "Supplier"). An
// item holds its text in `field_values` under the attribute's key, written through apply(); this
// table says which keys the venue has. Like `tags`: a side table, tenant-scoped, written only by
// `@restro/core/apply`, and never deleted by the app.

/** One attribute of a venue: its names, its order and who sees it. */
export const attributes = restro.table(
  'attributes',
  {
    /**
     * The field key its values are stored under. Made at random and never changed, so a name can
     * change freely and the key says nothing about it.
     */
    key: text('key').notNull(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    /** `LocalizedText`: the name per language (core validates the languages). */
    label: jsonb('label').$type<Record<string, string>>().notNull(),
    /** False: only staff see it, and neither its name nor a value is ever published. */
    guestsSee: boolean('guests_see').notNull(),
    /** Order among the venue's attributes: a fractional key compared by byte order. */
    sortKey: byteOrderText('sort_key').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** Kept current by the `attributes_touch_updated_at` trigger. */
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Per organisation, not per venue: two venues can share an item, and their values must not meet.
    primaryKey({ name: 'attributes_pkey', columns: [t.tenantId, t.key] }),
    foreignKey({
      name: 'attributes_venue_fk',
      columns: [t.tenantId, t.venueId],
      foreignColumns: [venues.tenantId, venues.id],
    }),
    index('attributes_venue_id_idx').on(t.venueId, t.sortKey),
    check('attributes_key_format', sql`${t.key} ~ '^attr_[0-9a-z]{24}$'`),
    check(
      'attributes_label_object',
      sql`jsonb_typeof(${t.label}) = 'object' and ${t.label} <> '{}'::jsonb`,
    ),
    check('attributes_sort_key_format', sql`${t.sortKey} ~ '^[A-Za-z][0-9A-Za-z]*$'`),
  ],
)

/**
 * A venue's translations of one heading of options its POS sends ("Extras"), kept by the POS's own
 * words, so one translation serves every item that has the heading, later ones too. The POS changing
 * the words makes another heading.
 */
export const optionHeadings = restro.table(
  'option_headings',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    /** The heading as the POS writes it. */
    words: text('words').notNull(),
    /** `LocalizedText`: the translations; empty once the last one is taken away. */
    label: jsonb('label').$type<Record<string, string>>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** Kept current by the `option_headings_touch_updated_at` trigger. */
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'option_headings_pkey', columns: [t.venueId, t.words] }),
    foreignKey({
      name: 'option_headings_venue_fk',
      columns: [t.tenantId, t.venueId],
      foreignColumns: [venues.tenantId, venues.id],
    }),
    check('option_headings_words_length', sql`length(${t.words}) between 1 and 500`),
    check('option_headings_label_object', sql`jsonb_typeof(${t.label}) = 'object'`),
  ],
)

/**
 * An organisation's saved Styles (D129, My styles; migration 0053): a named set of design choices
 * the owner keeps and applies at any venue of the organisation. The row is the organisation's, not
 * a venue's, and row-level security keeps it to the organisation like every other tenant table.
 *
 * `style_values` holds core's `StyleValues`: a value for every choice option but the body font. The
 * colours, the Advanced roles and the logo are never here — they are the venue's brand (D128) — so
 * applying a saved Style, or copying another venue's design, can never carry a venue's brand away.
 * `style` is the premade Style the values came from, kept for the record; nothing links back.
 *
 * Every row carries its provenance, NOT NULL (rule 2): the manual layer and source (a Style is
 * never a till's), the member who wrote it, the job and the change set. Only `apply()`'s `setStyle`
 * and `setStyleStatus` write it. Deleting is a soft removal (`removed_at`), which the owner's Undo
 * clears: nothing here is ever deleted by app code, only by the purge (D83). A name is unique among
 * the organisation's Styles that are not removed; `apply()` compares names without case under the
 * tenant's document lock, and the partial index below is the backstop.
 */
export const designStyles = restro.table(
  'design_styles',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    /** The owner's name for the Style. Trimmed, 1–60 characters. */
    name: text('name').notNull(),
    /** The premade Style the values came from (core's `PremadeStyleId`). */
    style: text('style').notNull(),
    /** Core's `StyleValues`: every choice option but the body font. */
    styleValues: jsonb('style_values').$type<Record<string, unknown>>().notNull(),
    /** Set while the Style is removed and the toast's Undo can bring it back. */
    removedAt: timestamp('removed_at', { withTimezone: true }),
    layer: text('layer').notNull(),
    source: text('source').notNull(),
    actor: text('actor').notNull(),
    jobId: text('job_id').notNull(),
    changeSetId: text('change_set_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** Kept current by the `design_styles_touch_updated_at` trigger. */
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('design_styles_tenant_id_id_unique').on(t.tenantId, t.id),
    index('design_styles_tenant_id_name_idx').on(t.tenantId, t.name),
    uniqueIndex('design_styles_live_name_unique')
      .on(t.tenantId, t.name)
      .where(sql`${t.removedAt} is null`),
    check('design_styles_id_format', sql`${t.id} ~ '^ds_[0-9A-Za-z]+$'`),
    check(
      'design_styles_name_length',
      sql`char_length(${t.name}) between 1 and 60 and ${t.name} = btrim(${t.name})`,
    ),
    check('design_styles_style_format', sql`${t.style} ~ '^[a-z0-9]+(-[a-z0-9]+)*$'`),
    check('design_styles_values_object', sql`jsonb_typeof(${t.styleValues}) = 'object'`),
    check('design_styles_layer', sql`${t.layer} = 'manual'`),
    check('design_styles_source', sql`${t.source} = 'manual'`),
    check('design_styles_actor', sql`${t.actor} ~ ${ACTOR_PATTERN}`),
    check('design_styles_job_id', sql`length(${t.jobId}) between 1 and 128`),
    check('design_styles_change_set_id', sql`${t.changeSetId} ~ '^cs_[0-9A-Za-z]+$'`),
  ],
)

// --- Service data (ordering, D122 §9; design `docs/deliverables/2026-10-21-service-data-design.md`)
// Everything a night of ordering writes: sittings, the table's order, sent orders and their notes,
// locks, readings of the POS bill, the Log, waiter calls, alerts, pauses, service days, and the
// staff side (members, venue roles, assignments, shared devices, push subscriptions). Only
// `@restro/core/service` (`applyService`) writes these tables; the write-target guard pins it.
// Every row carries its provenance (rule 2 as D122 §9 and the design §2.2 put it): `source`,
// `actor` and `job_id`, NOT NULL. Never stored here: card digits, a guest's phone, device, IP or
// position, the table code, secrets or raw POS requests. Columns marked *backend* hold POS
// references that never reach a guest (rule 3).

/** Where a service write came from (design §2.2). */
const SERVICE_SOURCE_VALUES = sql.raw(`('guest', 'staff', 'worker', 'provider', 'restro', 'pos')`)
/**
 * Who did it: `system`, `guest`, `user:<id>`, `staff:sm_…`, `integration:in_…` or
 * `operator:<id>` (Restro's admin team). Never personal data.
 */
const SERVICE_ACTOR_PATTERN = sql.raw(
  `'^(system|guest|(user|staff|integration|operator):[A-Za-z0-9][A-Za-z0-9_.:-]{0,127})$'`,
)
/** Where a staff answer came from (D122 §7); `studio`: a sold-out mark made in the Studio (#516). */
const VIA_VALUES = sql.raw(`('guest_page', 'tonight', 'telegram', 'worker', 'provider', 'studio')`)

/** The provenance columns of a service row: its last write's source, actor and job (rule 2). */
function serviceProvenance() {
  return {
    source: text('source').notNull(),
    actor: text('actor').notNull(),
    /** The worker's job run, or the id the server made for the web request. */
    jobId: text('job_id').notNull(),
  }
}

/** The checks every service table repeats on its provenance columns. */
function provenanceChecks(
  table: string,
  t: { source: AnyPgColumn; actor: AnyPgColumn; jobId: AnyPgColumn },
) {
  return [
    check(`${table}_source`, sql`${t.source} in ${SERVICE_SOURCE_VALUES}`),
    check(`${table}_actor`, sql`${t.actor} ~ ${SERVICE_ACTOR_PATTERN}`),
    check(`${table}_job_id`, sql`${t.jobId} ~ ${NAME_PATTERN}`),
  ]
}

/** The composite foreign key from a service row to its venue. */
function venueFk(name: string, t: { tenantId: AnyPgColumn; venueId: AnyPgColumn }) {
  return foreignKey({
    name: `${name}_venue_fk`,
    columns: [t.tenantId, t.venueId],
    foreignColumns: [venues.tenantId, venues.id],
  })
}

/** The composite foreign key from a service row to its table. */
function tableFk(name: string, t: { tenantId: AnyPgColumn; tableId: AnyPgColumn }) {
  return foreignKey({
    name: `${name}_table_fk`,
    columns: [t.tenantId, t.tableId],
    foreignColumns: [venueTables.tenantId, venueTables.id],
  })
}

/**
 * A sitting (`st_`): one group of guests at a table, from opening the table for phones to its end
 * (D122 §4). A table is open for phones exactly while it has a sitting with no end.
 */
export const sittings = restro.table(
  'sittings',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    tableId: text('table_id').notNull(),
    /** The venue's service day (it ends at 07:00 by default). */
    serviceDate: date('service_date', { mode: 'string' }).notNull(),
    openedAt: timestamp('opened_at', { withTimezone: true }).notNull().defaultNow(),
    /** Opened alone, or with "Open all". */
    openedHow: text('opened_how').notNull(),
    /**
     * Opened by hand outside the venue's opening hours, after staff confirmed it (#1338): its phones
     * can order outside those hours, until the next closing hour. Stored, not worked out from the
     * hours, which an owner can change while the table is open.
     */
    openedOutsideHours: boolean('opened_outside_hours').notNull().default(false),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    endReason: text('end_reason'),
    /** Whether the POS bill has held lines, so a table opened before its first item isn't ended. */
    hadBillLines: boolean('had_bill_lines').notNull().default(false),
    /** Set at the end of the service day: 18 months on (D111); the purge only compares it. */
    retainUntil: timestamp('retain_until', { withTimezone: true }),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('sittings_tenant_id_id_unique').on(t.tenantId, t.id),
    venueFk('sittings', t),
    tableFk('sittings', t),
    // One open sitting per table.
    uniqueIndex('sittings_open_table_unique')
      .on(t.tenantId, t.tableId)
      .where(sql`${t.endedAt} is null`),
    index('sittings_venue_id_service_date_idx').on(t.venueId, t.serviceDate),
    // The staff screens' small question (#1296): the sittings changed in the last day.
    index('sittings_venue_id_updated_at_idx').on(t.venueId, t.updatedAt),
    index('sittings_retain_until_idx').on(t.retainUntil),
    // A table's ended sittings, newest first: the moved-party read of a closed table (P22, #427)
    // wants the last one that ended inside a window. `table_id` alone is selective (a table
    // belongs to one tenant), so the key needs no `tenant_id`: Row Level Security's own
    // `tenant_id` test is applied as a filter on the few rows the index returns.
    index('sittings_table_id_ended_at_idx').on(t.tableId, t.endedAt),
    check('sittings_id_format', sql`${t.id} ~ '^st_[0-9A-Za-z]+$'`),
    check('sittings_opened_how', sql`${t.openedHow} in ('one', 'all')`),
    check('sittings_end_pair', sql`(${t.endedAt} is null) = (${t.endReason} is null)`),
    check(
      'sittings_end_reason',
      sql`${t.endReason} is null or ${t.endReason} in ('bill_closed', 'staff_closed', 'new_guests', 'closing_hour', 'code_reissued', 'party_moved')`,
    ),
    ...provenanceChecks('sittings', t),
  ],
)

/**
 * The table's shared order (`to_`; D117): one row per sitting, inserted on the first add and
 * updated in place (fillfactor 70, no index on changing columns, so updates stay HOT). `lines`
 * carries no price. Emptied when the sitting ends, so unsent notes go at once.
 */
export const tableOrders = restro.table(
  'table_orders',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    tableId: text('table_id').notNull(),
    sittingId: text('sitting_id').notNull(),
    /** Only rises; every phone compares it. */
    version: bigint('version', { mode: 'number' }).notNull().default(0),
    /** The order's lines (`ol_` ids), checked with Zod in core. */
    lines: jsonb('lines').$type<unknown[]>().notNull().default([]),
    /** The earlier order set aside, offered back with "Restore". */
    earlier: jsonb('earlier').$type<unknown[]>(),
    earlierAt: timestamp('earlier_at', { withTimezone: true }),
    /** The ring of the last 64 action ids and their results (idempotency, D121 2.4). */
    recentActions: jsonb('recent_actions').$type<unknown[]>().notNull().default([]),
    idleExpiresAt: timestamp('idle_expires_at', { withTimezone: true }),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('table_orders_tenant_id_id_unique').on(t.tenantId, t.id),
    unique('table_orders_tenant_id_sitting_id_unique').on(t.tenantId, t.sittingId),
    venueFk('table_orders', t),
    tableFk('table_orders', t),
    foreignKey({
      name: 'table_orders_sitting_fk',
      columns: [t.tenantId, t.sittingId],
      foreignColumns: [sittings.tenantId, sittings.id],
    }),
    check('table_orders_id_format', sql`${t.id} ~ '^to_[0-9A-Za-z]+$'`),
    check('table_orders_version', sql`${t.version} >= 0`),
    check('table_orders_lines_array', sql`jsonb_typeof(${t.lines}) = 'array'`),
    check(
      'table_orders_earlier_array',
      sql`${t.earlier} is null or jsonb_typeof(${t.earlier}) = 'array'`,
    ),
    check(
      'table_orders_recent_actions',
      sql`jsonb_typeof(${t.recentActions}) = 'array' and jsonb_array_length(${t.recentActions}) <= 64`,
    ),
    ...provenanceChecks('table_orders', t),
  ],
)

/** The states of a sent order (D116, D122 §4). */
export const SENT_ORDER_STATES = [
  'waiting',
  'sending',
  'checking',
  'awaiting_approval',
  'added',
  'not_sent',
  'unconfirmed',
] as const

/**
 * A sent order (`so_`): what one Send asked the POS to add (D115–D117). Its id is the
 * server-generated key Restro sends where the POS deduplicates (rule 9). Money in minor units.
 */
export const sentOrders = restro.table(
  'sent_orders',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    tableId: text('table_id').notNull(),
    sittingId: text('sitting_id').notNull(),
    /** The bar the table belonged to at Send, or null (D124 §1). */
    barId: text('bar_id'),
    serviceDate: date('service_date', { mode: 'string' }).notNull(),
    /** On the bill or pay first. */
    kind: text('kind').notNull(),
    /** The short code a waiter reads, such as K7Q. */
    reference: text('reference').notNull(),
    state: text('state').notNull(),
    /** A code from core's fixed list, or null. */
    reason: text('reason'),
    /** The lines as sent: `ol_` id, item, options, quantity, unit price, name. No note. */
    lines: jsonb('lines').$type<unknown[]>().notNull(),
    totalMinor: bigint('total_minor', { mode: 'number' }).notNull(),
    /** For the alert's "Bill before this order". */
    billBeforeMinor: bigint('bill_before_minor', { mode: 'number' }),
    /** *Backend*: the POS bill it joined. */
    posBillRef: text('pos_bill_ref'),
    /** *Backend*: the POS lines the read-back matched. */
    matchedLines: jsonb('matched_lines').$type<unknown[]>(),
    /**
     * *Backend*: what the match needs of the reading before the write, kept while the sent order
     * may still be Sending, Checking or Unconfirmed, so a later reading can find a late landing
     * (#135). Cleared once the sent order settles otherwise, once it lands late and at the end
     * of the service day.
     */
    landingBasis: jsonb('landing_basis'),
    /** The phone's action id (idempotency); cleared at the end of the service day. */
    actionId: text('action_id'),
    /** The sent order a deliberate repeat confirmed after the duplicate warning. */
    duplicateOf: text('duplicate_of'),
    /** The consent text's version the guest saw (D119). */
    consentVersion: text('consent_version'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    settledAt: timestamp('settled_at', { withTimezone: true }),
    retainUntil: timestamp('retain_until', { withTimezone: true }),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('sent_orders_tenant_id_id_unique').on(t.tenantId, t.id),
    unique('sent_orders_tenant_id_action_id_unique').on(t.tenantId, t.actionId),
    uniqueIndex('sent_orders_venue_reference_unique').on(t.venueId, t.serviceDate, t.reference),
    venueFk('sent_orders', t),
    tableFk('sent_orders', t),
    foreignKey({
      name: 'sent_orders_sitting_fk',
      columns: [t.tenantId, t.sittingId],
      foreignColumns: [sittings.tenantId, sittings.id],
    }),
    foreignKey({
      name: 'sent_orders_bar_fk',
      columns: [t.tenantId, t.barId],
      foreignColumns: [bars.tenantId, bars.id],
    }),
    foreignKey({
      name: 'sent_orders_duplicate_of_fk',
      columns: [t.tenantId, t.duplicateOf],
      foreignColumns: [t.tenantId, t.id],
    }),
    // The 15-minute duplicate warning.
    index('sent_orders_table_id_created_at_idx').on(t.tableId, t.createdAt.desc()),
    // Tonight's open sent orders.
    index('sent_orders_open_idx')
      .on(t.venueId, t.serviceDate)
      .where(sql`${t.state} in ('unconfirmed', 'waiting', 'sending', 'checking')`),
    // The staff screens' small question (#1296): the open sent orders the index above leaves out,
    // and those changed in the last day.
    index('sent_orders_awaiting_approval_idx')
      .on(t.venueId)
      .where(sql`${t.state} = 'awaiting_approval'`),
    index('sent_orders_venue_id_updated_at_idx').on(t.venueId, t.updatedAt),
    index('sent_orders_retain_until_idx').on(t.retainUntil),
    check('sent_orders_id_format', sql`${t.id} ~ '^so_[0-9A-Za-z]+$'`),
    check('sent_orders_kind', sql`${t.kind} in ('on_bill', 'pay_first')`),
    check('sent_orders_reference_format', sql`${t.reference} ~ '^[A-Z0-9]{3,6}$'`),
    check(
      'sent_orders_state',
      sql`${t.state} in ('waiting', 'sending', 'checking', 'awaiting_approval', 'added', 'not_sent', 'unconfirmed')`,
    ),
    check('sent_orders_reason', sql`${t.reason} is null or ${t.reason} ~ ${NAME_PATTERN}`),
    check(
      'sent_orders_lines_array',
      sql`jsonb_typeof(${t.lines}) = 'array' and jsonb_array_length(${t.lines}) > 0`,
    ),
    check('sent_orders_total_minor', sql`${t.totalMinor} >= 0`),
    check('sent_orders_action_id', sql`${t.actionId} is null or ${t.actionId} ~ ${NAME_PATTERN}`),
    ...provenanceChecks('sent_orders', t),
  ],
)

/**
 * The notes of a sent order's lines, one row per noted line, kept apart so the 31-day erasure is a
 * row delete by the purge role (design §4). Append-only. Alerts, Telegram and the Log never read it.
 */
export const sentOrderNotes = restro.table(
  'sent_order_notes',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    sentOrderId: text('sent_order_id').notNull(),
    /** The line's `ol_` id. */
    lineId: text('line_id').notNull(),
    note: text('note').notNull(),
    serviceDate: date('service_date', { mode: 'string' }).notNull(),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'sent_order_notes_pk', columns: [t.tenantId, t.sentOrderId, t.lineId] }),
    venueFk('sent_order_notes', t),
    foreignKey({
      name: 'sent_order_notes_sent_order_fk',
      columns: [t.tenantId, t.sentOrderId],
      foreignColumns: [sentOrders.tenantId, sentOrders.id],
    }),
    index('sent_order_notes_service_date_idx').on(t.serviceDate),
    check('sent_order_notes_line_id_format', sql`${t.lineId} ~ '^ol_[0-9A-Za-z]+$'`),
    check(
      'sent_order_notes_note_length',
      sql`char_length(${t.note}) between 1 and 500 and ${t.note} = btrim(${t.note})`,
    ),
    ...provenanceChecks('sent_order_notes', t),
  ],
)

/**
 * A lease on something only one writer may hold at a time (design §2.3), one row per thing, reused
 * all night and never deleted. A take is the one conditional statement of the service path;
 * deadlines are compared with the database's `now()`.
 */
export const locks = restro.table(
  'locks',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    /** Order slot per table, payment table (held with no deadline, D127). */
    scope: text('scope').notNull(),
    /** Our id of what is held. */
    key: text('key').notNull(),
    /** The `so_` or `py_` id holding it, or null. */
    holder: text('holder'),
    /** Rises on every take. */
    fence: bigint('fence', { mode: 'number' }).notNull().default(0),
    takenAt: timestamp('taken_at', { withTimezone: true }),
    deadline: timestamp('deadline', { withTimezone: true }),
    releasedAt: timestamp('released_at', { withTimezone: true }),
    ...serviceProvenance(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'locks_pk', columns: [t.tenantId, t.scope, t.key] }),
    venueFk('locks', t),
    check('locks_scope', sql`${t.scope} in ('order_slot', 'payment_table')`),
    check('locks_key_format', sql`${t.key} ~ '^[a-z]{2}_[0-9A-Za-z]+$'`),
    check(
      'locks_holder_format',
      sql`${t.holder} is null or ${t.holder} ~ '^(so|py)_[0-9A-Za-z]+$'`,
    ),
    // A held lease runs out at its deadline, except a payment table: a payment owns it until the
    // payment is final and a read shows the table empty, and no lock runs out meanwhile (D127,
    // #104). Its holder has no deadline at all, so nothing can take it over.
    check(
      'locks_holder_deadline',
      sql`${t.holder} is null or (${t.deadline} is not null) = (${t.scope} <> 'payment_table')`,
    ),
    check('locks_fence', sql`${t.fence} >= 0`),
    ...provenanceChecks('locks', t),
  ],
)

/**
 * The latest reading of a table's POS bills (D122 §4, §6): one row per table (payment tables too),
 * overwritten by each reading and emptied when the sitting ends; kept for minutes, never as a
 * record. `bills` holds one entry per POS bill in the connector's reading shape (the POS's total,
 * what is paid, the opening time, whether it is a payment's isolated bill, its lines with signed
 * amounts and decimal-string quantities), checked with Zod in core; its POS references are
 * *backend*. No waiter or POS-user identity.
 */
export const billReadings = restro.table(
  'bill_readings',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    tableId: text('table_id').notNull(),
    /** Rises with every reading of the table. */
    readSeq: bigint('read_seq', { mode: 'number' }).notNull().default(0),
    readAt: timestamp('read_at', { withTimezone: true }).notNull(),
    /** False when any part failed: such a reading concludes nothing (rule 6). */
    complete: boolean('complete').notNull(),
    bills: jsonb('bills').$type<unknown[]>().notNull().default([]),
    ...serviceProvenance(),
  },
  (t) => [
    primaryKey({ name: 'bill_readings_pk', columns: [t.tenantId, t.tableId] }),
    venueFk('bill_readings', t),
    tableFk('bill_readings', t),
    check('bill_readings_read_seq', sql`${t.readSeq} >= 0`),
    check('bill_readings_bills_array', sql`jsonb_typeof(${t.bills}) = 'array'`),
    ...provenanceChecks('bill_readings', t),
  ],
)

/**
 * The Log (D120): every state change of a sent order, sitting, pause, alert, waiter call, setting,
 * role and permission. Append-only; `night` entries are kept 31 days, `record` entries (guard and
 * permission changes) 18 months (D122 §7). The Log screen reads payment steps beside it (part 2).
 *
 * An entry of the organisation itself (its roles and owners, D212) has no venue and so no service
 * day: both are empty together, it is always a `record`, and its age is counted from `at`.
 */
export const logEntries = restro.table(
  'log_entries',
  {
    seq: bigint('seq', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    /** Null on an entry of the organisation itself. */
    venueId: text('venue_id'),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    /** The venue's service day; null exactly when there is no venue. */
    serviceDate: date('service_date', { mode: 'string' }),
    /** A kind from core's list, e.g. `sent_order.state`, `guard.tripped`. */
    kind: text('kind').notNull(),
    sentOrderId: text('sent_order_id'),
    /** A payment (`py_`), from part 2 on. */
    paymentId: text('payment_id'),
    tableId: text('table_id'),
    sittingId: text('sitting_id'),
    /**
     * The reservation a reservation entry is about (`rv_`; D141): every one of them names it, so a
     * night can be read either way round — by night, or by reservation.
     */
    reservationId: text('reservation_id'),
    /**
     * The guest record an entry is about (`gu_`; D140). The id only: what the record held is never
     * in the Log, before or after an erasure.
     */
    guestId: text('guest_id'),
    /**
     * The song request an entry is about (`sq_`; #521): every song-request entry names it, so a
     * night can be read either way round — by night, or by request. Never the guest's session, his
     * name or a greeting's words.
     */
    songRequestId: text('song_request_id'),
    fromState: text('from_state'),
    toState: text('to_state'),
    reason: text('reason'),
    via: text('via'),
    /**
     * What this entry came from: the `seq` of the entry of the same venue that says it (#1290,
     * D213), such as a removal and each payment that ended by it. The kind and reason of that entry
     * tell the causes apart; nothing here repeats them. Null when nothing caused it, or for an
     * entry written before the link existed. No foreign key: entries are erased by age, a `night`
     * one long before a `record` one, so a link may point at an entry that is gone. That means
     * there was a cause and its entry was erased, never that there was none.
     */
    causeSeq: bigint('cause_seq', { mode: 'number' }),
    /** Checked with Zod in core; never a note, never guest data. */
    details: jsonb('details').$type<Record<string, unknown>>().notNull().default({}),
    retention: text('retention').notNull(),
    ...serviceProvenance(),
  },
  (t) => [
    venueFk('log_entries', t),
    index('log_entries_venue_id_at_idx').on(t.venueId, t.at.desc()),
    // One venue's one service day, newest first (#1553): Tonight's Log, the Log screen and its days.
    index('log_entries_venue_date_seq_idx').on(t.venueId, t.serviceDate, t.seq),
    index('log_entries_sent_order_id_idx')
      .on(t.sentOrderId, t.seq)
      .where(sql`${t.sentOrderId} is not null`),
    index('log_entries_venue_table_at_idx').on(t.venueId, t.tableId, t.at.desc()),
    index('log_entries_retention_service_date_idx').on(t.retention, t.serviceDate),
    // One reservation's own entries, newest first (D141): the night read by reservation.
    index('log_entries_reservation_id_idx')
      .on(t.reservationId, t.seq)
      .where(sql`${t.reservationId} is not null`),
    // One song request's own entries, newest first (#521): asked, marked, released, swept.
    index('log_entries_song_request_id_idx')
      .on(t.songRequestId, t.seq)
      .where(sql`${t.songRequestId} is not null`),
    // One payment's own entries, newest first (#1296): where the end of night's storno was marked.
    index('log_entries_payment_id_idx')
      .on(t.paymentId, t.seq)
      .where(sql`${t.paymentId} is not null`),
    // What one entry caused (#1290): every payment a removal or a pause ended.
    index('log_entries_cause_seq_idx').on(t.causeSeq, t.seq).where(sql`${t.causeSeq} is not null`),
    // The organisation's own entries, newest first (D212): the purge asks for the old ones.
    index('log_entries_organization_at_idx')
      .on(t.tenantId, t.at.desc())
      .where(sql`${t.venueId} is null`),
    check('log_entries_kind', sql`${t.kind} ~ ${NAME_PATTERN}`),
    check(
      'log_entries_organization',
      sql`(${t.venueId} is null) = (${t.serviceDate} is null) and (${t.venueId} is not null or ${t.retention} = 'record')`,
    ),
    check(
      'log_entries_ids',
      sql`(${t.sentOrderId} is null or ${t.sentOrderId} ~ '^so_[0-9A-Za-z]+$') and (${t.paymentId} is null or ${t.paymentId} ~ '^py_[0-9A-Za-z]+$') and (${t.tableId} is null or ${t.tableId} ~ '^tb_[0-9A-Za-z]+$') and (${t.sittingId} is null or ${t.sittingId} ~ '^st_[0-9A-Za-z]+$') and (${t.reservationId} is null or ${t.reservationId} ~ '^rv_[0-9A-Za-z]+$') and (${t.guestId} is null or ${t.guestId} ~ '^gu_[0-9A-Za-z]+$') and (${t.songRequestId} is null or ${t.songRequestId} ~ '^sq_[0-9A-Za-z]+$')`,
    ),
    check('log_entries_via', sql`${t.via} is null or ${t.via} in ${VIA_VALUES}`),
    check('log_entries_details_object', sql`jsonb_typeof(${t.details}) = 'object'`),
    check('log_entries_retention', sql`${t.retention} in ('night', 'record')`),
    ...provenanceChecks('log_entries', t),
  ],
)

/** The request kinds a call can hold (core's `CALL_WAITER_KINDS`, #180). */
const WAITER_CALL_KINDS = sql.raw(
  `array['waiter', 'bill', 'ice', 'water', 'glasses', 'clean_table', 'terminal']::text[]`,
)

/** A guest's "Call a waiter" (`wc_`): no text from the guest, no identity. */
export const waiterCalls = restro.table(
  'waiter_calls',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    tableId: text('table_id').notNull(),
    sittingId: text('sitting_id').notNull(),
    serviceDate: date('service_date', { mode: 'string' }).notNull(),
    calledAt: timestamp('called_at', { withTimezone: true }).notNull().defaultNow(),
    /**
     * What the guests asked for (#180), in the venue's list order: one call per table collects the
     * requests of everyone at it. `waiter` alone is the plain call.
     */
    kinds: text('kinds').array().notNull().default(sql`'{waiter}'::text[]`),
    /** The newest request added to the call: the unanswered time counts from here. */
    lastCalledAt: timestamp('last_called_at', { withTimezone: true }).notNull().defaultNow(),
    state: text('state').notNull().default('open'),
    doneAt: timestamp('done_at', { withTimezone: true }),
    /** The actor who marked it Handled. */
    doneBy: text('done_by'),
    via: text('via'),
    ...serviceProvenance(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('waiter_calls_tenant_id_id_unique').on(t.tenantId, t.id),
    venueFk('waiter_calls', t),
    tableFk('waiter_calls', t),
    foreignKey({
      name: 'waiter_calls_sitting_fk',
      columns: [t.tenantId, t.sittingId],
      foreignColumns: [sittings.tenantId, sittings.id],
    }),
    // A second tap returns the open call.
    uniqueIndex('waiter_calls_open_table_unique')
      .on(t.tenantId, t.tableId)
      .where(sql`${t.state} = 'open'`),
    index('waiter_calls_venue_id_service_date_idx').on(t.venueId, t.serviceDate),
    check('waiter_calls_id_format', sql`${t.id} ~ '^wc_[0-9A-Za-z]+$'`),
    check('waiter_calls_state', sql`${t.state} in ('open', 'done', 'lapsed')`),
    check(
      'waiter_calls_kinds',
      sql`cardinality(${t.kinds}) >= 1 and ${t.kinds} <@ ${WAITER_CALL_KINDS}`,
    ),
    check('waiter_calls_done_pair', sql`(${t.state} = 'done') = (${t.doneAt} is not null)`),
    check(
      'waiter_calls_done_by',
      sql`${t.doneBy} is null or ${t.doneBy} ~ ${SERVICE_ACTOR_PATTERN}`,
    ),
    check('waiter_calls_via', sql`${t.via} is null or ${t.via} in ${VIA_VALUES}`),
    ...provenanceChecks('waiter_calls', t),
  ],
)

/**
 * An alert (`al_`; D120): something a person must see, with its repeat rules. `audience` is the
 * venue's staff or Restro's admin team.
 */
export const alerts = restro.table(
  'alerts',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    serviceDate: date('service_date', { mode: 'string' }).notNull(),
    kind: text('kind').notNull(),
    audience: text('audience').notNull().default('venue'),
    /** What it is about: our id of a table, sent order, bar, instance or the venue. */
    subjectId: text('subject_id').notNull(),
    /** The permission needed to answer it (core's permission list). */
    permission: text('permission'),
    details: jsonb('details').$type<Record<string, unknown>>().notNull().default({}),
    raisedAt: timestamp('raised_at', { withTimezone: true }).notNull().defaultNow(),
    nextRepeatAt: timestamp('next_repeat_at', { withTimezone: true }),
    doneAt: timestamp('done_at', { withTimezone: true }),
    doneBy: text('done_by'),
    via: text('via'),
    /** *Backend*: the Telegram message to edit to "Done by …". */
    telegramMessageRef: text('telegram_message_ref'),
    ...serviceProvenance(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('alerts_tenant_id_id_unique').on(t.tenantId, t.id),
    venueFk('alerts', t),
    index('alerts_open_idx').on(t.venueId, t.raisedAt).where(sql`${t.doneAt} is null`),
    index('alerts_venue_id_service_date_idx').on(t.venueId, t.serviceDate),
    check('alerts_id_format', sql`${t.id} ~ '^al_[0-9A-Za-z]+$'`),
    check('alerts_kind', sql`${t.kind} ~ ${NAME_PATTERN}`),
    check('alerts_audience', sql`${t.audience} in ('venue', 'restro')`),
    check('alerts_subject_id', sql`${t.subjectId} ~ '^[a-z]{2}_[0-9A-Za-z]+$'`),
    check('alerts_permission', sql`${t.permission} is null or ${t.permission} ~ ${NAME_PATTERN}`),
    check('alerts_details_object', sql`jsonb_typeof(${t.details}) = 'object'`),
    check('alerts_done_by', sql`${t.doneBy} is null or ${t.doneBy} ~ ${SERVICE_ACTOR_PATTERN}`),
    check('alerts_via', sql`${t.via} is null or ${t.via} in ${VIA_VALUES}`),
    ...provenanceChecks('alerts', t),
  ],
)

/**
 * A pause of ordering (`pa_`; D120, D122 §6): of a POS connection (an instance), the venue, a bar
 * or a table. The breaker's state lives on the active row, so a worker restart neither lifts nor
 * doubles it.
 */
export const pauses = restro.table(
  'pauses',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    serviceDate: date('service_date', { mode: 'string' }).notNull(),
    scope: text('scope').notNull(),
    /** Our id of what is paused: `in_`, `vn_`, `br_` or `tb_`. */
    targetId: text('target_id').notNull(),
    /** Why, from core's list (unconfirmed order, guard trip, refusal scope, staff…). */
    cause: text('cause').notNull(),
    /** A pause Restro started has no button and lifts by itself (D120). */
    restroStarted: boolean('restro_started').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    liftedAt: timestamp('lifted_at', { withTimezone: true }),
    liftedBy: text('lifted_by'),
    liftReason: text('lift_reason'),
    /** The breaker's good probes in a row, and when it probes next. */
    probeCount: integer('probe_count').notNull().default(0),
    nextProbeAt: timestamp('next_probe_at', { withTimezone: true }),
    details: jsonb('details').$type<Record<string, unknown>>().notNull().default({}),
    ...serviceProvenance(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('pauses_tenant_id_id_unique').on(t.tenantId, t.id),
    venueFk('pauses', t),
    uniqueIndex('pauses_active_unique')
      .on(t.tenantId, t.scope, t.targetId, t.cause)
      .where(sql`${t.liftedAt} is null`),
    index('pauses_venue_id_service_date_idx').on(t.venueId, t.serviceDate),
    check('pauses_id_format', sql`${t.id} ~ '^pa_[0-9A-Za-z]+$'`),
    check('pauses_scope', sql`${t.scope} in ('connection', 'venue', 'bar', 'table')`),
    check(
      'pauses_target_matches_scope',
      sql`(${t.scope} = 'connection' and ${t.targetId} ~ '^in_[0-9A-Za-z]+$') or (${t.scope} = 'venue' and ${t.targetId} ~ '^vn_[0-9A-Za-z]+$') or (${t.scope} = 'bar' and ${t.targetId} ~ '^br_[0-9A-Za-z]+$') or (${t.scope} = 'table' and ${t.targetId} ~ '^tb_[0-9A-Za-z]+$')`,
    ),
    check('pauses_cause', sql`${t.cause} ~ ${NAME_PATTERN}`),
    check('pauses_lift_reason', sql`${t.liftReason} is null or ${t.liftReason} ~ ${NAME_PATTERN}`),
    check(
      'pauses_lifted_by',
      sql`${t.liftedBy} is null or ${t.liftedBy} ~ ${SERVICE_ACTOR_PATTERN}`,
    ),
    check('pauses_probe_count', sql`${t.probeCount} >= 0`),
    check('pauses_details_object', sql`jsonb_typeof(${t.details}) = 'object'`),
    ...provenanceChecks('pauses', t),
  ],
)

/**
 * One closed service day of a venue: its totals and the count of mismatches, written at its end
 * (D111's "then only as totals"); kept until the venue is purged.
 */
export const serviceDays = restro.table(
  'service_days',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    serviceDate: date('service_date', { mode: 'string' }).notNull(),
    closedAt: timestamp('closed_at', { withTimezone: true }).notNull().defaultNow(),
    /** Counts and minor-unit sums, checked with Zod in core. */
    totals: jsonb('totals').$type<Record<string, unknown>>().notNull().default({}),
    mismatches: integer('mismatches').notNull().default(0),
    /**
     * When Telegram accepted the day's end-of-night message (#179), set once by
     * `service_day.report_sent`. Null: not sent yet, so the hourly tick tries again while the day
     * is recent. Days closed before this column existed carry their `closed_at`.
     */
    reportSentAt: timestamp('report_sent_at', { withTimezone: true }),
    ...serviceProvenance(),
  },
  (t) => [
    primaryKey({ name: 'service_days_pk', columns: [t.tenantId, t.venueId, t.serviceDate] }),
    venueFk('service_days', t),
    check('service_days_totals_object', sql`jsonb_typeof(${t.totals}) = 'object'`),
    check('service_days_mismatches', sql`${t.mismatches} >= 0`),
    ...provenanceChecks('service_days', t),
  ],
)

/**
 * What one item sold on a closed service day (D144; #359): one row per item that reached a bill,
 * written by `service_day.close` with the day's totals and swept by nothing; erased with the venue.
 * `item_id` is our node id with no foreign key: the row outlives the item, and the item's name is
 * not copied here (rule 3, D75).
 */
export const nightItems = restro.table(
  'night_items',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    serviceDate: date('service_date', { mode: 'string' }).notNull(),
    itemId: text('item_id').notNull(),
    quantity: integer('quantity').notNull(),
    /** What the item's lines added to bills, options included, in minor units (rule 8). */
    amountMinor: bigint('amount_minor', { mode: 'number' }).notNull(),
    /** How many sent orders the item appeared in. */
    sentOrders: integer('sent_orders').notNull(),
    ...serviceProvenance(),
  },
  (t) => [
    primaryKey({
      name: 'night_items_pk',
      columns: [t.tenantId, t.venueId, t.serviceDate, t.itemId],
    }),
    venueFk('night_items', t),
    check('night_items_item_id', sql`${t.itemId} ~ '^nd_[0-9A-Za-z]+$'`),
    check('night_items_quantity', sql`${t.quantity} > 0`),
    check('night_items_amount_minor', sql`${t.amountMinor} >= 0`),
    check('night_items_sent_orders', sql`${t.sentOrders} > 0`),
    ...provenanceChecks('night_items', t),
  ],
)

/**
 * A person of the organisation who works at its venues (`sm_`; D122 §7): no account needed. The
 * PIN is generated by Restro, stored as `HMAC(pepper, tenant ‖ pin)` for lookup and sealed beside
 * it (D55) so the owner and Restro's admin team can see it; both are cleared on archiving.
 */
export const staffMembers = restro.table(
  'staff_members',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    /** The name the Log and Tonight show. Trimmed, 1–60 characters. */
    displayName: text('display_name').notNull(),
    /** The person's own sign-in, when they have one. */
    userId: text('user_id').references(() => authUser.id, { onDelete: 'restrict' }),
    /** HMAC-SHA256 of the PIN, lower-case hex; unique in the organisation. */
    pinHmac: text('pin_hmac'),
    /** The PIN sealed with the worker's public key; only the worker opens it (D55). */
    pinSealed: text('pin_sealed'),
    pinSetAt: timestamp('pin_set_at', { withTimezone: true }),
    /**
     * Who has been shown this PIN (D212, #1278): the `sm_` of each person, or `gone` for somebody who
     * was no longer in the team when the marks began. Never the person's own, nor Restro's team. A new
     * PIN empties it.
     */
    pinSeenBy: text('pin_seen_by').array().notNull().default(sql`'{}'::text[]`),
    /** The Telegram user linked to this person, for "Done" in the venue's group. */
    telegramUserId: text('telegram_user_id'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    /** Set on archiving: kept 18 months while `record` entries name the person. */
    retainUntil: timestamp('retain_until', { withTimezone: true }),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('staff_members_tenant_id_id_unique').on(t.tenantId, t.id),
    uniqueIndex('staff_members_pin_hmac_unique')
      .on(t.tenantId, t.pinHmac)
      .where(sql`${t.pinHmac} is not null`),
    // One person for each account: what somebody may do is read from one row (D212).
    uniqueIndex('staff_members_live_account_unique')
      .on(t.tenantId, t.userId)
      .where(sql`${t.userId} is not null and ${t.archivedAt} is null`),
    check('staff_members_id_format', sql`${t.id} ~ '^sm_[0-9A-Za-z]+$'`),
    check(
      'staff_members_display_name_length',
      sql`char_length(${t.displayName}) between 1 and 60 and ${t.displayName} = btrim(${t.displayName})`,
    ),
    check(
      'staff_members_pin_hmac_format',
      sql`${t.pinHmac} is null or ${t.pinHmac} ~ ${SHA256_PATTERN}`,
    ),
    check(
      'staff_members_pin_pair',
      sql`(${t.pinHmac} is null) = (${t.pinSealed} is null) and (${t.pinHmac} is null) = (${t.pinSetAt} is null)`,
    ),
    check(
      'staff_members_pin_seen_by',
      sql`array_position(${t.pinSeenBy}, null) is null and (cardinality(${t.pinSeenBy}) = 0 or array_to_string(${t.pinSeenBy}, ',') ~ '^(sm_[0-9A-Za-z]+|gone)(,(sm_[0-9A-Za-z]+|gone))*$')`,
    ),
    check('staff_members_archived_no_pin', sql`${t.archivedAt} is null or ${t.pinHmac} is null`),
    check(
      'staff_members_telegram_user_id',
      sql`${t.telegramUserId} is null or ${t.telegramUserId} ~ '^[0-9]{1,20}$'`,
    ),
    ...provenanceChecks('staff_members', t),
  ],
)

/**
 * A role at one venue (`rl_`; #55 §5): a name and permissions from core's fixed list. The default
 * roles (`default_kind` set) are the preselection Restro ships, which a venue may tick and untick
 * in place (Martin 11-09, #366); only the owner's is fixed. `known_permissions` says which: null
 * while the venue has never edited the role, so it follows core's table and a permission Restro
 * adds reaches it; once the venue edits it, the keys the code knew at that moment, and the row's
 * own `permissions` is what the role holds.
 * Neither read nor written since the conversion to `roles` (D212): kept as on that day, for going
 * back, until the last step of the permissions plan drops it. `staff_assignments` too.
 */
export const venueRoles = restro.table(
  'venue_roles',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    name: text('name').notNull(),
    /** Permission keys, checked against core's list. */
    permissions: jsonb('permissions').$type<string[]>().notNull().default([]),
    /**
     * On a default role the venue has edited: the permission keys the code knew then, so a key
     * added later is seen as new and arrives unticked. Null on every other role.
     */
    knownPermissions: jsonb('known_permissions').$type<string[]>(),
    defaultKind: text('default_kind'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('venue_roles_tenant_id_id_unique').on(t.tenantId, t.id),
    venueFk('venue_roles', t),
    uniqueIndex('venue_roles_default_unique')
      .on(t.venueId, t.defaultKind)
      .where(sql`${t.defaultKind} is not null`),
    check('venue_roles_id_format', sql`${t.id} ~ '^rl_[0-9A-Za-z]+$'`),
    check(
      'venue_roles_name_length',
      sql`char_length(${t.name}) between 1 and 40 and ${t.name} = btrim(${t.name})`,
    ),
    check('venue_roles_permissions_array', sql`jsonb_typeof(${t.permissions}) = 'array'`),
    check(
      'venue_roles_known_permissions_array',
      sql`${t.knownPermissions} is null or jsonb_typeof(${t.knownPermissions}) = 'array'`,
    ),
    // Only a default role below the owner's is edited, so only such a row carries the marker.
    check(
      'venue_roles_known_permissions_default_only',
      sql`${t.knownPermissions} is null or ${t.defaultKind} in ('staff', 'manager')`,
    ),
    check(
      'venue_roles_default_kind',
      sql`${t.defaultKind} is null or ${t.defaultKind} in ('staff', 'manager', 'owner')`,
    ),
    ...provenanceChecks('venue_roles', t),
  ],
)

/** One role per staff member per venue. Ending it is an update (`ended_at`), never a delete. */
export const staffAssignments = restro.table(
  'staff_assignments',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    staffMemberId: text('staff_member_id').notNull(),
    venueId: text('venue_id').notNull(),
    roleId: text('role_id').notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: 'staff_assignments_pk',
      columns: [t.tenantId, t.staffMemberId, t.venueId],
    }),
    venueFk('staff_assignments', t),
    foreignKey({
      name: 'staff_assignments_staff_member_fk',
      columns: [t.tenantId, t.staffMemberId],
      foreignColumns: [staffMembers.tenantId, staffMembers.id],
    }),
    foreignKey({
      name: 'staff_assignments_role_fk',
      columns: [t.tenantId, t.roleId],
      foreignColumns: [venueRoles.tenantId, venueRoles.id],
    }),
    index('staff_assignments_venue_id_idx').on(t.venueId),
    ...provenanceChecks('staff_assignments', t),
  ],
)

/** The roles Restro ships (core's `SHIPPED_ROLES`); a role the club made has none of these. */
const ROLE_KIND_VALUES = sql.raw(
  `('owner', 'admin', 'venue_owner', 'manager', 'staff', 'shared_tablet')`,
)

/**
 * A role of the organisation (`rl_`; D212): a name and the permissions it holds, which are the
 * truth for a shipped role too. Core's list (`core/access`) says which permissions there are.
 * It replaces `venue_roles`, whose rows the conversion moved here.
 */
export const roles = restro.table(
  'roles',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    name: text('name').notNull(),
    /** Exactly the ticked keys, never a group. One of Restro's own is refused. */
    permissions: text('permissions').array().notNull(),
    /** Which role Restro ships this is; null for a role the club made. */
    kind: text('kind'),
    /**
     * The one venue it can be given at: the Owner of a venue, a Staff or Manager role that venue had
     * changed before they were joined, and a role made on one venue's settings page. Null for the
     * organisation's. It decides nothing about who may do what: that is the assignment's venue.
     */
    venueId: text('venue_id'),
    /** When the club last changed it; null = as Restro ships it. */
    editedAt: timestamp('edited_at', { withTimezone: true }),
    /** The version of the permission list the club last saw: a later permission shows as new. */
    catalogueSeen: integer('catalogue_seen').notNull(),
    /** The shipped role it was copied from. */
    madeFrom: text('made_from'),
    /** Rises with every change. */
    version: integer('version').notNull().default(1),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    /**
     * Who can hold it, derived from the kind and never written. The foreign keys to a role carry
     * it, so the database itself refuses the Owner or Admin role on a tablet, the Shared tablet
     * role on a person, and the Owner role for one venue.
     */
    holder: text('holder')
      .notNull()
      .generatedAlwaysAs(
        sql`case kind when 'owner' then 'owner' when 'admin' then 'admin' when 'shared_tablet' then 'tablet' else 'any' end`,
      ),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('roles_tenant_id_id_holder_unique').on(t.tenantId, t.id, t.holder),
    // One each. `venue_owner` is one venue's; `manager` and `staff` are the organisation's, and a venue
    // keeps one of its own only where the club had changed it before they were joined (#1278).
    uniqueIndex('roles_shipped_unique')
      .on(t.tenantId, t.kind)
      .where(sql`${t.kind} in ('owner', 'admin', 'shared_tablet') and ${t.archivedAt} is null`),
    uniqueIndex('roles_venue_shipped_unique')
      .on(t.tenantId, t.venueId, t.kind)
      .where(
        sql`${t.kind} in ('venue_owner', 'manager', 'staff') and ${t.venueId} is not null and ${t.archivedAt} is null`,
      ),
    uniqueIndex('roles_organization_shipped_unique')
      .on(t.tenantId, t.kind)
      .where(
        sql`${t.kind} in ('manager', 'staff') and ${t.venueId} is null and ${t.archivedAt} is null`,
      ),
    foreignKey({
      name: 'roles_venue_fk',
      columns: [t.tenantId, t.venueId],
      foreignColumns: [venues.tenantId, venues.id],
    }),
    check(
      'roles_venue',
      sql`${t.venueId} is null or ${t.kind} is null or ${t.kind} in ('venue_owner', 'manager', 'staff')`,
    ),
    check('roles_id_format', sql`${t.id} ~ '^rl_[0-9A-Za-z]+$'`),
    // Room for "Owner" with a venue's name, which the conversion gives one venue's owner.
    check(
      'roles_name_length',
      sql`char_length(${t.name}) between 1 and 120 and ${t.name} = btrim(${t.name})`,
    ),
    check('roles_kind', sql`${t.kind} is null or ${t.kind} in ${ROLE_KIND_VALUES}`),
    check('roles_made_from', sql`${t.madeFrom} is null or ${t.madeFrom} in ${ROLE_KIND_VALUES}`),
    // Keys only, and none of Restro's own, which all begin with `restro.`.
    check(
      'roles_permissions',
      sql`array_position(${t.permissions}, null) is null and (cardinality(${t.permissions}) = 0 or array_to_string(${t.permissions}, ',') ~ '^[a-z_]+[.][a-z_]+(,[a-z_]+[.][a-z_]+)*$') and array_to_string(${t.permissions}, ',') !~ '(^|,)restro[.]'`,
    ),
    // The Owner role is fixed.
    check(
      'roles_owner_fixed',
      sql`${t.kind} is distinct from 'owner' or (${t.editedAt} is null and ${t.archivedAt} is null)`,
    ),
    check('roles_versions', sql`${t.catalogueSeen} > 0 and ${t.version} > 0`),
    ...provenanceChecks('roles', t),
  ],
)

/**
 * A role a person has (`ra_`; D212), for the whole organisation (no venue) or at one venue. Several
 * add up. One ends by an update (`ended_at`), never a delete; having it again is a new row.
 */
export const roleAssignments = restro.table(
  'role_assignments',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    staffMemberId: text('staff_member_id').notNull(),
    roleId: text('role_id').notNull(),
    /** The role's own `holder`, held equal by the foreign key: never a tablet's. */
    roleHolder: text('role_holder').notNull(),
    /** Null = the whole organisation. */
    venueId: text('venue_id'),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    venueFk('role_assignments', t),
    foreignKey({
      name: 'role_assignments_staff_member_fk',
      columns: [t.tenantId, t.staffMemberId],
      foreignColumns: [staffMembers.tenantId, staffMembers.id],
    }),
    foreignKey({
      name: 'role_assignments_role_fk',
      columns: [t.tenantId, t.roleId, t.roleHolder],
      foreignColumns: [roles.tenantId, roles.id, roles.holder],
    }),
    // Two, because the database takes two empty venues for different ones.
    uniqueIndex('role_assignments_live_venue_unique')
      .on(t.tenantId, t.staffMemberId, t.roleId, t.venueId)
      .where(sql`${t.venueId} is not null and ${t.endedAt} is null`),
    uniqueIndex('role_assignments_live_organization_unique')
      .on(t.tenantId, t.staffMemberId, t.roleId)
      .where(sql`${t.venueId} is null and ${t.endedAt} is null`),
    index('role_assignments_role_id_idx').on(t.roleId),
    index('role_assignments_venue_id_idx').on(t.venueId),
    check('role_assignments_id_format', sql`${t.id} ~ '^ra_[0-9A-Za-z]+$'`),
    check('role_assignments_holder', sql`${t.roleHolder} in ('owner', 'admin', 'any')`),
    check(
      'role_assignments_owner_everywhere',
      sql`${t.roleHolder} <> 'owner' or ${t.venueId} is null`,
    ),
    ...provenanceChecks('role_assignments', t),
  ],
)

/**
 * A signed-in browser an owner marked as a shared device of one venue (`dv_`; D122 §7): there
 * every staff write asks a PIN, and the PIN's person's role decides.
 */
export const sharedDevices = restro.table(
  'shared_devices',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    name: text('name').notNull(),
    /** The Better Auth session it belongs to (sessions are deleted on sign-out, so no key). */
    sessionId: text('session_id').notNull(),
    /**
     * The person whose own short session is on the device, and when they last acted (D141, #324):
     * typing the PIN starts that session instead of authorising one action, every write of theirs
     * pushes `personAt` forward, and the device forgets them once it has been idle
     * (`SHARED_DEVICE_IDLE_MINUTES`), so a run of record work is typed once and nobody is cut off
     * mid-task. The two columns move together: a device with nobody on it holds two nulls.
     */
    personStaffMemberId: text('person_staff_member_id'),
    personAt: timestamp('person_at', { withTimezone: true }),
    /**
     * A device paired with a one-time code (D153, #311): the device's own account, which no person
     * signs in with (no password, no email that reaches anyone), and the SHA-256 of the device key
     * the tablet holds in its own cookie, checked on every request. Both null for a browser a
     * staff account marked shared itself (RR-O35). They move together.
     */
    accountUserId: text('account_user_id').references(() => authUser.id, { onDelete: 'restrict' }),
    credentialHash: text('credential_hash'),
    /**
     * The role of the organisation that says what the tablet may do with nobody named (D212), and
     * that role's own `holder`, held equal by the foreign key: never the Owner's or Admin's. With
     * no role the tablet may do nothing while nobody is named.
     */
    roleId: text('role_id'),
    roleHolder: text('role_holder'),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('shared_devices_tenant_id_id_unique').on(t.tenantId, t.id),
    venueFk('shared_devices', t),
    uniqueIndex('shared_devices_session_unique')
      .on(t.tenantId, t.sessionId)
      .where(sql`${t.revokedAt} is null`),
    // One device per device account (#311): `getAccess` finds a tablet's device by its account on
    // every request, and the account of a removed device is never another device's.
    uniqueIndex('shared_devices_account_user_id_key')
      .on(t.accountUserId)
      .where(sql`${t.accountUserId} is not null`),
    foreignKey({
      name: 'shared_devices_person_fk',
      columns: [t.tenantId, t.personStaffMemberId],
      foreignColumns: [staffMembers.tenantId, staffMembers.id],
    }),
    foreignKey({
      name: 'shared_devices_role_fk',
      columns: [t.tenantId, t.roleId, t.roleHolder],
      foreignColumns: [roles.tenantId, roles.id, roles.holder],
    }),
    check(
      'shared_devices_role',
      sql`(${t.roleId} is null) = (${t.roleHolder} is null) and (${t.roleHolder} is null or ${t.roleHolder} in ('tablet', 'any'))`,
    ),
    check('shared_devices_id_format', sql`${t.id} ~ '^dv_[0-9A-Za-z]+$'`),
    check(
      'shared_devices_name_length',
      sql`char_length(${t.name}) between 1 and 40 and ${t.name} = btrim(${t.name})`,
    ),
    check(
      'shared_devices_person_pair',
      sql`(${t.personStaffMemberId} is null) = (${t.personAt} is null)`,
    ),
    check(
      'shared_devices_paired_pair',
      sql`(${t.accountUserId} is null) = (${t.credentialHash} is null)`,
    ),
    check(
      'shared_devices_credential_hash',
      sql`${t.credentialHash} is null or ${t.credentialHash} ~ ${SHA256_PATTERN}`,
    ),
    ...provenanceChecks('shared_devices', t),
  ],
)

/** What ended a device's pairing code (D153, #311): it is marked, never deleted. */
export const DEVICE_CODE_ENDS = ['used', 'expired', 'locked', 'cancelled'] as const

/** Wrong tries that lock a pairing code (D153, #311). */
export const DEVICE_CODE_MAX_WRONG_TRIES = 5

/**
 * A one-time code an owner made in Settings › Team to pair a bar tablet (D153, #311), keyed by the
 * shared device (`dv_`) the pairing will create. The code itself is never stored: `selector` (its
 * first three characters, which find the row) and `code_hash` (a keyed hash of the whole code).
 * Five minutes long, single use; five wrong tries lock it. A code ends `used`, `expired`,
 * `locked` or `cancelled` and stays as a marked row.
 */
export const devicePairingCodes = restro.table(
  'device_pairing_codes',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    /** The shared device the code pairs: the id its `shared_devices` row gets when it is used. */
    deviceId: text('device_id').notNull(),
    venueId: text('venue_id').notNull(),
    /** The name the owner gave the device. */
    name: text('name').notNull(),
    selector: text('selector').notNull(),
    codeHash: text('code_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    wrongTries: integer('wrong_tries').notNull().default(0),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    endReason: text('end_reason'),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'device_pairing_codes_pk', columns: [t.tenantId, t.deviceId] }),
    venueFk('device_pairing_codes', t),
    uniqueIndex('device_pairing_codes_live_selector')
      .on(t.tenantId, t.selector)
      .where(sql`${t.endedAt} is null`),
    index('device_pairing_codes_venue_id_idx').on(t.venueId),
    check('device_pairing_codes_device_id', sql`${t.deviceId} ~ '^dv_[0-9A-Za-z]+$'`),
    check(
      'device_pairing_codes_name_length',
      sql`char_length(${t.name}) between 1 and 40 and ${t.name} = btrim(${t.name})`,
    ),
    check('device_pairing_codes_selector', sql`${t.selector} ~ '^[0-9A-HJKMNP-TV-Z]{3}$'`),
    check('device_pairing_codes_code_hash', sql`${t.codeHash} ~ ${SHA256_PATTERN}`),
    check(
      'device_pairing_codes_wrong_tries',
      sql`${t.wrongTries} between 0 and ${sql.raw(String(DEVICE_CODE_MAX_WRONG_TRIES))}`,
    ),
    check(
      'device_pairing_codes_end',
      sql`(${t.endedAt} is null) = (${t.endReason} is null) and (${t.endReason} is null or ${t.endReason} in ('used', 'expired', 'locked', 'cancelled'))`,
    ),
    ...provenanceChecks('device_pairing_codes', t),
  ],
)

/** What ended the code for a person's own phone (#1280): it is marked, never deleted. */
export const PHONE_CODE_ENDS = ['used', 'expired', 'locked', 'cancelled'] as const

/** Wrong tries that lock the code for a person's own phone (#1280). */
export const PHONE_CODE_MAX_WRONG_TRIES = 5

/**
 * A one-time code for one named person's own phone (`pc_`; D212, #1280). The code itself is never
 * stored: `selector` (its first three characters, which find the row) and `code_hash` (a keyed hash
 * of the whole code). Ten minutes long, single use; five wrong tries lock it. A person has one live
 * code at a time.
 */
export const personPhoneCodes = restro.table(
  'person_phone_codes',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    staffMemberId: text('staff_member_id').notNull(),
    /** Where it was made: whoever made it still has to hold `people.phone` here when it is used. */
    venueId: text('venue_id').notNull(),
    /**
     * Who made it: their `sm_`, or `operator:` and the account of somebody on Restro's team. No
     * foreign key: somebody erased long after they left holds nothing, which is what it is read for.
     */
    givenBy: text('given_by').notNull(),
    /**
     * The passkey whoever made it was signed in with; null for a sign-in by password. When that passkey
     * ends, the code ends. No foreign key, for the same reason.
     */
    givenFrom: text('given_from'),
    selector: text('selector').notNull(),
    codeHash: text('code_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    wrongTries: integer('wrong_tries').notNull().default(0),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    endReason: text('end_reason'),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'person_phone_codes_person_fk',
      columns: [t.tenantId, t.staffMemberId],
      foreignColumns: [staffMembers.tenantId, staffMembers.id],
    }),
    venueFk('person_phone_codes', t),
    uniqueIndex('person_phone_codes_live_person')
      .on(t.tenantId, t.staffMemberId)
      .where(sql`${t.endedAt} is null`),
    uniqueIndex('person_phone_codes_live_selector')
      .on(t.tenantId, t.selector)
      .where(sql`${t.endedAt} is null`),
    index('person_phone_codes_person_idx').on(t.tenantId, t.staffMemberId),
    index('person_phone_codes_venue_id_idx').on(t.venueId),
    check('person_phone_codes_id_format', sql`${t.id} ~ '^pc_[0-9A-Za-z]+$'`),
    check(
      'person_phone_codes_given_by',
      sql`${t.givenBy} ~ '^(sm_[0-9A-Za-z]+|operator:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127})$'`,
    ),
    check('person_phone_codes_given_from', sql`length(${t.givenFrom}) between 1 and 128`),
    check('person_phone_codes_selector', sql`${t.selector} ~ '^[0-9A-HJKMNP-TV-Z]{3}$'`),
    check('person_phone_codes_code_hash', sql`${t.codeHash} ~ ${SHA256_PATTERN}`),
    check(
      'person_phone_codes_wrong_tries',
      sql`${t.wrongTries} between 0 and ${sql.raw(String(PHONE_CODE_MAX_WRONG_TRIES))}`,
    ),
    check(
      'person_phone_codes_end',
      sql`(${t.endedAt} is null) = (${t.endReason} is null) and (${t.endReason} is null or ${t.endReason} in ('used', 'expired', 'locked', 'cancelled'))`,
    ),
    ...provenanceChecks('person_phone_codes', t),
  ],
)

/**
 * A person's own phone (`pn_`; D212, #1280): which person, with which passkey, and who gave the code
 * it was set up with. Ended by `revoked_at`, together with its passkey. A person's phones all sign
 * in to the one account made for them here (`staff_members.user_id`), which has no password and is a
 * member of this organisation alone.
 */
export const personPhones = restro.table(
  'person_phones',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    staffMemberId: text('staff_member_id').notNull(),
    passkeyId: text('passkey_id')
      .notNull()
      .unique('person_phones_passkey_id_unique')
      .references(() => authPasskey.id, { onDelete: 'restrict' }),
    /**
     * Who gave the code, as on the code. Once they hold less than the person, the phone ends; Restro's
     * team holds everything a club can, so nobody ever holds more than they do.
     */
    givenBy: text('given_by').notNull(),
    /**
     * The passkey the code was made with, as on the code: a phone somebody added for themselves ends
     * with the one they added it from. No foreign key: the other passkey may be erased long before.
     */
    givenFrom: text('given_from'),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'person_phones_person_fk',
      columns: [t.tenantId, t.staffMemberId],
      foreignColumns: [staffMembers.tenantId, staffMembers.id],
    }),
    index('person_phones_person_idx').on(t.tenantId, t.staffMemberId),
    check('person_phones_id_format', sql`${t.id} ~ '^pn_[0-9A-Za-z]+$'`),
    check(
      'person_phones_given_by',
      sql`${t.givenBy} ~ '^(sm_[0-9A-Za-z]+|operator:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127})$'`,
    ),
    check('person_phones_given_from', sql`length(${t.givenFrom}) between 1 and 128`),
    ...provenanceChecks('person_phones', t),
  ],
)

/**
 * A staff account's installed device that takes Web Push alerts (D120, D122 §7). Staff devices
 * only: a guest's push identifier is never stored. Ended by an update (`revoked_at`).
 */
export const pushSubscriptions = restro.table(
  'push_subscriptions',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    userId: text('user_id')
      .notNull()
      .references(() => authUser.id, { onDelete: 'restrict' }),
    /** SHA-256 of the endpoint, the row's key. */
    endpointHash: text('endpoint_hash').notNull(),
    /** The push service's endpoint URL. */
    endpoint: text('endpoint').notNull(),
    /** The browser's public key and auth secret for the payload encryption (RFC 8291). */
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    lastSuccessAt: timestamp('last_success_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'push_subscriptions_pk', columns: [t.tenantId, t.endpointHash] }),
    index('push_subscriptions_user_id_idx').on(t.tenantId, t.userId),
    check('push_subscriptions_endpoint_hash', sql`${t.endpointHash} ~ ${SHA256_PATTERN}`),
    check(
      'push_subscriptions_endpoint',
      sql`${t.endpoint} ~ '^https://' and length(${t.endpoint}) <= 1024`,
    ),
    check(
      'push_subscriptions_keys',
      sql`${t.p256dh} ~ '^[A-Za-z0-9_-]{40,200}$' and ${t.auth} ~ '^[A-Za-z0-9_-]{16,64}$'`,
    ),
    ...provenanceChecks('push_subscriptions', t),
  ],
)

/**
 * Restro's admin team (D122 §7; design §8): the accounts that may act across venues as operators
 * (add roles, change rights, see PINs, lift any pause). Not tenant data. The app reads it; granting
 * or revoking is an operator task outside the app, never a write from app code.
 */
export const operators = restro.table(
  'operators',
  {
    userId: text('user_id')
      .primaryKey()
      .references(() => authUser.id, { onDelete: 'restrict' }),
    grantedAt: timestamp('granted_at', { withTimezone: true }).notNull().defaultNow(),
    /** Who granted it, free text kept short (an operator's name or a ticket). */
    grantedBy: text('granted_by').notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [check('operators_granted_by_length', sql`char_length(${t.grantedBy}) between 1 and 120`)],
)

// --- Service data for paying (part 2, D127 §Records; design
// `docs/deliverables/2026-10-25-guest-payment-design.md` §7; ticket #104). Written only by
// `applyService`, like the ordering tables above, with the same provenance columns. A payment's
// amounts are integer minor units (rule 8). Never stored: card digits, a guest's phone, device or
// IP, or the payment handle itself (only its hash). Columns marked *backend* hold POS or provider
// references that never reach a guest (rule 3).

/**
 * The states of a payment (D127 §The route; design §5): the route's steps and its final states. The
 * last two end a payment whose venue took Restro's access to its account away (D213, #1290):
 * `not_charged` where the money was never asked for, or every ask was refused for certain, and the
 * hold could not be let go; `outcome_unknown` where an ask for the money has no certain answer.
 * Neither is `released` (the provider confirmed the hold let go), `capture_failed` (the provider
 * refused it while Restro had access) or `unconfirmed` (the POS's close is not known).
 */
export const PAYMENT_STATES = [
  'requested',
  'priced',
  'awaiting_guest',
  'held',
  'queued',
  'isolated',
  'entered',
  'checked',
  'closed',
  'cancelling',
  'captured',
  'released',
  'unconfirmed',
  'stranded',
  'capture_failed',
  'not_charged',
  'outcome_unknown',
] as const

/**
 * The states in which a song's payment stands (#747, D166): the provider's authorisation holds, and
 * the song's money was taken once it played. A song's second ask counts toward the queue order only
 * then; `cancelling` is left out although it may still be captured, because the guest's own screen
 * already shows it as ended.
 */
export const SONG_STANDING_PAYMENT_STATES = ['held', 'captured'] as const

/**
 * The states in which a payment may still hold the guest's email for the venue's electronic receipt
 * (D127, #186): up to and including `checked`, the state the close is attempted from. In any other
 * state the email is erased (trigger `payments_erase_receipt_email`, migration 0041).
 */
export const PAYMENT_EMAIL_STATES = [
  'requested',
  'priced',
  'awaiting_guest',
  'held',
  'queued',
  'isolated',
  'entered',
  'checked',
] as const

/** The final states: a payment in one is settled (design §5.1). */
export const PAYMENT_FINAL_STATES = [
  'captured',
  'released',
  'unconfirmed',
  'stranded',
  'capture_failed',
  'not_charged',
  'outcome_unknown',
] as const

/** The outcomes of a payment step (design §5.1). */
export const PAYMENT_STEP_OUTCOMES = ['attempting', 'done', 'refused', 'unknown'] as const

/** The states of a venue's payment account. */
export const PAYMENT_ACCOUNT_STATES = [
  'connecting',
  'connected',
  'lost_access',
  'disconnected',
] as const

/**
 * Where a dispute on a payment stands, in the platform's words (#108): `open` while the guest's
 * bank asks or reviews, `won` once it closed with the venue keeping the money, `lost` once the
 * money went back to the guest's bank. Null on `payments.dispute` when there is none.
 */
export const PAYMENT_DISPUTE_STATES = ['open', 'won', 'lost'] as const

/**
 * The states of one guest's hold in a group payment (D160 §3; #543): `requested` until the provider
 * made its payment, `awaiting_guest` while that guest's phone confirms the card, `held` once the
 * provider reports the card authorised, `releasing` while the provider is told to let it go, and
 * the final states. Why a hold was released (the guest took it back, the time ran out, staff
 * cancelled, the bill changed) is its `reason`, not a state. `not_charged` and `outcome_unknown`
 * mean for one card what they mean for a payment (D213).
 */
export const PAYMENT_HOLD_STATES = [
  'requested',
  'awaiting_guest',
  'held',
  'releasing',
  'released',
  'captured',
  'capture_failed',
  'not_charged',
  'outcome_unknown',
] as const

/** The final states of a hold. */
export const PAYMENT_HOLD_FINAL_STATES = [
  'released',
  'captured',
  'capture_failed',
  'not_charged',
  'outcome_unknown',
] as const

/**
 * What a provider's notice is about, in the platform's words (#108): the provider's web part maps
 * its own event types to these, so no provider event name reaches the platform. `account` is a
 * change to a venue's account (re-read the connection), `access_lost` is the venue taking Restro's
 * access away (#109). `other` has no
 * handler: the worker marks it handled and does nothing.
 */
export const PROVIDER_NOTICE_KINDS = [
  'payment',
  'refund',
  'dispute',
  'account',
  'access_lost',
  'other',
] as const

/**
 * What handling a provider's notice came to (#1290): `recorded` and `queued` found work for a
 * payment, `connection` was about the venue's account, `unchanged` said nothing new, `no_handler`
 * is a kind nothing listens to, `unknown_account` matched no venue, `not_ours` is about something
 * Restro didn't make, and `refused` was turned down by core.
 */
export const PROVIDER_NOTICE_OUTCOMES = [
  'recorded',
  'queued',
  'connection',
  'unchanged',
  'no_handler',
  'unknown_account',
  'not_ours',
  'refused',
] as const
export type ProviderNoticeOutcome = (typeof PROVIDER_NOTICE_OUTCOMES)[number]

/** `'a', 'b'` for a SQL `in (...)` list of fixed words. */
const sqlWords = (words: readonly string[]) =>
  sql.raw(`(${words.map((word) => `'${word}'`).join(', ')})`)

/** A provider kind, as its package names itself (`sim`, and the first real provider's). */
const PROVIDER_KIND_PATTERN = sql.raw(`'^[a-z][a-z0-9-]{0,31}$'`)
/** A reference the provider gave (a payment, an account, an event): opaque and short. */
const PROVIDER_REF_PATTERN = sql.raw(`'^[A-Za-z0-9][A-Za-z0-9_.:-]{0,254}$'`)
/**
 * A JSON path that finds a line of a payment step's `lines` that is not a POS reference (1 to 200
 * characters), a decimal quantity and a whole amount (`PaymentStepLinesSchema`).
 */
const PAYMENT_STEP_LINE_INVALID = sql.raw(
  `'$[*] ? (@.type() != "object" || !exists(@.pos) || !exists(@.quantity) || !exists(@.amountMinor)` +
    ` || @.pos.type() != "string" || !(@.pos like_regex "^.{1,200}$")` +
    ` || @.quantity.type() != "string"` +
    ` || !(@.quantity like_regex "^-?(0|[1-9][0-9]{0,14})([.][0-9]{1,6})?$")` +
    ` || @.amountMinor.type() != "number" || @.amountMinor.floor() != @.amountMinor)'`,
)

/**
 * The kinds of payment (D136 12.1, #582; D163, #521): lines of a table's bill paid by card
 * (`on_bill`), a pay-first order paid before it reaches the POS (`pay_first`), a reservation's
 * prepayment (`prepayment`), and a second guest's ask on a song request (`song_request`). The last
 * two have no table, no sitting and no POS step, and each carries the row it is for.
 */
export const PAYMENT_KINDS = ['on_bill', 'pay_first', 'prepayment', 'song_request'] as const

/** The kinds of payment that pay a table's bill: each has a table and a sitting. */
export const TABLE_PAYMENT_KINDS = ['on_bill', 'pay_first'] as const

/**
 * A payment (`py_`) from a phone: lines of a table's bill paid by card (`on_bill`), or a pay-first
 * order paid before it reaches the POS (`pay_first`); or a reservation's prepayment (`prepayment`,
 * #582) from the booking page, held at booking and taken at Confirm or let go. The worker drives it
 * through the route as compare-and-sets on `state`; every POS and provider write is a
 * `payment_steps` row first.
 *
 * A table's payment has its table and sitting and no reservation; a prepayment has its reservation
 * and neither table nor sitting (`payments_table_or_reservation`). Code reads a row's table through
 * core's `tablePaymentOf`, never by assuming the column is set.
 */
export const payments = restro.table(
  'payments',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    /** The real table whose bill is paid; null for a prepayment, which has none (#582). */
    tableId: text('table_id'),
    /** The table's sitting; null for a prepayment. */
    sittingId: text('sitting_id'),
    /**
     * The reservation a prepayment is for (D136, #582); null for every other kind. Same tenant (the
     * key below).
     */
    reservationId: text('reservation_id'),
    /**
     * The song request this payment belongs to (D163, #521); null for every other kind. One request
     * has one payment per guest, each the full one price (D166), so several payments point at
     * one request and the row that says which guest's it is lives in `song_supports`.
     */
    songRequestId: text('song_request_id'),
    /** The table's bar at the start, whose queue it joins; null = the venue's queue (D124 §1). */
    barId: text('bar_id'),
    /** A pay-first payment's sent order. */
    sentOrderId: text('sent_order_id'),
    serviceDate: date('service_date', { mode: 'string' }).notNull(),
    kind: text('kind').notNull(),
    state: text('state').notNull(),
    /** Why it was released or refused, a code from core's list; null otherwise. */
    reason: text('reason'),
    /** The sha-256 of the paying phone's payment handle; the handle itself is never stored. */
    handleHash: text('handle_hash').notNull(),
    /** The phone's action id (idempotency); cleared at the end of the service day. */
    actionId: text('action_id'),
    /**
     * The total held: the POS's own line amounts plus the tip, less the advance taken off the bill
     * (D181); null until priced.
     */
    amountMinor: bigint('amount_minor', { mode: 'number' }),
    /** The tip inside the amount; 0 for none (D127). */
    tipMinor: bigint('tip_minor', { mode: 'number' }).notNull().default(0),
    /**
     * A booking's prepayment this payment takes off the table's bill (D181, #682): claimed with the
     * lines, the credit of `advance_reservation_id`'s prepayment; 0 for none. The close carries it
     * as one discount, so the card pays the lines less it, plus the tip.
     */
    advanceMinor: bigint('advance_minor', { mode: 'number' }).notNull().default(0),
    /**
     * The reservation whose prepayment `advance_minor` is (D181); null when it is 0. Same tenant (the
     * key below). One payment holds a reservation's credit at a time
     * (`payments_advance_reservation_unique`): a released or stranded payment, which never closed,
     * lets it go, and a `not_charged` one once `lines_back_at` is set (D213); every other state keeps
     * it (`unconfirmed` included, D127 3.10, and `outcome_unknown`).
     */
    advanceReservationId: text('advance_reservation_id'),
    /** What was captured, once captured: never above the amount held. */
    capturedMinor: bigint('captured_minor', { mode: 'number' }),
    /**
     * What the venue refunded in its own provider dashboard, as last read back from the provider
     * (#108): an absolute amount, never added up from notices; never above `captured_minor`.
     */
    refundedMinor: bigint('refunded_minor', { mode: 'number' }).notNull().default(0),
    /** A dispute on the payment, as last read back (`PAYMENT_DISPUTE_STATES`); null for none. */
    dispute: text('dispute'),
    /**
     * When the latest dispute was first read as open, when it was read closed (`won` or `lost`)
     * and the provider's answer-by date (#222; D122 §8). Set by `payment.observe` only.
     */
    disputeOpenedAt: timestamp('dispute_opened_at', { withTimezone: true }),
    disputeClosedAt: timestamp('dispute_closed_at', { withTimezone: true }),
    disputeDueAt: timestamp('dispute_due_at', { withTimezone: true }),
    /** ISO 4217, upper case. */
    currency: text('currency').notNull(),
    /** The phone must confirm by then (design §6: 2 minutes, extended while the bank asks). */
    confirmBy: timestamp('confirm_by', { withTimezone: true }),
    /** The provider's session ends then (design §6: 10 minutes). */
    sessionEndsAt: timestamp('session_ends_at', { withTimezone: true }),
    /**
     * A group payment's shared amount (D160 §3; #543): the POS's own amounts of the shared lines,
     * tips not included, fixed when sharing starts. Set only on a group payment, whose cards are
     * its `payment_holds`, one per guest; null on every other payment. A group payment has no
     * provider payment of its own: it waits in `awaiting_guest` while the holds gather and is
     * `held` once they cover this amount.
     */
    sharedMinor: bigint('shared_minor', { mode: 'number' }),
    /** When gathering ends with every hold let go: 10 minutes from the first hold (D160 2.5). */
    gatheringEndsAt: timestamp('gathering_ends_at', { withTimezone: true }),
    /** The wait for a free payment table ends then (design §6: 60 seconds from `held`). */
    queueEndsAt: timestamp('queue_ends_at', { withTimezone: true }),
    /** The payment table it owns, from `queued` until final and the table reads empty. */
    paymentTableId: text('payment_table_id'),
    providerKind: text('provider_kind').notNull(),
    /** *Backend*: the provider's id of the payment. */
    providerPaymentRef: text('provider_payment_ref'),
    /**
     * *Backend*: the provider's id of the venue account this payment's hold was asked at, written with
     * the `createHold` step before the provider is called and never changed (#1287). A venue's
     * `payment_accounts` row names only its present account. Null on a payment whose hold was asked
     * before the column existed or was never asked, and on every table payment (#1290).
     */
    providerAccountRef: text('provider_account_ref'),
    /**
     * *Backend*: what the paying phone's card form needs (the provider's form values, e.g. a client
     * secret), only while `awaiting_guest`: set in the step that enters it, cleared in the one that
     * leaves it, served only to the phone holding the payment's handle (#110).
     */
    formValues: jsonb('form_values').$type<Record<string, unknown>>(),
    /** When the provider drops the hold uncaptured, as the provider reports it. */
    captureBefore: timestamp('capture_before', { withTimezone: true }),
    /** The fiscal receipt's number and the fiscal memory's, once the close or a read shows them. */
    receiptNumber: text('receipt_number'),
    fiscalMemoryNumber: text('fiscal_memory_number'),
    /** Dispute evidence read from the provider at capture: the bank's check and its code. */
    threeDsResult: text('three_ds_result'),
    authorisationCode: text('authorisation_code'),
    /**
     * When the venue's paper receipt became one to bring (#200): set at capture, whenever no
     * electronic receipt was sent (the receipt number is shown when the POS gave one). Null for any
     * other payment.
     */
    receiptToBringAt: timestamp('receipt_to_bring_at', { withTimezone: true }),
    /** When staff marked the paper receipt Brought, and the account that did (the shared device's own, or a person). */
    receiptBroughtAt: timestamp('receipt_brought_at', { withTimezone: true }),
    receiptBroughtBy: text('receipt_brought_by'),
    /**
     * *Backend*: the guest's email for the venue's electronic receipt (D127, #186), kept only until
     * the close: a trigger erases it in the update that leaves `PAYMENT_EMAIL_STATES` (the close,
     * a cancel, any final state), the check refuses it anywhere else, and a job erases it once the
     * payment is older than any payment can take. Never in a log, an event, a Log entry, a step or
     * a provider's metadata; never read by the guest page.
     */
    receiptEmail: text('receipt_email'),
    /**
     * When the bill's items this payment took were proven back on the guests' table (D213, #1290),
     * for a payment whose venue removed Restro at the provider: as it ended, or by a later reading
     * once staff moved them (`payment.lines_back`). Null until then and on every other payment. It
     * frees the lines and the advance of a `not_charged` payment only: an `outcome_unknown` one
     * keeps both, set or not. Written before the state or after it.
     */
    linesBackAt: timestamp('lines_back_at', { withTimezone: true }),
    /** When it reached a final state. */
    settledAt: timestamp('settled_at', { withTimezone: true }),
    /** Set when it is final: 18 months on (D122 §8, D127 4.2); the purge only compares it. */
    retainUntil: timestamp('retain_until', { withTimezone: true }),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('payments_tenant_id_id_unique').on(t.tenantId, t.id),
    unique('payments_tenant_id_action_id_unique').on(t.tenantId, t.actionId),
    unique('payments_handle_hash_unique').on(t.handleHash),
    venueFk('payments', t),
    tableFk('payments', t),
    foreignKey({
      name: 'payments_sitting_fk',
      columns: [t.tenantId, t.sittingId],
      foreignColumns: [sittings.tenantId, sittings.id],
    }),
    foreignKey({
      name: 'payments_reservation_fk',
      columns: [t.tenantId, t.reservationId],
      foreignColumns: [reservations.tenantId, reservations.id],
    }),
    foreignKey({
      name: 'payments_advance_reservation_fk',
      columns: [t.tenantId, t.advanceReservationId],
      foreignColumns: [reservations.tenantId, reservations.id],
    }),
    foreignKey({
      name: 'payments_song_request_fk',
      columns: [t.tenantId, t.songRequestId],
      foreignColumns: [songRequests.tenantId, songRequests.id],
    }),
    foreignKey({
      name: 'payments_bar_fk',
      columns: [t.tenantId, t.barId],
      foreignColumns: [bars.tenantId, bars.id],
    }),
    foreignKey({
      name: 'payments_sent_order_fk',
      columns: [t.tenantId, t.sentOrderId],
      foreignColumns: [sentOrders.tenantId, sentOrders.id],
    }),
    foreignKey({
      name: 'payments_payment_table_fk',
      columns: [t.tenantId, t.paymentTableId],
      foreignColumns: [venueTables.tenantId, venueTables.id],
    }),
    // A provider's payment belongs to one payment of ours.
    uniqueIndex('payments_provider_payment_unique')
      .on(t.providerKind, t.providerPaymentRef)
      .where(sql`${t.providerPaymentRef} is not null`),
    // The recovery job, and "Being paid" on the table's state: payments that are not final.
    index('payments_open_idx').on(t.venueId, t.state).where(sql`${t.settledAt} is null`),
    index('payments_table_id_created_at_idx').on(t.tableId, t.createdAt.desc()),
    // One night's payments, and the staff screens' small question (#1296): the night's and those
    // changed in the last day. Both are arms of one `or`: without either, every payment is read.
    index('payments_venue_id_service_date_idx').on(t.venueId, t.serviceDate),
    index('payments_venue_id_updated_at_idx').on(t.venueId, t.updatedAt),
    // A reservation's prepayments (#582): the booking's sheet and its Confirm and Decline.
    index('payments_reservation_id_idx')
      .on(t.reservationId)
      .where(sql`${t.reservationId} is not null`),
    // One deduction per reservation (D181, #682): the payment that claimed its credit, until it is
    // released or stranded without a close, or `not_charged` with its items proven back (D213). Two
    // phones claiming one credit: the second fails here. Core states the same rule
    // (`advanceHeld`, reservations/money.ts).
    uniqueIndex('payments_advance_reservation_unique')
      .on(t.advanceReservationId)
      .where(
        sql`${t.advanceReservationId} is not null and ${t.state} not in ('released', 'stranded') and not (${t.state} = 'not_charged' and ${t.linesBackAt} is not null)`,
      ),
    // One song request's payments (#521): the capture at the play-mark, and every release.
    index('payments_song_request_id_idx')
      .on(t.songRequestId)
      .where(sql`${t.songRequestId} is not null`),
    index('payments_retain_until_idx').on(t.retainUntil),
    // "Bring the receipt" on Tonight and the end of night: the receipts not marked Brought (#200).
    index('payments_receipt_open_idx')
      .on(t.venueId, t.serviceDate)
      .where(sql`${t.receiptToBringAt} is not null and ${t.receiptBroughtAt} is null`),
    check('payments_id_format', sql`${t.id} ~ '^py_[0-9A-Za-z]+$'`),
    check('payments_kind', sql`${t.kind} in ${sqlWords(PAYMENT_KINDS)}`),
    // A table's payment has its table and sitting and neither a reservation nor a song request; a
    // prepayment has its reservation alone; a song request's `song_supports` row has its request
    // alone (#582, D136 12.1; #521, D163).
    check(
      'payments_table_or_reservation',
      sql`case when ${t.kind} = 'prepayment' then ${t.reservationId} is not null and ${t.songRequestId} is null and ${t.tableId} is null and ${t.sittingId} is null when ${t.kind} = 'song_request' then ${t.songRequestId} is not null and ${t.reservationId} is null and ${t.tableId} is null and ${t.sittingId} is null else ${t.reservationId} is null and ${t.songRequestId} is null and ${t.tableId} is not null and ${t.sittingId} is not null end`,
    ),
    check(
      'payments_reservation_id_format',
      sql`${t.reservationId} is null or ${t.reservationId} ~ '^rv_[0-9A-Za-z]+$'`,
    ),
    check(
      'payments_song_request_id_format',
      sql`${t.songRequestId} is null or ${t.songRequestId} ~ '^sq_[0-9A-Za-z]+$'`,
    ),
    check('payments_state', sql`${t.state} in ${sqlWords(PAYMENT_STATES)}`),
    check(
      'payments_pay_first_sent_order',
      sql`(${t.kind} = 'pay_first') = (${t.sentOrderId} is not null)`,
    ),
    check('payments_reason', sql`${t.reason} is null or ${t.reason} ~ ${NAME_PATTERN}`),
    check('payments_handle_hash', sql`${t.handleHash} ~ '^[0-9a-f]{64}$'`),
    check('payments_action_id', sql`${t.actionId} is null or ${t.actionId} ~ ${NAME_PATTERN}`),
    check(
      'payments_amounts',
      sql`${t.tipMinor} >= 0 and (${t.amountMinor} is null or ${t.amountMinor} >= ${t.tipMinor})`,
    ),
    // An advance is a table's bill's (D181): an on-bill payment's, with its reservation.
    check(
      'payments_advance',
      sql`${t.advanceMinor} >= 0 and (${t.advanceMinor} = 0) = (${t.advanceReservationId} is null) and (${t.advanceMinor} = 0 or ${t.kind} = 'on_bill') and (${t.advanceReservationId} is null or ${t.advanceReservationId} ~ '^rv_[0-9A-Za-z]+$')`,
    ),
    check(
      'payments_captured_minor',
      sql`${t.capturedMinor} is null or (${t.amountMinor} is not null and ${t.capturedMinor} between 0 and ${t.amountMinor})`,
    ),
    check(
      'payments_refunded_minor',
      sql`${t.refundedMinor} >= 0 and ${t.refundedMinor} <= coalesce(${t.capturedMinor}, 0)`,
    ),
    check(
      'payments_dispute',
      sql`${t.dispute} is null or ${t.dispute} in ${sqlWords(PAYMENT_DISPUTE_STATES)}`,
    ),
    check(
      'payments_dispute_times',
      sql`(${t.disputeClosedAt} is null or ${t.disputeOpenedAt} is not null) and (${t.disputeDueAt} is null or ${t.disputeOpenedAt} is not null)`,
    ),
    check('payments_currency', sql`${t.currency} ~ '^[A-Z]{3}$'`),
    check('payments_provider_kind', sql`${t.providerKind} ~ ${PROVIDER_KIND_PATTERN}`),
    check(
      'payments_provider_payment_ref',
      sql`${t.providerPaymentRef} is null or ${t.providerPaymentRef} ~ ${PROVIDER_REF_PATTERN}`,
    ),
    check(
      'payments_provider_account_ref',
      sql`${t.providerAccountRef} is null or ${t.providerAccountRef} ~ ${PROVIDER_REF_PATTERN}`,
    ),
    check(
      'payments_fiscal_numbers',
      sql`(${t.receiptNumber} is null or char_length(${t.receiptNumber}) between 1 and 64) and (${t.fiscalMemoryNumber} is null or char_length(${t.fiscalMemoryNumber}) between 1 and 64)`,
    ),
    check(
      'payments_evidence',
      sql`(${t.threeDsResult} is null or ${t.threeDsResult} ~ ${NAME_PATTERN}) and (${t.authorisationCode} is null or char_length(${t.authorisationCode}) between 1 and 64)`,
    ),
    check(
      'payments_receipt_brought',
      sql`(${t.receiptBroughtAt} is null) = (${t.receiptBroughtBy} is null) and (${t.receiptBroughtAt} is null or ${t.receiptToBringAt} is not null) and (${t.receiptBroughtBy} is null or ${t.receiptBroughtBy} ~ ${SERVICE_ACTOR_PATTERN}) and (${t.receiptToBringAt} is null or ${t.state} = 'captured')`,
    ),
    check(
      'payments_receipt_email',
      sql`${t.receiptEmail} is null or (char_length(${t.receiptEmail}) between 3 and 254 and ${t.state} in ${sqlWords(PAYMENT_EMAIL_STATES)})`,
    ),
    check(
      'payments_form_values',
      sql`${t.formValues} is null or (${t.state} = 'awaiting_guest' and jsonb_typeof(${t.formValues}) = 'object')`,
    ),
    // Only a table's payment has items to put back (D213).
    check(
      'payments_lines_back',
      sql`${t.linesBackAt} is null or ${t.kind} in ${sqlWords(TABLE_PAYMENT_KINDS)}`,
    ),
    check(
      'payments_settled',
      sql`(${t.settledAt} is not null) = (${t.state} in ${sqlWords(PAYMENT_FINAL_STATES)})`,
    ),
    // A group payment (D160 §3): on a bill only, with no card or email of its own.
    check(
      'payments_group',
      sql`${t.sharedMinor} is null or (${t.sharedMinor} > 0 and ${t.kind} = 'on_bill' and ${t.providerPaymentRef} is null and ${t.formValues} is null and ${t.receiptEmail} is null)`,
    ),
    check(
      'payments_gathering_ends_at',
      sql`${t.gatheringEndsAt} is null or ${t.sharedMinor} is not null`,
    ),
    ...provenanceChecks('payments', t),
  ],
)

/**
 * One refund the venue made in its provider's dashboard, as Restro read it back (#222, #261; D122
 * §8): one row per provider refund, matched by the provider's id (`provider_refund_ref`), with its
 * amount, when it was seen and on which service day. The storno is the venue's own work at the
 * till: "Storno done" records who and when (`storno_at`, `storno_by`). A refund the provider says
 * did not go through marks its row `failed_at`. Written only by `payment.observe` and the storno
 * commands; goes with its payment when the payment is purged.
 *
 * A row from before migration 0044 has no id: one row per rise of the old refund total. The first
 * reading by id gives it the id of the refund of its amount, if there is one (`reconcileRefunds`).
 */
export const paymentRefunds = restro.table(
  'payment_refunds',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    paymentId: text('payment_id').notNull(),
    /** *Backend*: the provider's id of this refund; null on a row from before migration 0044. */
    providerRefundRef: text('provider_refund_ref'),
    /** The refund's amount in minor units (rule 8); on an older row, the rise it was read as. */
    amountMinor: bigint('amount_minor', { mode: 'number' }).notNull(),
    /** When Restro first read it. */
    seenAt: timestamp('seen_at', { withTimezone: true }).notNull().defaultNow(),
    /** The venue's service day it was seen on. */
    serviceDate: date('service_date', { mode: 'string' }).notNull(),
    /** Set when the provider says the refund did not go through. */
    failedAt: timestamp('failed_at', { withTimezone: true }),
    /**
     * When a reading first found that the provider holds the refund: asked for, not made yet
     * (#1398). Empty again once the provider says it is made or that it failed. The refund still
     * counts in `payments.refunded_minor`, which decides money; what people are told was refunded
     * leaves it out (`refundsHeldSql`). One that ended as not known keeps it, or is given it with
     * `unknown_at`: its amount is in that total (#1412). Null on a row from before migration 0108
     * too, which says only that no reading found it held.
     */
    pendingAt: timestamp('pending_at', { withTimezone: true }),
    /** When staff said the storno was made at the till, and the account that said so. */
    stornoAt: timestamp('storno_at', { withTimezone: true }),
    stornoBy: text('storno_by'),
    /**
     * How the refund came to be (the 11-18 refund decision, 148): `provider`, the venue made it in
     * its own dashboard and Restro read it back; `line`, staff marked a paid line "Not served" and
     * Restro sent it. A `line` row is written first, with the staff's actor, and is the worker's job:
     * it has no provider id until `refundLine` answers. `share_ended` (D202, #1068): a group
     * payment ended before its close (its time ran out, or staff cancelled it, while one guest's
     * card was being replaced), and the whole of one card's capture goes back; no receipt printed,
     * so no storno is due. Written first like a `line` row, through the same worker step.
     */
    origin: text('origin').notNull().default('provider'),
    /** The payment line (`payment_lines.position`) a `line` refund is for; null otherwise. */
    linePosition: integer('line_position'),
    /**
     * When Restro read a refund of its own (`line`, `share_ended`) back in the provider's list as
     * made, neither failed nor held (`pending_at`): the guest's bill says "refunded" only from then
     * (D72). Null for a `provider` row, which is read by definition.
     */
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    /**
     * The guest's card of a group payment this refund went to (`payment_holds`, #546): one row per
     * card, each its own idempotency key. Null on a payment with one card.
     */
    holdId: text('hold_id'),
    /**
     * When Restro recorded that nobody knows whether this refund went through: a call of it had no
     * answer and the venue then removed Restro at the account (#1290); or the provider has it, and
     * Restro can't follow it any more, because the venue removed Restro there or the provider's
     * complete list doesn't hold it (#1412). One the provider named keeps its `pending_at`; where a
     * reading shows it held again, that is the later of the two. What is known since is the
     * person's answer below, or the provider's own word (`confirmed_at`, `failed_at`).
     */
    unknownAt: timestamp('unknown_at', { withTimezone: true }),
    /**
     * What a person found out about a refund whose result isn't known: `refunded` or
     * `not_refunded`, when, and who. Never the provider's confirmation (`confirmed_at` stays null).
     * `not_refunded` sets `failed_at` too, so the row stands as a refund that did not go through
     * everywhere. Taken back, all three are null again; the Log keeps every step.
     */
    answer: text('answer'),
    answeredAt: timestamp('answered_at', { withTimezone: true }),
    answeredBy: text('answered_by'),
    /**
     * When a person said that no receipt was printed for the money given back, and who (#1290). It
     * counts only while Restro itself doesn't know (`receiptNotKnown`): a receipt known later asks
     * for the storno again.
     */
    noReceiptAt: timestamp('no_receipt_at', { withTimezone: true }),
    noReceiptBy: text('no_receipt_by'),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('payment_refunds_tenant_id_id_unique').on(t.tenantId, t.id),
    // A line is refunded once: a second row for it only after the first did not go through.
    uniqueIndex('payment_refunds_line_unique')
      .on(t.paymentId, t.linePosition)
      .where(sql`${t.origin} = 'line' and ${t.failedAt} is null and ${t.holdId} is null`),
    // On a group payment, once per line per card: no card is refunded twice for one line (#546).
    uniqueIndex('payment_refunds_line_hold_unique')
      .on(t.paymentId, t.linePosition, t.holdId)
      .where(sql`${t.origin} = 'line' and ${t.failedAt} is null and ${t.holdId} is not null`),
    // A card of this very payment, never another payment's.
    foreignKey({
      name: 'payment_refunds_hold_fk',
      columns: [t.tenantId, t.paymentId, t.holdId],
      foreignColumns: [paymentHolds.tenantId, paymentHolds.paymentId, paymentHolds.id],
    }),
    // A card's capture given back whole when its group payment ended before the close (D202,
    // #1068): once per card while it stands, and only on a card of a group payment.
    uniqueIndex('payment_refunds_share_ended_unique')
      .on(t.paymentId, t.holdId)
      .where(sql`${t.origin} = 'share_ended' and ${t.failedAt} is null`),
    check('payment_refunds_origin', sql`${t.origin} in ('provider', 'line', 'share_ended')`),
    check(
      'payment_refunds_share_ended',
      sql`${t.origin} <> 'share_ended' or ${t.holdId} is not null`,
    ),
    check(
      'payment_refunds_line',
      sql`(${t.origin} = 'line') = (${t.linePosition} is not null) and (${t.linePosition} is null or ${t.linePosition} >= 1) and (${t.confirmedAt} is null or ${t.origin} in ('line', 'share_ended'))`,
    ),
    venueFk('payment_refunds', t),
    foreignKey({
      name: 'payment_refunds_payment_fk',
      columns: [t.tenantId, t.paymentId],
      foreignColumns: [payments.tenantId, payments.id],
    }),
    index('payment_refunds_payment_idx').on(t.paymentId, t.seenAt),
    // One row per provider refund: a reading repeated, or two at once, can't make a second.
    uniqueIndex('payment_refunds_provider_ref_unique')
      .on(t.paymentId, t.providerRefundRef)
      .where(sql`${t.providerRefundRef} is not null`),
    // Tonight's storno to-dos: the refunds still waiting for a storno, whatever their day.
    index('payment_refunds_open_idx')
      .on(t.venueId, t.seenAt)
      .where(sql`${t.stornoAt} is null and ${t.failedAt} is null`),
    // The refunds the provider holds, longest held first: looked for every minute (#1398).
    index('payment_refunds_held_idx')
      .on(t.tenantId, t.pendingAt, t.id)
      .where(sql`${t.pendingAt} is not null`),
    index('payment_refunds_day_idx').on(t.venueId, t.serviceDate),
    check('payment_refunds_id_format', sql`${t.id} ~ '^rf_[0-9A-Za-z]+$'`),
    check('payment_refunds_amount', sql`${t.amountMinor} > 0`),
    check(
      'payment_refunds_provider_ref',
      sql`${t.providerRefundRef} is null or ${t.providerRefundRef} ~ ${PROVIDER_REF_PATTERN}`,
    ),
    check(
      'payment_refunds_storno',
      sql`(${t.stornoAt} is null) = (${t.stornoBy} is null) and (${t.stornoBy} is null or ${t.stornoBy} ~ ${SERVICE_ACTOR_PATTERN})`,
    ),
    // A refund made outside Restro is on record only as the provider's list showed it, so one that is
    // not known has the provider's id (#1412).
    check(
      'payment_refunds_unknown',
      sql`${t.unknownAt} is null or ${t.origin} in ('line', 'share_ended') or ${t.providerRefundRef} is not null`,
    ),
    // An answer only to a refund whose result isn't known, whole or not at all; "not refunded"
    // stands as failed until the provider itself names the refund: then its word decides.
    check(
      'payment_refunds_answer',
      sql`(${t.answer} is null) = (${t.answeredAt} is null) and (${t.answer} is null) = (${t.answeredBy} is null) and (${t.answer} is null or (${t.unknownAt} is not null and ${t.answer} in ('refunded', 'not_refunded') and ${t.answeredBy} ~ ${SERVICE_ACTOR_PATTERN})) and (${t.answer} is distinct from 'not_refunded' or ${t.failedAt} is not null or ${t.providerRefundRef} is not null)`,
    ),
    check(
      'payment_refunds_no_receipt',
      sql`(${t.noReceiptAt} is null) = (${t.noReceiptBy} is null) and (${t.noReceiptBy} is null or ${t.noReceiptBy} ~ ${SERVICE_ACTOR_PATTERN})`,
    ),
    ...provenanceChecks('payment_refunds', t),
  ],
)

/**
 * One picked line of a payment: what the guest saw and confirmed, and the POS line it is
 * (backend only). Written when the payment is priced; the last check compares the POS against it.
 */
export const paymentLines = restro.table(
  'payment_lines',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    paymentId: text('payment_id').notNull(),
    /**
     * The table whose bill the line is on (D160 §2): the payment's own table, or another table of
     * its linked group when one payment covers several. The worker isolates each table's lines on
     * its own, and an undo puts a line back here.
     */
    tableId: text('table_id').notNull(),
    /** The line's place in the payment, from 1. */
    position: integer('position').notNull(),
    /** *Backend*: the POS line reference (rule 3); null for a pay-first line until entered. */
    posLineRef: text('pos_line_ref'),
    /** The quantity picked, an exact decimal (rule 8: never a float). */
    quantity: numeric('quantity', { precision: 21, scale: 6 }).notNull(),
    /** The POS's own amount for that quantity, never price × quantity (D127 3.2). */
    posAmountMinor: bigint('pos_amount_minor', { mode: 'number' }).notNull(),
    /** The name the guest saw (one language, as picked at pricing): the record of what was shown. */
    displayName: text('display_name').notNull(),
    /**
     * The line's name in every language of the menu (a `LocalizedText`), so each phone shows it in
     * its guest's language (#197); null is "Other item", worded by the shell (D75).
     */
    name: jsonb('name').$type<Record<string, string> | null>(),
    /**
     * What the POS closed this line for (#197): set by the last check from the lines it matched on
     * the payment table, at the POS's own amount, so the lines paid plus the tip are what was
     * captured. Null until checked, and for a line the POS dropped (a voided one): such a line was
     * not paid and is never shown as paid.
     */
    closedMinor: bigint('closed_minor', { mode: 'number' }),
    /** The quantity the POS closed (a pay-first round's line may close for fewer); set with `closed_minor`. */
    closedQuantity: numeric('closed_quantity', { precision: 21, scale: 6 }),
    /**
     * True while its payment claims it; the database clears it when the payment ends (`captured`,
     * `released`, `stranded` or `capture_failed`), and when a `not_charged` one's items are proven
     * back (`payments.lines_back_at`, D213). An `unconfirmed` payment is settled but has not
     * ended: a manager's answer can still capture its card, so its lines stay claimed (0043). An
     * `outcome_unknown` one's stay claimed for good: its card may have been charged. A POS
     * line is in one open payment at a time (D127 5.2): the unique index below refuses a second.
     */
    open: boolean('open').notNull().default(true),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'payment_lines_pk', columns: [t.tenantId, t.paymentId, t.position] }),
    venueFk('payment_lines', t),
    tableFk('payment_lines', t),
    foreignKey({
      name: 'payment_lines_payment_fk',
      columns: [t.tenantId, t.paymentId],
      foreignColumns: [payments.tenantId, payments.id],
    }),
    // "Being paid" per line: the POS lines in a venue's payments.
    index('payment_lines_pos_line_ref_idx')
      .on(t.venueId, t.posLineRef)
      .where(sql`${t.posLineRef} is not null`),
    // "Being paid" and the open payments per table, for a payment that covers several tables.
    index('payment_lines_open_table_idx').on(t.tenantId, t.tableId).where(sql`${t.open}`),
    // The staff screens' small question (#1296): the lines changed in the last day.
    index('payment_lines_venue_id_updated_at_idx').on(t.venueId, t.updatedAt),
    uniqueIndex('payment_lines_open_line_unique')
      .on(t.tenantId, t.venueId, t.posLineRef)
      .where(sql`${t.open} and ${t.posLineRef} is not null`),
    check('payment_lines_position', sql`${t.position} >= 1`),
    check('payment_lines_quantity', sql`${t.quantity} > 0`),
    check(
      'payment_lines_closed',
      sql`(${t.closedMinor} is null) = (${t.closedQuantity} is null) and (${t.closedQuantity} is null or ${t.closedQuantity} > 0)`,
    ),
    check(
      'payment_lines_name',
      sql`${t.name} is null or (jsonb_typeof(${t.name}) = 'object' and ${t.name} <> '{}'::jsonb)`,
    ),
    check(
      'payment_lines_pos_line_ref',
      sql`${t.posLineRef} is null or char_length(${t.posLineRef}) between 1 and 255`,
    ),
    check('payment_lines_display_name', sql`char_length(${t.displayName}) between 1 and 200`),
    ...provenanceChecks('payment_lines', t),
  ],
)

/**
 * One guest's card in a group payment (`ph_`; D160 §3, #543): the amount that guest typed, their
 * own tip and their own provider payment, held by manual capture. The payment closes once, with one
 * card payment per held card on one receipt, and every hold is captured on proof of the close.
 * Written only by `applyService`; goes with its payment when the payment is purged.
 */
export const paymentHolds = restro.table(
  'payment_holds',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    paymentId: text('payment_id').notNull(),
    state: text('state').notNull(),
    /** Why it was released or refused, a code from core's list (e.g. `withdrawn`); null otherwise. */
    reason: text('reason'),
    /** The sha-256 of this guest's hold handle; the handle itself is never stored. */
    handleHash: text('handle_hash').notNull(),
    /** The phone's action id (idempotency); cleared at the end of the service day. */
    actionId: text('action_id'),
    /** The total held on this card: the guest's part of the shared amount plus their tip. */
    amountMinor: bigint('amount_minor', { mode: 'number' }).notNull(),
    /** The tip inside the amount; 0 for none (D160 2.6). */
    tipMinor: bigint('tip_minor', { mode: 'number' }).notNull().default(0),
    /** What was captured, once captured: never above the amount held. */
    capturedMinor: bigint('captured_minor', { mode: 'number' }),
    /**
     * What the provider lists as refunded on this card, as read back (`payment.observe`, #546):
     * never above what was captured. The payment's `refunded_minor` is the sum over the cards that
     * its receipt covers: not over one charged after it was let go, nor over any card of a share
     * that ended without closing its bill (#1290).
     */
    refundedMinor: bigint('refunded_minor', { mode: 'number' }).notNull().default(0),
    /** ISO 4217, upper case: the payment's. */
    currency: text('currency').notNull(),
    providerKind: text('provider_kind').notNull(),
    /** *Backend*: the provider's id of this hold's payment. */
    providerPaymentRef: text('provider_payment_ref'),
    /**
     * *Backend*: the provider's id of the venue account this card's hold was asked at, as
     * `payments.provider_account_ref` (D213, #1290). Null for good on a hold asked before this was
     * recorded, whose payment is never closed on a guess.
     */
    providerAccountRef: text('provider_account_ref'),
    /**
     * *Backend*: what this guest's card form needs, only while `awaiting_guest`, served only to the
     * phone holding the hold's handle (as `payments.form_values`, #110).
     */
    formValues: jsonb('form_values').$type<Record<string, unknown>>(),
    /** The phone must confirm the card by then (design §6), extended while the bank asks. */
    confirmBy: timestamp('confirm_by', { withTimezone: true }),
    /** When the provider drops the hold uncaptured, as the provider reports it. */
    captureBefore: timestamp('capture_before', { withTimezone: true }),
    /** Dispute evidence read from the provider at capture: the bank's check and its code. */
    threeDsResult: text('three_ds_result'),
    authorisationCode: text('authorisation_code'),
    /** When it reached a final state. */
    settledAt: timestamp('settled_at', { withTimezone: true }),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('payment_holds_tenant_id_id_unique').on(t.tenantId, t.id),
    unique('payment_holds_tenant_id_action_id_unique').on(t.tenantId, t.actionId),
    // What a refund row's card points at: a hold of that refund's own payment (#546).
    unique('payment_holds_tenant_payment_id_unique').on(t.tenantId, t.paymentId, t.id),
    unique('payment_holds_handle_hash_unique').on(t.handleHash),
    venueFk('payment_holds', t),
    foreignKey({
      name: 'payment_holds_payment_fk',
      columns: [t.tenantId, t.paymentId],
      foreignColumns: [payments.tenantId, payments.id],
    }),
    // A provider's payment belongs to one hold of ours.
    uniqueIndex('payment_holds_provider_payment_unique')
      .on(t.providerKind, t.providerPaymentRef)
      .where(sql`${t.providerPaymentRef} is not null`),
    index('payment_holds_payment_idx').on(t.tenantId, t.paymentId),
    check('payment_holds_id_format', sql`${t.id} ~ '^ph_[0-9A-Za-z]+$'`),
    check('payment_holds_state', sql`${t.state} in ${sqlWords(PAYMENT_HOLD_STATES)}`),
    check('payment_holds_reason', sql`${t.reason} is null or ${t.reason} ~ ${NAME_PATTERN}`),
    check('payment_holds_handle_hash', sql`${t.handleHash} ~ '^[0-9a-f]{64}$'`),
    check('payment_holds_action_id', sql`${t.actionId} is null or ${t.actionId} ~ ${NAME_PATTERN}`),
    check('payment_holds_amounts', sql`${t.tipMinor} >= 0 and ${t.amountMinor} > ${t.tipMinor}`),
    check(
      'payment_holds_captured_minor',
      sql`${t.capturedMinor} is null or ${t.capturedMinor} between 0 and ${t.amountMinor}`,
    ),
    check(
      'payment_holds_refunded_minor',
      sql`${t.refundedMinor} >= 0 and ${t.refundedMinor} <= coalesce(${t.capturedMinor}, 0)`,
    ),
    check('payment_holds_currency', sql`${t.currency} ~ '^[A-Z]{3}$'`),
    check('payment_holds_provider_kind', sql`${t.providerKind} ~ ${PROVIDER_KIND_PATTERN}`),
    check(
      'payment_holds_provider_payment_ref',
      sql`${t.providerPaymentRef} is null or ${t.providerPaymentRef} ~ ${PROVIDER_REF_PATTERN}`,
    ),
    check(
      'payment_holds_provider_account_ref',
      sql`${t.providerAccountRef} is null or ${t.providerAccountRef} ~ ${PROVIDER_REF_PATTERN}`,
    ),
    check(
      'payment_holds_form_values',
      sql`${t.formValues} is null or (${t.state} = 'awaiting_guest' and jsonb_typeof(${t.formValues}) = 'object')`,
    ),
    check(
      'payment_holds_evidence',
      sql`(${t.threeDsResult} is null or ${t.threeDsResult} ~ ${NAME_PATTERN}) and (${t.authorisationCode} is null or char_length(${t.authorisationCode}) between 1 and 64)`,
    ),
    check(
      'payment_holds_settled',
      sql`(${t.settledAt} is not null) = (${t.state} in ${sqlWords(PAYMENT_HOLD_FINAL_STATES)})`,
    ),
    ...provenanceChecks('payment_holds', t),
  ],
)

/**
 * One POS or provider write of a payment, append-only (D127 3.9): recorded `attempting` before the
 * call, then a new row with the outcome. The recovery job resumes from the last one.
 */
export const paymentSteps = restro.table(
  'payment_steps',
  {
    seq: bigint('seq', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    paymentId: text('payment_id').notNull(),
    /** The guest's hold a provider step of a group payment is for (#543); null otherwise. */
    holdId: text('hold_id'),
    /** The call, e.g. `createHold`, `isolateLines`, `payAndClose`, `capture`. */
    step: text('step').notNull(),
    outcome: text('outcome').notNull(),
    /**
     * The connector's or provider's answer in short: a code, never a raw response. *Backend*: on a
     * `payAndClose` or `closePaymentBill` `attempting` row, the POS reference of the bill it closes, and
     * on an `undoIsolate` one, of the bill it moves the lines back from (rule 3; #1465); on a
     * `closeEmptyBill` one, our id of the bill it closes; on an
     * `isolateLines` one, `part_of_line` and the positions of the payment's lines the move took only
     * part of (`part_of_line_1_3`; none named means every line, #1442); on a
     * `linesLeft` row, our id of the payment table the lines were left on (#1290).
     */
    answer: text('answer'),
    /** The idempotency key the call carried. */
    idempotencyKey: text('idempotency_key'),
    /**
     * *Backend*: the lines read on the payment table (POS references, quantities, amounts; rule 3),
     * so a later run can prove them back on the real table: on an `undoIsolate` `attempting` row,
     * before the move back (#153), and on a `linesLeft` row, left there by a payment that ended
     * `not_charged` (#1290). Null on every other row.
     */
    lines: jsonb('lines'),
    /**
     * On a `stopCapture` row, the Log entry (`log_entries.seq`) of what stopped the payment
     * (#1290): the first cause, which its ending points at too. Null on every other row, and when
     * no entry said why. No foreign key: that entry may be erased by age before this row is.
     */
    causeSeq: bigint('cause_seq', { mode: 'number' }),
    /**
     * *Backend*: the provider's own id of the call this row is the answer to (#1290), so that the
     * provider's support can find it. Null on an `attempting` row, on a POS's or Restro's own step,
     * and where the call got no answer. No screen, file, alert or log line carries it.
     */
    requestId: text('request_id'),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    ...serviceProvenance(),
  },
  (t) => [
    venueFk('payment_steps', t),
    foreignKey({
      name: 'payment_steps_payment_fk',
      columns: [t.tenantId, t.paymentId],
      foreignColumns: [payments.tenantId, payments.id],
    }),
    foreignKey({
      name: 'payment_steps_hold_fk',
      columns: [t.tenantId, t.holdId],
      foreignColumns: [paymentHolds.tenantId, paymentHolds.id],
    }),
    index('payment_steps_payment_id_seq_idx').on(t.paymentId, t.seq.desc()),
    // What one Log entry stopped (#1290).
    index('payment_steps_cause_seq_idx')
      .on(t.causeSeq, t.seq)
      .where(sql`${t.causeSeq} is not null`),
    check('payment_steps_step', sql`${t.step} ~ ${NAME_PATTERN}`),
    check('payment_steps_outcome', sql`${t.outcome} in ${sqlWords(PAYMENT_STEP_OUTCOMES)}`),
    check(
      'payment_steps_answer',
      sql`${t.answer} is null or char_length(${t.answer}) between 1 and 500`,
    ),
    check(
      'payment_steps_idempotency_key',
      sql`${t.idempotencyKey} is null or ${t.idempotencyKey} ~ ${PROVIDER_REF_PATTERN}`,
    ),
    // `PaymentStepLinesSchema` as far as SQL goes: on a move back's `attempting` row and on
    // what a `not_charged` payment left (`linesLeft`, #1290) only, 1 to 500 lines, each a POS
    // reference, a decimal quantity and a whole amount.
    check(
      'payment_steps_lines',
      sql`${t.lines} is null or (((${t.step} = 'undoIsolate' and ${t.outcome} = 'attempting')
          or (${t.step} = 'linesLeft' and ${t.outcome} = 'done'))
        and case when jsonb_typeof(${t.lines}) = 'array'
          then jsonb_array_length(${t.lines}) between 1 and 500
            and not jsonb_path_exists(${t.lines}, ${PAYMENT_STEP_LINE_INVALID})
          else false end)`,
    ),
    // An answer's id, never one of a call still being made.
    check(
      'payment_steps_request_id',
      sql`${t.requestId} is null or (${t.outcome} <> 'attempting' and ${t.requestId} ~ '^req_[A-Za-z0-9]{1,64}$')`,
    ),
    ...provenanceChecks('payment_steps', t),
  ],
)

/**
 * A venue's payment account at its provider (D125 §The venue's side; #109 writes it): which
 * provider, the account (backend only), and the connection as last read. The provider-side checks
 * of D125 2.3 are stored as read; the till-side ones (the card payment type, marked payment
 * tables) come from the venue's own data when the settings show what's missing.
 */
export const paymentAccounts = restro.table(
  'payment_accounts',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    providerKind: text('provider_kind').notNull(),
    /** *Backend*: the provider's id of the venue's account; null until the provider made one. */
    accountRef: text('account_ref'),
    /** The account's name as the provider shows it, for "Connected" in the settings. */
    accountName: text('account_name'),
    state: text('state').notNull(),
    /** The provider-side checks as last read (D125 2.3); core checks the keys with Zod. */
    checks: jsonb('checks').$type<Record<string, unknown>>().notNull().default({}),
    checkedAt: timestamp('checked_at', { withTimezone: true }),
    connectedAt: timestamp('connected_at', { withTimezone: true }),
    /**
     * Since when the provider's breaker pauses paying in the app at the venue (#112, D127 3.8), or
     * null while paying flows. Ordering never stops for it.
     */
    payingPausedAt: timestamp('paying_paused_at', { withTimezone: true }),
    /**
     * The Log entry (`log_entries.seq`) that says why paying is paused now (#1290), which each
     * payment stopped by the pause points at; null for a pause that began before the link existed.
     * Read only while `paying_paused_at` is set. A lost account's entry is kept with its reason, in
     * `checks`.
     */
    payingPausedSeq: bigint('paying_paused_seq', { mode: 'number' }),
    /**
     * Since when Restro's own refunds ("Not served", `refundLine`) are stopped at the venue, or null
     * while they flow: a refund made with Restro's key that has no row of ours stopped them (a leaked
     * key or a bug, never a busy night), and an owner switches them back on (the 11-18 refund
     * decision, 148). A refund staff already confirmed is never held back by it.
     */
    refundRouteOffAt: timestamp('refund_route_off_at', { withTimezone: true }),
    /** Why it was stopped: `stray` (a refund made with Restro's key that has no row of ours). */
    refundRouteOffReason: text('refund_route_off_reason'),
    /** The breaker's state (core's `BreakerStateSchema`), so a restarted worker restores it. */
    breaker: jsonb('breaker').$type<Record<string, unknown>>(),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'payment_accounts_pk', columns: [t.tenantId, t.venueId] }),
    check(
      'payment_accounts_breaker',
      sql`${t.breaker} is null or jsonb_typeof(${t.breaker}) = 'object'`,
    ),
    venueFk('payment_accounts', t),
    // A notice names the account and the worker finds its venue by it: an account is one venue's.
    uniqueIndex('payment_accounts_account_unique')
      .on(t.providerKind, t.accountRef)
      .where(sql`${t.accountRef} is not null`),
    check('payment_accounts_provider_kind', sql`${t.providerKind} ~ ${PROVIDER_KIND_PATTERN}`),
    check(
      'payment_accounts_account_ref',
      sql`${t.accountRef} is null or ${t.accountRef} ~ ${PROVIDER_REF_PATTERN}`,
    ),
    check(
      'payment_accounts_account_name',
      sql`${t.accountName} is null or char_length(${t.accountName}) between 1 and 200`,
    ),
    check('payment_accounts_state', sql`${t.state} in ${sqlWords(PAYMENT_ACCOUNT_STATES)}`),
    check(
      'payment_accounts_connected_has_account',
      sql`${t.state} not in ('connected', 'lost_access') or ${t.accountRef} is not null`,
    ),
    check('payment_accounts_checks_object', sql`jsonb_typeof(${t.checks}) = 'object'`),
    check(
      'payment_accounts_refund_route',
      sql`(${t.refundRouteOffAt} is null) = (${t.refundRouteOffReason} is null) and (${t.refundRouteOffReason} is null or ${t.refundRouteOffReason} in ('stray'))`,
    ),
    ...provenanceChecks('payment_accounts', t),
  ],
)

/**
 * The provider's notices (D127 §Where things run; design §8): platform-level, with no venue and
 * no tenant. The notice route stores each event once by its id and queues a worker job; the
 * worker reads the object back from the provider and maps the account to its venue.
 */
export const providerNotices = restro.table(
  'provider_notices',
  {
    seq: bigint('seq', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    providerKind: text('provider_kind').notNull(),
    /** The provider's event id. */
    eventId: text('event_id').notNull(),
    /** The provider's live/test flag; the route refuses one that doesn't match this environment. */
    live: boolean('live').notNull(),
    /** *Backend*: the account the event is about, or null for a platform event. */
    accountRef: text('account_ref'),
    /** The event's type as the provider names it. */
    type: text('type').notNull(),
    /** What it is about in the platform's words (`PROVIDER_NOTICE_KINDS`), which picks the handler. */
    kind: text('kind').notNull(),
    /** *Backend*: the object the event is about (a payment, a refund, a dispute), read back. */
    objectRef: text('object_ref'),
    /** When the event happened, by the provider's own clock (#1290); null on an older row. */
    providerAt: timestamp('provider_at', { withTimezone: true }),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    handledAt: timestamp('handled_at', { withTimezone: true }),
    /** What handling it came to (`PROVIDER_NOTICE_OUTCOMES`), written with `handled_at` (#1290). */
    outcome: text('outcome'),
    /** When Restro's team was told of it: no venue has its account, or it waited over a day. */
    teamToldAt: timestamp('team_told_at', { withTimezone: true }),
    ...serviceProvenance(),
  },
  (t) => [
    unique('provider_notices_event_unique').on(t.providerKind, t.eventId),
    index('provider_notices_unhandled_idx').on(t.receivedAt).where(sql`${t.handledAt} is null`),
    // Removals that matched no venue and nobody was told of yet (#1290): the job asks each run.
    index('provider_notices_untold_idx')
      .on(t.seq)
      .where(
        sql`${t.teamToldAt} is null and ${t.kind} = 'access_lost' and ${t.outcome} = 'unknown_account'`,
      ),
    check('provider_notices_provider_kind', sql`${t.providerKind} ~ ${PROVIDER_KIND_PATTERN}`),
    check('provider_notices_event_id', sql`${t.eventId} ~ ${PROVIDER_REF_PATTERN}`),
    check(
      'provider_notices_account_ref',
      sql`${t.accountRef} is null or ${t.accountRef} ~ ${PROVIDER_REF_PATTERN}`,
    ),
    check('provider_notices_type', sql`${t.type} ~ ${NAME_PATTERN}`),
    check('provider_notices_kind', sql`${t.kind} in ${sqlWords(PROVIDER_NOTICE_KINDS)}`),
    check(
      'provider_notices_object_ref',
      sql`${t.objectRef} is null or ${t.objectRef} ~ ${PROVIDER_REF_PATTERN}`,
    ),
    check(
      'provider_notices_handled_after_received',
      sql`${t.handledAt} is null or ${t.handledAt} >= ${t.receivedAt}`,
    ),
    check(
      'provider_notices_outcome',
      sql`${t.outcome} is null or (${t.handledAt} is not null and ${t.outcome} in ${sqlWords(PROVIDER_NOTICE_OUTCOMES)})`,
    ),
    ...provenanceChecks('provider_notices', t),
  ],
)

// --- Guest events -----------------------------------------------------------------------------

/**
 * The guest events (D142; ticket #335, tracker T84): the one append-only record of what a guest's
 * phone did — the menu opened, an item opened, a line added to or taken off the table's order, a
 * Send attempted, a payment started and finished, a waiter called, a language chosen. The staff
 * side of a night is already in the service rows and the Log, so nothing here repeats them.
 *
 * No personal data of any kind (D111, rule 3): no name, phone, email, IP address, device id, card
 * digit or free text. A guest is only ever the table's sitting, and nothing links one sitting to
 * another. Written only by `recordEvents()` in `@restro/core/events` (rule 1); the kinds and their
 * retention classes live there, so a new kind needs no migration.
 *
 * No foreign key, not even to `tenants`: the rows carry ids only, so nothing joins a core table
 * (D103's no-join rule) and the model can move to an edge ingest without touching the menu engine.
 * Row-level security still isolates it: FORCE RLS on `tenant_id` like every other tenant table.
 */
export const guestEvents = restro.table(
  'guest_events',
  {
    seq: bigint('seq', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    tenantId: text('tenant_id').notNull(),
    venueId: text('venue_id').notNull(),
    /** When it happened: the server's clock, less the age the phone reported for its own taps. */
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    serviceDate: date('service_date', { mode: 'string' }).notNull(),
    /** A kind from core's list, e.g. `menu.opened`, `order.send_attempted`. */
    kind: text('kind').notNull(),
    /** The table whose code the phone showed; every guest event has one. */
    tableId: text('table_id').notNull(),
    /** The table's open sitting, or null where the table had none. */
    sittingId: text('sitting_id'),
    /**
     * The item a guest opened (`item.opened`) or put on and took off the order
     * (`order.line_added`, `order.line_removed`); null for every other kind.
     */
    nodeId: text('node_id'),
    /** A pay event's amount in minor units (rule 8), with its currency; null for the rest. */
    amountMinor: bigint('amount_minor', { mode: 'number' }),
    currency: text('currency'),
    /** The menu language a guest chose (`language.chosen`); null for every other kind. */
    locale: text('locale'),
    /** How it ended: `ok`, or a short failure class. Null where the kind has no outcome. */
    outcome: text('outcome'),
    /** `night` (31 days) or `record` (18 months), as the Log's classes (D122 §9). */
    retention: text('retention').notNull(),
    ...serviceProvenance(),
  },
  (t) => [
    // Counting a night: scans, items looked at, sends, payments, per venue and service day.
    index('guest_events_venue_service_date_kind_idx').on(t.venueId, t.serviceDate, t.kind),
    // One table's funnel through the night, in order.
    index('guest_events_venue_table_at_idx').on(t.venueId, t.tableId, t.at),
    // The purge compares the class and the service day only.
    index('guest_events_retention_service_date_idx').on(t.retention, t.serviceDate),
    check('guest_events_tenant_id_format', sql`${t.tenantId} ~ '^tn_[0-9A-Za-z]+$'`),
    check('guest_events_venue_id_format', sql`${t.venueId} ~ '^vn_[0-9A-Za-z]+$'`),
    check('guest_events_kind', sql`${t.kind} ~ ${NAME_PATTERN}`),
    check(
      'guest_events_ids',
      sql`${t.tableId} ~ '^tb_[0-9A-Za-z]+$' and (${t.sittingId} is null or ${t.sittingId} ~ '^st_[0-9A-Za-z]+$') and (${t.nodeId} is null or ${t.nodeId} ~ '^nd_[0-9A-Za-z]+$')`,
    ),
    check('guest_events_amount_minor', sql`${t.amountMinor} is null or ${t.amountMinor} >= 0`),
    check(
      'guest_events_amount_currency_pair',
      sql`(${t.amountMinor} is null) = (${t.currency} is null)`,
    ),
    check('guest_events_currency', sql`${t.currency} is null or ${t.currency} ~ '^[A-Z]{3}$'`),
    check('guest_events_locale', sql`${t.locale} is null or ${t.locale} ~ '^[a-z]{2}_[A-Z]{2}$'`),
    check(
      'guest_events_outcome',
      sql`${t.outcome} is null or ${t.outcome} ~ '^[a-z][a-z0-9_]{0,63}$'`,
    ),
    check('guest_events_retention', sql`${t.retention} in ('night', 'record')`),
    ...provenanceChecks('guest_events', t),
  ],
)

// --- Reservations ------------------------------------------------------------------------------
//
// The reservations side (ticket #323; D134, D135, D137, D138, D140, D141). Service data (D122 §9):
// no `layer` column anywhere here, `source`, `actor` and `job_id` NOT NULL on every row, written
// only by `applyService` in core/service (rule 1). Nothing here holds a POS id (rule 3): a spot's
// link to a table is Restro's own `tb_` id, and a reservation never touches the POS at all (D134,
// rule 7).
//
// Blocks and the waiting list are **not** tables of their own (D137): a block is a reservation of
// kind `block`, and a waiting party is a reservation of kind `walk_in` with the status `waiting`
// and a fractional `queue_key`, so a reorder touches one row and the overlap rule and the statuses
// are written once.
//
// Contact details live in exactly one place, `guests` (D140): a reservation carries a guest record
// or a plain party label, never a phone number or an email of its own. Erasing a guest is then one
// update of one row, and no reservation has to be rewritten to erase him (D83).

/**
 * A floor plan (`fp_`; D134): the venue's own drawing of its spots. A month of plans is readable
 * (D141), so a plan is versioned by rows — a new plan is a new row and the old one is kept — and
 * one plan at a time is the venue's current one.
 */
export const floorPlans = restro.table(
  'floor_plans',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    name: text('name').notNull(),
    /** Bounded non-bookable geometry; validated by core before any write or draw. */
    scenery: jsonb('scenery').notNull().default([]),
    /** The plan tonight's screens draw. Exactly one per venue among the plans not removed. */
    isCurrent: boolean('is_current').notNull().default(false),
    removedAt: timestamp('removed_at', { withTimezone: true }),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('floor_plans_tenant_id_id_unique').on(t.tenantId, t.id),
    venueFk('floor_plans', t),
    uniqueIndex('floor_plans_current_unique')
      .on(t.tenantId, t.venueId)
      .where(sql`${t.isCurrent} and ${t.removedAt} is null`),
    index('floor_plans_venue_id_idx').on(t.venueId),
    check('floor_plans_id_format', sql`${t.id} ~ '^fp_[0-9A-Za-z]+$'`),
    check('floor_plans_name', sql`length(btrim(${t.name})) between 1 and 60`),
    check(
      'floor_plans_scenery',
      sql`jsonb_typeof(${t.scenery}) = 'array' and jsonb_array_length(${t.scenery}) <= 1000`,
    ),
    ...provenanceChecks('floor_plans', t),
  ],
)

/**
 * The shapes a spot can be drawn as: the shape folder's own names (D134, #327). The folder itself,
 * with the numbers each shape allows, is `@restro/core`'s `spot-shapes.ts` — core cannot be
 * imported here (it depends on this package), so `spot-shapes.test.ts` holds the two lists
 * together and fails the build if they drift apart.
 */
export const SPOT_SHAPES = ['rect', 'circle', 'booth', 'pill'] as const

const SPOT_SHAPE_VALUES = sql.raw(`('rect', 'circle', 'booth', 'pill')`)

/** The legend symbols a venue's own spot kinds are drawn with (D134, #327). */
export const SPOT_SYMBOLS = ['table', 'booth', 'stool', 'standing', 'counter', 'dot'] as const

const SPOT_SYMBOL_VALUES = sql.raw(`('table', 'booth', 'stool', 'standing', 'counter', 'dot')`)

/** The plan's grid: the bound a spot's numbers may not leave (`PLAN_GRID` in the shape folder). */
const PLAN_GRID = 10_000

/**
 * A spot on a plan (`sp_`; D134): a thing a party can be seated at — a table, a booth, a sofa, a
 * bar stool, whatever the venue's own kinds call it. A spot is **not** a Table: it may link to one
 * by Restro's own `tb_` id, and a venue that takes no orders at a spot leaves that link empty.
 * `seats` is the spot's own number of places; left empty it is the kind's default.
 */
export const spots = restro.table(
  'spots',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    planId: text('plan_id').notNull(),
    /** What staff call it ("12", "Bar 3"). Unique in the venue among the spots not removed. */
    name: text('name').notNull(),
    /** One of the venue's own spot kinds (`venue_spot_kinds.key`). */
    kind: text('kind').notNull(),
    shape: text('shape').notNull().default('rect'),
    /** Where and how big on the plan, in the plan's own grid units. */
    x: integer('x').notNull(),
    y: integer('y').notNull(),
    width: integer('width').notNull(),
    height: integer('height').notNull(),
    rotation: integer('rotation').notNull().default(0),
    seats: integer('seats'),
    /** The Table orders at this spot go onto, as Restro's own id; null where there is none. */
    tableId: text('table_id'),
    removedAt: timestamp('removed_at', { withTimezone: true }),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('spots_tenant_id_id_unique').on(t.tenantId, t.id),
    venueFk('spots', t),
    foreignKey({
      name: 'spots_plan_fk',
      columns: [t.tenantId, t.planId],
      foreignColumns: [floorPlans.tenantId, floorPlans.id],
    }),
    // A null `table_id` leaves the key unchecked (MATCH SIMPLE), which is what a spot with no
    // Table needs.
    tableFk('spots', t),
    uniqueIndex('spots_venue_name_unique')
      .on(t.tenantId, t.venueId, t.name)
      .where(sql`${t.removedAt} is null`),
    index('spots_plan_id_idx').on(t.planId),
    check('spots_id_format', sql`${t.id} ~ '^sp_[0-9A-Za-z]+$'`),
    check('spots_plan_id_format', sql`${t.planId} ~ '^fp_[0-9A-Za-z]+$'`),
    check('spots_table_id_format', sql`${t.tableId} is null or ${t.tableId} ~ '^tb_[0-9A-Za-z]+$'`),
    check('spots_name', sql`length(btrim(${t.name})) between 1 and 40`),
    check('spots_kind', sql`${t.kind} ~ '^[a-z][a-z0-9_]{0,31}$'`),
    check('spots_shape', sql`${t.shape} in ${SPOT_SHAPE_VALUES}`),
    check('spots_size', sql`${t.width} >= 2 and ${t.height} >= 2`),
    check('spots_rotation', sql`${t.rotation} between 0 and 359`),
    // The shape folder's own bounds (#327), so no stored row can draw a plan nobody can read: the
    // spot sits inside the grid, a circle is round, and a shape nothing is gained by turning is
    // not turned.
    check(
      'spots_on_plan',
      sql`${t.x} >= 0 and ${t.y} >= 0 and ${t.x} + ${t.width} <= ${sql.raw(String(PLAN_GRID))} and ${t.y} + ${t.height} <= ${sql.raw(String(PLAN_GRID))}`,
    ),
    check('spots_round', sql`${t.shape} <> 'circle' or ${t.width} = ${t.height}`),
    check('spots_turned', sql`${t.shape} <> 'circle' or ${t.rotation} = 0`),
    check('spots_seats', sql`${t.seats} is null or ${t.seats} between 1 and 100`),
    ...provenanceChecks('spots', t),
  ],
)

/**
 * A kind of spot the venue defines for itself (D134): its code, the words staff see, and how many
 * places a spot of that kind has unless the spot says otherwise. The key is a code, never free
 * text, so the Log can name it.
 */
export const venueSpotKinds = restro.table(
  'venue_spot_kinds',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    key: text('key').notNull(),
    label: text('label').notNull(),
    /** Its legend symbol, one of `SPOT_SYMBOLS`: a name our own components draw, never a picture. */
    symbol: text('symbol').notNull().default('dot'),
    /** Whether the plan offers it as a filter (D134: a kind filters when choosing spots). */
    filters: boolean('filters').notNull().default(true),
    defaultSeats: integer('default_seats'),
    sortKey: byteOrderText('sort_key').notNull().default('a0'),
    removedAt: timestamp('removed_at', { withTimezone: true }),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'venue_spot_kinds_pkey', columns: [t.tenantId, t.venueId, t.key] }),
    venueFk('venue_spot_kinds', t),
    check('venue_spot_kinds_key', sql`${t.key} ~ '^[a-z][a-z0-9_]{0,31}$'`),
    check('venue_spot_kinds_label', sql`length(btrim(${t.label})) between 1 and 40`),
    check('venue_spot_kinds_symbol', sql`${t.symbol} in ${SPOT_SYMBOL_VALUES}`),
    check(
      'venue_spot_kinds_default_seats',
      sql`${t.defaultSeats} is null or ${t.defaultSeats} between 1 and 100`,
    ),
    check('venue_spot_kinds_sort_key_format', sql`${t.sortKey} ~ '^[A-Za-z][0-9A-Za-z]*$'`),
    ...provenanceChecks('venue_spot_kinds', t),
  ],
)

/**
 * A guest record (`gu_`; D140): the venue's own list of the people who book. Keyed by a normalised
 * phone number, so one person is one row however many bookings he has. Nothing is shared between
 * venues: a guest of one club is unknown at another.
 *
 * Erasing him is an **update** of this row (D83, D140): `erased_at` is set and every detail is
 * cleared, the key included, so a later booking from the same number starts a new record. His
 * reservations keep their party size and their spot; no reservation is rewritten.
 *
 * His visit and no-show counts are **not** columns: they are counted from his reservations when a
 * hostess asks, which is why D140 can call them a rough count for a hostess and never accounting.
 */
export const guests = restro.table(
  'guests',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    /** The phone number normalised to its digits: the key. Null once the guest is erased. */
    phoneKey: text('phone_key'),
    name: text('name'),
    phone: text('phone'),
    email: text('email'),
    note: text('note'),
    isRegular: boolean('is_regular').notNull().default(false),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    erasedAt: timestamp('erased_at', { withTimezone: true }),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('guests_tenant_id_id_unique').on(t.tenantId, t.id),
    venueFk('guests', t),
    uniqueIndex('guests_venue_phone_key_unique')
      .on(t.tenantId, t.venueId, t.phoneKey)
      .where(sql`${t.erasedAt} is null`),
    check('guests_id_format', sql`${t.id} ~ '^gu_[0-9A-Za-z]+$'`),
    check('guests_phone_key', sql`${t.phoneKey} is null or ${t.phoneKey} ~ '^[0-9]{6,20}$'`),
    check('guests_name', sql`${t.name} is null or length(btrim(${t.name})) between 1 and 80`),
    check('guests_phone', sql`${t.phone} is null or length(${t.phone}) <= 40`),
    check('guests_email', sql`${t.email} is null or length(${t.email}) <= 200`),
    check('guests_note', sql`${t.note} is null or length(${t.note}) <= 500`),
    // Erased means empty: the record stays, every detail of the person is gone (D140).
    check(
      'guests_erased_is_empty',
      sql`${t.erasedAt} is null or (${t.phoneKey} is null and ${t.name} is null and ${t.phone} is null and ${t.email} is null and ${t.note} is null and not ${t.isRegular})`,
    ),
    // A record nobody erased is somebody: it has the key that makes it one person.
    check('guests_key_present', sql`${t.erasedAt} is not null or ${t.phoneKey} is not null`),
    ...provenanceChecks('guests', t),
  ],
)

/** What a reservation is (D137): a booking, a walk-in off the floor or the queue, or a block. */
export const RESERVATION_KINDS = ['booking', 'walk_in', 'block'] as const

const RESERVATION_KIND_VALUES = sql.raw(`('booking', 'walk_in', 'block')`)

/**
 * The nine statuses of a reservation: D135's seven, D138's Not seated, and Declined (#578,
 * Martin 11-25): the venue said no to a request. Cancelled stays a booking that stood and was
 * called off.
 */
export const RESERVATION_STATUSES = [
  'requested',
  'reserved',
  'waiting',
  'seated',
  'finished',
  'no_show',
  'cancelled',
  'not_seated',
  'declined',
] as const

const RESERVATION_STATUS_VALUES = sql.raw(
  `('requested', 'reserved', 'waiting', 'seated', 'finished', 'no_show', 'cancelled', 'not_seated', 'declined')`,
)

/** What a reservation's prepayment is doing (D136): written by the prepayment's commands (#582). */
export const RESERVATION_PREPAY_STATES = ['none', 'asked', 'held', 'taken', 'released'] as const

const RESERVATION_PREPAY_STATE_VALUES = sql.raw(`('none', 'asked', 'held', 'taken', 'released')`)

/**
 * How the money on a reservation came (D136's money record, #584): a closed list. `online` is the
 * booking's own prepayment through the provider (#582); the others are recorded by hand.
 */
export const RESERVATION_PREPAY_METHODS = ['cash', 'card', 'bank_transfer', 'online'] as const

const RESERVATION_PREPAY_METHOD_VALUES = sql.raw(`('cash', 'card', 'bank_transfer', 'online')`)

/**
 * Whether the money on a reservation was given back (D136, #584): `none` until a cancel or delete
 * answers the money question or a refund is recorded; then kept by the club, to be given back, or
 * given back.
 */
export const RESERVATION_PREPAY_RETURNS = ['none', 'kept', 'to_give_back', 'given_back'] as const

const RESERVATION_PREPAY_RETURN_VALUES = sql.raw(`('none', 'kept', 'to_give_back', 'given_back')`)

/**
 * A reservation (`rv_`; D135, D137): a booking, a walk-in, a waiting party or a block, in one
 * table with one `kind`. It belongs to a **service day**, not a calendar date (D45): a booking
 * taken for 01:00 belongs to the night that began the evening before.
 *
 * `turn_minutes` is the reservation's own hold, left empty to use the venue's one setting — never
 * a second setting beside it (D135). `ends_at` is an end time staff set themselves, which replaces
 * the computed one.
 *
 * The previous status an arrival's undo returns a party to is **not** a column: every status move
 * writes a Log entry naming the reservation (D141), so ticket #329 reads where the party was from
 * the Log rather than from a second copy that could disagree with it.
 *
 * The `prepay_` columns are D136's money record: the amount (integer minor units only, rule 8,
 * never a float), how it came (`prepay_method`) and whether it was given back (`prepay_return`),
 * filled in by hand or by the booking's prepayment (#582, `core/service/reservations/prepayment.ts`;
 * #584). `prepay_state` is the online prepayment's own life.
 */
export const reservations = restro.table(
  'reservations',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    /** The venue's service day (D45), never a calendar date. */
    serviceDate: date('service_date', { mode: 'string' }).notNull(),
    startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
    /** An end time staff set, which replaces the turn time's. */
    endsAt: timestamp('ends_at', { withTimezone: true }),
    turnMinutes: integer('turn_minutes'),
    kind: text('kind').notNull(),
    status: text('status').notNull(),
    /** How many are coming. A block is nobody, so it carries none. */
    partySize: integer('party_size'),
    /** The queue's fractional key while a walk-in waits; cleared when it leaves the queue. */
    queueKey: byteOrderText('queue_key'),
    /** The venue's guest record, where the booking has a phone number (D140). */
    guestId: text('guest_id'),
    /** The name on a booking with no guest record ("Ivan"); never a phone or an email. */
    partyLabel: text('party_label'),
    note: text('note'),
    /** Why, as a code: a cancellation's reason, a block's reason. Never free text. */
    reason: text('reason'),
    /** The staff member who made it; absent for a reservation nobody's hand made (a sweep). */
    madeBy: text('made_by'),
    /** When the party was seated: what the plan reads its spots as held from (ticket #327). */
    seatedAt: timestamp('seated_at', { withTimezone: true }),
    /** When it reached an end status. */
    endedAt: timestamp('ended_at', { withTimezone: true }),
    /**
     * When it was taken out of the book (D135's "delete", which Restore undoes). A line somebody
     * entered by mistake should not sit in the night's list as a cancellation nobody made, so
     * `deleted_at` hides it — and the row itself stays, because app code deletes nothing
     * (CLAUDE.md's never-list) and the Log must still name what was there.
     */
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    /**
     * True while the night's end gave the party its end status (D138's sweep): Finished, No-show,
     * Not seated or Declined by the night and not by a person. A Put back clears it and its Undo
     * sets it again. The night's numbers leave these parties out of how long a party sat (D144:
     * that measures a hostess forgetting, not a party leaving), and the Log that also says so is
     * swept after 31 days while the reservation row is kept (#360).
     */
    endedByNight: boolean('ended_by_night').notNull().default(false),
    /** D136's pay rule on a reservation; ticket #334 writes it. */
    payRule: text('pay_rule'),
    /** D136's money record, declared and unwritten in part 1 (rule 8: minor units). */
    prepayMinor: bigint('prepay_minor', { mode: 'number' }),
    prepayCurrency: text('prepay_currency'),
    prepayState: text('prepay_state').notNull().default('none'),
    prepayPaymentId: text('prepay_payment_id'),
    /** How the money came (#584): null until money is recorded. */
    prepayMethod: text('prepay_method'),
    /** Whether the money was given back (#584). */
    prepayReturn: text('prepay_return').notNull().default('none'),
    /**
     * SHA-256 of the guest's booking token, lower-case hex (#579): what the guest's own link is
     * looked up by, never the token itself. Set on an online booking when it is made. No slow
     * hash: the token has at least 128 random bits.
     */
    guestTokenHash: text('guest_token_hash'),
    /**
     * The Area an online request asks for (#580), when the guest chose one instead of a spot. The
     * hostess places the party; this only says where they asked to sit. Same tenant (the key below).
     */
    requestedAreaId: text('requested_area_id'),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('reservations_tenant_id_id_unique').on(t.tenantId, t.id),
    venueFk('reservations', t),
    foreignKey({
      name: 'reservations_guest_fk',
      columns: [t.tenantId, t.guestId],
      foreignColumns: [guests.tenantId, guests.id],
    }),
    foreignKey({
      name: 'reservations_made_by_fk',
      columns: [t.tenantId, t.madeBy],
      foreignColumns: [staffMembers.tenantId, staffMembers.id],
    }),
    foreignKey({
      name: 'reservations_requested_area_fk',
      columns: [t.tenantId, t.requestedAreaId],
      foreignColumns: [areas.tenantId, areas.id],
    }),
    unique('reservations_guest_token_hash_unique').on(t.guestTokenHash),
    check(
      'reservations_guest_token_hash_format',
      sql`${t.guestTokenHash} is null or ${t.guestTokenHash} ~ ${SHA256_PATTERN}`,
    ),
    // A night's screens read one venue's night by status.
    index('reservations_venue_service_date_idx').on(t.venueId, t.serviceDate, t.status),
    // The waiting list, in its own order.
    index('reservations_queue_idx')
      .on(t.venueId, t.serviceDate, t.queueKey)
      .where(sql`${t.status} = 'waiting'`),
    // A guest's own bookings, for his card (D140).
    index('reservations_guest_id_idx').on(t.guestId),
    check('reservations_id_format', sql`${t.id} ~ '^rv_[0-9A-Za-z]+$'`),
    check('reservations_kind', sql`${t.kind} in ${RESERVATION_KIND_VALUES}`),
    check('reservations_status', sql`${t.status} in ${RESERVATION_STATUS_VALUES}`),
    // A block is nobody at a table: it is never asked for, queued, seated or counted as absent.
    check(
      'reservations_block_status',
      sql`${t.kind} <> 'block' or ${t.status} in ('reserved', 'finished', 'cancelled')`,
    ),
    // A party has a size; a block has none.
    check('reservations_party_size', sql`(${t.kind} = 'block') = (${t.partySize} is null)`),
    check(
      'reservations_party_size_range',
      sql`${t.partySize} is null or ${t.partySize} between 1 and 500`,
    ),
    // Only a walk-in queues, and a waiting party always has its place in the queue.
    check(
      'reservations_queue_key',
      sql`(${t.queueKey} is null or ${t.kind} = 'walk_in') and (${t.status} <> 'waiting' or ${t.queueKey} is not null)`,
    ),
    check(
      'reservations_queue_key_format',
      sql`${t.queueKey} is null or ${t.queueKey} ~ '^[A-Za-z][0-9A-Za-z]*$'`,
    ),
    // A booking is somebody: a guest record, or the name on the book.
    check(
      'reservations_booking_party',
      sql`${t.kind} <> 'booking' or ${t.guestId} is not null or ${t.partyLabel} is not null`,
    ),
    check(
      'reservations_guest_id_format',
      sql`${t.guestId} is null or ${t.guestId} ~ '^gu_[0-9A-Za-z]+$'`,
    ),
    check(
      'reservations_made_by_format',
      sql`${t.madeBy} is null or ${t.madeBy} ~ '^sm_[0-9A-Za-z]+$'`,
    ),
    check(
      'reservations_party_label',
      sql`${t.partyLabel} is null or length(btrim(${t.partyLabel})) between 1 and 80`,
    ),
    check('reservations_note', sql`${t.note} is null or length(${t.note}) <= 500`),
    check(
      'reservations_ended_by_night',
      sql`not ${t.endedByNight} or ${t.status} in ('finished', 'no_show', 'not_seated', 'declined')`,
    ),
    check(
      'reservations_reason',
      sql`${t.reason} is null or ${t.reason} ~ '^[a-z][a-z0-9_]{0,63}$'`,
    ),
    check(
      'reservations_turn_minutes',
      sql`${t.turnMinutes} is null or ${t.turnMinutes} between 1 and 1440`,
    ),
    check(
      'reservations_ends_after_starts',
      sql`${t.endsAt} is null or ${t.endsAt} > ${t.startsAt}`,
    ),
    // The money record (D136, rule 8): an amount has a currency, and both or neither.
    check('reservations_prepay_minor', sql`${t.prepayMinor} is null or ${t.prepayMinor} >= 0`),
    check(
      'reservations_prepay_pair',
      sql`(${t.prepayMinor} is null) = (${t.prepayCurrency} is null)`,
    ),
    check(
      'reservations_prepay_currency',
      sql`${t.prepayCurrency} is null or ${t.prepayCurrency} ~ '^[A-Z]{3}$'`,
    ),
    check('reservations_prepay_state', sql`${t.prepayState} in ${RESERVATION_PREPAY_STATE_VALUES}`),
    check(
      'reservations_prepay_payment_id',
      sql`${t.prepayPaymentId} is null or ${t.prepayPaymentId} ~ '^py_[0-9A-Za-z]+$'`,
    ),
    // How the money came and whether it went back are said only of an amount (#584).
    check(
      'reservations_prepay_method',
      sql`${t.prepayMethod} is null or (${t.prepayMethod} in ${RESERVATION_PREPAY_METHOD_VALUES} and ${t.prepayMinor} is not null)`,
    ),
    check(
      'reservations_prepay_return',
      sql`${t.prepayReturn} in ${RESERVATION_PREPAY_RETURN_VALUES} and (${t.prepayReturn} = 'none' or ${t.prepayMinor} is not null)`,
    ),
    check(
      'reservations_pay_rule',
      sql`${t.payRule} is null or ${t.payRule} ~ '^[a-z][a-z0-9_]{0,63}$'`,
    ),
    ...provenanceChecks('reservations', t),
  ],
)

/**
 * The spots one reservation holds (D134, D135). A row per spot per stretch, so moving a party to
 * another table keeps what it held before: a release is `released_at`, never a delete (CLAUDE.md's
 * never-list). `held_from` and `held_to` are the reservation's own stretch unless staff moved the
 * party mid-night; an empty `held_to` leaves the end to the turn time, as the reservation does.
 */
export const reservationSpots = restro.table(
  'reservation_spots',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    reservationId: text('reservation_id').notNull(),
    spotId: text('spot_id').notNull(),
    heldFrom: timestamp('held_from', { withTimezone: true }).notNull(),
    heldTo: timestamp('held_to', { withTimezone: true }),
    releasedAt: timestamp('released_at', { withTimezone: true }),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: 'reservation_spots_pkey',
      columns: [t.tenantId, t.reservationId, t.spotId, t.heldFrom],
    }),
    foreignKey({
      name: 'reservation_spots_reservation_fk',
      columns: [t.tenantId, t.reservationId],
      foreignColumns: [reservations.tenantId, reservations.id],
    }),
    foreignKey({
      name: 'reservation_spots_spot_fk',
      columns: [t.tenantId, t.spotId],
      foreignColumns: [spots.tenantId, spots.id],
    }),
    // What is holding a spot tonight: the overlap rule's own read.
    index('reservation_spots_spot_idx')
      .on(t.spotId, t.heldFrom)
      .where(sql`${t.releasedAt} is null`),
    check('reservation_spots_reservation_id_format', sql`${t.reservationId} ~ '^rv_[0-9A-Za-z]+$'`),
    check('reservation_spots_spot_id_format', sql`${t.spotId} ~ '^sp_[0-9A-Za-z]+$'`),
    check('reservation_spots_held_to', sql`${t.heldTo} is null or ${t.heldTo} > ${t.heldFrom}`),
    ...provenanceChecks('reservation_spots', t),
  ],
)

/**
 * A manager's private note about a guest (D140): his own list, which other staff never read. Row
 * security keeps it inside the venue; **the privacy is the command's** — only the staff member
 * whose note it is reads it back, which needs no second Postgres role. Erasing the guest clears
 * every note about him (D83).
 */
export const guestPrivateNotes = restro.table(
  'guest_private_notes',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    guestId: text('guest_id').notNull(),
    /** Whose note it is: the one person who may read it. */
    staffMemberId: text('staff_member_id').notNull(),
    note: text('note'),
    erasedAt: timestamp('erased_at', { withTimezone: true }),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: 'guest_private_notes_pkey',
      columns: [t.tenantId, t.guestId, t.staffMemberId],
    }),
    venueFk('guest_private_notes', t),
    foreignKey({
      name: 'guest_private_notes_guest_fk',
      columns: [t.tenantId, t.guestId],
      foreignColumns: [guests.tenantId, guests.id],
    }),
    foreignKey({
      name: 'guest_private_notes_staff_fk',
      columns: [t.tenantId, t.staffMemberId],
      foreignColumns: [staffMembers.tenantId, staffMembers.id],
    }),
    check('guest_private_notes_guest_id_format', sql`${t.guestId} ~ '^gu_[0-9A-Za-z]+$'`),
    check('guest_private_notes_staff_id_format', sql`${t.staffMemberId} ~ '^sm_[0-9A-Za-z]+$'`),
    check('guest_private_notes_note', sql`${t.note} is null or length(${t.note}) <= 500`),
    check('guest_private_notes_erased_is_empty', sql`${t.erasedAt} is null or ${t.note} is null`),
    ...provenanceChecks('guest_private_notes', t),
  ],
)

/**
 * A venue's reservation settings (D135, D138, D141). One row per venue, written by its own
 * command. `turn_minutes` is **the** turn time: how long a spot is held and so the shortest gap
 * before the next booking (D135) — there is no second setting beside it, and no default is
 * invented anywhere else: a venue with no row here has no turn time, and a booking that needs one
 * is refused until an owner sets it.
 *
 * `pin_actions` is D141's configurable list of which taps ask for four digits; ticket #324 reads
 * and writes it. `online` holds part 2's own values (D136), whose shape ticket #325 gave: declared
 * as one object here so part 1 invents no column for a setting nobody has decided.
 */
export const reservationSettings = restro.table(
  'reservation_settings',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    turnMinutes: integer('turn_minutes').notNull(),
    /** Whether a night that has passed may still be written (D135). Off unless a venue asks. */
    editPastNights: boolean('edit_past_nights').notNull().default(false),
    /**
     * Whether the manager keeps a private guest list beside the venue's shared one (D140: "by
     * default", so on until a venue says otherwise).
     */
    privateNotesOn: boolean('private_notes_on').notNull().default(true),
    /** Whether a booking needs a phone number (D135: required by default, a switch makes it optional). */
    phoneRequired: boolean('phone_required').notNull().default(true),
    /**
     * The venue's one-off closed dates (ticket #325; D136): service days as `YYYY-MM-DD`, oldest
     * first, on top of the service hours the venue already has. Written only by the closed-date
     * commands.
     */
    closedDates: jsonb('closed_dates').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    pinActions: jsonb('pin_actions')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    /**
     * Part 2's values (D136, ticket #325), declared and stored with their defaults and read by
     * nothing in part 1. The shape is core's `OnlineSettingsSchema`; the default below is its own
     * defaults as JSON, and a test in core keeps the two equal.
     */
    online: jsonb('online')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(
        sql`'{"guestMay":"night","autoConfirm":false,"prepayment":false,"prepaymentMinor":null,"prepaymentWording":{},"refundWording":{}}'::jsonb`,
      ),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'reservation_settings_pkey', columns: [t.tenantId, t.venueId] }),
    venueFk('reservation_settings', t),
    check('reservation_settings_turn_minutes', sql`${t.turnMinutes} between 1 and 1440`),
    check('reservation_settings_pin_actions_object', sql`jsonb_typeof(${t.pinActions}) = 'object'`),
    check('reservation_settings_online_object', sql`jsonb_typeof(${t.online}) = 'object'`),
    check('reservation_settings_closed_dates_array', sql`jsonb_typeof(${t.closedDates}) = 'array'`),
    ...provenanceChecks('reservation_settings', t),
  ],
)

/**
 * The record of one night's reservations (D138): when it was closed, by whom, whether it was ended
 * early, and when the sweep marked the parties nobody seated. One row per venue per service day.
 *
 * It is a table of its own rather than a column on `service_days`, because a service day is closed
 * only once it has really ended (`service-day-close.ts` refuses `day_not_ended` for today), and
 * D138's early end is exactly a night an admin closes while it is still going.
 */
export const reservationNights = restro.table(
  'reservation_nights',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    serviceDate: date('service_date', { mode: 'string' }).notNull(),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    /** Who closed it (the service actor's text), or null for the closing hour's own sweep. */
    closedBy: text('closed_by'),
    /** True when an admin ended the night before its closing hour (D138). */
    closedEarly: boolean('closed_early').notNull().default(false),
    /** How many bills were still open at an early end: what the warning showed (D138). */
    openBillsAtClose: integer('open_bills_at_close'),
    /** When the sweep marked the waiting parties nobody seated as Not seated (D138). */
    sweptAt: timestamp('swept_at', { withTimezone: true }),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: 'reservation_nights_pkey',
      columns: [t.tenantId, t.venueId, t.serviceDate],
    }),
    venueFk('reservation_nights', t),
    check(
      'reservation_nights_closed_by',
      sql`${t.closedBy} is null or ${t.closedBy} ~ ${SERVICE_ACTOR_PATTERN}`,
    ),
    check(
      'reservation_nights_closed_early',
      sql`not ${t.closedEarly} or ${t.closedAt} is not null`,
    ),
    check(
      'reservation_nights_open_bills',
      sql`${t.openBillsAtClose} is null or ${t.openBillsAtClose} >= 0`,
    ),
    ...provenanceChecks('reservation_nights', t),
  ],
)
// --- Song requests ----------------------------------------------------------------------------
// A guest pays to have a song played, and the DJ decides (spec #520; D162 to D174). Service data
// with no layer (D122 §9), written by `applyService` and by nothing else, except `songs` below.
// A request carries no table and never will (D170): it is scoped to the venue, the service day and
// the guest's own session (D165), whose cookie value is only ever stored as its sha-256.

/**
 * One song as Restro's own record of it (`sg_`, D173): the third kind of row rule 1 covers — a
 * cache of an outside system's own objects, like `provider_notices`. Platform-wide, with no tenant
 * and no venue, because a song is the same song at every venue; row-level security does not apply
 * and the purge role reaches it through `withSystemPurge` (D83).
 *
 * Written by the music search's own narrow module and by nothing else (D173 §3), which SR-2 (#522)
 * adds: at this migration the table exists and no code writes it, so the write-target guard lists
 * it among the service tables and not among `applyService`'s targets. Every write takes what the
 * service answered, first sight and refresh alike; expiry is the purge job's, never the writer's
 * (D174).
 *
 * Nothing here is a Restro judgement about a song: no popularity, no count, no venue's opinion.
 * Those live on the requests.
 */
export const songs = restro.table(
  'songs',
  {
    id: text('id').primaryKey(),
    /** The music service this came from, as a provider kind (one service in release 1). */
    providerKind: text('provider_kind').notNull(),
    /** *Backend*: the service's own id of the track. */
    providerRef: text('provider_ref').notNull(),
    title: text('title').notNull(),
    artist: text('artist').notNull(),
    albumTitle: text('album_title'),
    /** The track's length as the service gives it, in milliseconds. */
    durationMs: integer('duration_ms'),
    /** The cover the service serves, as an absolute https address; shown with its attribution. */
    artworkUrl: text('artwork_url'),
    /** The service's own short preview, where it has one. */
    previewUrl: text('preview_url'),
    /** The recording's ISRC, where the service gives one. */
    isrc: text('isrc'),
    /** Whether the service marks the recording explicit; null when it says nothing. */
    explicit: boolean('explicit'),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
    /** The last write that took the service's answer: what D174's refresh and the purge compare. */
    refreshedAt: timestamp('refreshed_at', { withTimezone: true }).notNull().defaultNow(),
    ...serviceProvenance(),
  },
  (t) => [
    // One row per track of one service: the key every write conflicts on (D173 §3).
    unique('songs_provider_ref_unique').on(t.providerKind, t.providerRef),
    index('songs_refreshed_at_idx').on(t.refreshedAt),
    check('songs_id_format', sql`${t.id} ~ '^sg_[0-9A-Za-z]+$'`),
    check('songs_provider_kind', sql`${t.providerKind} ~ ${PROVIDER_KIND_PATTERN}`),
    // The music service's ids may start with `-` or `_`, which a payment reference may not (#1232).
    check('songs_provider_ref', sql`${t.providerRef} ~ '^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,254}$'`),
    check('songs_title', sql`length(btrim(${t.title})) between 1 and 300`),
    check('songs_artist', sql`length(btrim(${t.artist})) between 1 and 300`),
    check(
      'songs_album_title',
      sql`${t.albumTitle} is null or length(btrim(${t.albumTitle})) between 1 and 300`,
    ),
    check(
      'songs_duration_ms',
      sql`${t.durationMs} is null or ${t.durationMs} between 1 and 86400000`,
    ),
    // The length is its own test: a Postgres pattern counts no higher than 255, and one that asks for
    // more is an error on every row it reads, not a refusal (#1232). 2008 is `https://` and 2000 more.
    check(
      'songs_urls',
      sql`(${t.artworkUrl} is null or (${t.artworkUrl} ~ '^https://[^[:space:]]{3,}$' and length(${t.artworkUrl}) <= 2008)) and (${t.previewUrl} is null or (${t.previewUrl} ~ '^https://[^[:space:]]{3,}$' and length(${t.previewUrl}) <= 2008))`,
    ),
    check('songs_isrc', sql`${t.isrc} is null or ${t.isrc} ~ '^[A-Z]{2}[0-9A-Z]{3}[0-9]{7}$'`),
    ...provenanceChecks('songs', t),
  ],
)

/**
 * What the music search has spent of the service's daily allowance, one row per the service's own
 * quota day (D182; #522). Platform-wide, like the catalogue beside it and like the allowance
 * itself: the key is Restro's, not a venue's, and the ration is the whole platform's.
 *
 * `quota_date` is the *service's* day, not ours: "Daily quotas reset at midnight Pacific Time
 * (PT)" (developers.google.com/youtube/v3/determine_quota_cost, read 2026-11-30), so the caller
 * works the date out in `America/Los_Angeles` and never in the venue's time zone or in UTC. One
 * row per provider kind, so a second service would ration separately.
 *
 * The ceiling is deliberately *not* a column: it is the service's own published number, and it
 * belongs in code with its source cited, where a reader can see where it came from. The row holds
 * only what we have spent — counted before the call and never given back, because the service
 * charges a unit for an invalid request too ("All API requests, including invalid requests, incur
 * a quota cost of at least one point", same page). That is why there is no rollback.
 *
 * Upserted through `withSystem` by `apps/web/src/music/`, as `worker_heartbeats` is upserted by
 * the worker: it is the search layer's own operational state, neither menu data nor a service row
 * of a venue's night. It carries `source`, `actor` and `job` all the same (rule 2), and no layer.
 * Old rows are the purge job's to drop (Martin, 11-30); nothing else ever deletes one.
 *
 * `venues_spent` beside the units is the one platform-wide fact a venue's own share needs
 * (migration 0080, #963): see its comment on the column.
 */
export const musicSearches = restro.table(
  'music_searches',
  {
    /** The music service, as its package names itself. */
    providerKind: text('provider_kind').notNull(),
    /** The service's own quota day (see above), as a date with no time zone of its own. */
    quotaDate: date('quota_date', { mode: 'string' }).notNull(),
    /** How many calls of the rationed bucket have been counted against that day. */
    spent: integer('spent').notNull().default(0),
    /**
     * How many distinct venues have taken at least one unit of that quota day (#963).
     *
     * A count and nothing more: no venue id, no per-venue detail, nothing a reader could tie to a
     * club. It lives on this row rather than being counted over `music_venue_searches`, because
     * that table is tenant data and a count over it inside one tenant's row-level security sees
     * only that tenant's venues — which, with every club its own organisation, would read every
     * venue as the only one spending and let each take the whole ration. This row is a `'system'`
     * row, readable in every tenant scope, so the one platform-wide number the share needs is
     * exact. Incremented by the same writer as `spent`, once per venue per quota day: on the call
     * that creates that venue's own row for the day.
     */
    venuesSpent: integer('venues_spent').notNull().default(0),
    firstSpentAt: timestamp('first_spent_at', { withTimezone: true }).notNull().defaultNow(),
    lastSpentAt: timestamp('last_spent_at', { withTimezone: true }).notNull().defaultNow(),
    ...serviceProvenance(),
  },
  (t) => [
    primaryKey({ name: 'music_searches_pkey', columns: [t.providerKind, t.quotaDate] }),
    check('music_searches_provider_kind', sql`${t.providerKind} ~ ${PROVIDER_KIND_PATTERN}`),
    check('music_searches_spent', sql`${t.spent} >= 0`),
    check('music_searches_venues_spent', sql`${t.venuesSpent} >= 0`),
    ...provenanceChecks('music_searches', t),
  ],
)

/**
 * What one venue's guests have spent of the platform's daily search ration, one row per venue per
 * the service's own quota day (#963; D182). `music_searches` beside it counts the platform's day;
 * this counts a venue's share of it, so one room cannot take everybody's.
 *
 * **Why this one is tenant data and `music_searches` is not.** The ration and the key are the
 * platform's, which is why that row has neither tenant nor venue. A count of what *this venue's*
 * guests did is the venue's, so the row is tenant-scoped like every other venue row: NOT NULL
 * `tenant_id`, FORCE ROW LEVEL SECURITY through `enable_tenant_rls` (migration 0080), and the rows
 * go with the venue in the purge (`VENUE_SERVICE_TABLES`). There is no age sweep: nothing keeps a
 * day's counters once the venue is gone, and the quota day is their whole key.
 *
 * `quota_date` is the *service's* day and not ours, exactly as `music_searches`: worked out in
 * `America/Los_Angeles` by the one caller, never in the venue's time zone and never the service
 * day (D45 is a night of service; this is someone else's quota).
 *
 * The share itself is deliberately *not* a column: it is our own number, it belongs in code beside
 * the ration it is a fraction of, and it moves with it. The row holds only what a venue has spent
 * — counted before the call and never given back, for the same reason `music_searches` is (the
 * service charges a unit for an invalid request too). Written in one upsert before the platform's
 * own unit is taken; nothing else writes it and nothing but the purge ever deletes one.
 *
 * How many venues are spending the day at all is **not** read from here: that question is
 * platform-wide, these rows are one tenant's, and `music_searches.venues_spent` answers it exactly
 * in every tenant scope. Nothing here is ever read across tenants.
 */
export const musicVenueSearches = restro.table(
  'music_venue_searches',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    /** The music service, as its package names itself. */
    providerKind: text('provider_kind').notNull(),
    /** The service's own quota day (see above), as a date with no time zone of its own. */
    quotaDate: date('quota_date', { mode: 'string' }).notNull(),
    /** How many calls of the rationed bucket this venue's guests have been counted for. */
    spent: integer('spent').notNull().default(0),
    firstSpentAt: timestamp('first_spent_at', { withTimezone: true }).notNull().defaultNow(),
    lastSpentAt: timestamp('last_spent_at', { withTimezone: true }).notNull().defaultNow(),
    ...serviceProvenance(),
  },
  (t) => [
    primaryKey({
      name: 'music_venue_searches_pkey',
      columns: [t.tenantId, t.providerKind, t.quotaDate, t.venueId],
    }),
    venueFk('music_venue_searches', t),
    // One index only: every read of these rows is by the whole primary key (the venue's own row for
    // the quota day), and this one is for the purge's `venue_id` sweep, which the key cannot serve.
    index('music_venue_searches_venue_id_idx').on(t.venueId),
    check('music_venue_searches_provider_kind', sql`${t.providerKind} ~ ${PROVIDER_KIND_PATTERN}`),
    check('music_venue_searches_spent', sql`${t.spent} >= 0`),
    ...provenanceChecks('music_venue_searches', t),
  ],
)

/**
 * A venue's prices for song requests (`pl_`), as a list with one row rather than a column on the
 * settings (D162 point 4; decision log row 1.10a point 3): a price change mid-night must not
 * re-price the requests already waiting, so each price is its own row, each request names the row
 * that priced it, and an old row is never rewritten. The current row is the one with no `ended_at`,
 * and a venue that has taken its price away has none at all: every request it takes is then free
 * (D196), which is why clearing ends the current row and writes no successor.
 *
 * Two prices: a request and a greeting. D169 priced two kinds of greeting and so kept two columns
 * here; D203 left one kind and D204 one price, and 0087 collapsed the pair into `greeting_minor`,
 * carrying the value a guest attaching a greeting to a song was quoted (the tied price), and the
 * other venue's own value where only that one was set. A greeting price is independent of the
 * switch: nothing nulls it when greetings go off, and nothing needs to, because the greeting order
 * is refused at the switch before it ever reads a price. So a price left behind a closed switch is
 * inert, and #999 relies on exactly that when it hands a remembered price back.
 */
export const songPrices = restro.table(
  'song_prices',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    /** What one song request costs, in the currency's minor units (rule 8). */
    requestMinor: bigint('request_minor', { mode: 'number' }).notNull(),
    /** What a greeting costs, with or without a song (D204); null where the venue takes none. */
    greetingMinor: bigint('greeting_minor', { mode: 'number' }),
    /** ISO 4217, upper case: the venue's. */
    currency: text('currency').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    /**
     * When it stopped standing: a later row replaced it, or the venue took its price away and
     * wrote no successor (D196). Null on the venue's current prices.
     */
    endedAt: timestamp('ended_at', { withTimezone: true }),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('song_prices_tenant_id_id_unique').on(t.tenantId, t.id),
    venueFk('song_prices', t),
    // One current row per venue, or none where the venue has taken its price away: the index
    // forbids two and not none, which is what makes a free venue a valid state (D196).
    uniqueIndex('song_prices_current_unique')
      .on(t.tenantId, t.venueId)
      .where(sql`${t.endedAt} is null`),
    index('song_prices_venue_started_idx').on(t.venueId, t.startedAt.desc()),
    check('song_prices_id_format', sql`${t.id} ~ '^pl_[0-9A-Za-z]+$'`),
    check('song_prices_currency', sql`${t.currency} ~ '^[A-Z]{3}$'`),
    // Money is whole minor units and above zero (rule 8); a free request is the absence of a
    // current row (D196), never a price of nothing — which is why a price of nothing stays
    // impossible: a venue that charges for nothing and a venue that charges nothing are told apart
    // by whether a row stands here at all.
    check('song_prices_request_minor', sql`${t.requestMinor} > 0`),
    check('song_prices_greeting_minor', sql`${t.greetingMinor} is null or ${t.greetingMinor} > 0`),
    check(
      'song_prices_ended_after_started',
      sql`${t.endedAt} is null or ${t.endedAt} >= ${t.startedAt}`,
    ),
    ...provenanceChecks('song_prices', t),
  ],
)

/**
 * A venue's settings for song requests (D171): one row per venue, created with the defaults by the
 * first command that needs them, as `reservation_settings` is. The prices are deliberately not here
 * (`song_prices` above). The owner's screen is SR-9 (#529); the commands here read these.
 *
 * What is not a setting, and so has no column: who may open and close requests (the roles that
 * already hold the ordering pause, D168), any blocked artist, title word or genre (D167, which
 * struck them as undeliverable), and an intake cap (D168: there is none).
 */
export const songSettings = restro.table(
  'song_settings',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    /** Whether the venue runs song requests at all (D171: off until the venue turns it on). */
    requestsOn: boolean('requests_on').notNull().default(false),
    /** Whether a guest may ask without paying; queued behind every paid one (D162; D171: off). */
    freeRequestsOn: boolean('free_requests_on').notNull().default(false),
    /** How many requests sit with the DJ at once (D164; D171: 3). The DJ changes it too. */
    awaitingSetSize: integer('awaiting_set_size').notNull().default(3),
    /** Requests stop this long before the planned end of the night (D168; D171: 30). */
    autoStopMinutes: integer('auto_stop_minutes').notNull().default(30),
    /**
     * The same song may not be asked again within this many minutes (D168; D171: 30). 0 still waits
     * the DJ's one-minute undo of a play-mark (D209).
     */
    sameSongMinutes: integer('same_song_minutes').notNull().default(30),
    /** How long a held request may sit unplayed before it is released (D163; D171: 90). */
    releaseMinutes: integer('release_minutes').notNull().default(90),
    /**
     * Whether the venue takes greetings at all (D171: off until the venue turns it on). D169 had a
     * switch for each of its two kinds of greeting; D203 left one kind and D204 one switch, and
     * 0087 collapsed the pair into this column, on where the venue had either of them on.
     */
    greetingsOn: boolean('greetings_on').notNull().default(false),
    /**
     * Whether a greeting may be given at no charge where the venue has set no greeting price
     * (D196). Off by default: the venue decides whether it gives a greeting away, and saying
     * nothing is saying no. **`free_` here means "at no charge"**, as it does in
     * `free_requests_on`; the older columns whose "free" meant free-standing (a greeting with no
     * song, one of D169's two kinds) left with 0087. That migration collapsed this pair too, on
     * where the venue gave either kind away.
     */
    freeGreetingsOn: boolean('free_greetings_on').notNull().default(false),
    /** Whether a guest's name may show at all; each guest still chooses his own (D162; D171: on). */
    showGuestNames: boolean('show_guest_names').notNull().default(true),
    /**
     * How many free requests one guest may have waiting at once (D193: 1). Only requests still
     * waiting count, not those already with the DJ; paid requests are never capped. A guest is the
     * song-session cookie, per venue.
     */
    freeRequestsPerGuest: integer('free_requests_per_guest').notNull().default(1),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'song_settings_pkey', columns: [t.tenantId, t.venueId] }),
    venueFk('song_settings', t),
    check('song_settings_awaiting_set_size', sql`${t.awaitingSetSize} between 1 and 20`),
    check('song_settings_auto_stop_minutes', sql`${t.autoStopMinutes} between 0 and 240`),
    check('song_settings_same_song_minutes', sql`${t.sameSongMinutes} between 0 and 1440`),
    check('song_settings_release_minutes', sql`${t.releaseMinutes} between 5 and 720`),
    check('song_settings_free_requests_per_guest', sql`${t.freeRequestsPerGuest} between 1 and 20`),
    ...provenanceChecks('song_settings', t),
  ],
)

/**
 * The venue's intake state for one night (D168): whether the door is open to new requests, who
 * opened or closed it, and when the night's end released what was still held. One row per venue per
 * service day, for the same reason `reservation_nights` is its own table: the door closes while the
 * night is still going, so this is not a column on `service_days`.
 *
 * The DJ's door is over the automatic stop (D168): `auto_stopped_at` records that the stop fired,
 * and the DJ may open the door again afterwards.
 */
export const songNights = restro.table(
  'song_nights',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    serviceDate: date('service_date', { mode: 'string' }).notNull(),
    /** Whether new requests are taken right now (D168). Requests closed is where a night starts. */
    requestsOpen: boolean('requests_open').notNull().default(false),
    openedAt: timestamp('opened_at', { withTimezone: true }),
    /** Who last opened or closed the door (the service actor's text); null for the automatic stop. */
    doorBy: text('door_by'),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    /** When the automatic stop closed the door (D171's `auto_stop_minutes`). */
    autoStoppedAt: timestamp('auto_stopped_at', { withTimezone: true }),
    /** When the night's end released every request still held (decision log row 1.13). */
    sweptAt: timestamp('swept_at', { withTimezone: true }),
    /** How many requests the sweep released: what the night's report shows (SR-10). */
    sweptCount: integer('swept_count'),
    /** How many requests entered the awaiting-play set tonight: `song_awaiting`'s next number. */
    awaitingEntered: integer('awaiting_entered').notNull().default(0),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'song_nights_pkey', columns: [t.tenantId, t.venueId, t.serviceDate] }),
    venueFk('song_nights', t),
    check(
      'song_nights_door_by',
      sql`${t.doorBy} is null or ${t.doorBy} ~ ${SERVICE_ACTOR_PATTERN}`,
    ),
    check('song_nights_open_pair', sql`not ${t.requestsOpen} or ${t.openedAt} is not null`),
    check('song_nights_swept_pair', sql`(${t.sweptCount} is null) = (${t.sweptAt} is null)`),
    check('song_nights_swept_count', sql`${t.sweptCount} is null or ${t.sweptCount} >= 0`),
    check('song_nights_awaiting_entered', sql`${t.awaitingEntered} >= 0`),
    ...provenanceChecks('song_nights', t),
  ],
)

/** What a request is: a song to play, or a greeting on its own with no song (D169). */
export const SONG_REQUEST_KINDS = ['song', 'greeting'] as const

/**
 * Where a request stands (decision log rows 1.12, 1.15, 1.18, 1.20, 1.22):
 * - `waiting` — in the queue, below the awaiting-play set; popularity may still move it up (D166).
 * - `with_dj` — in the awaiting-play set, which has no order inside it (D164).
 * - `played` — the DJ marked it played: the one path that captures the money (D163).
 * - `not_played` — the DJ marked it not played; the money is released, never captured.
 * - `withdrawn` — the guest took it back while it was still waiting (D166).
 * - `refused` — the DJ refused it in one tap, with a reason from the fixed list (D167).
 * - `released` — it sat held longer than the venue's release time (D163), or no guest behind it had
 *   asked free, held money or could still confirm a card (D207). Never a refund.
 * - `swept` — the night ended with it still held, and the end released it (row 1.13).
 */
export const SONG_REQUEST_STATUSES = [
  'waiting',
  'with_dj',
  'played',
  'not_played',
  'withdrawn',
  'refused',
  'released',
  'swept',
] as const

/** The statuses a request is finished in: its money is captured or let go, and nothing moves it. */
export const SONG_REQUEST_FINAL_STATUSES = [
  'played',
  'not_played',
  'withdrawn',
  'refused',
  'released',
  'swept',
] as const

/**
 * One song request (`sq_`, D162 to D170): what was asked for, what it costs, where it stands and
 * what the DJ did with it. One live request per song per night at a venue; a second guest asking
 * for the same song adds their ask to this one (D166) and gets their own `song_supports` row and
 * their own `payments` row against it (row 1.10a point 5) — never a bigger number on one row.
 *
 * It carries **no table and no sitting** (D170): the guest's session knows the table, and the
 * request deliberately never does. The guest is his session's sha-256 and nothing else (D165): no
 * profile, no phone, no device, and nothing of him on this row but the name he typed.
 * `guest_session_hash` and `guest_name` are the guest who asked; each later guest's own are on
 * their `song_supports` row — and so is the one address a paying guest may leave for the provider's
 * own payment confirmation, which lives no longer than their hold (`song_supports.receipt_email`,
 * D189).
 *
 * `amount_minor` is what one guest pays and is stored on every request always, free ones
 * included, with the `song_prices` row that priced it (row 1.10a points 1 and 4): a price change
 * mid-night never re-prices this row. Order is `(priority, asked_at)` computed on read, never a
 * stored position (point 2); `supporters` is the count D166 orders by, kept here because the
 * ordering read needs it and each command that changes it holds the request's lock.
 */
export const songRequests = restro.table(
  'song_requests',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    serviceDate: date('service_date', { mode: 'string' }).notNull(),
    kind: text('kind').notNull(),
    /** The song asked for; null on a greeting order, which has none (D203). */
    songId: text('song_id'),
    /** The sha-256 of the asking guest's session cookie; the cookie is never stored (D165). */
    guestSessionHash: text('guest_session_hash').notNull(),
    /** The name that guest chose to show, or null for none (D162). Never a name he didn't give. */
    guestName: text('guest_name'),
    /**
     * The words of a greeting order; null on a song, which carries none (D203). A greeting is its
     * own order with its own row, its own hold and its own mark, so these words are the order's own
     * subject and not a field riding on a song: the row's `status`, `marked_at` and `marked_by`
     * carry where the greeting stands, exactly as they do for a song.
     */
    greetingText: text('greeting_text'),
    /**
     * The guest's own song request this greeting is to be read with, or null for one read on its
     * own (D203). It is a request **to the DJ and not a promise**: nothing enforces that the
     * greeting is read before, with or after its song, and a greeting never holds its song back.
     *
     * Not `song_id`: a greeting row may name no song (`song_requests_song_or_greeting`) and one
     * live request per song per night is unique on that column
     * (`song_requests_live_song_unique`), so the greeting would collide with the song request
     * itself. The command checks that the song is this guest's own and still unplayed, and refuses
     * the order rather than quietly reading the greeting alone (D203).
     */
    attachedToId: text('attached_to_id'),
    status: text('status').notNull().default('waiting'),
    /** The phone's action id (idempotency); cleared by the night's sweep (`song_night.sweep`). */
    actionId: text('action_id'),
    /** Whether it was asked without paying (D162): queued behind every paid request. */
    isFree: boolean('is_free').notNull().default(false),
    /** What one guest pays, in minor units; 0 on a free request (rule 8). */
    amountMinor: bigint('amount_minor', { mode: 'number' }).notNull(),
    /** ISO 4217, upper case: the price row's. */
    currency: text('currency').notNull(),
    /** The `song_prices` row that priced it (row 1.10a point 4); null on a free request. */
    priceId: text('price_id'),
    /** How many distinct guests have asked for this song: what D166 orders by, earliest ask first. */
    supporters: integer('supporters').notNull().default(1),
    askedAt: timestamp('asked_at', { withTimezone: true }).notNull().defaultNow(),
    /** When the venue's release time runs out on a held request (D163); null once it is final. */
    releaseBy: timestamp('release_by', { withTimezone: true }),
    /** When the DJ marked it played or not played (D168); the undo window counts from here. */
    markedAt: timestamp('marked_at', { withTimezone: true }),
    /** Who marked it (the service actor's text). */
    markedBy: text('marked_by'),
    /** Why it is not played, withdrawn, refused, released or swept: a code from core's list. */
    reason: text('reason'),
    /** When it reached a final status. */
    settledAt: timestamp('settled_at', { withTimezone: true }),
    ...serviceProvenance(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('song_requests_tenant_id_id_unique').on(t.tenantId, t.id),
    unique('song_requests_tenant_id_action_id_unique').on(t.tenantId, t.actionId),
    venueFk('song_requests', t),
    foreignKey({
      name: 'song_requests_song_fk',
      columns: [t.songId],
      foreignColumns: [songs.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'song_requests_price_fk',
      columns: [t.tenantId, t.priceId],
      foreignColumns: [songPrices.tenantId, songPrices.id],
    }),
    // The song a greeting is to be read with, within the tenant as every reference of this table
    // is: `song_requests_tenant_id_id_unique` is the pair it points at.
    foreignKey({
      name: 'song_requests_attached_to_fk',
      columns: [t.tenantId, t.attachedToId],
      foreignColumns: [t.tenantId, t.id],
    }),
    // One live request per song per night: a later ask for the same song is added to it (D166).
    // Once it is settled and the cooldown has passed, the song may be asked for again.
    uniqueIndex('song_requests_live_song_unique')
      .on(t.tenantId, t.venueId, t.serviceDate, t.songId)
      .where(sql`${t.songId} is not null and ${t.settledAt} is null`),
    // The night's queue, read in order and filtered by status.
    index('song_requests_night_idx').on(t.venueId, t.serviceDate, t.askedAt),
    // The requests this guest asked for themselves (their second asks are their own rows).
    index('song_requests_session_idx').on(t.tenantId, t.guestSessionHash, t.askedAt.desc()),
    // The release sweep: the requests whose time is running out (D163). Since D193 a free request
    // carries a release time too, and it held nothing to release.
    index('song_requests_release_by_idx').on(t.releaseBy).where(sql`${t.releaseBy} is not null`),
    // The greetings asked to be read with one song: the DJ's card reads them by this column.
    index('song_requests_attached_to_idx')
      .on(t.tenantId, t.attachedToId)
      .where(sql`${t.attachedToId} is not null`),
    check('song_requests_id_format', sql`${t.id} ~ '^sq_[0-9A-Za-z]+$'`),
    check(
      'song_requests_song_id_format',
      sql`${t.songId} is null or ${t.songId} ~ '^sg_[0-9A-Za-z]+$'`,
    ),
    check(
      'song_requests_price_id_format',
      sql`${t.priceId} is null or ${t.priceId} ~ '^pl_[0-9A-Za-z]+$'`,
    ),
    check('song_requests_kind', sql`${t.kind} in ${sqlWords(SONG_REQUEST_KINDS)}`),
    check('song_requests_status', sql`${t.status} in ${sqlWords(SONG_REQUEST_STATUSES)}`),
    // A song request names its song and carries no words; a greeting order is words and no song.
    // The words belong to the kind, which is what replaced the greeting's own state columns
    // (`song_requests_greeting_state` and `song_requests_greeting_answered`, migration 0086): a
    // song row with a greeting's words on it would be a greeting nothing can mark (D203).
    check(
      'song_requests_song_or_greeting',
      sql`case when ${t.kind} = 'song' then ${t.songId} is not null and ${t.greetingText} is null else ${t.songId} is null and ${t.greetingText} is not null end`,
    ),
    check(
      'song_requests_greeting_text',
      sql`${t.greetingText} is null or length(btrim(${t.greetingText})) between 1 and 200`,
    ),
    check(
      'song_requests_attached_to_id_format',
      sql`${t.attachedToId} is null or ${t.attachedToId} ~ '^sq_[0-9A-Za-z]+$'`,
    ),
    // Only a greeting is read with a song, and never with itself.
    check(
      'song_requests_attached_to_greeting',
      sql`${t.attachedToId} is null or ${t.kind} = 'greeting'`,
    ),
    check('song_requests_attached_to_not_self', sql`${t.attachedToId} is distinct from ${t.id}`),
    check(
      'song_requests_guest_name',
      sql`${t.guestName} is null or length(btrim(${t.guestName})) between 1 and 40`,
    ),
    check('song_requests_guest_session_hash', sql`${t.guestSessionHash} ~ '^[0-9a-f]{64}$'`),
    check('song_requests_action_id', sql`${t.actionId} is null or ${t.actionId} ~ ${NAME_PATTERN}`),
    check('song_requests_currency', sql`${t.currency} ~ '^[A-Z]{3}$'`),
    // A free request costs nothing and names no price row; a paid one costs something and names one.
    check(
      'song_requests_amount',
      sql`case when ${t.isFree} then ${t.amountMinor} = 0 and ${t.priceId} is null else ${t.amountMinor} > 0 and ${t.priceId} is not null end`,
    ),
    check('song_requests_supporters', sql`${t.supporters} >= 1`),
    check(
      'song_requests_marked_pair',
      sql`(${t.markedAt} is null) = (${t.markedBy} is null) and (${t.status} not in ('played', 'not_played') or ${t.markedAt} is not null)`,
    ),
    check(
      'song_requests_marked_by',
      sql`${t.markedBy} is null or ${t.markedBy} ~ ${SERVICE_ACTOR_PATTERN}`,
    ),
    check('song_requests_reason', sql`${t.reason} is null or ${t.reason} ~ ${NAME_PATTERN}`),
    // A played request is never given a reason: there is nothing to explain.
    check(
      'song_requests_played_has_no_reason',
      sql`${t.status} <> 'played' or ${t.reason} is null`,
    ),
    check(
      'song_requests_settled',
      sql`(${t.settledAt} is not null) = (${t.status} in ${sqlWords(SONG_REQUEST_FINAL_STATUSES)})`,
    ),
    ...provenanceChecks('song_requests', t),
  ],
)

/**
 * One guest's `song_supports` row of one request (D166; decision log row 1.5 and row 1.10a point
 * 5): the row that says this session asked for this song and what it paid. The guest who asked
 * first has one too, so a request's guests are exactly its `song_supports` rows and `supporters` is
 * their count.
 *
 * Each row carries **its own payment** (`payments`, kind `song_request`), because every guest
 * pays the full one price and a refusal releases every one of them separately. A free request's
 * rows have no payment. Each guest chooses for themselves whether their name shows (D162), so the
 * name is here and not only on the request.
 *
 * **No row carries a greeting** (D203): a greeting is its own order, on its own `song_requests`
 * row, with its own hold and its own mark. The five greeting columns this table held for the one
 * guest whose greeting was not the asker's went with migration 0086, and so did the care D200 asked
 * for in reading two greeting states apart. `greeting_minor`, the share of one hold that had paid
 * for a greeting, went with migration 0088 and its check with it (#1119): a hold is captured or let
 * go whole, so `amount_minor` alone says what it was for.
 *
 * This is the one row a guest's own phone reads: their session's sha-256 is the whole of their
 * identity, and nothing joins one session to another, to a table or to a person. The one address a
 * guest may leave, for the provider's own payment confirmation, is here too and lives no longer
 * than his hold (`receipt_email`, D189).
 */
export const songSupports = restro.table(
  'song_supports',
  {
    /**
     * This backing's own id (`sb_`, migration 0083): the one handle anything outside the backend
     * has on this row. The table is keyed by the tenant, the request and the guest's session hash,
     * and that hash is the whole of the guest's identity (D165) and may never reach a screen
     * (rule 3) — so the DJ's answer to a greeting of this guest's own (D200) names this id instead.
     *
     * Not the primary key: the key stays where it was, because nothing needs the table re-keyed and
     * every reader of it reaches a row by the guest and their request. A re-ask keeps the row and so
     * keeps this id (`onConflictDoUpdate` in `core/service/songs/ask.ts` never sets it again).
     */
    id: text('id').notNull(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    songRequestId: text('song_request_id').notNull(),
    /** The sha-256 of this guest's session cookie; the cookie itself is never stored (D165). */
    guestSessionHash: text('guest_session_hash').notNull(),
    /** The name this guest chose to show, or null for none (D162). */
    guestName: text('guest_name'),
    /**
     * The phone's action id for the tap that wrote this row, which is what makes a lost answer
     * harmless: the same tap again is answered with this row instead of being refused. It is the
     * row's own key and not the payment's, because **a free `song_supports` row has no payment** to
     * carry one (`payment_id` below) — reaching the `song_supports` row through its payment made
     * the guarantee hold for a paid tap and not for a free one (#751). Null on a row written before
     * migration `0071`.
     *
     * **A known limit, because this is one row per guest per request and not one row per tap.** A
     * guest who takes their ask back and asks for the request again reuses this row, and the
     * newest tap's id overwrites the one before it: so a stale replay of a tap older than the
     * current one finds nothing here. It is refused `already_supporting` while the guest stands
     * behind the request, and `request_settled` where that tap had opened a payment, whose own
     * `action_id` still names it (#1233). The alternative, keeping the
     * first tap's id, would leave the newest tap with no idempotency at all, and a row per tap is
     * not worth a table for a corner two taps and a withdrawal deep. What must never happen is a
     * replay reviving a `song_supports` row the guest deliberately withdrew, which is why the
     * lookup in `core/service/songs/ask.ts` matches withdrawn rows too and answers from them rather
     * than walking on into the insert.
     *
     * Cleared by the night's sweep (`song_night.sweep`), on every `song_supports` row of the night,
     * free ones included; the same sweep clears `card_hash` and `receipt_email`.
     */
    actionId: text('action_id'),
    /**
     * The email this guest chose to leave on the pay step so that the **payment provider** sends
     * him its own confirmation of the payment (D189 points 1, 2 and 8a). Optional and never
     * required: null is the ordinary case and nothing about the request waits on it. Restro sends
     * no payment email of its own for a song request.
     *
     * It is stored because the guest's tap does not create the hold: the worker does, from the
     * `priced` step, so the address has to survive from the tap to that call (D189 point 8a). It is
     * kept for that one purpose — not for marketing, not for recognising a returning guest, not for
     * a second email — and it goes nowhere else: never into a log line, the night's Log, a snapshot,
     * a published file, a CSV or a face (D189 point 8, rule 3).
     *
     * **Cleared as soon as it has done its job** (D189 point 8b): at the hold's end, whichever way
     * it ends — the capture or the release (`settleSongPayment` in `core/service/songs/money.ts`) —
     * and by the night's sweep, which clears it with the card hash for anything that ended without
     * one. So a guest's address never outlives his hold.
     *
     * It is here, on the guest's own `song_supports` row, and **not on `payments`**:
     * `song_supports` exists only for song requests, and the create-hold call takes the address
     * from this row alone, so no bill payment, group payment or booking prepayment can put one in
     * front of the payment provider, and D125 3.7 stays whole for them by construction. Do not read
     * that as "only a song request has an address": `payments.receipt_email`, two thousand lines
     * up, is a different thing of the same name (migration 0041, #186, D127) — the address a guest
     * leaves so the **POS** issues the venue's own electronic receipt, erased by
     * `payments_erase_receipt_email` when the payment leaves `PAYMENT_EMAIL_STATES` and never
     * passed to a payment provider. This row is also already the guest-private one
     * (`guest_session_hash`, `guest_name`, `card_hash`), with the sweep that clears the private
     * ones.
     */
    receiptEmail: text('receipt_email'),
    /** This guest's payment; null only on a free request, which has none (D162). */
    paymentId: text('payment_id'),
    /** Whether this `song_supports` row was free: the switch that says whether it has a payment. */
    isFree: boolean('is_free').notNull().default(false),
    /** What this guest pays, in minor units; 0 when free (rule 8): the request's one price. */
    amountMinor: bigint('amount_minor', { mode: 'number' }).notNull(),
    supportedAt: timestamp('supported_at', { withTimezone: true }).notNull().defaultNow(),
    /** When this guest took their own ask back (D166), leaving the others' standing. */
    withdrawnAt: timestamp('withdrawn_at', { withTimezone: true }),
    /**
     * The sha-256 of the card key behind this `song_supports` row's hold (#747), so a second
     * `song_supports` row on the same card behind one request can be told from a second guest. A
     * hash, never the key; backend only (never in a log line, the queue file, a snapshot or the
     * guest API); compared only within one venue's request; null where the key was null (no charge
     * yet, or the provider did not say), for a free `song_supports` row, and once the night's sweep
     * has cleared it. No unique index: one card may legitimately stand behind two different
     * requests.
     */
    cardHash: text('card_hash'),
    ...serviceProvenance(),
  },
  (t) => [
    primaryKey({
      name: 'song_supports_pkey',
      columns: [t.tenantId, t.songRequestId, t.guestSessionHash],
    }),
    // One tap writes one `song_supports` row, as it writes one request and one payment
    // (`song_requests`, `payments`, `payment_holds`, `sent_orders` all declare the same pair).
    // Nulls pass a unique constraint, so the rows written before `0071` need no backfill.
    unique('song_supports_tenant_id_action_id_unique').on(t.tenantId, t.actionId),
    // The backing's own id, unique within the tenant as every other id of this schema is: a command
    // given an `sb_` id finds one row of one tenant and no other (migration 0083).
    unique('song_supports_tenant_id_id_unique').on(t.tenantId, t.id),
    venueFk('song_supports', t),
    foreignKey({
      name: 'song_supports_request_fk',
      columns: [t.tenantId, t.songRequestId],
      foreignColumns: [songRequests.tenantId, songRequests.id],
    }),
    foreignKey({
      name: 'song_supports_payment_fk',
      columns: [t.tenantId, t.paymentId],
      foreignColumns: [payments.tenantId, payments.id],
    }),
    // One payment belongs to one `song_supports` row, once.
    uniqueIndex('song_supports_payment_unique')
      .on(t.tenantId, t.paymentId)
      .where(sql`${t.paymentId} is not null`),
    // This guest's own requests and `song_supports` rows: the only read their phone ever makes
    // (D165).
    index('song_supports_session_idx').on(t.tenantId, t.guestSessionHash, t.supportedAt.desc()),
    check('song_supports_id_format', sql`${t.id} ~ '^sb_[0-9A-Za-z]+$'`),
    check('song_supports_request_id_format', sql`${t.songRequestId} ~ '^sq_[0-9A-Za-z]+$'`),
    check(
      'song_supports_payment_id_format',
      sql`${t.paymentId} is null or ${t.paymentId} ~ '^py_[0-9A-Za-z]+$'`,
    ),
    check('song_supports_guest_session_hash', sql`${t.guestSessionHash} ~ '^[0-9a-f]{64}$'`),
    check(
      'song_supports_card_hash',
      sql`${t.cardHash} is null or ${t.cardHash} ~ '^[0-9a-f]{64}$'`,
    ),
    // One address, trimmed, inside the length the provider seam accepts (`z.email().max(254)`).
    // The boundary's own validation is the real one; this is the floor the table keeps.
    check(
      'song_supports_receipt_email',
      sql`${t.receiptEmail} is null or (length(${t.receiptEmail}) between 3 and 254 and ${t.receiptEmail} ~ '^[^[:space:]@]+@[^[:space:]@]+$')`,
    ),
    check('song_supports_action_id', sql`${t.actionId} is null or ${t.actionId} ~ ${NAME_PATTERN}`),
    check(
      'song_supports_guest_name',
      sql`${t.guestName} is null or length(btrim(${t.guestName})) between 1 and 40`,
    ),
    // A free `song_supports` row has no payment and costs nothing; a paid one has its own payment
    // row.
    check(
      'song_supports_payment',
      sql`case when ${t.isFree} then ${t.paymentId} is null and ${t.amountMinor} = 0 else ${t.paymentId} is not null and ${t.amountMinor} > 0 end`,
    ),
    check(
      'song_supports_withdrawn_after_supported',
      sql`${t.withdrawnAt} is null or ${t.withdrawnAt} >= ${t.supportedAt}`,
    ),
    ...provenanceChecks('song_supports', t),
  ],
)

/**
 * The awaiting-play set: the requests sitting with the DJ right now (D164), as their own rows with
 * the order they entered it. The set itself has **no order inside it** — the DJ chooses freely
 * within it (row 1.20) and a guest is told only "with the DJ now" (D165) — so `entered_no` is the
 * record of how the night filled, never a position shown to anyone.
 *
 * A row leaves the set when its request is marked, withdrawn, refused, released or swept; the set
 * then fills itself from the queue (row 1.7: the working set fills itself, with no accept step). A
 * song whose mark was undone may enter again: its one row is reopened with its new `entered_no`.
 */
export const songAwaiting = restro.table(
  'song_awaiting',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    serviceDate: date('service_date', { mode: 'string' }).notNull(),
    songRequestId: text('song_request_id').notNull(),
    /** The n-th request to enter the set this night, from 1: a record, never a place shown. */
    enteredNo: integer('entered_no').notNull(),
    enteredAt: timestamp('entered_at', { withTimezone: true }).notNull().defaultNow(),
    /** When it left the set; null while it is still with the DJ. */
    leftAt: timestamp('left_at', { withTimezone: true }),
    ...serviceProvenance(),
  },
  (t) => [
    primaryKey({ name: 'song_awaiting_pkey', columns: [t.tenantId, t.songRequestId] }),
    venueFk('song_awaiting', t),
    foreignKey({
      name: 'song_awaiting_request_fk',
      columns: [t.tenantId, t.songRequestId],
      foreignColumns: [songRequests.tenantId, songRequests.id],
    }),
    // The night filled the set in one order, and each place in that order is used once.
    unique('song_awaiting_entered_no_unique').on(t.tenantId, t.venueId, t.serviceDate, t.enteredNo),
    // What is with the DJ now: the DJ's screen, and the answer a waiting guest's phone gets.
    index('song_awaiting_open_idx').on(t.venueId, t.serviceDate).where(sql`${t.leftAt} is null`),
    check('song_awaiting_request_id_format', sql`${t.songRequestId} ~ '^sq_[0-9A-Za-z]+$'`),
    check('song_awaiting_entered_no', sql`${t.enteredNo} >= 1`),
    check(
      'song_awaiting_left_after_entered',
      sql`${t.leftAt} is null or ${t.leftAt} >= ${t.enteredAt}`,
    ),
    ...provenanceChecks('song_awaiting', t),
  ],
)

/**
 * The same-song cooldown (D168; D171's `same_song_minutes`): one row per song per venue per night,
 * written when the DJ marks it played, and counted only while that request still stands as played: an
 * undone mark starts no pause (D164, D209). "Already played tonight" can only ever mean "played through
 * Restro" — we cannot see the DJ's own software (decision log, round 2) — so this table is the whole
 * of what the cooldown knows, and the DJ's eyes are the rest.
 */
export const songCooldowns = restro.table(
  'song_cooldowns',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    venueId: text('venue_id').notNull(),
    serviceDate: date('service_date', { mode: 'string' }).notNull(),
    songId: text('song_id').notNull(),
    /** When it was last marked played: the cooldown counts from here. */
    lastPlayedAt: timestamp('last_played_at', { withTimezone: true }).notNull().defaultNow(),
    /** The request last marked played; each later play of the song rewrites the row. */
    lastRequestId: text('last_request_id').notNull(),
    /** How many times it has been played tonight. */
    playedCount: integer('played_count').notNull().default(1),
    ...serviceProvenance(),
  },
  (t) => [
    primaryKey({
      name: 'song_cooldowns_pkey',
      columns: [t.tenantId, t.venueId, t.serviceDate, t.songId],
    }),
    venueFk('song_cooldowns', t),
    foreignKey({
      name: 'song_cooldowns_song_fk',
      columns: [t.songId],
      foreignColumns: [songs.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'song_cooldowns_request_fk',
      columns: [t.tenantId, t.lastRequestId],
      foreignColumns: [songRequests.tenantId, songRequests.id],
    }),
    check('song_cooldowns_song_id_format', sql`${t.songId} ~ '^sg_[0-9A-Za-z]+$'`),
    check('song_cooldowns_request_id_format', sql`${t.lastRequestId} ~ '^sq_[0-9A-Za-z]+$'`),
    check('song_cooldowns_played_count', sql`${t.playedCount} >= 1`),
    ...provenanceChecks('song_cooldowns', t),
  ],
)
