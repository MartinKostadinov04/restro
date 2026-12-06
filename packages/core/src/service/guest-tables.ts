// Which tables count (D194 §8, D195): a Guest table that is not gone. A table is gone while the
// POS table it mirrors is `missing` from the floor (its place's state). A gone table keeps its tag
// and its code, but counts nowhere: not in paying readiness, not on Tonight, not in the
// reservations table picker, and it is not opened for phones.
//
// SQL conditions on `restro.tables`, for the readers' own queries. Pure: no I/O.

import { venueTables } from '@restro/db'
import { and, eq, type SQL, sql } from 'drizzle-orm'

import { tillPlaces } from '../connectors/till-venues'

/** The table is gone: the POS table its place mirrors is missing from the floor (D195). */
export const tableIsGone: SQL = sql`exists (select 1 from ${tillPlaces} where ${tillPlaces.tableId} = ${venueTables.id} and ${tillPlaces.state} = 'missing')`

/** The table is not gone (`tableIsGone`). */
export const tableIsNotGone: SQL = sql`not ${tableIsGone}`

/** The table counts as a guest table: tagged Guest and not gone (D194 §8, D195). */
export const tableCountsAsGuest: SQL = and(eq(venueTables.tag, 'guest'), tableIsNotGone) as SQL
