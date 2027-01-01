// The stored places of one till venue, mirrored into the areas and tables of the venue it serves
// (D95). It asks nobody, so `index.ts` leaves it out: each writer that calls it has asked for its own
// permission, or the job it serves, in the same transaction.

import { places } from '@restro/db'
import type { WriteTx } from '@restro/db/write'
import { and, eq } from 'drizzle-orm'

import type { LinkStateName } from '../change-set'
import { tillVenueLinks } from '../connectors/till-venues'
import { mirrorTillTables } from './till-tables'

/** What `mirrorTillVenueIn` did beyond its rows. */
export interface TillVenueMirrored {
  /** The tokens of the tables the mirror archived (their files must go). */
  readonly retiredTokens: readonly string[]
  /** A zone was archived or brought back (D198): the venue's booking file must follow. */
  readonly zonesChanged: boolean
}

/**
 * Mirrors the stored places of one till venue into the areas and tables of the venue it serves
 * (D95), and points each place at its table. Nothing happens for a till venue that serves no
 * venue.
 */
export async function mirrorTillVenueIn(
  tx: WriteTx,
  tenantId: string,
  integrationId: string,
  bid: number,
  now: Date,
  /** A complete read that concluded something: zones with no live table go (D198 §2). */
  { sweepEmptyZones = false }: { readonly sweepEmptyZones?: boolean } = {},
): Promise<TillVenueMirrored> {
  const [link] = await tx
    .select({ venueId: tillVenueLinks.venueId })
    .from(tillVenueLinks)
    .where(and(eq(tillVenueLinks.integrationId, integrationId), eq(tillVenueLinks.bid, bid)))
  if (link === undefined || link.venueId === null) return { retiredTokens: [], zonesChanged: false }
  const rows = await tx
    .select()
    .from(places)
    .where(and(eq(places.integrationId, integrationId), eq(places.bid, bid)))
  const mirrored = await mirrorTillTables(tx, {
    tenantId,
    venueId: link.venueId,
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
    await tx.update(places).set({ tableId }).where(eq(places.id, placeId))
  }
  return {
    retiredTokens: mirrored.retiredTokens,
    zonesChanged: mirrored.areasArchived.length > 0 || mirrored.areasRevived > 0,
  }
}
