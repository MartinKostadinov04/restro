// /venues/<id>/reservations/settings: Reservations' Settings (D156): its rules, closed dates and the plan editor.
import { venueScreenMetadata } from '@/components/admin/venue-screen-frame'
import { openSettingsScreen, VenueSettingsScreen } from '@/components/admin/venue-settings-screen'
import { venuePageGuard } from '@/server/venue-page-guard'

export function generateMetadata({ params }: PageProps<'/venues/[venueId]/reservations/settings'>) {
  return venueScreenMetadata(params, 'reservations-settings')
}

export default async function ReservationsSettingsPage({
  params,
  searchParams,
}: PageProps<'/venues/[venueId]/reservations/settings'>) {
  const context = await venuePageGuard((await params).venueId, 'reservations-settings')
  const query = await searchParams
  const settings = await openSettingsScreen(context, 'reservations-settings', query)
  return (
    <VenueSettingsScreen
      context={context}
      screen="reservations-settings"
      settings={settings}
      query={query}
    />
  )
}
