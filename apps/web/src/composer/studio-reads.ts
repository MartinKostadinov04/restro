// What the Studio's title and Structure both read on one request (#1367): the venue's menus and the
// open menu's document. React's `cache` reads each once per request, so naming the menu in the
// title costs no second read. Server components only.
import { type Can, mergeDocumentParts, type NodeId } from '@restro/core'
import { loadMenuDocument, loadUnplacedItems } from '@restro/core/apply'
import { cache } from 'react'

import { composerMenusOf } from '@/server/composer/menu'
import { getPool } from '@/server/db'

/** Cached by the proof itself: take it from `menuToShow`, which gives one per request. */
export const studioMenus = cache((see: Can<'menu.see'>, requested: unknown) =>
  composerMenusOf(see, requested),
)

export const studioDocument = cache(async (tenantId: string, menuId: NodeId) => {
  const pool = getPool()
  const [document, unplaced] = await Promise.all([
    loadMenuDocument(pool, tenantId, menuId),
    loadUnplacedItems(pool, tenantId, menuId),
  ])
  return mergeDocumentParts(document, unplaced)
})

/** How many items the Studio shows of the document: the resolver leaves out the archived ones. */
export function itemCountOf(document: Awaited<ReturnType<typeof studioDocument>>): number {
  return document.nodes.filter((node) => node.type === 'item' && node.status !== 'archived').length
}
