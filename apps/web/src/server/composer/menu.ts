// Which menu the composer works on (D88, D90, D92; brief S6): a venue has several menus, and the
// composer edits the one its URL names (`?menu=`), else the live one, else the first. A binned
// menu is never offered nor edited. Reads only, through core's `listMenus`, for the venue
// the person's proof names (`./access`).
import type { Can, NodeId } from '@restro/core'
import { listMenus, type MenuSummary } from '@restro/core/apply'
import type { DbPool } from '@restro/db'

import { getPool } from '@/server/db'

/** The venue's menus in use, in order, and the one the composer shows. */
export interface ComposerMenus {
  readonly menus: readonly MenuSummary[]
  /** The menu named in the URL if it is one of them, else the live one, else the first; null = none. */
  readonly current: MenuSummary | null
}

/** The menu `requested` names when it is one of the venue's menus in use, else the live one. */
export function pickMenu(menus: readonly MenuSummary[], requested: unknown): MenuSummary | null {
  return (
    menus.find((menu) => menu.id === requested) ??
    menus.find((menu) => menu.live) ??
    menus[0] ??
    null
  )
}

/** The venue's menus in use and the one the composer shows for `requested` (`?menu=`). */
export async function composerMenusOf(
  see: Can<'menu.see'>,
  requested: unknown,
): Promise<ComposerMenus> {
  const menus = await listMenus(getPool(), see)
  return { menus, current: pickMenu(menus, requested) }
}

/**
 * The menu a composer write (or the item sheet) names, when it is one of the venue's menus in use
 * (not binned, not another venue's or organisation's); null otherwise.
 */
export async function menuInUse(
  see: Can<'menu.see'>,
  menuId: string,
  pool: DbPool = getPool(),
): Promise<NodeId | null> {
  const menus = await listMenus(pool, see)
  return menus.find((menu) => menu.id === menuId)?.id ?? null
}

/** The venue's live menu (else its first in use), or null when it has none. */
export async function liveMenuOf(
  see: Can<'menu.see'>,
  pool: DbPool = getPool(),
): Promise<NodeId | null> {
  return pickMenu(await listMenus(pool, see), undefined)?.id ?? null
}
