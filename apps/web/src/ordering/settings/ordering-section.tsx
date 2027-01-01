// Settings › Hours and › Ordering, a server component (U4, #87): it reads the venue's saved
// ordering settings (and, on Ordering, the guest services, #462) and hands the panel plain data. Nothing here writes; the write is the server
// action in server/settings/ordering-actions.ts, which the service write path checks again.
import { hasPrivacyNotice, readGuestFeatures } from '@restro/core'
import type { Venue } from '@restro/db'

import { venueToShow } from '@/server/composer/access'
import { readGuestConnections } from '@/server/composer/guest-connections'
import { loadOrderingView } from '@/server/settings/ordering-view'
import { SectionFailed } from '@/service/section-notices'
import { GuestFeaturesCard } from './guest-features-card'
import { HoursPanel } from './hours-panel'
import { OrderingPanel } from './ordering-panel'
import { privacyHref } from './privacy-href'

export async function OrderingSection({
  tenantId,
  venue,
  part,
  hasPos,
  canChange,
  canEditLegal,
  canEditGuests,
  email,
}: {
  tenantId: string
  venue: Venue
  part: 'hours' | 'ordering'
  hasPos: boolean
  canChange: boolean
  /** Holds `settings.connect_payments`: may save the venue's legal details on Ordering (#288). */
  canEditLegal: boolean
  /** An owner or admin (`canManageIntegration`): may switch the guest services (#462). */
  canEditGuests: boolean
  email: string
}) {
  const can = await venueToShow(venue.id)
  const view = await loadOrderingView({
    tenantId,
    can,
    venue,
    hasPos,
    canChange,
    canEditLegal,
    email,
  }).catch(() => null)
  if (view === null) return <SectionFailed what="settings" />
  if (part === 'hours') return <HoursPanel view={view} />
  // The "For guests" card exists only here: Ordering's Settings are offered while the module is on
  // (D155), and the Studio keeps no copy of the services.
  const connections = await readGuestConnections(tenantId, venue.id).catch(() => null)
  if (connections === null) return <SectionFailed what="settings" />
  return (
    <OrderingPanel
      view={view}
      guestsEditable={canEditGuests}
      guests={
        <GuestFeaturesCard
          venueId={venue.id}
          email={email}
          features={readGuestFeatures(venue.settings)}
          canEdit={canEditGuests}
          connections={connections}
          privacy={{ onFile: hasPrivacyNotice(venue.settings), href: privacyHref(venue.id) }}
        />
      }
    />
  )
}
