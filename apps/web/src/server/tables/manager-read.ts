// What the Table manager reads beside the tables themselves (D194, D195): the bar of each table
// and which tables are gone from the POS's floor. Both are read for a venue a POS serves, whatever
// paying offers, because the list is grouped by bar and never lists a gone table. A table is gone
// while the POS table its place mirrors is `missing` (`tableIsGone` in core, as SQL).
import type { Can } from '@restro/core'
import { placeOf } from '@restro/core/apply'
import { bars, type DbPool, places, venueTables, withTenant } from '@restro/db'
import { and, eq, isNull } from 'drizzle-orm'

/** The bar of one table, as the POS gave it. */
export interface TableBar {
  readonly id: string
  readonly name: string
}

/** The Table manager's facts about a venue's live tables. */
export interface ManagerFacts {
  /** The bar of each table that has one. */
  readonly barOfTable: ReadonlyMap<string, TableBar>
  /** The live tables whose POS table is gone from the floor (D195). */
  readonly gone: ReadonlySet<string>
}

export async function readManagerFacts(
  pool: DbPool,
  can: Can<'tables.see'>,
): Promise<ManagerFacts> {
  const { tenantId, venueId } = placeOf(can, 'tables.see')
  return withTenant(pool, tenantId, async (tx) => {
    const withBar = await tx
      .select({ tableId: venueTables.id, barId: bars.id, barName: bars.name })
      .from(venueTables)
      .innerJoin(bars, eq(bars.id, venueTables.barId))
      .where(and(eq(venueTables.venueId, venueId), isNull(venueTables.archivedAt)))
    const missing = await tx
      .select({ tableId: venueTables.id })
      .from(venueTables)
      .innerJoin(places, eq(places.tableId, venueTables.id))
      .where(
        and(
          eq(venueTables.venueId, venueId),
          isNull(venueTables.archivedAt),
          eq(places.state, 'missing'),
        ),
      )
    return {
      barOfTable: new Map(
        withBar.map((row) => [row.tableId, { id: row.barId, name: row.barName }] as const),
      ),
      gone: new Set(missing.map((row) => row.tableId)),
    }
  })
}
