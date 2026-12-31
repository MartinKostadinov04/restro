// The rows of a venue's menus, for the writers that share them: a person's (`menus.ts`) and the
// till's (`till-menus.ts`). Not exported through `core/apply`: these ask no permission, so their
// callers do, and hold the tenant's document lock and the venue's row lock.

import { type Menu, menus, nodes, venues } from '@restro/db'
import type { WriteTx } from '@restro/db/write'
import { and, asc, eq, isNull } from 'drizzle-orm'

import { newId } from '../ids'
import { VENUE_MENU_TEMPLATE } from '../templates/venue-menu'

/** The venue's menus in use, in order. */
export async function venueMenuOrder(tx: WriteTx, venueId: string) {
  return tx
    .select({ id: menus.id, sortKey: menus.sortKey })
    .from(menus)
    .where(and(eq(menus.venueId, venueId), isNull(menus.deletedAt)))
    .orderBy(asc(menus.sortKey), asc(menus.id))
}

/** Makes `menuId` the venue's live menu when it has none: a venue's first menu is live. */
export async function adoptLiveMenu(tx: WriteTx, venueId: string, menuId: string): Promise<string> {
  const [row] = await tx
    .update(venues)
    .set({ liveMenuId: menuId })
    .where(and(eq(venues.id, venueId), isNull(venues.liveMenuId)))
    .returning({ liveMenuId: venues.liveMenuId })
  return row?.liveMenuId ?? menuId
}

/** Inserts a menu's root node and its row; returns the row. */
export async function insertMenuRow(
  tx: WriteTx,
  tenantId: string,
  venueId: string,
  name: string | null,
  sortKey: string,
): Promise<Menu> {
  const id = newId('nd')
  await tx.insert(nodes).values({ id, tenantId, nodeType: 'menu', parentId: null })
  const [row] = await tx
    .insert(menus)
    .values({
      id,
      tenantId,
      venueId,
      templateKey: VENUE_MENU_TEMPLATE.key,
      templateVersion: VENUE_MENU_TEMPLATE.version,
      rootNodeId: id,
      name,
      sortKey,
    })
    .returning()
  if (row === undefined) throw new Error('the menu row was not created')
  return row
}
