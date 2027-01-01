// Settings › Alerts, a server component (U4, #87): it reads who works at the venue, their devices,
// who is ticked and the venue's Telegram group, and hands the panel plain data. Nothing here
// writes; the writes are the server actions in server/settings/alerts-actions.ts, which the
// service write path checks again.
import type { Venue } from '@restro/db'

import { venueToShow } from '@/server/composer/access'
import { drawnMark, type MarkViewer } from '@/server/screen-mark'
import { loadAlertsView } from '@/server/settings/alerts-view'
import { SectionFailed } from '@/service/section-notices'
import { AlertsPanel } from './alerts-panel'

export async function AlertsSection({
  tenantId,
  venue,
  email,
  canUnlinkPerson,
  canRecipients,
  canTelegram,
  viewer,
}: {
  /** The page guard's facts about the person, for the screen's mark (#1203). */
  viewer: MarkViewer
  tenantId: string
  venue: Venue
  email: string
  canUnlinkPerson: boolean
  canRecipients: boolean
  canTelegram: boolean
}) {
  const can = await venueToShow(venue.id)
  // Before the read, so a change that lands between the two is asked about again.
  const mark = await drawnMark({ tenantId, venue, screen: 'alerts', viewer })
  const view = await loadAlertsView({
    tenantId,
    can,
    venue,
    email,
    canUnlinkPerson,
    canRecipients,
    canTelegram,
  }).catch(() => null)
  if (view === null) return <SectionFailed what="alerts" />
  return <AlertsPanel view={view} mark={mark} />
}
