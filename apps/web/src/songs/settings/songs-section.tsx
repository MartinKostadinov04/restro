// Settings › Song requests, a server component (#529): it reads the venue's song settings and
// prices and hands the panel plain data. Nothing here writes; the writes are the server actions in
// server/settings/songs-actions.ts, which the service write path checks again.
import type { Venue } from '@restro/db'

import { standingToShow } from '@/server/composer/access'
import { heldAt } from '@/server/held-keys'
import { loadSongsSettingsView } from '@/server/settings/songs-view'
import { SectionFailed } from '@/service/section-notices'
import { SongsPanel } from './songs-panel'

export async function SongsSection({
  tenantId,
  venue,
  email,
}: {
  tenantId: string
  venue: Venue
  email: string
}) {
  const keys = ['songs.settings', 'songs.prices', 'songs.waiting_size'] as const
  const held = new Set(heldAt(await standingToShow(), venue.id, keys))
  const may = {
    settings: held.has('songs.settings'),
    prices: held.has('songs.prices'),
    waitingSize: held.has('songs.waiting_size'),
  }
  const view = await loadSongsSettingsView({ tenantId, venue, may, email }).catch(() => null)
  if (view === null) return <SectionFailed what="settings" />
  return <SongsPanel view={view} />
}
