// /venues/<id>/ordering/settings: Ordering's Settings (D156): Hours, Ordering, Paying, Alerts.
import { venueScreenMetadata } from '@/components/admin/venue-screen-frame'
import { openSettingsScreen, VenueSettingsScreen } from '@/components/admin/venue-settings-screen'
import { venuePageGuard } from '@/server/venue-page-guard'

export function generateMetadata({ params }: PageProps<'/venues/[venueId]/ordering/settings'>) {
  return venueScreenMetadata(params, 'ordering-settings')
}

export default async function OrderingSettingsPage({
  params,
  searchParams,
}: PageProps<'/venues/[venueId]/ordering/settings'>) {
  const context = await venuePageGuard((await params).venueId, 'ordering-settings')
  const query = await searchParams
  const settings = await openSettingsScreen(context, 'ordering-settings', query)
  return (
    <VenueSettingsScreen
      context={context}
      screen="ordering-settings"
      settings={settings}
      query={query}
    />
  )
}
