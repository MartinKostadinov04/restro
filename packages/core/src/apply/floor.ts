// The floor reading's writer (ticket #71; spec #64 Implementation Decisions 3 and 7; D122 §7, §8;
// D124 §1): the integration layer's mirror that turns what a connector's `readFloor` reported into
// the venue's `bars` and `tables` (their `bar_id`, and the Payment tag the venue's setup names),
// beside `till-tables.ts`, through `apply()` and never through `applyService` (the floor is
// menu-side, the write-target guard pins it). It is the sim's and any later POS's counterpart of
// the places read: the connector's own rows (`places`, with the POS's ids, rule 3) are written
// here, and the areas and tables follow through `mirrorTillTables`, so nothing else about a
// table's life changes.
//
// Rules:
// - A reading that is not complete concludes nothing and writes nothing (rule 6, D122 §6). The
//   caller passes the connector's `Reading`; the refusal is made here so no caller can forget it.
// - A complete reading is adopted however much it changes (D194 §10, which amends D191 §5): a
//   table it no longer lists is gone (D195 §1), whatever its tag. Its place is marked `missing`
//   with the time it went (`missing_since`) and a count of the complete readings that have not
//   listed it (`missing_reads`, 1 for the reading that made it gone, +1 for each later one). It is
//   never deleted and keeps its tag and its code; it counts nowhere (`guest-tables.ts`), and its
//   open sitting pauses rather than ends (verification, platform row 20), which the caller does
//   through `applyService`, with the ids this returns. One that is listed again comes back
//   `active` with both counters cleared (and is returned so the pause can lift). Nothing relinks
//   a table by itself (D194 §10).
// - A complete reading that lists no table at all concludes nothing: nothing goes missing and no
//   gone table counts a reading (D194 §10, D195 §4). It is held as `empty_read`.
// - A gone table that has been gone `GONE_ARCHIVE_AFTER_MS` and missed `GONE_ARCHIVE_AFTER_READS`
//   complete readings is due to be archived (D195 §4): its id is returned in `dueForArchive`, and
//   the caller archives it through `applyService` (`floor.archive_gone`), which leaves out a table
//   open for phones and a Payment table a payment holds until that ends.
// - A bar is optional (D124 §1): only bars the POS reports are written, never a made-up one; a
//   table whose POS says no bar has `bar_id` null. A bar the reading no longer lists is archived,
//   never deleted. A bar's name follows the POS (it is never edited in Restro).
// - The venue serves the part of the floor its `floor_source` picks (two venues may share one POS
//   instance). A table another venue of the instance already serves is skipped, so a payment table
//   belongs to one venue only.
// - The POS's own payment or virtual mark sets no tag (D194 §4): a new table starts Not assigned
//   like any other (`mirrorTillTables`), and the mark is kept on its place (`payment_flag`) as a
//   hint the Table manager may show. The venue's source may name tables to tag Payment when they
//   first appear (D122 §8: tagged once, by the venue's setup; the owner's later tag stays). A
//   Payment table is hidden: it gets no code and no guest page.
// - Provenance (rule 2): the tables have no provenance columns, so the run is the provenance: the
//   caller passes the `jb_` id of its job run, which this checks and returns.
// - What the connector declared (`capabilities`, D122 §3) is recorded with a complete reading in
//   `integrations.config.service_capabilities` (#78), so the service path and the guest API can
//   read it without a connector: merged into the config inside this transaction, the other keys
//   (`sync`…) untouched, and only when it changed.

import { bars, type DbPool, integrations, venues, venueTables } from '@restro/db'
import { type WriteTx, withTenantWrite } from '@restro/db/write'
import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm'
import { z } from 'zod'

import type { Authority } from '../access'
import type { LinkStateName } from '../change-set'
import {
  type Floor,
  FloorSchema,
  type Reading,
  type ServiceCapabilities,
  ServiceCapabilitiesSchema,
} from '../connectors/service'
import { tillPlaces, tillVenueLinks } from '../connectors/till-venues'
import {
  type FloorSource,
  FloorSourceSchema,
  inFloorSource,
  readFloorSource,
} from '../floor-source'
import { isId, newId } from '../ids'
import {
  SERVICE_CAPABILITIES_CONFIG_KEY,
  storedServiceCapabilities,
} from '../service-capabilities-config'
import type { AbsenceHeld } from '../sync/absence-hold'
import { lockTenantDocument } from './lock'
import { requireAt, requireJob } from './place-check'
import { mirrorTillTables } from './till-tables'
import { lockLiveVenue, venueRefusalText } from './venue-lock'

/** A gone table is archived once it has been gone this long (D195 §4: a club's full week)… */
export const GONE_ARCHIVE_AFTER_MS = 7 * 24 * 60 * 60 * 1000
/** …and at least this many complete floor readings have not listed it (D195 §4). */
export const GONE_ARCHIVE_AFTER_READS = 3

/** Longest table number the platform keeps (`tables.number`). */
const MAX_NUMBER = 40
/** Longest bar name and bar key the platform keeps. */
const MAX_BAR_NAME = 60
const MAX_BAR_KEY = 128

/** What `applyFloor` takes. */
export interface ApplyFloorInput {
  readonly integrationId: string
  /** The till venue (`bid`) of the instance the venue serves: the link names our venue. */
  readonly bid: number
  /** The `jb_` id of the job run this write belongs to (rule 2). */
  readonly jobId: string
  /** What the connector's `readFloor` answered. */
  readonly reading: Reading<Floor>
  /** What the connector declares (`connector.capabilities`): recorded with a complete reading. */
  readonly capabilities?: ServiceCapabilities
  readonly now?: Date
}

/** What a floor reading did. */
export type FloorApplied =
  /** The reading was not complete: nothing was concluded, nothing was written (rule 6). */
  | { readonly kind: 'incomplete'; readonly reason: string }
  /** The till venue serves no venue of ours (or the venue is gone): nothing to mirror into. */
  | { readonly kind: 'not_linked'; readonly reason: string }
  | {
      readonly kind: 'applied'
      readonly venueId: string
      readonly jobId: string
      /** The tables this venue serves that the reading listed. */
      readonly listed: number
      readonly tablesCreated: number
      readonly tablesUpdated: number
      /** Table ids newly gone (D195 §1): their open sittings pause (never end). */
      readonly vanished: readonly string[]
      /** Table ids listed again after being missing: their pause lifts. */
      readonly returned: readonly string[]
      /**
       * Set when the reading's absence conclusion was held back (a reading that lists no table,
       * D194 §10): why, how many tables would have gone missing and how many were active before
       * (#942). A complete reading that lists tables is never held, however much it changes.
       */
      readonly held: AbsenceHeld | null
      /**
       * Tables new to the venue in this run, made or listed again after an archive, each Not
       * assigned with the New badge (D194 §3): the count of the owner's notification.
       */
      readonly newTables: number
      /**
       * Gone tables now due to be archived (D195 §4: gone at least `GONE_ARCHIVE_AFTER_MS` and
       * missed by at least `GONE_ARCHIVE_AFTER_READS` complete readings), not yet archived.
       */
      readonly dueForArchive: readonly string[]
      readonly barsCreated: number
      readonly barsArchived: number
      /** Tables of the reading another venue of the instance serves: skipped. */
      readonly skippedClaimed: number
      /** Bars the platform cannot key (a key over 128 characters): left out, their tables have none. */
      readonly barsSkipped: number
      /** The codes of tables the mirror archived (their files must go). */
      readonly retiredTokens: readonly string[]
      /**
       * The reading archived a zone or brought one back (D198): the venue's booking file, which
       * offers its zones, must follow (the caller queues it after this commits).
       */
      readonly zonesChanged: boolean
      /** The connector's declaration was recorded because it changed (#78). */
      readonly capabilitiesRecorded: boolean
    }

function cut(text: string, length: number): string {
  return text.slice(0, length).trim()
}

/**
 * Writes one complete floor reading into the venue the till venue serves (see the header). Safe to
 * repeat: the same reading changes nothing. Only the floor job may.
 */
export async function applyFloor(
  pool: DbPool,
  authority: Authority<'floor'>,
  input: ApplyFloorInput,
): Promise<FloorApplied> {
  const { tenantId } = authority
  if (!isId('tn', tenantId)) throw new TypeError('tenantId must be a tn_ id')
  if (!Number.isSafeInteger(input.bid) || input.bid < 0)
    throw new TypeError('bid must be a non-negative integer')
  if (!isId('in', input.integrationId)) throw new TypeError('integrationId must be an in_ id')
  if (!isId('jb', input.jobId)) throw new TypeError('jobId must be a jb_ id')
  // Rule 6: an incomplete reading is refused here, before the database is asked.
  if (!input.reading.complete) return { kind: 'incomplete', reason: input.reading.reason }
  const floor = FloorSchema.parse(input.reading.value)
  const capabilities =
    input.capabilities === undefined ? null : ServiceCapabilitiesSchema.parse(input.capabilities)
  const now = input.now ?? new Date()

  return withTenantWrite(pool, tenantId, async (tx) => {
    await lockTenantDocument(tx, tenantId)
    const [link] = await tx
      .select()
      .from(tillVenueLinks)
      .where(
        and(
          eq(tillVenueLinks.integrationId, input.integrationId),
          eq(tillVenueLinks.bid, input.bid),
        ),
      )
      .for('update')
    if (link === undefined) return { kind: 'not_linked', reason: 'no such till venue' } as const
    if (link.venueId === null) {
      return { kind: 'not_linked', reason: 'the till venue serves no venue' } as const
    }
    const venueId = link.venueId
    const locked = await lockLiveVenue(tx, venueId)
    if (locked.refused !== null) {
      return { kind: 'not_linked', reason: venueRefusalText(venueId, locked.refused) } as const
    }
    requireJob(authority, 'floor', venueId)
    const source = readFloorSource(locked.venue.settings)

    // The part of the floor this venue serves, less what another venue of the instance serves.
    const serving = floor.tables.filter((table) =>
      inFloorSource(source, { area: table.area, bar: table.bar?.pos ?? null }),
    )
    const claimed = await claimedElsewhere(
      tx,
      input.integrationId,
      input.bid,
      serving.map((table) => table.ref.pos),
    )
    const listedTables = serving.filter((table) => !claimed.has(table.ref.pos))

    const placeResult = await writePlaces(tx, tenantId, input, listedTables, now)
    // D198 §2: a reading that concluded (it lists tables and was not held) archives the zones
    // left with no live table; one that concluded nothing archives none (rule 6, D194 §10).
    const concluded = placeResult.held === null && listedTables.length > 0
    const mirror = await mirrorPlaces(tx, tenantId, venueId, input, now, concluded)
    const tableOf = new Map(
      (
        await tx
          .select({ placeId: tillPlaces.placeId, tableId: tillPlaces.tableId })
          .from(tillPlaces)
          .where(
            and(eq(tillPlaces.integrationId, input.integrationId), eq(tillPlaces.bid, input.bid)),
          )
      ).map((row) => [row.placeId, row.tableId]),
    )

    const barResult = await writeBars(tx, tenantId, venueId, floor, listedTables, source, {
      hold: placeResult.held !== null,
      now,
    })
    const dueForArchive = await liveTables(tx, placeResult.due)
    await writeTableFacts(tx, listedTables, tableOf, barResult.ids, mirror.created, source)
    const capabilitiesRecorded =
      capabilities !== null && (await recordCapabilities(tx, input.integrationId, capabilities))

    return {
      kind: 'applied',
      venueId,
      jobId: input.jobId,
      listed: listedTables.length,
      tablesCreated: placeResult.created,
      tablesUpdated: placeResult.updated,
      vanished: placeResult.vanished,
      returned: placeResult.returned,
      held: placeResult.held,
      newTables: mirror.newTables,
      dueForArchive,
      barsCreated: barResult.created,
      barsArchived: barResult.archived,
      skippedClaimed: serving.length - listedTables.length,
      barsSkipped: barResult.skipped,
      retiredTokens: mirror.retiredTokens,
      zonesChanged: mirror.zonesChanged,
      capabilitiesRecorded,
    } as const
  })
}

/**
 * Records the connector's declaration in `integrations.config.service_capabilities`: one atomic
 * merge that leaves the other keys alone, and no write when the stored value is the same.
 */
async function recordCapabilities(
  tx: WriteTx,
  integrationId: string,
  capabilities: ServiceCapabilities,
): Promise<boolean> {
  const stored = JSON.stringify(storedServiceCapabilities(capabilities))
  const rows = await tx
    .update(integrations)
    .set({
      config: sql`${integrations.config} || jsonb_build_object(${SERVICE_CAPABILITIES_CONFIG_KEY}::text, ${stored}::jsonb)`,
    })
    .where(
      and(
        eq(integrations.id, integrationId),
        sql`${integrations.config} -> ${SERVICE_CAPABILITIES_CONFIG_KEY}::text is distinct from ${stored}::jsonb`,
      ),
    )
    .returning({ id: integrations.id })
  return rows.length > 0
}

/** The POS ids (of `candidates`) another till venue of the same instance already serves. */
async function claimedElsewhere(
  tx: WriteTx,
  integrationId: string,
  bid: number,
  candidates: readonly string[],
): Promise<Set<string>> {
  if (candidates.length === 0) return new Set()
  const rows = await tx
    .select({ placeId: tillPlaces.placeId })
    .from(tillPlaces)
    .where(
      and(
        eq(tillPlaces.integrationId, integrationId),
        ne(tillPlaces.bid, bid),
        inArray(tillPlaces.placeId, [...candidates]),
        ne(tillPlaces.state, 'deleted'),
      ),
    )
  return new Set(rows.map((row) => row.placeId))
}

/**
 * Stores the listed places (clearing their gone counters); marks the unlisted ones gone and counts
 * this reading against the ones already gone, unless the reading lists no table at all. `due` is
 * the table ids of the gone places now due to be archived (D195 §4).
 */
async function writePlaces(
  tx: WriteTx,
  tenantId: string,
  input: ApplyFloorInput,
  listed: Floor['tables'],
  now: Date,
) {
  const stored = await tx
    .select()
    .from(tillPlaces)
    .where(and(eq(tillPlaces.integrationId, input.integrationId), eq(tillPlaces.bid, input.bid)))
  const byPlaceId = new Map(stored.map((row) => [row.placeId, row]))
  const seen = new Set<string>()
  const returned: string[] = []
  let created = 0
  let updated = 0

  for (const table of listed) {
    seen.add(table.ref.pos)
    const number = cut(table.name, MAX_NUMBER)
    const hall = table.area
    const row = byPlaceId.get(table.ref.pos)
    if (row === undefined) {
      await tx.insert(tillPlaces).values({
        id: newId('tb'),
        tenantId,
        integrationId: input.integrationId,
        bid: input.bid,
        placeId: table.ref.pos,
        placeNum: number,
        salonName: hall,
        salonId: null,
        salonWeight: null,
        isPublic: true,
        paymentFlag: table.paymentTable,
      })
      created += 1
      continue
    }
    const same =
      row.placeNum === number &&
      row.salonName === hall &&
      row.state === 'active' &&
      row.isPublic &&
      row.paymentFlag === table.paymentTable &&
      row.missingSince === null &&
      row.missingReads === 0
    if (same) continue
    if (row.state !== 'active' && row.tableId !== null) returned.push(row.tableId)
    if (row.state === 'active') updated += 1
    await tx
      .update(tillPlaces)
      .set({
        placeNum: number,
        salonName: hall,
        isPublic: true,
        paymentFlag: table.paymentTable,
        state: 'active',
        missingSince: null,
        missingReads: 0,
        updatedAt: now,
      })
      .where(eq(tillPlaces.id, row.id))
  }

  // Absence (rule 6 applies to the whole reading, which is complete here): a reading that lists
  // tables is adopted, whatever the share it drops (D194 §10); the unlisted places are gone, never
  // deleted. A reading that lists none concludes nothing and counts for no gone place (D195 §4).
  const activeBefore = stored.filter((row) => row.state === 'active')
  const absent = activeBefore.filter((row) => !seen.has(row.placeId))
  const stillGone = stored.filter((row) => row.state === 'missing' && !seen.has(row.placeId))
  const vanished: string[] = []
  const due: string[] = []
  if (seen.size === 0) {
    const held: AbsenceHeld | null =
      absent.length === 0
        ? null
        : { reason: 'empty_read', wouldHide: absent.length, active: activeBefore.length }
    return { created, updated, vanished, returned, held, due }
  }
  for (const row of absent) {
    await tx
      .update(tillPlaces)
      .set({ state: 'missing', missingSince: now, missingReads: 1, updatedAt: now })
      .where(eq(tillPlaces.id, row.id))
    if (row.tableId !== null) vanished.push(row.tableId)
  }
  for (const row of stillGone) {
    // A place gone before the counters existed starts its week now.
    const since = row.missingSince ?? now
    const reads = row.missingReads + 1
    await tx
      .update(tillPlaces)
      .set({ missingSince: since, missingReads: reads })
      .where(eq(tillPlaces.id, row.id))
    if (row.tableId !== null && goneLongEnough(since, reads, now)) due.push(row.tableId)
  }
  return { created, updated, vanished, returned, held: null, due }
}

/** D195 §4: gone at least `GONE_ARCHIVE_AFTER_MS` and missed by `GONE_ARCHIVE_AFTER_READS`. */
export function goneLongEnough(since: Date, reads: number, now: Date): boolean {
  return (
    now.getTime() - since.getTime() >= GONE_ARCHIVE_AFTER_MS && reads >= GONE_ARCHIVE_AFTER_READS
  )
}

/** Of `tableIds`, the ones not archived yet, in id order. */
async function liveTables(tx: WriteTx, tableIds: readonly string[]): Promise<string[]> {
  if (tableIds.length === 0) return []
  const rows = await tx
    .select({ id: venueTables.id })
    .from(venueTables)
    .where(and(inArray(venueTables.id, [...tableIds]), isNull(venueTables.archivedAt)))
  return rows.map((row) => row.id).sort()
}

/**
 * Brings the venue's areas and tables in line with all stored places (a `missing` one keeps its
 * table: the mirror only archives a `deleted` place, which this path never makes) and points each
 * place at its table. `created` is the set of place ids that got a new table in this run.
 */
async function mirrorPlaces(
  tx: WriteTx,
  tenantId: string,
  venueId: string,
  input: ApplyFloorInput,
  now: Date,
  sweepEmptyZones: boolean,
) {
  const rows = await tx
    .select()
    .from(tillPlaces)
    .where(and(eq(tillPlaces.integrationId, input.integrationId), eq(tillPlaces.bid, input.bid)))
  const mirrored = await mirrorTillTables(tx, {
    tenantId,
    venueId,
    now,
    sweepEmptyZones,
    places: rows.map((row) => ({
      id: row.id,
      placeNum: row.placeNum,
      salonId: row.salonId,
      salonWeight: row.salonWeight,
      salonName: row.salonName,
      isPublic: row.isPublic,
      state: row.state as LinkStateName,
      tableId: row.tableId,
    })),
  })
  for (const [placeId, tableId] of mirrored.linked) {
    await tx.update(tillPlaces).set({ tableId }).where(eq(tillPlaces.id, placeId))
  }
  const byId = new Map(rows.map((row) => [row.id, row.placeId]))
  const created = new Set(
    [...mirrored.linked.keys()].flatMap((placeId) => {
      const posId = byId.get(placeId)
      return posId === undefined ? [] : [posId]
    }),
  )
  return {
    created,
    retiredTokens: mirrored.retiredTokens,
    newTables: mirrored.tablesCreated + mirrored.tablesRevived,
    zonesChanged: mirrored.areasArchived.length > 0 || mirrored.areasRevived > 0,
  }
}

/** Upserts the venue's bars; archives the ones the reading no longer lists (never deletes). */
async function writeBars(
  tx: WriteTx,
  tenantId: string,
  venueId: string,
  floor: Floor,
  listed: Floor['tables'],
  source: FloorSource,
  options: { readonly hold: boolean; readonly now: Date },
) {
  const wanted = new Set<string>()
  for (const table of listed) if (table.bar !== null) wanted.add(table.bar.pos)
  for (const key of source.bars ?? []) wanted.add(key)
  const reported = new Map(floor.bars.map((bar) => [bar.ref.pos, bar.name]))

  const stored = await tx.select().from(bars).where(eq(bars.venueId, venueId))
  const byKey = new Map(stored.map((row) => [row.sourceKey, row]))
  const ids = new Map<string, string>()
  let created = 0
  let archived = 0
  let skipped = 0

  for (const key of wanted) {
    const name = reported.get(key)
    if (name === undefined) continue
    if (key.length > MAX_BAR_KEY || cut(name, MAX_BAR_NAME) === '') {
      skipped += 1
      continue
    }
    const row = byKey.get(key)
    if (row === undefined) {
      const id = newId('br')
      await tx
        .insert(bars)
        .values({ id, tenantId, venueId, name: cut(name, MAX_BAR_NAME), sourceKey: key })
      ids.set(key, id)
      created += 1
      continue
    }
    ids.set(key, row.id)
    const changes: Partial<{ name: string; archivedAt: null }> = {}
    if (row.name !== cut(name, MAX_BAR_NAME)) changes.name = cut(name, MAX_BAR_NAME)
    if (row.archivedAt !== null) changes.archivedAt = null
    if (Object.keys(changes).length > 0) {
      await tx.update(bars).set(changes).where(eq(bars.id, row.id))
    }
  }
  if (!options.hold) {
    for (const row of stored) {
      if (row.archivedAt !== null || wanted.has(row.sourceKey)) continue
      await tx.update(bars).set({ archivedAt: options.now }).where(eq(bars.id, row.id))
      archived += 1
    }
  }
  return { ids, created, archived, skipped }
}

/** Sets each listed table's bar, and the Payment tag the venue's source names (see the header). */
async function writeTableFacts(
  tx: WriteTx,
  listed: Floor['tables'],
  tableOf: ReadonlyMap<string, string | null>,
  barIds: ReadonlyMap<string, string>,
  createdNow: ReadonlySet<string>,
  source: FloorSource,
): Promise<void> {
  const tableIds = listed.flatMap((table) => {
    const id = tableOf.get(table.ref.pos)
    return id === undefined || id === null ? [] : [id]
  })
  if (tableIds.length === 0) return
  const rows = await tx.select().from(venueTables).where(inArray(venueTables.id, tableIds))
  const byId = new Map(rows.map((row) => [row.id, row]))
  for (const table of listed) {
    const id = tableOf.get(table.ref.pos)
    const row = id === undefined || id === null ? undefined : byId.get(id)
    if (id === undefined || id === null || row === undefined) continue
    const barId = table.bar === null ? null : (barIds.get(table.bar.pos) ?? null)
    // The POS's own mark sets no tag (D194 §4); the venue's source tags a table Payment once,
    // when it first appears (it has no code yet: the mirror made it this run).
    const payment = createdNow.has(table.ref.pos) && source.paymentTables.includes(table.name)
    const changes: Partial<{ barId: string | null; tag: 'payment'; hidden: boolean }> = {}
    if (row.barId !== barId) changes.barId = barId
    if (payment && row.tag !== 'payment') {
      changes.tag = 'payment'
      changes.hidden = true
    }
    if (Object.keys(changes).length > 0) {
      await tx.update(venueTables).set(changes).where(eq(venueTables.id, id))
    }
  }
}

// ---------------------------------------------------------------------------------------------
// The venue's pick of the floor

/** Why `setFloorSource` refused. */
export type FloorSourceErrorCode = 'invalid_input' | 'venue_not_found' | 'venue_archived'

/** Thrown by `setFloorSource`. */
export class FloorSourceError extends Error {
  override name = 'FloorSourceError'
  readonly code: FloorSourceErrorCode

  constructor(code: FloorSourceErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

/**
 * Saves which part of the instance's floor the venue serves (`venues.settings.floor_source`), or
 * removes the pick with `null` (the whole floor). Other keys of `venues.settings` are left alone.
 * Takes effect at the next floor reading. Idempotent. No screen offers it yet: seed scripts use it.
 */
export async function setFloorSource(
  pool: DbPool,
  authority: Authority<'edit'>,
  input: { readonly venueId: string; readonly source: FloorSource | null },
): Promise<FloorSource | null> {
  if (!isId('vn', input.venueId))
    throw new FloorSourceError('invalid_input', 'venueId must be a vn_ id')
  const parsed = input.source === null ? null : FloorSourceSchema.safeParse(input.source)
  if (parsed !== null && !parsed.success) {
    throw new FloorSourceError('invalid_input', z.prettifyError(parsed.error))
  }
  return withTenantWrite(pool, authority.tenantId, async (tx) => {
    const locked = await lockLiveVenue(tx, input.venueId, 'update')
    if (locked.refused !== null) {
      throw new FloorSourceError(
        locked.refused === 'venue_archived' ? 'venue_archived' : 'venue_not_found',
        venueRefusalText(input.venueId, locked.refused),
      )
    }
    await requireAt(tx, authority, 'tables.pos_tables', input.venueId)
    const { floor_source: _previous, ...others } = locked.venue.settings
    const next = parsed === null ? null : parsed.data
    await tx
      .update(venues)
      .set({ settings: next === null ? others : { ...others, floor_source: next } })
      .where(eq(venues.id, input.venueId))
    return next
  })
}
