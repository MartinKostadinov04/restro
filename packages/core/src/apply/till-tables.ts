// A till venue's areas and tables (D95; adjustments T1, B5): the integration layer's mirror that
// keeps the platform's `areas` and `tables` in step with the places a connector read for the
// venue of ours the till venue serves. The connector writes its own rows (`places`, with the
// till's ids); this turns them into the venue's areas (one per hall, keyed by the till's hall id
// and ordered by the till's weight) and tables (one per place, keeping the place's `tb_` id).
// Platform code never reads the places.
//
// Rules:
// - an area and a table are made once; after that the till may change a table's number and
//   move it to another area, and the manager everything else (name, order, hidden, tag). A
//   non-public or placeholder ("--") place starts hidden (D95); the manager may show it. A new
//   table starts Not assigned with the New badge (D194 §2, §3): only the owner tags it;
// - a place the till deleted (concluded after a complete read, rule 6) archives its table and
//   retires its code (the hash stays on the archived row, for the purge's tombstone, D83);
// - a gone place (`missing`, D195) keeps its table as it is, archived or not: the gone table's
//   archive is the owner's Remove now or the automatic one (`floor.archive_gone`), never this;
// - an active place whose table is archived (the till lists it again after an archive) brings the
//   table back as a new one would start (D195 §4 via #960): Not assigned, with the New badge and
//   without a code (its old sticker was retired);
// - a table of the venue that none of the till venue's places points to (it came from a till
//   venue the venue served before, or was made by hand before the till was linked) is archived
//   and its code retired: on a venue that serves a till, the till's places are the tables (D95);
// - an area from migration 0020 (no till key yet, named after the hall) adopts the hall's key
//   the first time the till reports it;
// - a POS zone (an area with a hall's key) with no live table left is archived (D198), never
//   deleted (D83): with its last table (the till deleting the place, here; Remove now and the
//   automatic archive, `service/gone-tables.ts`), and at a complete read that concluded something
//   (`sweepEmptyZones`) for a zone that is empty already. A zone whose tables are only hidden or
//   gone keeps them live, so it stays. A hall a read lists again (an `active` place in it) brings
//   its archived zone back with the name, order and hidden the manager gave it, as a gone table
//   comes back (D195 §3). The zone's row is found by its key whether archived or not: the key is
//   unique per venue (`areas_venue_id_source_key_unique`, archived rows too), so a second row is
//   never made. A hall that only gone places name does not bring its zone back.
// The caller passes EVERY stored place of the till venue, whatever its state, and writes
// `places.table_id` from `linked` afterwards (the places are the connector's rows).

import { areas, venueTables } from '@restro/db'
import type { WriteTx } from '@restro/db/write'
import { and, asc, eq, inArray, isNotNull, isNull, notExists } from 'drizzle-orm'

import type { Can } from '../access'
import { newId } from '../ids'
import { sortKeyBetween } from '../sort-keys'
import { codeFileNames } from './code-files'
import { requireProof } from './place-check'

/** One place of the till venue as the connector stored it, with its platform table (if any). */
export interface MirroredPlace {
  /** The place's own `tb_` id, which its table takes. */
  readonly id: string
  readonly placeNum: string | null
  readonly salonId: string | null
  readonly salonWeight: number | null
  readonly salonName: string | null
  readonly isPublic: boolean
  readonly state: 'active' | 'missing' | 'deleted'
  readonly tableId: string | null
}

/** What the mirror did. */
export interface MirrorResult {
  /** Place id → table id, for the places that got a table in this run. */
  readonly linked: ReadonlyMap<string, string>
  /** The code files of tables archived in this run (they must go; `codeFileNames`). */
  readonly retiredTokens: readonly string[]
  readonly areasCreated: number
  /** Archived zones a listed hall brought back in this run (D198 §4). */
  readonly areasRevived: number
  /** The zones archived in this run because no live table is left in them (D198). */
  readonly areasArchived: readonly string[]
  readonly tablesCreated: number
  /** Archived tables brought back in this run (Not assigned, New, no code). */
  readonly tablesRevived: number
}

/** The name of the area for places the till puts in no hall. */
export const UNNAMED_AREA = 'Tables'

/** A placeholder place of the till: no real table. */
const PLACEHOLDER_NUMBER = '--'

/** The key an area carries for a hall: the till's hall id, else the hall's name. */
export function areaSourceKey(place: {
  readonly salonId: string | null
  readonly salonName: string | null
}): string {
  if (place.salonId !== null) return `id:${place.salonId}`
  return place.salonName === null ? 'none' : `name:${place.salonName}`
}

/**
 * The order new tables take in an area: numbers as numbers ("2" before "10"), then other labels
 * by code unit, places without a number last, ties by id. Deterministic wherever it runs (no
 * locale), unlike a collator.
 */
export function comparePlaceNumbers(
  a: { readonly placeNum: string | null; readonly id: string },
  b: { readonly placeNum: string | null; readonly id: string },
): number {
  const left = a.placeNum?.trim() || null
  const right = b.placeNum?.trim() || null
  if (left === null || right === null) {
    if (left === right) return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    return left === null ? 1 : -1
  }
  const leftNumber = /^\d+$/.test(left) ? Number(left) : null
  const rightNumber = /^\d+$/.test(right) ? Number(right) : null
  if (leftNumber !== null && rightNumber !== null && leftNumber !== rightNumber) {
    return leftNumber - rightNumber
  }
  if (leftNumber !== null && rightNumber === null) return -1
  if (leftNumber === null && rightNumber !== null) return 1
  if (left !== right) return left < right ? -1 : 1
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/** Keeps the venue's areas and tables in step with the till venue's places (see the header). */
export async function mirrorTillTables(
  tx: WriteTx,
  input: {
    readonly tenantId: string
    readonly venueId: string
    readonly places: readonly MirroredPlace[]
    readonly now: Date
    /**
     * True only for a complete read that concluded something (rule 6: not held, and listing at
     * least one table, D194): the venue's POS zones left with no live table are archived (D198 §2).
     */
    readonly sweepEmptyZones?: boolean
  },
): Promise<MirrorResult> {
  const { tenantId, venueId, now } = input
  const linked = new Map<string, string>()
  const retiredTokens: string[] = []
  let areasCreated = 0
  let areasRevived = 0
  let placeDeleted = false
  let tablesCreated = 0
  let tablesRevived = 0

  const existingAreas = await tx
    .select()
    .from(areas)
    .where(and(eq(areas.venueId, venueId), isNull(areas.archivedAt)))
    .orderBy(asc(areas.sortKey), asc(areas.id))
  const areaByKey = new Map<string, (typeof existingAreas)[number]>()
  for (const area of existingAreas) if (area.sourceKey !== null) areaByKey.set(area.sourceKey, area)
  let lastAreaKey = existingAreas.at(-1)?.sortKey ?? null
  // The archived zones, by key: a hall listed again brings its own back (D198 §4).
  const archivedByKey = new Map(
    (
      await tx
        .select()
        .from(areas)
        .where(
          and(eq(areas.venueId, venueId), isNotNull(areas.archivedAt), isNotNull(areas.sourceKey)),
        )
    ).map((area) => [area.sourceKey as string, area]),
  )
  // The halls a read lists now: an `active` place in them.
  const listedHalls = new Set(
    input.places.filter((place) => place.state === 'active').map(areaSourceKey),
  )

  // Halls the till reports, in its order (by weight, then by name; places in no hall last): an
  // area each.
  const halls = new Map<string, { name: string; weight: number; unnamed: boolean }>()
  for (const place of input.places) {
    if (place.state === 'deleted') continue
    const key = areaSourceKey(place)
    if (!halls.has(key)) {
      halls.set(key, {
        name: place.salonName?.trim() || UNNAMED_AREA,
        weight: place.salonWeight ?? Number.MAX_SAFE_INTEGER,
        unnamed: key === 'none',
      })
    }
  }
  const ordered = [...halls.entries()].sort(
    ([, a], [, b]) =>
      a.weight - b.weight ||
      Number(a.unnamed) - Number(b.unnamed) ||
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  )
  for (const [key, hall] of ordered) {
    if (areaByKey.has(key)) continue
    const archived = archivedByKey.get(key)
    if (archived !== undefined) {
      // Never a second row for the key. Only a listed hall brings its zone back, as it was.
      if (!listedHalls.has(key)) continue
      const [row] = await tx
        .update(areas)
        .set({ archivedAt: null })
        .where(eq(areas.id, archived.id))
        .returning()
      if (row === undefined) throw new Error('the archived area was not brought back')
      areaByKey.set(key, row)
      areasRevived += 1
      continue
    }
    // An area from migration 0020 (no key yet) named after the hall adopts the hall's key.
    const orphan = existingAreas.find(
      (area) => area.sourceKey === null && area.name === hall.name && !areaByKey.has(key),
    )
    if (orphan !== undefined && ![...areaByKey.values()].includes(orphan)) {
      await tx.update(areas).set({ sourceKey: key }).where(eq(areas.id, orphan.id))
      areaByKey.set(key, { ...orphan, sourceKey: key })
      continue
    }
    lastAreaKey = sortKeyBetween(lastAreaKey, null)
    const [row] = await tx
      .insert(areas)
      .values({
        id: newId('ar'),
        tenantId,
        venueId,
        name: hall.name.slice(0, 60).trim() || UNNAMED_AREA,
        sortKey: lastAreaKey,
        sourceKey: key,
      })
      .returning()
    if (row === undefined) throw new Error('the area row was not created')
    areaByKey.set(key, row)
    areasCreated += 1
  }

  const existingTables = await tx.select().from(venueTables).where(eq(venueTables.venueId, venueId))
  const tableById = new Map(existingTables.map((table) => [table.id, table]))
  const lastKeyOfArea = new Map<string, string | null>()
  for (const table of existingTables) {
    const last = lastKeyOfArea.get(table.areaId) ?? null
    if (last === null || table.sortKey > last) lastKeyOfArea.set(table.areaId, table.sortKey)
  }

  // A live table none of the places points to is not the till venue's: archived (see the header).
  const pointedTo = new Set(input.places.map((place) => place.tableId))
  for (const table of existingTables) {
    if (table.archivedAt !== null || pointedTo.has(table.id)) continue
    await tx.update(venueTables).set({ archivedAt: now }).where(eq(venueTables.id, table.id))
    retiredTokens.push(...codeFileNames(table))
  }

  for (const place of [...input.places].sort(comparePlaceNumbers)) {
    const number = place.placeNum?.trim() || null
    // A table of another venue (the place served one before) is not this venue's.
    const table = place.tableId === null ? undefined : tableById.get(place.tableId)
    if (place.state === 'deleted') {
      if (table !== undefined && table.archivedAt === null) {
        await tx.update(venueTables).set({ archivedAt: now }).where(eq(venueTables.id, table.id))
        retiredTokens.push(...codeFileNames(table))
        placeDeleted = true
      }
      continue
    }
    const area = areaByKey.get(areaSourceKey(place))
    if (area === undefined) continue
    if (table === undefined) {
      const last = lastKeyOfArea.get(area.id) ?? null
      const sortKey = sortKeyBetween(last, null)
      lastKeyOfArea.set(area.id, sortKey)
      const [row] = await tx
        .insert(venueTables)
        .values({
          id: newId('tb'),
          tenantId,
          venueId,
          areaId: area.id,
          name: null,
          number: number ?? '—',
          sortKey,
          // Non-public and placeholder places start hidden (D95); so does one with no number at
          // all, until the manager names it.
          hidden: !place.isPublic || number === null || number === PLACEHOLDER_NUMBER,
          // Every POS table starts Not assigned, with the New badge (D194 §2, §3): no code, not a
          // payment table, until the owner tags it.
          tag: 'not_assigned',
          isNew: true,
        })
        .returning({ id: venueTables.id })
      if (row === undefined) throw new Error('the table row was not created')
      tablesCreated += 1
      linked.set(place.id, row.id)
      continue
    }
    // The till's number and hall follow the till; the manager's name, order and hidden stay.
    const changes: Partial<{
      number: string
      areaId: string
      archivedAt: null
      qrToken: null
      qrCodeHash: null
      qrCodeSealed: null
      tag: 'not_assigned'
      isNew: true
    }> = {}
    const wantedNumber = number ?? (table.name === null ? '—' : table.number)
    if (wantedNumber !== null && wantedNumber !== table.number) changes.number = wantedNumber
    if (table.areaId !== area.id) changes.areaId = area.id
    // Listed again after an archive: the table comes back as a new one starts, Not assigned with
    // the New badge and without a code (its old sticker was retired). A gone place's table stays
    // as it is (see the header).
    if (table.archivedAt !== null && place.state === 'active') {
      changes.archivedAt = null
      changes.qrToken = null
      changes.qrCodeHash = null
      changes.qrCodeSealed = null
      changes.tag = 'not_assigned'
      changes.isNew = true
      tablesRevived += 1
    }
    if (Object.keys(changes).length > 0) {
      await tx.update(venueTables).set(changes).where(eq(venueTables.id, table.id))
    }
  }
  // D198: a zone goes with its last table (here, the till deleting the place) and, at a complete
  // read that concluded something, when it is empty already.
  const areasArchived =
    placeDeleted || input.sweepEmptyZones === true
      ? await archiveEmptyZones(tx, { venueId, now })
      : []
  return {
    linked,
    retiredTokens,
    areasCreated,
    areasRevived,
    areasArchived,
    tablesCreated,
    tablesRevived,
  }
}

/**
 * Archives the venue's POS zones (an area with a hall's key; a hand-made venue's areas have none)
 * that have no live table left (D198): `archived_at` only, never a delete (D83). The name, order
 * and hidden stay on the row for the day the hall is listed again. A zone another transaction is
 * editing right now is skipped (a Table manager write locks the zone before the venue, so waiting
 * for it here could deadlock); the next complete read archives it. Answers the zones archived, in
 * id order. Called inside the transaction that archived the tables, after it did, with the proof of
 * the command that archived them.
 */
export async function archiveEmptyZonesIn(
  tx: WriteTx,
  can: Can<'tables.pos_tables'>,
  input: { readonly venueId: string; readonly now: Date },
): Promise<string[]> {
  requireProof(can, 'tables.pos_tables', { tenantId: can.tenantId, venueId: input.venueId })
  return archiveEmptyZones(tx, input)
}

/** The mirror's own part of it: the floor or the catalogue it writes was checked already. */
async function archiveEmptyZones(
  tx: WriteTx,
  input: { readonly venueId: string; readonly now: Date },
): Promise<string[]> {
  const empty = await tx
    .select({ id: areas.id })
    .from(areas)
    .where(
      and(
        eq(areas.venueId, input.venueId),
        isNull(areas.archivedAt),
        isNotNull(areas.sourceKey),
        notExists(
          tx
            .select({ id: venueTables.id })
            .from(venueTables)
            .where(and(eq(venueTables.areaId, areas.id), isNull(venueTables.archivedAt))),
        ),
      ),
    )
    .orderBy(asc(areas.id))
    .for('update', { skipLocked: true })
  if (empty.length === 0) return []
  const rows = await tx
    .update(areas)
    .set({ archivedAt: input.now })
    .where(
      and(
        inArray(
          areas.id,
          empty.map((area) => area.id),
        ),
        isNull(areas.archivedAt),
      ),
    )
    .returning({ id: areas.id })
  return rows.map((row) => row.id).sort()
}
