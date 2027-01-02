// Settings › Reservations, a server component (#325): it reads the venue's reservation rules, its
// one-off closed dates and its spots with their seats, and hands the panel plain data. Nothing here
// writes; the writes are the server actions in server/settings/reservations-actions.ts, which the
// service write path checks again.
import type { Venue } from '@restro/db'

import { bookingSettingsToShow, standingToShow } from '@/server/composer/access'
import { heldAt } from '@/server/held-keys'
import { loadReservationsView } from '@/server/settings/reservations-view'
import { SectionFailed } from '@/service/section-notices'
import { ReservationsPanel } from './reservations-panel'

export async function ReservationsSection({
  tenantId,
  venue,
  email,
}: {
  tenantId: string
  venue: Venue
  email: string
}) {
  const [can, standing] = await Promise.all([
    bookingSettingsToShow(venue.id),
    standingToShow(),
  ])
  const seesHours = heldAt(standing, venue.id, ['venue.see']).length > 0
  const held = new Set(
    heldAt(standing, venue.id, [
      'booking_settings.rules',
      'booking_settings.closed',
      'booking_settings.online',
      'booking_settings.prepay',
      'booking_settings.plan',
    ]),
  )
  const may = {
    rules: held.has('booking_settings.rules'),
    closed: held.has('booking_settings.closed'),
    online: held.has('booking_settings.online'),
    prepay: held.has('booking_settings.prepay'),
    plan: held.has('booking_settings.plan'),
  }
  const view = await loadReservationsView({ can, tenantId, venue, may, email, seesHours }).catch(() => null)
  if (view === null) return <SectionFailed what="settings" />
  return <ReservationsPanel view={view} />
}
