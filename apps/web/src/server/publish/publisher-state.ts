// The publisher's small state, read alone (#1203): how the venue's last publish run ended and
// whether a publish or a files job is waiting. It is what an open venue screen asks, every few
// seconds while a publish runs, in place of reloading the whole page: the page's header builds
// every menu's draft and reads its snapshots (hundreds of kilobytes a time), this reads three
// small things. Reads only, every query in `withTenant` (`listMenusForPublishing`, `readBusy`,
// `readLastRun`).
//
// It never builds a draft and never reads a snapshot, a node or a field value. A venue the tenant
// does not have has no menus and so nothing busy; the run is the organisation's own latest.
import { listMenusForPublishing } from '@restro/core/apply'
import type { DbPool } from '@restro/db'

import { readBusy, readLastRun } from './load'
import { busyOfMenus, type PublisherState } from './view'

export async function loadPublisherState(
  pool: DbPool,
  tenantId: string,
  venueId: string,
): Promise<PublisherState> {
  const [menus, lastRun] = await Promise.all([
    listMenusForPublishing(pool, tenantId, venueId),
    readLastRun(pool, tenantId),
  ])
  const busy = await Promise.all(
    menus.map(async (menu) => ({ busy: await readBusy(pool, tenantId, menu.id) })),
  )
  return { lastRun, busy: busyOfMenus(busy) }
}
