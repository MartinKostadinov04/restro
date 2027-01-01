// What the next publish changes for guests about a venue's attributes (#1447): the Studio's "Guests
// will see the change after you publish". Read from the files guests have and the ones a publish
// would make, so it is right after a reload and goes once the menu is published.
import { type DbPool, menus, publishPointers, withTenant } from '@restro/db'
import { and, eq, isNull } from 'drizzle-orm'

import type { Can } from '../access'
import { isPublishedAttribute, withoutPlace } from '../attributes'
import { SnapshotError } from '../snapshot/errors'
import type { MenuSnapshot } from '../snapshot/schema'
import { listAttributes } from './attributes'
import { placeOf } from './place-check'
import { loadDraft, loadSnapshotToServe, PublishError } from './publish'

const attributesIn = (file: Pick<MenuSnapshot, 'field_types'>): Set<string> =>
  new Set(Object.keys(file.field_types).filter(isPublishedAttribute).map(withoutPlace))

/**
 * The keys of the attributes that appear for guests, or go, when a published menu of the proof's
 * venue is published again. None for a menu guests never had, or whose file can't be read any more.
 * A menu that can't be published as it is now only loses what staff alone see.
 */
export async function attributesWaiting(
  pool: DbPool,
  can: Can<'menu.see'>,
): Promise<ReadonlySet<string>> {
  const { tenantId, venueId } = placeOf(can, 'menu.see')
  const attributes = await listAttributes(pool, can)
  const waiting = new Set<string>()
  if (attributes.length === 0) return waiting
  const published = await withTenant(pool, tenantId, (tx) =>
    tx
      .select({ menuId: publishPointers.menuId })
      .from(publishPointers)
      .innerJoin(menus, eq(menus.id, publishPointers.menuId))
      .where(and(eq(publishPointers.venueId, venueId), isNull(menus.deletedAt))),
  )
  const seen = new Set<string>(attributes.flatMap((one) => (one.guestsSee ? [one.key] : [])))
  for (const { menuId } of published) {
    const now = await loadSnapshotToServe(pool, tenantId, { menuId, venueId }).then(
      (live) => (live?.body ? attributesIn(live.body) : null),
      (error) => (error instanceof SnapshotError ? null : Promise.reject(error)),
    )
    if (now === null) continue
    const next = await loadDraft(pool, can, menuId).then(
      ({ snapshot }) => attributesIn(snapshot),
      (error) =>
        error instanceof PublishError || error instanceof SnapshotError
          ? new Set([...now].filter((key) => seen.has(key)))
          : Promise.reject(error),
    )
    for (const key of new Set([...now, ...next])) {
      if (now.has(key) !== next.has(key)) waiting.add(key)
    }
  }
  return waiting
}
