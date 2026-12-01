// Settings › Song requests, a server component (#529): it reads the venue's song settings and
// prices and hands the panel plain data. Nothing here writes; the writes are the server actions in
// server/settings/songs-actions.ts, which the service write path checks again.
import type { Venue } from '@restro/db'

import { loadSongsSettingsView } from '@/server/settings/songs-view'
import { SectionFailed } from '@/service/section-notices'
import { SongsPanel } from './songs-panel'

export async function SongsSection({
  tenantId,
  venue,
  canChange,
  email,
}: {
  tenantId: string
  venue: Venue
  /** Holds `settings.songs`: otherwise the section is read-only. */
  canChange: boolean
  email: string
}) {
  const view = await loadSongsSettingsView({ tenantId, venue, canChange, email }).catch(() => null)
  if (view === null) return <SectionFailed what="settings" />
  return <SongsPanel view={view} />
}
