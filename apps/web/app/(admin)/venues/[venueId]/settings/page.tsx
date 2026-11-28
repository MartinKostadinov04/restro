// /venues/<id>/settings: the venue's own Settings (D156): General, Staff and roles, Publish, Versioning.
import { venueScreenMetadata } from '@/components/admin/venue-screen-frame'
import { openSettingsScreen, VenueSettingsScreen } from '@/components/admin/venue-settings-screen'
import { venuePageGuard } from '@/server/venue-page-guard'

export function generateMetadata({ params }: PageProps<'/venues/[venueId]/settings'>) {
  return venueScreenMetadata(params, 'settings')
}

export default async function VenueSettingsPage({
  params,
  searchParams,
}: PageProps<'/venues/[venueId]/settings'>) {
  const context = await venuePageGuard((await params).venueId, 'settings')
  const query = await searchParams
  const settings = await openSettingsScreen(context, 'settings', query)
  return (
    <VenueSettingsScreen context={context} screen="settings" settings={settings} query={query} />
  )
}
