// The purge (D83, D96, D91): the only code that erases rows, through the role `restro_purge`
// (`@restro/db/purge`; dependency-cruiser lets nothing else import it). Two jobs:
//
//   purge-venue   a deleted venue, now ("Delete permanently"): its own rows go (areas, tables,
//                 routes, menus with their sections, the items only its menus placed, its values
//                 and change log, tags, versions, address names, the venue row), its public code
//                 and table codes are tombstoned (never reissued; a code by its hash since #70),
//                 its files are taken off the
//                 CDN and the organisation's index written again. Items the till or another
//                 venue still uses stay. Its paired tablets' own sign-in accounts go with their
//                 device rows (#863, D153: `eraseVenueDevices`).
//   purge-tick    daily: what is due in every organisation: venues 30 days in the bin, binned
//                 menus, POS instances removed 30 days ago (D91: their till layer, records and
//                 links, the items that came only from them and no menu places, their sections
//                 that sit in no menu any more),
//                 deleted areas and tables, versions past the rule in ../../core's
//                 `versionsToPurge`, the change log past two months, the photos nothing uses any
//                 more (#830: `purgeUnusedPhotos` in ./purge-photos.ts, which holds the rules;
//                 a night that erased a venue leaves them to the next), and the service rows past
//                 their retention (#84, D111, D122 §7: `purgeService`), the payments 18 months
//                 after they settled among them (#112), and the provider's notices 18 months
//                 after they arrived (#166: `purgeProviderNotices`, outside any organisation),
//                 and the song rows nothing refers to any more with the search's spent days
//                 (#522: `purgeCatalogue`, outside any organisation too). Before the service
//                 rows, the name of a staff member archived 18 months ago comes off the bookings
//                 they took (D186: `clearArchivedMakers`, through `applyService` as the app role,
//                 never a delete), so the member can then go with the rest. Last, the tablet
//                 accounts a refused pairing left behind, once a day old (#935:
//                 `purgeOrphanDeviceAccounts`). An erased person's own phones go with them,
//                 and the account only those phones signed in to (#1280).
//
// A venue's payments are money records kept 18 months (D122 §9): a deleted venue is purged only
// once every payment of it is due (#112, with D83), so its purge waits (`payments_kept`) while one
// is not settled, has an open dispute, or is inside its 18 months. One still waiting for a
// manager's answer is due at its 18 months like the rest (Martin 12-03): a deleted venue's staff
// can answer nothing, and the question would otherwise hold the venue's purge for ever.
//
// Every purge is one transaction on the purge role, scoped to the tenant (row-level security
// applies to that role as to the app's), and ends with a content-free `purge_log` row that also
// names the files to remove. They go after the transaction committed, so a store that refuses never
// holds the rows back; a run that stops in between is finished by the next one (#1546:
// ./purge-files.ts). The job runs are recorded on the app pool like every other job's.
//
// What fails in the tick stays and is tried again the next night, and everything else of the night
// is done all the same (#1546): every venue, menu, instance and step is caught on its own. The job
// then still ends as failed, and Restro's team is told once, with the ids of what failed.
//
// The purge pool is opened for the run and closed after it: a purge is rare, and the worker
// holds no idle connection as the role that may delete.
import {
  type AssetStore,
  bookingPath,
  currentPath,
  livePath,
  type PublishStore,
  snapshotPath,
  songQueuePath,
  tableTokenPath,
  venueIndexPath,
} from '@restro/assets'
import {
  CHANGE_LOG_DAYS,
  cutoff,
  INSTANCE_BIN_DAYS,
  isDue,
  JOB_NAMES,
  MENU_BIN_DAYS,
  type NodeId,
  PHOTOS_PER_NIGHT,
  type PurgeVenueJob,
  PurgeVenueJobSchema,
  type SnapshotId,
  TABLE_BIN_DAYS,
  tillSource,
  VENUE_BIN_DAYS,
  type VenueId,
  type VersionRow,
  versionsToPurge,
} from '@restro/core'
import { venueServesTill } from '@restro/core/apply'
import {
  ALERT_RULES,
  monthsBefore,
  NIGHT_RETENTION_DAYS,
  RECORD_RETENTION_MONTHS,
  serviceRetentionCutoffs,
} from '@restro/core/service'
import {
  areas,
  authOrganization,
  billReadings,
  createPool,
  type DbPool,
  events,
  fieldValues,
  integrations,
  itemFirstPublished,
  jobRuns,
  menuRoutes,
  menus,
  musicSearches,
  nodes,
  placementRemovals,
  placements,
  places,
  publishPointers,
  snapshots,
  songs,
  sourceLinks,
  sourceRecords,
  tags,
  tombstones,
  venueSlugHistory,
  venues,
  venueTables,
  withSystem,
  withTenant,
} from '@restro/db'
import { type PurgeTx, withSystemPurge, withTenantPurge } from '@restro/db/purge'
import {
  and,
  eq,
  getTableName,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  notExists,
  or,
  type SQL,
  sql,
} from 'drizzle-orm'
import type { Job } from 'pg-boss'
import type { z } from 'zod'

import { tillVenueLinks } from '../connectors'
import { summarizeError } from '../errors'
import { type RunReport, trackedRun } from '../sync/run'
// `withoutSecrets` is the backup job's, and exported for this: the two jobs that belong to no
// venue tell the same team chat, and neither may put a connection string in a message.
import { withoutSecrets } from './db-backup'
import {
  FilesLeftError,
  finishFiles,
  logPurge,
  type PurgeFilesDeps,
  removeFiles,
} from './purge-files'
import { clearArchivedMakers } from './purge-makers'
import { purgeUnusedPhotos } from './purge-photos'
// The refresh job's own read of what still refers to a song: one definition, used by the job that
// keeps those rows fresh and by the step that erases the rest.
import { referredSongIds } from './song-refresh'
import { defineJob, defineQueue, type JobDefinition, type WorkerContext } from './types'

export interface PurgeJobDeps {
  /** Connection string of the purge role (DATABASE_URL_PURGE). */
  readonly purgeDatabaseUrl: string
  readonly publishStore: PublishStore
  /** Where the photos' originals are: the cleanup deletes the unused ones (#830). */
  readonly assetStore: Pick<AssetStore, 'delete'>
  /**
   * Tells the Restro team's Telegram chat that a purge run failed, as a failed database dump does
   * (`db-backup.ts`): a purge belongs to no venue, so there is no alert row to raise and no
   * bartender who could act on one. Null where no bot and team chat are set, and then a failure is
   * only in the log and in `job_runs`.
   */
  readonly notify?: ((text: string) => Promise<void>) | null
}

/** Rows deleted per table in one purge; what the purge log records. */
type Counts = Record<string, number>

function count(counts: Counts, table: string, rows: readonly unknown[]): void {
  counts[table] = (counts[table] ?? 0) + rows.length
}

/** The ids of a node tree under `roots` (sections, groups, options; items hang off nothing). */
async function subtreeOf(tx: PurgeTx, roots: readonly string[]): Promise<string[]> {
  if (roots.length === 0) return []
  const list = sql.join(
    roots.map((id) => sql`${id}`),
    sql`, `,
  )
  const result = await tx.execute<{ id: string }>(sql`
    with recursive tree as (
      select id from restro.nodes where id in (${list})
      union all
      select n.id from restro.nodes n join tree on n.parent_id = tree.id
    )
    select id from tree`)
  return result.rows.map((row) => row.id)
}

/**
 * Erases the nodes `ids` with everything that hangs on them: values, change log, source links,
 * placements and removals, first-published marks, the rows themselves (children and parents in one
 * statement: the parent key is checked at its end).
 */
async function deleteNodes(tx: PurgeTx, ids: readonly string[], counts: Counts): Promise<void> {
  if (ids.length === 0) return
  count(
    counts,
    'field_values',
    await tx
      .delete(fieldValues)
      .where(inArray(fieldValues.nodeId, ids))
      .returning({ id: fieldValues.nodeId }),
  )
  count(
    counts,
    'events',
    await tx.delete(events).where(inArray(events.nodeId, ids)).returning({ id: events.seq }),
  )
  count(
    counts,
    'source_links',
    await tx
      .delete(sourceLinks)
      .where(inArray(sourceLinks.nodeId, ids))
      .returning({ id: sourceLinks.nodeId }),
  )
  count(
    counts,
    'placements',
    await tx
      .delete(placements)
      .where(inArray(placements.itemId, ids))
      .returning({ id: placements.itemId }),
  )
  // What a person took out of a menu goes with the item, and with the menu (its root node).
  count(
    counts,
    'placement_removals',
    await tx
      .delete(placementRemovals)
      .where(or(inArray(placementRemovals.itemId, ids), inArray(placementRemovals.menuId, ids)))
      .returning({ id: placementRemovals.itemId }),
  )
  count(
    counts,
    'item_first_published',
    await tx
      .delete(itemFirstPublished)
      .where(inArray(itemFirstPublished.nodeId, ids))
      .returning({ id: itemFirstPublished.nodeId }),
  )
  count(
    counts,
    'nodes',
    await tx.delete(nodes).where(inArray(nodes.id, ids)).returning({ id: nodes.id }),
  )
}

/**
 * Erases the menus `menuIds` (their rows must already be free of pointers and snapshots): the
 * placements in their sections, the items those sections alone placed (no other placement, no
 * source link: nobody else's), the sections and roots, the menu rows.
 */
async function deleteMenus(
  tx: PurgeTx,
  menuRows: readonly { id: string; rootNodeId: string }[],
  counts: Counts,
): Promise<void> {
  if (menuRows.length === 0) return
  const tree = await subtreeOf(
    tx,
    menuRows.map((menu) => menu.rootNodeId),
  )
  const placed = await tx
    .selectDistinct({ itemId: placements.itemId })
    .from(placements)
    .where(inArray(placements.sectionId, tree))
  count(
    counts,
    'placements',
    await tx
      .delete(placements)
      .where(inArray(placements.sectionId, tree))
      .returning({ id: placements.itemId }),
  )
  const candidates = placed.map((row) => row.itemId)
  let orphans: string[] = []
  if (candidates.length > 0) {
    const stillPlaced = new Set(
      (
        await tx
          .selectDistinct({ itemId: placements.itemId })
          .from(placements)
          .where(inArray(placements.itemId, candidates))
      ).map((row) => row.itemId),
    )
    const linked = new Set(
      (
        await tx
          .selectDistinct({ nodeId: sourceLinks.nodeId })
          .from(sourceLinks)
          .where(inArray(sourceLinks.nodeId, candidates))
      ).map((row) => row.nodeId),
    )
    orphans = candidates.filter((id) => !stillPlaced.has(id) && !linked.has(id))
  }
  const orphanTree = await subtreeOf(tx, orphans)
  count(
    counts,
    'menus',
    await tx
      .delete(menus)
      .where(
        inArray(
          menus.id,
          menuRows.map((menu) => menu.id),
        ),
      )
      .returning({ id: menus.id }),
  )
  await deleteNodes(tx, [...tree, ...orphanTree], counts)
}

/** Erases the versions `snapshotIds` of one menu + venue (rollback records go in the same statement). */
async function deleteSnapshots(
  tx: PurgeTx,
  snapshotIds: readonly string[],
  counts: Counts,
): Promise<void> {
  if (snapshotIds.length === 0) return
  count(
    counts,
    'snapshots',
    await tx
      .delete(snapshots)
      .where(inArray(snapshots.id, snapshotIds))
      .returning({ id: snapshots.id }),
  )
}

/** Tombstones the codes `values` (D83): a value already there (purged twice) is left as it is. */
async function tombstone(
  tx: PurgeTx,
  organizationId: string,
  kind: 'public_code' | 'table_token',
  values: readonly string[],
): Promise<void> {
  if (values.length === 0) return
  await tx
    .insert(tombstones)
    .values(values.map((value) => ({ kind, value, organizationId })))
    .onConflictDoNothing()
}

/**
 * Deletes the rows of `table` (a constant name of this file, never input) matching `where`;
 * answers one entry per row deleted.
 */
async function deleteRows(tx: PurgeTx, table: string, where: SQL): Promise<readonly unknown[]> {
  const result = await tx.execute(
    sql`delete from restro.${sql.raw(table)} where ${where} returning 1 as gone`,
  )
  return result.rows
}

/**
 * Every service row of a venue (#84, D83: a venue purge erases all of them), children before the
 * rows they name: the paying, the night's rows, the Log, the readings and locks, sent orders,
 * sittings, the closed days, the venue's roles and assignments, a tablet's pairing codes, then the
 * reservations side and the song requests (#521). The organisation's staff members are not the venue's and stay (the staff step
 * lets them go).
 *
 * The reservations block (#361, D140): the holds a reservation has on a spot go first
 * (`reservation_spots`, through its reservation: it names no venue of its own), then the private
 * notes about a guest, the reservations and the walk-ins and blocks with them, the spots (they
 * name their plan and a table), the plans and the kinds, the guest records, the venue's settings
 * and its nights. Every one of them is before `tables`, which the venue purge erases after this
 * step: a spot names a table.
 */
const VENUE_SERVICE_TABLES = [
  // Song requests (#521, migration 0068): a guest's row names their payment, so it goes before
  // the paying tables; the request itself is named by a payment, so it waits until after them.
  'song_supports',
  'song_awaiting',
  'song_cooldowns',
  'payment_refunds',
  'payment_steps',
  'payment_holds',
  'payment_lines',
  'payments',
  'payment_accounts',
  // The rest of the song rows, once the payments that name a request have gone: the requests, the
  // nights they belong to, the venue's settings and every price row that priced one.
  'song_requests',
  'song_nights',
  'song_settings',
  'song_prices',
  // What this venue's guests spent of the platform's daily music-search ration (#963): counters
  // keyed by the venue and the service's quota day, which nothing else refers to.
  'music_venue_searches',
  'sent_order_notes',
  'table_orders',
  'waiter_calls',
  'alerts',
  'pauses',
  'log_entries',
  'guest_events',
  'bill_readings',
  'locks',
  'night_items',
  // One statement for all of them: a duplicate's `duplicate_of` is checked at its end.
  'sent_orders',
  'sittings',
  'service_days',
  'staff_assignments',
  'venue_roles',
  // Only what was held in this one venue (D212), and the roles its own page edits: the
  // organisation's roles (they name no venue) stay, and so does whatever somebody holds in every
  // venue.
  'role_assignments',
  'roles',
  // `shared_devices` is not here: `eraseVenueDevices` erases the venue's devices before this list
  // (one may hold a role above, #1528), through the routine that takes their own accounts with
  // them (#863).
  // A bar tablet's pairing codes (D153, #311): they name the venue alone.
  'device_pairing_codes',
  // The codes for a person's own phone that were made here (D212, #1280). The phones are the
  // person's, who belongs to the organisation: `purgeService` erases those.
  'person_phone_codes',
  // Reservations (#361): children before the rows they name.
  'guest_private_notes',
  'reservations',
  'spots',
  'floor_plans',
  'venue_spot_kinds',
  'guests',
  'reservation_settings',
  'reservation_nights',
] as const

/**
 * Service rows of a venue that carry no `venue_id` of their own: found through the parent they
 * name (#361). Erased before `VENUE_SERVICE_TABLES`, whose rows are those parents.
 */
const VENUE_SERVICE_CHILD_TABLES = {
  reservation_spots: (venueId: string) =>
    sql`reservation_id in (select id from restro.reservations where venue_id = ${venueId})`,
} as const satisfies Record<string, (venueId: string) => SQL>

/**
 * Every other table whose rows hang off a venue, with the step that answers for it (#361): the
 * menu side of `purgeVenue` below, and the till layer, which belongs to its POS instance and not
 * to the venue. With the two lists above it names every table a venue's rows can reach.
 */
const VENUE_TABLES_ELSEWHERE: Readonly<Record<string, string>> = {
  menus: 'deleteMenus: with their sections and the items only they placed',
  publish_pointers: 'purgeVenue, by venue',
  item_first_published: 'purgeVenue, by venue',
  snapshots: 'deleteSnapshots: the venue versions read before the service step',
  tags: 'purgeVenue, by venue',
  attributes: 'purgeVenue, by venue, after the values stored under them',
  option_headings: 'purgeVenue, by venue',
  menu_routes: 'purgeVenue, by venue',
  tables: 'purgeVenue, after the service step (a spot and a place name a table)',
  shared_devices:
    "eraseVenueDevices, before the service step: the routine purge_device_accounts erases the venue's devices, their own accounts and those accounts' push subscriptions (#863, #935)",
  bars: 'purgeVenue, after the tables that name their bar',
  areas: 'purgeVenue, after its tables',
  venue_slug_history: 'purgeVenue, by venue',
  places:
    "the till layer of a POS instance, erased by the instance's purge (D91); its table key is " +
    'ON DELETE SET NULL (migration 0026), so the venue purge is free to erase the tables',
  // The connector's venue links, under the worker's platform name (`../connectors`, D82): a venue
  // that still serves a till venue is refused ('still_linked'), the deletion releases the link,
  // and the row itself goes with its instance (D91).
  [getTableName(tillVenueLinks)]: "released by the venue's deletion, erased with its instance",
}

/**
 * Which of `tables` no step of a venue's purge answers for, sorted (#361). The caller reads the
 * tables a venue's rows reach from Postgres — the foreign keys that start at `venues`, and every
 * table with a `venue_id` — so a table added tomorrow is among them, and an empty answer is the
 * only passing one: a table the three lists above do not name is a venue that cannot be erased,
 * which is what migration 0046's reservations tables were. Checked by
 * tests/purge-reservations.test.ts; a guardrail only tightens (D67), so an unaccounted table fails
 * the test rather than being ignored.
 */
export function venueTablesNotAccountedFor(tables: readonly string[]): readonly string[] {
  const known = new Set<string>([
    ...VENUE_SERVICE_TABLES,
    ...Object.keys(VENUE_SERVICE_CHILD_TABLES),
    ...Object.keys(VENUE_TABLES_ELSEWHERE),
  ])
  return [...new Set(tables.filter((table) => !known.has(table)))].sort()
}

/**
 * Every table that holds a foreign key into `payments`, and must therefore be clear of a payment
 * before it can go at its own 18 months (#112, #521). Four of them are the payment's own rows,
 * erased by `deleteDuePayments` below. `song_supports` is not: it is one guest of a song
 * request, and it names the payment that was his hold, so it goes with the money rather than with
 * the request (`purgeService`). A table added tomorrow with a key into `payments` and no step that
 * clears it would abort the whole retention transaction and erase nothing at all, for every
 * organisation, until someone noticed; tests/purge-service.test.ts reads the keys out of Postgres
 * and fails on one this list does not name (a guardrail only tightens, D67).
 */
export const PAYMENT_NAMING_TABLES: readonly string[] = [
  'payment_refunds',
  'payment_steps',
  'payment_holds',
  'payment_lines',
  'song_supports',
]

/**
 * A payment past its retention (#112): settled 18 months ago (`retain_until`), and not disputed
 * and still open. Its lines and steps go with it. One waiting for a manager's answer (`unconfirmed`)
 * is due like any other (Martin 12-03): the 18 months cover the longest card dispute window, an
 * unanswered question does not lengthen that purpose, and the venue's own records of the sale are
 * its receipt and the provider's statement, not this row. Every move into `unconfirmed` sets
 * `settled_at` (the `payments_settled` check) and `retain_until` with it.
 */
function paymentDue(now: SQL | Date): SQL {
  return sql`settled_at is not null and retain_until is not null and retain_until <= ${now}
    and (dispute is null or dispute <> 'open')`
}

/** True while a payment of the venue is not due: the venue's purge waits for it. */
async function venueKeepsPayments(tx: PurgeTx, venueId: string): Promise<boolean> {
  const kept = await tx.execute(
    sql`select 1 from restro.payments
         where venue_id = ${venueId} and not (${paymentDue(sql`now()`)}) limit 1`,
  )
  return kept.rows.length > 0
}

/** Erases the venue's payments past their retention, children first; nothing younger. */
async function deleteDuePayments(
  tx: PurgeTx,
  venueId: string,
  now: SQL | Date,
  counts: Counts,
): Promise<void> {
  const due = sql`payment_id in (select id from restro.payments
                                  where venue_id = ${venueId} and ${paymentDue(now)})`
  // A payment that never freed its payment table gives its lease up with it (#112, R9): nothing
  // else would free a lease whose holder is gone.
  count(
    counts,
    'locks',
    await deleteRows(
      tx,
      'locks',
      sql`venue_id = ${venueId} and scope = 'payment_table' and holder in
            (select id from restro.payments where venue_id = ${venueId} and ${paymentDue(now)})`,
    ),
  )
  count(counts, 'payment_refunds', await deleteRows(tx, 'payment_refunds', due))
  count(counts, 'payment_steps', await deleteRows(tx, 'payment_steps', due))
  count(counts, 'payment_holds', await deleteRows(tx, 'payment_holds', due))
  count(counts, 'payment_lines', await deleteRows(tx, 'payment_lines', due))
  count(
    counts,
    'payments',
    await deleteRows(tx, 'payments', sql`venue_id = ${venueId} and ${paymentDue(now)}`),
  )
}

async function deleteVenueService(tx: PurgeTx, venueId: string, counts: Counts): Promise<void> {
  for (const [table, where] of Object.entries(VENUE_SERVICE_CHILD_TABLES)) {
    count(counts, table, await deleteRows(tx, table, where(venueId)))
  }
  for (const table of VENUE_SERVICE_TABLES) {
    count(counts, table, await deleteRows(tx, table, sql`venue_id = ${venueId}`))
  }
}

/**
 * A purged venue's shared devices, and the sign-in accounts of its paired tablets with them (#863;
 * D153, #311; D83). A tablet paired with a one-time code has a Better Auth user of its own, named
 * by its device row (`shared_devices.account_user_id`). The purge role holds no privilege on any
 * `auth_*` table, so the devices go through `restro.purge_device_accounts` (migration 0075, as
 * 0077 narrowed it), a routine that role may call: in one statement it erases the venue's device
 * rows and keeps the accounts they named, then erases those accounts that are still plainly a
 * tablet's (device email, a member of no other organisation, named by no device, staff row,
 * operator or invitation anywhere), their sessions and member rows by cascade. The routine finds
 * the accounts itself because nothing could afterwards: once the device rows are gone no row names
 * them, and while a row names one its ON DELETE RESTRICT key keeps the account. It raises unless it
 * runs in this tenant's scope on a venue in the bin, which `purgeVenue` has checked by now.
 *
 * A tablet's Web Push subscriptions are its account's (a paired tablet subscribes as itself,
 * `subscribePushAction`), and their key into `auth_user` is ON DELETE RESTRICT. The routine erases
 * those of exactly the accounts it erases, since only it can read which those are (#873's note,
 * #935); an account it keeps keeps its subscriptions. The routine answers only how many accounts
 * it erased, so the device rows and the subscriptions are counted here, before and after.
 */
async function eraseVenueDevices(
  tx: PurgeTx,
  tenantId: string,
  venueId: string,
  counts: Counts,
): Promise<void> {
  const devices = await tx.execute<{ n: number; accounts: string[] }>(
    sql`select count(*)::int as n,
               coalesce(array_agg(distinct account_user_id)
                          filter (where account_user_id is not null), '{}') as accounts
          from restro.shared_devices where venue_id = ${venueId}`,
  )
  const accounts = devices.rows[0]?.accounts ?? []
  const subscriptions = async () =>
    (
      await tx.execute<{ n: number }>(
        sql`select count(*)::int as n from restro.push_subscriptions
             where user_id = any(${sql.param([...accounts])}::text[])`,
      )
    ).rows[0]?.n ?? 0
  const subscribedBefore = await subscriptions()
  const erased = await tx.execute<{ accounts: number }>(
    sql`select restro.purge_device_accounts(${tenantId}, ${venueId}) as accounts`,
  )
  counts.shared_devices = (counts.shared_devices ?? 0) + (devices.rows[0]?.n ?? 0)
  counts.push_subscriptions =
    (counts.push_subscriptions ?? 0) + subscribedBefore - (await subscriptions())
  counts.device_accounts = (counts.device_accounts ?? 0) + (erased.rows[0]?.accounts ?? 0)
}

/**
 * The tablet accounts a refused pairing left behind, in one organisation (#935, option A; follow-up
 * to #873 and #863; D153, D83). Pairing makes the tablet's Better Auth user a few milliseconds
 * before `device.pair` writes its device row, outside that transaction; when `device.pair` refuses
 * in between, the user is left with no device row, so no venue purge can find it. The routine
 * `restro.purge_orphan_device_accounts` (migration 0077, the purge role's other routine) erases the
 * organisation's accounts that are plainly such leftovers: the device email, a member of this
 * organisation alone, more than a day old (clear of a pairing in flight), named by no device row,
 * staff member, operator, push subscription or invitation. The daily tick calls it for every
 * organisation. The purge log counts the accounts, never names them, under the kind `service`
 * with the organisation as its subject, as `purgeService` logs the organisation's other
 * service-side rows: the tablets serve the Tonight screen, and `purge_log_kind` allows no other.
 */
export async function purgeOrphanDeviceAccounts(
  deps: { readonly purgePool: DbPool },
  input: { readonly tenantId: string },
): Promise<{ readonly accounts: number }> {
  const { tenantId } = input
  return withTenantPurge(deps.purgePool, tenantId, async (tx) => {
    const erased = await tx.execute<{ accounts: number }>(
      sql`select restro.purge_orphan_device_accounts(${tenantId}) as accounts`,
    )
    const accounts = erased.rows[0]?.accounts ?? 0
    if (accounts > 0) {
      await logPurge(tx, tenantId, 'service', tenantId, { device_accounts: accounts })
    }
    return { accounts }
  })
}

/**
 * Removes the files named by codes still stored in plain (#70), before their rows go: the purge log
 * must not hold such a code, and nothing else would know the file afterwards.
 */
async function deletePlainCodeFiles(
  store: PublishStore,
  codes: readonly { readonly qrToken: string | null }[],
): Promise<void> {
  for (const { qrToken } of codes) {
    if (qrToken !== null) await store.delete(tableTokenPath(qrToken))
  }
}

export type PurgeVenueResult =
  /** No such venue. `filesRemoved`: files an earlier run had left of it (#1546). */
  | { readonly status: 'missing'; readonly filesRemoved?: number }
  /** The venue is not in the bin: nothing is erased (a purge needs a deletion first, D83). */
  | { readonly status: 'not_deleted' }
  /** The venue still serves a till venue: the link is released by a deletion; nothing is erased. */
  | { readonly status: 'still_linked' }
  /** A payment of the venue is still kept (#112): the purge waits for it; nothing is erased. */
  | { readonly status: 'payments_kept' }
  | {
      readonly status: 'purged'
      readonly counts: Counts
      /** The table codes tombstoned, by their hashes. */
      readonly tokens: readonly string[]
      readonly publicId: string
      /** Files taken off the publish store. */
      readonly filesRemoved: number
    }

/**
 * Erases one deleted venue (see the header). The files go once the rows are gone; asked again for a
 * venue whose files were left, it removes them.
 */
export async function purgeVenue(
  deps: PurgeFilesDeps,
  input: { readonly tenantId: string; readonly venueId: string },
): Promise<PurgeVenueResult> {
  const { tenantId, venueId } = input
  const erased = await withTenantPurge(deps.purgePool, tenantId, async (tx) => {
    const [venue] = await tx.select().from(venues).where(eq(venues.id, venueId))
    if (venue === undefined) return { status: 'missing' } as const
    if (venue.archivedAt === null) return { status: 'not_deleted' } as const
    if (await venueServesTill(tx, venueId)) return { status: 'still_linked' } as const
    if (await venueKeepsPayments(tx, venueId)) return { status: 'payments_kept' } as const

    const counts: Counts = {}
    const codes = await tx
      .select({ qrToken: venueTables.qrToken, qrCodeHash: venueTables.qrCodeHash })
      .from(venueTables)
      .where(and(eq(venueTables.venueId, venueId), isNotNull(venueTables.qrCodeHash)))
    const tokens = codes.flatMap((row) => (row.qrCodeHash === null ? [] : [row.qrCodeHash]))
    const menuRows = await tx
      .select({ id: menus.id, rootNodeId: menus.rootNodeId })
      .from(menus)
      .where(eq(menus.venueId, venueId))
    const snapshotIds = (
      await tx.select({ id: snapshots.id }).from(snapshots).where(eq(snapshots.venueId, venueId))
    ).map((row) => row.id)

    await deletePlainCodeFiles(deps.store, codes)
    // Before the service step: a tablet names the role it holds, which may be the venue's own.
    await eraseVenueDevices(tx, tenantId, venueId, counts)
    await deleteVenueService(tx, venueId, counts)
    count(
      counts,
      'menu_routes',
      await tx
        .delete(menuRoutes)
        .where(eq(menuRoutes.venueId, venueId))
        .returning({ id: menuRoutes.venueId }),
    )
    count(
      counts,
      'tables',
      await tx
        .delete(venueTables)
        .where(eq(venueTables.venueId, venueId))
        .returning({ id: venueTables.id }),
    )
    // After the tables, which name their bar.
    count(counts, 'bars', await deleteRows(tx, 'bars', sql`venue_id = ${venueId}`))
    count(
      counts,
      'areas',
      await tx.delete(areas).where(eq(areas.venueId, venueId)).returning({ id: areas.id }),
    )
    count(
      counts,
      'publish_pointers',
      await tx
        .delete(publishPointers)
        .where(eq(publishPointers.venueId, venueId))
        .returning({ id: publishPointers.menuId }),
    )
    count(
      counts,
      'item_first_published',
      await tx
        .delete(itemFirstPublished)
        .where(eq(itemFirstPublished.venueId, venueId))
        .returning({ id: itemFirstPublished.nodeId }),
    )
    await deleteSnapshots(tx, snapshotIds, counts)
    count(
      counts,
      'tags',
      await tx.delete(tags).where(eq(tags.venueId, venueId)).returning({ id: tags.id }),
    )
    // What the venue wrote under its own attributes, and the change log of it, also on an item
    // another venue keeps (#1447): no venue but this one can read them.
    const ofItsAttributes = sql`field_key in
      (select key from restro.attributes where venue_id = ${venueId})`
    count(counts, 'field_values', await deleteRows(tx, 'field_values', ofItsAttributes))
    count(counts, 'events', await deleteRows(tx, 'events', ofItsAttributes))
    const ofTheVenue = sql`venue_id = ${venueId}`
    count(counts, 'attributes', await deleteRows(tx, 'attributes', ofTheVenue))
    count(counts, 'option_headings', await deleteRows(tx, 'option_headings', ofTheVenue))
    // The venue's own values and change log on any node (shared items included: the till's
    // price for this venue is nobody else's).
    const scope = `venue:${venueId}`
    count(
      counts,
      'field_values',
      await tx
        .delete(fieldValues)
        .where(eq(fieldValues.scope, scope))
        .returning({ id: fieldValues.nodeId }),
    )
    count(
      counts,
      'events',
      await tx.delete(events).where(eq(events.scope, scope)).returning({ id: events.seq }),
    )
    await deleteMenus(tx, menuRows, counts)
    count(
      counts,
      'venue_slug_history',
      await tx
        .delete(venueSlugHistory)
        .where(eq(venueSlugHistory.venueId, venueId))
        .returning({ id: venueSlugHistory.slug }),
    )
    count(
      counts,
      'venues',
      await tx.delete(venues).where(eq(venues.id, venueId)).returning({ id: venues.id }),
    )
    await tombstone(tx, tenantId, 'public_code', [venue.publicId])
    await tombstone(tx, tenantId, 'table_token', tokens)
    const files = await logPurge(tx, tenantId, 'venue', venueId, counts, [
      venueIndexPath(venue.publicId),
      ...tokens.map(tableTokenPath),
      ...menuRows.flatMap((menu) => [
        currentPath(menu.id as NodeId, venueId as VenueId),
        livePath(menu.id as NodeId, venueId as VenueId),
      ]),
      ...snapshotIds.map((id) => snapshotPath(id as SnapshotId)),
      // The booking file (the venue's name and hours) and the song queue file (the names its guests
      // chose to show) are the venue's data too (#1101).
      bookingPath(venueId as VenueId),
      songQueuePath(venueId as VenueId),
    ])
    return { status: 'purged', counts, tokens, publicId: venue.publicId, files } as const
  })
  if (erased.status === 'missing') {
    const { removed, failures } = await finishFiles(deps, tenantId, venueId)
    if (failures[0] !== undefined) throw failures[0]
    return removed === 0 ? erased : { ...erased, filesRemoved: removed }
  }
  if (erased.status !== 'purged') return erased
  const { files, ...result } = erased
  return { ...result, filesRemoved: await removeFiles(deps, tenantId, files) }
}

/** Erases one binned menu of a venue (D91), with its versions and files; refuses a live or unbinned one. */
export async function purgeMenu(
  deps: PurgeFilesDeps,
  input: { readonly tenantId: string; readonly venueId: string; readonly menuId: string },
): Promise<{ status: 'missing' | 'not_binned' | 'purged'; counts?: Counts }> {
  const { tenantId, venueId, menuId } = input
  const erased = await withTenantPurge(deps.purgePool, tenantId, async (tx) => {
    const [menu] = await tx
      .select({ id: menus.id, rootNodeId: menus.rootNodeId, deletedAt: menus.deletedAt })
      .from(menus)
      .where(and(eq(menus.id, menuId), eq(menus.venueId, venueId)))
    if (menu === undefined) return { status: 'missing' } as const
    const [venue] = await tx
      .select({ liveMenuId: venues.liveMenuId })
      .from(venues)
      .where(eq(venues.id, venueId))
    if (menu.deletedAt === null || venue?.liveMenuId === menuId) {
      return { status: 'not_binned' } as const
    }
    const counts: Counts = {}
    const snapshotIds = (
      await tx.select({ id: snapshots.id }).from(snapshots).where(eq(snapshots.menuId, menuId))
    ).map((row) => row.id)
    count(
      counts,
      'publish_pointers',
      await tx
        .delete(publishPointers)
        .where(eq(publishPointers.menuId, menuId))
        .returning({ id: publishPointers.menuId }),
    )
    count(
      counts,
      'item_first_published',
      await tx
        .delete(itemFirstPublished)
        .where(eq(itemFirstPublished.menuId, menuId))
        .returning({ id: itemFirstPublished.nodeId }),
    )
    await deleteSnapshots(tx, snapshotIds, counts)
    await deleteMenus(tx, [menu], counts)
    const files = await logPurge(tx, tenantId, 'menu', menuId, counts, [
      currentPath(menuId as NodeId, venueId as VenueId),
      livePath(menuId as NodeId, venueId as VenueId),
      ...snapshotIds.map((id) => snapshotPath(id as SnapshotId)),
    ])
    return { status: 'purged', counts, files } as const
  })
  if (erased.status !== 'purged') return erased
  await removeFiles(deps, tenantId, erased.files)
  return { status: 'purged', counts: erased.counts }
}

/**
 * The instance's items that no section places (D91): roots for `instanceTrees`. Each goes with its
 * modifier groups and options.
 */
const UNPLACED_ITEMS = sql`
  select n.id from restro.nodes n join only_this o on o.id = n.id
  where n.node_type = 'item'
    and not exists (select 1 from restro.placements p where p.item_id = n.id)`

/**
 * The instance's sections that sit in no menu any more: roots for `instanceTrees`. A section's
 * chain of parents ends at a menu's root node; while that menu exists (a binned one too, until
 * its own purge, which takes its sections with it) the section stays, empty or not, and loses
 * only its link. Each goes with everything under it.
 */
const DETACHED_SECTIONS = sql`
  with recursive up as (
    select n.id as start, n.id as at, n.parent_id from restro.nodes n
    join only_this o on o.id = n.id
    where n.node_type = 'section'
    union all
    select u.start, p.id, p.parent_id from up u join restro.nodes p on p.id = u.parent_id
  )
  select u.start as id from up u
  where u.parent_id is null
    and not exists (select 1 from restro.menus m where m.root_node_id = u.at)`

/**
 * The nodes under `roots` (one of the two above), roots included, that a removed instance leaves
 * and nobody uses (D91), as one list for `deleteNodes`. A node is the instance's (`only_this`)
 * when every till link and every till value it has names the instance; a root stays, with all
 * under it, when anything under it came from another instance too. Till values count as well as
 * links: a node kept on an earlier run lost its link but keeps the till values that cite the
 * instance's records, and goes on the first run after nothing uses it, which frees those records.
 * Menus are never roots: a menu goes with its venue or its bin.
 */
async function instanceTrees(
  tx: PurgeTx,
  integrationId: string,
  roots: typeof UNPLACED_ITEMS,
): Promise<string[]> {
  const source = tillSource(integrationId)
  const result = await tx.execute<{ id: string }>(sql`
    with recursive
    origin as (
      select node_id, 'till:' || integration_id as source from restro.source_links
      union all
      select node_id, source from restro.field_values where layer = 'till'
    ),
    only_this as (
      select node_id as id from origin
      where node_id in (select node_id from origin where source = ${source})
      group by node_id
      having bool_and(source = ${source})
    ),
    roots as (${roots}),
    tree as (
      select r.id as root, r.id from roots r
      union all
      select t.root, c.id from restro.nodes c join tree t on c.parent_id = t.id
    )
    select t.id from tree t
    where t.root not in (
      select k.root from tree k join origin g on g.node_id = k.id where g.source <> ${source}
    )`)
  return result.rows.map((row) => row.id)
}

export type PurgeInstanceResult =
  /** The tenant has no such instance (never had, or it was purged already). */
  | { readonly status: 'missing' }
  | {
      readonly status: 'skipped'
      /**
       * Nothing was erased. `not_removed`: the instance is in use (a purge follows a removal,
       * D81). `has_venues`: a venue of ours links to it (removal and restore refuse that, so
       * only a race leaves one). `in_use`: all that is left is the instance row and the records
       * that till values of kept items cite (see `instanceErased`).
       */
      readonly skipped: 'not_removed' | 'has_venues' | 'in_use'
    }
  | {
      readonly status: 'purged'
      readonly counts: Counts
      /**
       * False when the instance row stayed: an item a menu still places keeps its till values,
       * and these cite the instance's records (a foreign key), so those records and the row
       * they hang on stay until no menu uses the item; a later run erases them.
       */
      readonly instanceErased: boolean
    }

/**
 * Erases a removed POS instance (D91 point 2, D83): its till layer (places, the till venues it
 * lists, its job runs), the items that came only from it and no section places, its sections that
 * sit in no menu any more, the rest of its links, its records and the instance row with its
 * credentials. Data a venue still uses stays: a placed item, and any section inside a menu, keeps
 * its values and loses only its link to the instance. Refused while a venue of ours links to the
 * instance. One transaction on the purge role; a till venue linked in between is not deleted, and
 * the instance row's foreign keys then roll the whole purge back. No files: the instance
 * published none.
 */
export async function purgeInstance(
  deps: { readonly purgePool: DbPool },
  input: { readonly tenantId: string; readonly integrationId: string },
): Promise<PurgeInstanceResult> {
  const { tenantId, integrationId } = input
  return withTenantPurge(deps.purgePool, tenantId, async (tx) => {
    const [instance] = await tx
      .select({ removedAt: integrations.removedAt })
      .from(integrations)
      .where(eq(integrations.id, integrationId))
    if (instance === undefined) return { status: 'missing' } as const
    if (instance.removedAt === null) return { status: 'skipped', skipped: 'not_removed' } as const
    const [linked] = await tx
      .select({ venueId: tillVenueLinks.venueId })
      .from(tillVenueLinks)
      .where(
        and(eq(tillVenueLinks.integrationId, integrationId), isNotNull(tillVenueLinks.venueId)),
      )
      .limit(1)
    if (linked !== undefined) return { status: 'skipped', skipped: 'has_venues' } as const

    const counts: Counts = {}
    // The till layer: places first (they hang on their till venue), then the till venues.
    count(
      counts,
      'places',
      await tx
        .delete(places)
        .where(eq(places.integrationId, integrationId))
        .returning({ id: places.id }),
    )
    count(
      counts,
      'till_venue_links',
      await tx
        .delete(tillVenueLinks)
        .where(and(eq(tillVenueLinks.integrationId, integrationId), isNull(tillVenueLinks.venueId)))
        .returning({ bid: tillVenueLinks.bid }),
    )
    count(
      counts,
      'job_runs',
      await tx
        .delete(jobRuns)
        .where(eq(jobRuns.integrationId, integrationId))
        .returning({ id: jobRuns.id }),
    )
    // Sections in no menu first, with their placements (no menu shows them), so an item only they
    // placed counts as unplaced next.
    const detached = await instanceTrees(tx, integrationId, DETACHED_SECTIONS)
    if (detached.length > 0) {
      count(
        counts,
        'placements',
        await tx
          .delete(placements)
          .where(inArray(placements.sectionId, detached))
          .returning({ id: placements.itemId }),
      )
    }
    await deleteNodes(tx, detached, counts)
    await deleteNodes(tx, await instanceTrees(tx, integrationId, UNPLACED_ITEMS), counts)
    count(
      counts,
      'source_links',
      await tx
        .delete(sourceLinks)
        .where(eq(sourceLinks.integrationId, integrationId))
        .returning({ id: sourceLinks.nodeId }),
    )
    // A record that a kept node's till value cites stays (and so does the row it hangs on).
    count(
      counts,
      'source_records',
      await tx
        .delete(sourceRecords)
        .where(
          and(
            eq(sourceRecords.integrationId, integrationId),
            notExists(
              tx
                .select({ one: sql`1` })
                .from(fieldValues)
                .where(eq(fieldValues.sourceRecordId, sourceRecords.id)),
            ),
          ),
        )
        .returning({ id: sourceRecords.id }),
    )
    const [cited] = await tx
      .select({ id: sourceRecords.id })
      .from(sourceRecords)
      .where(eq(sourceRecords.integrationId, integrationId))
      .limit(1)
    const instanceErased = cited === undefined
    if (instanceErased) {
      count(
        counts,
        'integrations',
        await tx
          .delete(integrations)
          .where(eq(integrations.id, integrationId))
          .returning({ id: integrations.id }),
      )
    }
    if (Object.values(counts).every((rows) => rows === 0)) {
      return { status: 'skipped', skipped: 'in_use' } as const
    }
    await logPurge(tx, tenantId, 'instance', integrationId, counts)
    return { status: 'purged', counts, instanceErased } as const
  })
}

/** Applies the versions rule (D96) to one menu + venue: the rows go, then their files. */
export async function purgeVersions(
  deps: PurgeFilesDeps,
  input: {
    readonly tenantId: string
    readonly venueId: string
    readonly menuId: string
    readonly now: Date
  },
): Promise<{ purged: number }> {
  const { tenantId, venueId, menuId, now } = input
  const gone = await withTenantPurge(deps.purgePool, tenantId, async (tx) => {
    const [pointer] = await tx
      .select({ current: publishPointers.currentSnapshotId })
      .from(publishPointers)
      .where(and(eq(publishPointers.menuId, menuId), eq(publishPointers.venueId, venueId)))
    const rows = await tx
      .select({
        id: snapshots.id,
        version: snapshots.version,
        status: snapshots.status,
        reason: snapshots.reason,
        hasBody: sql<boolean>`${snapshots.body} is not null`,
        restoresSnapshotId: snapshots.restoresSnapshotId,
        createdAt: snapshots.createdAt,
      })
      .from(snapshots)
      .where(and(eq(snapshots.menuId, menuId), eq(snapshots.venueId, venueId)))
    const decision = versionsToPurge({
      now,
      currentSnapshotId: pointer?.current ?? null,
      rows: rows as unknown as VersionRow[],
    })
    if (decision.purge.length === 0) return null
    const counts: Counts = {}
    await deleteSnapshots(tx, decision.purge, counts)
    const paths = decision.purge.map((id) => snapshotPath(id as SnapshotId))
    return logPurge(tx, tenantId, 'versions', menuId, counts, paths)
  })
  return { purged: gone === null ? 0 : await removeFiles(deps, tenantId, gone) }
}

/**
 * Erases the deleted areas and tables of a venue that waited 30 days (D95), tombstoning their
 * codes.
 *
 * What holds one back (#706): a table is erased only while no row of another kind names it, and an
 * area only while no table of it and no reservation that asked for it is left. Each of those keys
 * is `on delete no action`, so a row left naming the parent does not erase anything wrongly — it
 * aborts the whole step, which from outside looks exactly like nothing being due. A `not exists`
 * per key is what keeps the step honest: the parent waits, visibly, for the row that names it.
 * The areas are read **after** the tables went, so an area whose last table went in this run goes
 * with it rather than a day later.
 */
export async function purgeTables(
  deps: PurgeFilesDeps,
  input: { readonly tenantId: string; readonly venueId: string; readonly now: Date },
): Promise<{ tables: number; areas: number }> {
  const { tenantId, venueId, now } = input
  const due = cutoff(now, TABLE_BIN_DAYS)
  const gone = await withTenantPurge(deps.purgePool, tenantId, async (tx) => {
    const tableRows = await tx
      .select({
        id: venueTables.id,
        qrToken: venueTables.qrToken,
        qrCodeHash: venueTables.qrCodeHash,
      })
      .from(venueTables)
      .where(
        and(
          eq(venueTables.venueId, venueId),
          isNotNull(venueTables.archivedAt),
          lte(venueTables.archivedAt, due),
          // A table its kept service rows still name waits for them (#84: 18 months for a
          // sitting or a sent order); the service step lets them go first.
          sql`not exists (select 1 from restro.sittings s where s.table_id = ${venueTables.id})`,
          sql`not exists (select 1 from restro.sent_orders s where s.table_id = ${venueTables.id})`,
          sql`not exists (select 1 from restro.table_orders s where s.table_id = ${venueTables.id})`,
          sql`not exists (select 1 from restro.waiter_calls s where s.table_id = ${venueTables.id})`,
          sql`not exists (select 1 from restro.payments s
                           where s.table_id = ${venueTables.id}
                              or s.payment_table_id = ${venueTables.id})`,
          // One line of a split bill can name a table its own payment does not (D160 §2), so the
          // payments guard above does not cover it: a line goes with its payment, at the money's
          // own 18 months (`deleteDuePayments`), and the table waits for that.
          sql`not exists (select 1 from restro.payment_lines s where s.table_id = ${venueTables.id})`,
          // A spot of the floor plan keeps its table link while the plan has it (D134): the link
          // is how orders at that spot reach a bill. Spots are the venue's own rows and go with
          // the venue (D83), so a table a spot still names waits for the venue's purge.
          sql`not exists (select 1 from restro.spots s where s.table_id = ${venueTables.id})`,
        ),
      )
    const tableIds = tableRows.map((row) => row.id)
    const counts: Counts = {}
    if (tableIds.length > 0) {
      count(
        counts,
        'bill_readings',
        await tx
          .delete(billReadings)
          .where(inArray(billReadings.tableId, tableIds))
          .returning({ id: billReadings.tableId }),
      )
      count(
        counts,
        'menu_routes',
        await tx
          .delete(menuRoutes)
          .where(inArray(menuRoutes.tableId, tableIds))
          .returning({ id: menuRoutes.venueId }),
      )
      count(
        counts,
        'tables',
        await tx
          .delete(venueTables)
          .where(inArray(venueTables.id, tableIds))
          .returning({ id: venueTables.id }),
      )
    }
    // The areas, read once the tables of this run have gone: a table names its area with
    // `on delete no action` and NOT NULL, so an area with a table left — one held back by a guard
    // above — waits for it instead of aborting the step.
    const areaRows = await tx
      .select({ id: areas.id })
      .from(areas)
      .where(
        and(
          eq(areas.venueId, venueId),
          isNotNull(areas.archivedAt),
          lte(areas.archivedAt, due),
          sql`not exists (select 1 from restro.tables t where t.area_id = ${areas.id})`,
          // Where an online booking asked to sit (#580): the reservation is kept and says where
          // the party asked for, so the area it names waits for the venue's own purge.
          sql`not exists (select 1 from restro.reservations r where r.requested_area_id = ${areas.id})`,
        ),
      )
    const areaIds = areaRows.map((row) => row.id)
    // Nothing was due: no tombstone and no purge log row, as a run that erases nothing writes
    // nothing.
    if (tableIds.length === 0 && areaIds.length === 0) return null
    if (areaIds.length > 0) {
      count(
        counts,
        'menu_routes',
        await tx
          .delete(menuRoutes)
          .where(inArray(menuRoutes.areaId, areaIds))
          .returning({ id: menuRoutes.venueId }),
      )
      count(
        counts,
        'areas',
        await tx.delete(areas).where(inArray(areas.id, areaIds)).returning({ id: areas.id }),
      )
    }
    const hashes = tableRows.flatMap((row) => (row.qrCodeHash === null ? [] : [row.qrCodeHash]))
    await deletePlainCodeFiles(deps.store, tableRows)
    await tombstone(tx, tenantId, 'table_token', hashes)
    const paths = hashes.map(tableTokenPath)
    const files = await logPurge(tx, tenantId, 'tables', venueId, counts, paths)
    return { tables: tableIds.length, areas: areaIds.length, files }
  })
  if (gone === null) return { tables: 0, areas: 0 }
  await removeFiles(deps, tenantId, gone.files)
  return { tables: gone.tables, areas: gone.areas }
}

/** Erases the change log past two months (D96) for one organisation. */
export async function purgeChangeLog(
  deps: { readonly purgePool: DbPool },
  input: { readonly tenantId: string; readonly now: Date },
): Promise<{ events: number }> {
  const before = cutoff(input.now, CHANGE_LOG_DAYS)
  return withTenantPurge(deps.purgePool, input.tenantId, async (tx) => {
    const rows = await tx.delete(events).where(lt(events.at, before)).returning({ id: events.seq })
    return { events: rows.length }
  })
}

/**
 * Erases the provider's notices received 18 months ago or more (#166; D111, D127, the same
 * retention as the payments they are about). They belong to no venue, so this runs once per tick
 * outside any tenant, as `restro_purge`; nothing younger goes. Answers how many it erased.
 */
export async function purgeProviderNotices(
  deps: { readonly purgePool: DbPool },
  input: { readonly now: Date },
): Promise<{ notices: number }> {
  return withSystemPurge(deps.purgePool, async (tx) => {
    const rows = await deleteRows(
      tx,
      'provider_notices',
      sql`received_at <= ${monthsBefore(input.now, RECORD_RETENTION_MONTHS).toISOString()}::timestamptz`,
    )
    return { notices: rows.length }
  })
}

/**
 * How long a song row may go unrefreshed before the purge drops it (#522; D174). The provider's
 * policies cap stored data at thirty calendar days and then require it to be deleted or refreshed;
 * the refresh job asks about every row something refers to at twenty-one days, so a row still here
 * at thirty is one nothing refers to, or one the service no longer returns. Either way it goes.
 */
export const SONG_CACHE_DAYS = 30

/**
 * How long the search's daily counts are kept (#522). They are a count per day of the platform's
 * ration, not a record of anything: a quarter is enough to see a season of a club's evenings and
 * judge whether the ration holds, and the change log keeps two months for the same kind of reason
 * (D96).
 */
export const RATION_DAYS = 92

/** How many song rows one run looks at, and how many go in one statement. */
const SONGS_PER_RUN = 2_000
const SONGS_PER_STATEMENT = 100

/**
 * Erases the song rows nothing refers to any more, and the search's spent days past their quarter
 * (#522; D174 point 4, D83: never from app code). Like the provider's notices, the catalogue
 * belongs to no venue, so this runs once per tick outside any organisation, as `restro_purge`.
 *
 * A song is kept while a request at any venue or a live cooldown names it (D174 point 1), and both
 * keys into `songs` are `on delete restrict`. A transaction with no tenant set sees none of those
 * rows, because row-level security hides them from the purge role as from the app's: a `not exists`
 * over them here would be true of every song and the key would abort the step. So the referrers are
 * read the way the refresh job reads them — each organisation in its own transaction, on the app
 * pool, reads only — and only the rows no organisation named are erased.
 *
 * A guest can ask for a song between that read and the delete. That race is answered by erasing in
 * small batches, each in its own transaction, and retrying a batch that failed one row at a time:
 * the song he just asked for stays and is counted in `kept`, and nothing else is held up by it.
 */
export async function purgeCatalogue(
  deps: {
    readonly purgePool: DbPool
    readonly pool: DbPool
    /** Says why a row could not go: never swallowed, because a purge that fails quietly is the
     * one thing a purge must not do (D83). */
    readonly log?: { readonly warn: (fields: object, message: string) => void }
  },
  input: { readonly now: Date },
): Promise<{ songs: number; kept: number; days: number }> {
  const stale = cutoff(input.now, SONG_CACHE_DAYS)
  const due = await withSystemPurge(deps.purgePool, (tx) =>
    tx
      .select({ id: songs.id })
      .from(songs)
      .where(lte(songs.refreshedAt, stale))
      .limit(SONGS_PER_RUN),
  )
  const referred = await referredSongIds(
    deps.pool,
    due.map((row) => row.id),
  )
  const free = due.flatMap((row) => (referred.has(row.id) ? [] : [row.id]))

  let erased = 0
  let kept = 0
  for (let at = 0; at < free.length; at += SONGS_PER_STATEMENT) {
    const batch = free.slice(at, at + SONGS_PER_STATEMENT)
    try {
      erased += await deleteSongs(deps.purgePool, batch)
    } catch {
      // One row of the batch was asked for in the meantime: let the others go, one by one.
      for (const id of batch) {
        try {
          erased += await deleteSongs(deps.purgePool, [id])
        } catch (error) {
          kept += 1
          deps.log?.warn({ err: error, song: id }, 'purge: a song row could not go yet')
        }
      }
    }
  }
  const days = await withSystemPurge(deps.purgePool, async (tx) => {
    const rows = await deleteRows(
      tx,
      'music_searches',
      sql`${musicSearches.quotaDate} < ${cutoff(input.now, RATION_DAYS).toISOString().slice(0, 10)}`,
    )
    return rows.length
  })
  return { songs: erased, kept, days }
}

/** One statement, in its own transaction: how many of `ids` went. */
async function deleteSongs(purgePool: DbPool, ids: readonly string[]): Promise<number> {
  if (ids.length === 0) return 0
  return withSystemPurge(
    purgePool,
    async (tx) => (await deleteRows(tx, 'songs', idIn('id', ids))).length,
  )
}

/** The alert kinds that end by themselves (`closesItself`): nobody presses Done on them. */
const SELF_CLOSING_KINDS = Object.entries(ALERT_RULES)
  .filter(([, rule]) => rule.closesItself)
  .map(([kind]) => kind)

/**
 * The alert kinds only an answer closes (`closesByAnswer`): a card payment's question, and a
 * guest's song report (#530), whose reply is kept on the alert alone. Erasing an unanswered one at
 * 31 days would lose a question nobody has answered, so it stays while open; but nobody may answer
 * one for ever, so it goes at the record cutoff like every other record of the night (D83).
 */
const ANSWER_CLOSING_KINDS = Object.entries(ALERT_RULES)
  .filter(([, rule]) => rule.closesByAnswer && !rule.closesItself)
  .map(([kind]) => kind)

/** `id in (...)` over `ids`; false for none. */
function idIn(column: string, ids: readonly string[]): SQL {
  if (ids.length === 0) return sql`false`
  return sql`${sql.raw(column)} in (${sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  )})`
}

/**
 * The service rows of one organisation past their retention (#84; D111, D122 §7, design §4), in
 * one transaction, children before the rows they name. Per venue, in its own time zone and
 * service day (`serviceRetentionCutoffs`: a day is due only once it ended that long ago):
 *
 *   - after 31 days: the notes, the waiter calls, the alerts (but an open one of a kind that ends
 *     by itself, a pause's, stays while it is open, and so does one that closes by an answer, a
 *     payment's question or a guest's report, until the 18-month cutoff), the lifted pauses (an active pause is never
 *     erased: it makes the menu more cautious, rule 5), the table orders of ended sittings, and
 *     the `night` Log entries;
 *   - after 18 months: the `record` Log entries; the organisation's own (no venue, so no service
 *     day, D212) 18 months after the moment they were written;
 *   - at their `retain_until` (18 months after their day ended, set by `service_day.close`): the
 *     sent orders no payment and no kept duplicate names, then the ended sittings nothing names
 *     any more. A row without `retain_until` is never due.
 *   - at their `retain_until` (18 months after they settled, #112): the payments with their lines
 *     and steps, first, so the sent orders and sittings they name may go in the same run. One
 *     with an open dispute is kept; one waiting for a manager's answer is not.
 *
 * The song requests (#521) go by the same two classes: the night's working set after 31 days (the
 * awaiting-play set, the cooldowns), one guest's row and their request after 18 months, with the
 * record Log entries that name it. His row goes before the payments, because it names the payment
 * that was his hold; the request goes after them, because a payment names its request. The venue's
 * song settings stay: they are the venue's, not the night's, and go with the venue.
 *
 * Then the archived staff members past their `retain_until` that nothing kept names any more —
 * no `record` entry, no reservation they took (the tick clears those names first, D186), no
 * private note of theirs, no shared device they were last on (#706) — with their assignments, and the push subscriptions revoked 31 days ago
 * (by the account or by the push service's 404/410; #83). An alert's delivery state is in its
 * `details` and goes with it. `service_days` keeps the totals. A run that erases anything writes
 * one content-free `purge_log` row of kind `service` with the counts.
 */
export async function purgeService(
  deps: { readonly purgePool: DbPool },
  input: { readonly tenantId: string; readonly now: Date },
): Promise<{ counts: Counts }> {
  const { tenantId, now } = input
  return withTenantPurge(deps.purgePool, tenantId, async (tx) => {
    const counts: Counts = {}
    const venueRows = await tx
      .select({ id: venues.id, timezone: venues.timezone, dayEndsAt: venues.serviceDayEndsAt })
      .from(venues)
    for (const venue of venueRows) {
      const { night, record } = serviceRetentionCutoffs(now, venue.timezone, venue.dayEndsAt)
      const ofVenue = sql`venue_id = ${venue.id}`
      // Song requests, the part that goes before the payments (#521). The awaiting-play set and
      // the cooldown that kept a song from being asked twice are the night's working rows and say
      // nothing once the night is over, so they go with the other night rows. One guest's row
      // waits for the record cutoff, as the Log entries about his request do, and must go before
      // the payments below: it names the payment that was his hold.
      count(
        counts,
        'song_awaiting',
        await deleteRows(tx, 'song_awaiting', sql`${ofVenue} and service_date < ${night}`),
      )
      count(
        counts,
        'song_cooldowns',
        await deleteRows(tx, 'song_cooldowns', sql`${ofVenue} and service_date < ${night}`),
      )
      // A guest's row goes when their request is past the cutoff, and also when their payment is
      // itself due: the money's own 18 months are counted from the moment it settled, which can
      // fall before the service day 18 months back, and a hold whose payment may go while its row
      // still names it would stop the money's retention dead. The bare column names in
      // `paymentDue` belong to the payments in the subquery, as they do in the lock deletion of
      // `deleteDuePayments`.
      count(
        counts,
        'song_supports',
        await deleteRows(
          tx,
          'song_supports',
          sql`${ofVenue} and (song_request_id in (select r.id from restro.song_requests r
                                                   where r.venue_id = ${venue.id}
                                                     and r.service_date < ${record})
                           or payment_id in (select id from restro.payments
                                              where venue_id = ${venue.id}
                                                and ${paymentDue(now)}))`,
        ),
      )
      await deleteDuePayments(tx, venue.id, now, counts)
      // The sent orders due: past their date, named by no payment, and not the original of a
      // kept duplicate (the kept rows are closed over `duplicate_of`).
      const dueSent = await tx.execute<{ id: string }>(sql`
        with recursive kept(id) as (
          select o.id from restro.sent_orders o
           where o.venue_id = ${venue.id}
             and (o.retain_until is null or o.retain_until > ${now}
                  or exists (select 1 from restro.payments p where p.sent_order_id = o.id))
          union
          select s.duplicate_of from restro.sent_orders s join kept on s.id = kept.id
           where s.duplicate_of is not null
        )
        select o.id from restro.sent_orders o
         where o.venue_id = ${venue.id}
           and not exists (select 1 from kept where kept.id = o.id)`)
      const sentIds = dueSent.rows.map((row) => row.id)
      count(
        counts,
        'sent_order_notes',
        await deleteRows(
          tx,
          'sent_order_notes',
          sql`${ofVenue} and (service_date < ${night} or ${idIn('sent_order_id', sentIds)})`,
        ),
      )
      count(
        counts,
        'table_orders',
        await deleteRows(
          tx,
          'table_orders',
          sql`${ofVenue} and sitting_id in (select id from restro.sittings
                                             where venue_id = ${venue.id} and ended_at is not null
                                               and service_date < ${night})`,
        ),
      )
      count(
        counts,
        'waiter_calls',
        await deleteRows(tx, 'waiter_calls', sql`${ofVenue} and service_date < ${night}`),
      )
      // An open alert (`done_at is null`; nothing else says open) that ends by itself (a pause's)
      // stays while it is open: erased under a pause still on, it would be raised again as new and
      // told to everyone a second time. One only an answer closes (a payment's question, a guest's
      // report) stays too, but only until the record cutoff: unanswered for 18 months it goes, so
      // nothing is kept for ever. A report left at "reviewing" has no `done_at` and is kept;
      // answered, it has one and goes at 31 days.
      count(
        counts,
        'alerts',
        await deleteRows(
          tx,
          'alerts',
          sql`${ofVenue} and service_date < ${night}
              and (done_at is not null
                   or not (${idIn('kind', SELF_CLOSING_KINDS)}
                           or (${idIn('kind', ANSWER_CLOSING_KINDS)} and service_date >= ${record})))`,
        ),
      )
      count(
        counts,
        'pauses',
        await deleteRows(
          tx,
          'pauses',
          sql`${ofVenue} and service_date < ${night} and lifted_at is not null`,
        ),
      )
      count(
        counts,
        'log_entries',
        await deleteRows(
          tx,
          'log_entries',
          sql`${ofVenue} and ((retention = 'night' and service_date < ${night})
                           or (retention = 'record' and service_date < ${record}))`,
        ),
      )
      // The night's own events (D142), by the same two classes and the same service day: a count
      // of a night needs the night, not the phone that was there.
      count(
        counts,
        'guest_events',
        await deleteRows(
          tx,
          'guest_events',
          sql`${ofVenue} and ((retention = 'night' and service_date < ${night})
                           or (retention = 'record' and service_date < ${record}))`,
        ),
      )
      count(counts, 'sent_orders', await deleteRows(tx, 'sent_orders', idIn('id', sentIds)))
      count(
        counts,
        'sittings',
        await deleteRows(
          tx,
          'sittings',
          sql`${ofVenue} and ended_at is not null and retain_until is not null
              and retain_until <= ${now}
              and not exists (select 1 from restro.sent_orders s where s.sitting_id = sittings.id)
              and not exists (select 1 from restro.table_orders s where s.sitting_id = sittings.id)
              and not exists (select 1 from restro.waiter_calls s where s.sitting_id = sittings.id)
              and not exists (select 1 from restro.payments s where s.sitting_id = sittings.id)`,
        ),
      )
      // The song requests past the record cutoff, now that the payments that named them have gone
      // and nothing of the night still holds them, then the nights no request belongs to any more
      // and the price rows no request was priced by. A request a payment still names is kept, as a
      // sitting is: the money's own 18 months decide, and they are never shorter. A song a greeting
      // order still asks to be read with is kept the same way (D203): the greeting row names it,
      // and it goes on a later run once the greeting itself has gone.
      count(
        counts,
        'song_requests',
        await deleteRows(
          tx,
          'song_requests',
          sql`${ofVenue} and service_date < ${record}
              and not exists (select 1 from restro.song_supports s
                               where s.song_request_id = song_requests.id)
              and not exists (select 1 from restro.song_awaiting a
                               where a.song_request_id = song_requests.id)
              and not exists (select 1 from restro.song_cooldowns c
                               where c.last_request_id = song_requests.id)
              and not exists (select 1 from restro.payments p
                               where p.song_request_id = song_requests.id)
              and not exists (select 1 from restro.song_requests g
                               where g.attached_to_id = song_requests.id)`,
        ),
      )
      count(
        counts,
        'song_nights',
        await deleteRows(
          tx,
          'song_nights',
          sql`${ofVenue} and service_date < ${record}
              and not exists (select 1 from restro.song_requests r
                               where r.venue_id = ${venue.id}
                                 and r.service_date = song_nights.service_date)`,
        ),
      )
      count(
        counts,
        'song_prices',
        await deleteRows(
          tx,
          'song_prices',
          sql`${ofVenue} and ended_at is not null
              and not exists (select 1 from restro.song_requests r
                               where r.price_id = song_prices.id)`,
        ),
      )
    }
    count(
      counts,
      'log_entries',
      await deleteRows(
        tx,
        'log_entries',
        sql`venue_id is null and retention = 'record'
            and at <= ${monthsBefore(now, RECORD_RETENTION_MONTHS).toISOString()}::timestamptz`,
      ),
    )
    // Archived staff members, once no record entry names them (as its actor or in its details)
    // and no other kept row of the organisation names them either (#706). Each of those keys is
    // `on delete no action`, so a row left naming the member does not erase anything wrongly — it
    // aborts this whole step, and an aborted step looks from outside exactly like nothing being
    // due. A `not exists` per key keeps the step running and holds the member back instead: the
    // reservation he took, the private note he wrote and the device he was last on are all rows a
    // decision keeps (D140: nothing about a guest is wiped on a timer), so the person's row waits
    // for them, as it already waits for a record Log entry that names him.
    const archivedAndFree = sql`archived_at is not null and retain_until is not null
      and retain_until <= ${now}
      and not exists (select 1 from restro.log_entries l
                       where l.retention = 'record'
                         and (l.actor = 'staff:' || staff_members.id
                              or l.details ->> 'staffMemberId' = staff_members.id))
      and not exists (select 1 from restro.reservations r where r.made_by = staff_members.id)
      and not exists (select 1 from restro.guest_private_notes n
                       where n.staff_member_id = staff_members.id)
      and not exists (select 1 from restro.shared_devices d
                       where d.person_staff_member_id = staff_members.id)`
    count(
      counts,
      'role_assignments',
      await deleteRows(
        tx,
        'role_assignments',
        sql`staff_member_id in (select id from restro.staff_members where ${archivedAndFree})`,
      ),
    )
    count(
      counts,
      'staff_assignments',
      await deleteRows(
        tx,
        'staff_assignments',
        sql`staff_member_id in (select id from restro.staff_members where ${archivedAndFree})`,
      ),
    )
    // Their own phones and the codes for them (D212, #1280), live or ended, before the person.
    for (const table of ['person_phones', 'person_phone_codes'] as const) {
      count(
        counts,
        table,
        await deleteRows(
          tx,
          table,
          sql`staff_member_id in (select id from restro.staff_members where ${archivedAndFree})`,
        ),
      )
    }
    count(counts, 'staff_members', await deleteRows(tx, 'staff_members', archivedAndFree))
    // And the account those phones signed in to, which nobody else has. The purge role holds
    // nothing on the `auth_*` tables, so the routine of migration 0106 finds and erases them, with
    // their alert devices, sessions and passkeys; one that anything still names stays. Asked every
    // night, not only after a person went: an account unlinked earlier has nobody to go with.
    const accounts = await tx.execute<{ accounts: number }>(
      sql`select restro.purge_phone_accounts(${tenantId}) as accounts`,
    )
    const phoneAccounts = accounts.rows[0]?.accounts ?? 0
    if (phoneAccounts > 0) counts.phone_accounts = phoneAccounts
    count(
      counts,
      'push_subscriptions',
      await deleteRows(
        tx,
        'push_subscriptions',
        // 31 days of 24 hours, as the night cutoff counts them (never the session's calendar days).
        sql`revoked_at is not null
            and revoked_at <= ${new Date(now.getTime() - NIGHT_RETENTION_DAYS * 86_400_000)}`,
      ),
    )
    if (Object.values(counts).some((rows) => rows > 0)) {
      await logPurge(tx, tenantId, 'service', tenantId, counts)
    }
    return { counts }
  })
}

/** What the tick found due in one organisation, from the app pool (reads only). */
async function dueIn(pool: DbPool, tenantId: string, now: Date) {
  return withTenant(pool, tenantId, async (tx) => {
    const binnedVenues = (
      await tx
        .select({ id: venues.id, archivedAt: venues.archivedAt })
        .from(venues)
        .where(isNotNull(venues.archivedAt))
    ).filter((row) => isDue(row.archivedAt, now, VENUE_BIN_DAYS))
    const binnedMenus = (
      await tx
        .select({ id: menus.id, venueId: menus.venueId, deletedAt: menus.deletedAt })
        .from(menus)
        .where(isNotNull(menus.deletedAt))
    ).filter((row) => isDue(row.deletedAt, now, MENU_BIN_DAYS))
    const removedInstances = (
      await tx
        .select({ id: integrations.id, removedAt: integrations.removedAt })
        .from(integrations)
        .where(isNotNull(integrations.removedAt))
    ).filter((row) => isDue(row.removedAt, now, INSTANCE_BIN_DAYS))
    const scopes = await tx
      .select({ menuId: publishPointers.menuId, venueId: publishPointers.venueId })
      .from(publishPointers)
    const venuesWithTables = await tx.selectDistinct({ id: venues.id }).from(venues)
    return {
      binnedVenues,
      binnedMenus,
      removedInstances,
      scopes,
      venueIds: venuesWithTables.map((row) => row.id),
    }
  })
}

function parsePayload<S extends z.ZodType>(schema: S, job: Job<object>, name: string): z.output<S> {
  const parsed = schema.safeParse(job.data)
  if (!parsed.success) throw new Error(`${name}: bad payload: ${parsed.error.message}`)
  return parsed.data
}

/** One part of the tick that failed: what it was, by our ids, and why. */
interface FailedStep {
  readonly what: string
  readonly error: unknown
}

/** How many failed parts the message to the team names. */
const FAILURES_NAMED = 10

/** The tick did what it could and these parts failed (#1546); the job fails so that it is seen. */
class PurgeNightError extends Error {
  override name = 'PurgeNightError'
  constructor(failed: readonly FailedStep[]) {
    const named = failed.slice(0, FAILURES_NAMED).map(({ what }) => what)
    const more = failed.length - named.length
    super(
      `${failed.length} failed: ${named.join(', ')}${more > 0 ? ` and ${more} more` : ''}. ` +
        `The first: ${summarizeError(failed[0]?.error)}`,
    )
  }
}

export const purgeVenueQueue = defineQueue({
  name: JOB_NAMES.purgeVenue,
  options: {
    // One waiting and one running per key, through its group (`ONE_RUN_PER_GROUP_JOBS` in
    // core/jobs.ts). Never `stately`: its stale list of running keys held a key's next run up to
    // two minutes (#308). The registry carries the waiting jobs over when it creates it again.
    policy: 'short',
    previousPolicy: 'stately',
    queue: {
      retryLimit: 2,
      retryDelay: 60,
      retryBackoff: true,
      expireInSeconds: 10 * 60,
      deleteAfterSeconds: 7 * 24 * 60 * 60,
    },
    work: { pollingIntervalSeconds: 5, groupConcurrency: 1 },
  },
})

export function createPurgeJobs(deps: PurgeJobDeps): JobDefinition[] {
  const openPurgePool = () =>
    createPool(deps.purgeDatabaseUrl, { max: 1, applicationName: 'restro-worker-purge' })

  /**
   * Tells the team that a purge run failed, then lets the error through. A refusal the purge
   * cannot answer — a foreign key no step clears, a row a grant does not reach — aborts its
   * transaction and erases nothing, and D83 gives that work to no one else: nobody would notice
   * from the outside, because nothing erased looks exactly like nothing due. The run is already
   * written down as failed with its reason (`trackedRun`) and pg-boss retries it; this is the part
   * that reaches a person. The connection string never goes in the message.
   */
  const tellTheTeam = async (
    log: WorkerContext['log'],
    what: string,
    error: unknown,
    outcome = 'Nothing of that transaction was erased; the run is in job_runs as failed.',
  ) => {
    const text = withoutSecrets(
      `The purge (${what}) failed at ${new Date().toISOString()}. ${summarizeError(error)}. ` +
        outcome,
      deps.purgeDatabaseUrl,
    )
    const notify = deps.notify ?? null
    if (notify === null) {
      log.error({ err: error }, `the team could not be told the purge failed: ${text}`)
      return
    }
    try {
      await notify(text)
    } catch (notifyError) {
      log.error({ err: notifyError }, `the team could not be told the purge failed: ${text}`)
    }
  }

  const purgeOne = defineJob<PurgeVenueJob>({
    ...purgeVenueQueue,
    async handler(jobs, context) {
      const purgePool = openPurgePool()
      try {
        for (const job of jobs) {
          const payload = parsePayload(PurgeVenueJobSchema, job, JOB_NAMES.purgeVenue)
          await trackedRun(
            { pool: context.pool, log: context.log, now: context.now },
            {
              tenantId: payload.tenantId,
              venueId: payload.venueId,
              kind: 'purge_venue',
              reason: 'purge',
            },
            async (): Promise<RunReport> => {
              const result = await purgeVenue(
                { purgePool, pool: context.pool, store: deps.publishStore },
                payload,
              )
              if (result.status !== 'purged') {
                const left = result.status === 'missing' ? (result.filesRemoved ?? 0) : 0
                return {
                  ...(left === 0 ? {} : { counters: { files_removed: left } }),
                  notes: [`nothing erased: the venue is ${result.status.replace('_', ' ')}`],
                }
              }
              return {
                counters: { ...result.counts, files_removed: result.filesRemoved },
                notes: [
                  `the venue was erased; ${result.tokens.length} table codes and its public code are tombstoned`,
                ],
              }
            },
          )
        }
      } catch (error) {
        await tellTheTeam(
          context.log,
          'a venue',
          error,
          error instanceof FilesLeftError
            ? 'Its rows are erased; the next run removes what is still stored.'
            : undefined,
        )
        throw error
      } finally {
        await purgePool.end()
      }
    },
  })

  const tick = defineJob({
    name: JOB_NAMES.purgeTick,
    // Early morning, after the service day ended (07:00 is the latest default end; a purge is
    // not urgent and keeps away from the evening).
    schedule: { cron: '30 4 * * *', tz: 'Europe/Sofia' },
    options: {
      queue: {
        retryLimit: 1,
        retryDelay: 15 * 60,
        expireInSeconds: 60 * 60,
        retentionSeconds: 24 * 60 * 60,
      },
      work: { pollingIntervalSeconds: 30 },
    },
    async handler(_jobs, context: WorkerContext) {
      const now = context.now()
      const purgePool = openPurgePool()
      try {
        // Inside the try: a tick that cannot even read the organisations has failed, and a failure
        // nobody is told about is the one thing a purge must never be (D83).
        const organizations = await withSystem(context.pool, (tx) =>
          tx.select({ id: authOrganization.id }).from(authOrganization),
        )
        // Platform-level, no organisation: its own step, so a failure here never stops the
        // organisations' runs.
        try {
          const { notices } = await purgeProviderNotices({ purgePool }, { now })
          if (notices > 0) context.log.info({ notices }, 'purge: provider notices erased')
        } catch (error) {
          context.log.warn({ err: error }, 'purge: provider notices failed')
        }
        // The catalogue is nobody's venue either (#522), and its own step for the same reason.
        try {
          const caught = await purgeCatalogue(
            { purgePool, pool: context.pool, log: context.log },
            { now },
          )
          if (caught.songs > 0 || caught.days > 0 || caught.kept > 0) {
            context.log.info(caught, 'purge: song rows and spent search days erased')
          }
        } catch (error) {
          context.log.warn({ err: error }, 'purge: the catalogue failed')
        }
        // One allowance for the whole night, so that no wrong night can empty the storage (#830).
        let photosLeft = PHOTOS_PER_NIGHT
        const failed: FailedStep[] = []
        for (const { id: tenantId } of organizations) {
          try {
            await trackedRun(
              { pool: context.pool, log: context.log, now: context.now },
              { tenantId, kind: 'purge_tick', reason: 'purge' },
              async (run): Promise<RunReport> => {
                const due = await dueIn(context.pool, tenantId, now)
                const counters: Record<string, number> = {
                  venues: 0,
                  menus: 0,
                  instances: 0,
                  versions: 0,
                  tables: 0,
                  areas: 0,
                  events: 0,
                  photos: 0,
                  service: 0,
                  makers: 0,
                  device_accounts: 0,
                }
                const scoped = { purgePool, pool: context.pool, store: deps.publishStore }
                const failedHere: FailedStep[] = []
                /** One part of the night: what goes wrong in it is kept, and the rest goes on. */
                const step = async (what: string, work: () => Promise<void>) => {
                  try {
                    await work()
                  } catch (error) {
                    context.log.error({ err: error, tenantId, what }, 'purge: a step failed')
                    failedHere.push({ what, error })
                  }
                }
                // First what an earlier run left (#1546).
                await step('files left behind', async () => {
                  const { failures } = await finishFiles(scoped, tenantId)
                  if (failures[0] !== undefined) throw failures[0]
                })
                for (const venue of due.binnedVenues) {
                  await step(`venue ${venue.id}`, async () => {
                    const result = await purgeVenue(scoped, { tenantId, venueId: venue.id })
                    if (result.status === 'purged') counters.venues = (counters.venues ?? 0) + 1
                  })
                }
                for (const menu of due.binnedMenus) {
                  await step(`menu ${menu.id}`, async () => {
                    const result = await purgeMenu(scoped, {
                      tenantId,
                      venueId: menu.venueId,
                      menuId: menu.id,
                    })
                    if (result.status === 'purged') counters.menus = (counters.menus ?? 0) + 1
                  })
                }
                // After the venues and menus: what they placed is free by now.
                for (const instance of due.removedInstances) {
                  await step(`instance ${instance.id}`, async () => {
                    const result = await purgeInstance(scoped, {
                      tenantId,
                      integrationId: instance.id,
                    })
                    if (result.status === 'purged' && result.instanceErased) {
                      counters.instances = (counters.instances ?? 0) + 1
                    }
                  })
                }
                for (const scope of due.scopes) {
                  await step(`versions of menu ${scope.menuId}`, async () => {
                    const result = await purgeVersions(scoped, { tenantId, ...scope, now })
                    counters.versions = (counters.versions ?? 0) + result.purged
                  })
                }
                for (const venueId of due.venueIds) {
                  await step(`tables of venue ${venueId}`, async () => {
                    const result = await purgeTables(scoped, { tenantId, venueId, now })
                    counters.tables = (counters.tables ?? 0) + result.tables
                    counters.areas = (counters.areas ?? 0) + result.areas
                  })
                }
                await step(`change log of ${tenantId}`, async () => {
                  counters.events = (await purgeChangeLog(scoped, { tenantId, now })).events
                })
                // #830: the photos nothing uses. Its own step: whatever goes wrong here keeps the
                // photos and is told to the team, and the retention steps below still run.
                try {
                  const photos = await purgeUnusedPhotos(
                    {
                      ...scoped,
                      publishStore: deps.publishStore,
                      assetStore: deps.assetStore,
                      log: context.log,
                    },
                    // A venue's photos go in a run after the one that erased the venue.
                    { tenantId, now, limit: counters.venues === 0 ? photosLeft : 0 },
                  )
                  counters.photos = photos.removed
                  photosLeft -= photos.removed
                  const [first] = photos.failures
                  if (first !== undefined) {
                    // A store that refuses today gets no more work tonight.
                    photosLeft = 0
                    await tellTheTeam(
                      context.log,
                      'the files of unused photos',
                      first.error,
                      `The files of ${photos.failures.length} unused photos are still stored; the next night tries them again.`,
                    )
                  }
                } catch (error) {
                  await tellTheTeam(
                    context.log,
                    'unused photos',
                    error,
                    'The photos not removed by then are kept; the rest of the purge went on.',
                  )
                }
                // D186: the archived makers' names off their bookings first, through the service
                // write path as the app role, so `purgeService` can then erase those members.
                await step(`service rows of ${tenantId}`, async () => {
                  counters.makers = await clearArchivedMakers(
                    context.pool,
                    { tenantId, now, jobId: run.id },
                    context.log,
                  )
                  const service = await purgeService(scoped, { tenantId, now })
                  counters.service = Object.values(service.counts).reduce((a, rows) => a + rows, 0)
                })
                // #935: the tablet accounts a refused pairing left behind, a day on.
                await step(`tablet accounts of ${tenantId}`, async () => {
                  counters.device_accounts = (
                    await purgeOrphanDeviceAccounts(scoped, { tenantId })
                  ).accounts
                })
                failed.push(...failedHere)
                return {
                  counters,
                  status: failedHere.length === 0 ? 'completed' : 'failed',
                  notes: [
                    'the daily purge ran',
                    ...failedHere.map(
                      ({ what, error }) => `${what} failed: ${summarizeError(error)}`,
                    ),
                  ],
                }
              },
            )
          } catch (error) {
            // Not even its run could be opened or its due rows read; the next one is its own.
            failed.push({ what: `organisation ${tenantId}`, error })
          }
        }
        if (failed.length > 0) throw new PurgeNightError(failed)
      } catch (error) {
        await tellTheTeam(
          context.log,
          'the daily tick',
          error,
          error instanceof PurgeNightError
            ? 'The rest of the night was done. What failed is tried again, at the latest the next night.'
            : undefined,
        )
        throw error
      } finally {
        await purgePool.end()
      }
    },
  })

  return [purgeOne, tick]
}
