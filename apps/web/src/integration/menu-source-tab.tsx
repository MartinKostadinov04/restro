// The Menu source card of a venue's Settings tab, a server component (U4): it reads everything the
// card shows in one go and hands it plain data. Nothing here writes; the writes are the server
// actions in server/integration/actions.ts. Which controls are drawn is handed in by the screen;
// every action asks its own permission again.
import type { Venue } from '@restro/db'

import { venuePosToShow } from '@/server/composer/access'
import { getPool } from '@/server/db'
import { loadMenuSourceView } from '@/server/integration/service'

import { MenuSourceCard } from './menu-source-card'

export async function MenuSourceTab({
  tenantId,
  canRules,
  canSync,
  venue,
}: {
  tenantId: string
  /** The POS settings of this venue (`venue_pos.rules`). */
  canRules: boolean
  /** "Sync now" (`venue_pos.now`). */
  canSync: boolean
  venue: Venue
}) {
  const view = await loadMenuSourceView(
    {
      pool: getPool(),
      tenantId,
      venue: { id: venue.id, name: venue.name, timezone: venue.timezone },
      canManage: canRules,
      canSync,
    },
    await venuePosToShow(venue.id),
  )
  return <MenuSourceCard venueId={venue.id} view={view} />
}
