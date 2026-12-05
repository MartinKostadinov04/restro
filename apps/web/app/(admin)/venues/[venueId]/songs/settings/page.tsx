// /venues/<id>/songs/settings: Song requests' Settings (D155, D156, #885): the venue's song
// settings and its prices. D171 left the screen open and #529 kept the section in the venue's own
// Settings while the module had no sidebar group; the group has one now, so the section lives here.
import { venueScreenMetadata } from '@/components/admin/venue-screen-frame'
import { openSettingsScreen, VenueSettingsScreen } from '@/components/admin/venue-settings-screen'
import { venuePageGuard } from '@/server/venue-page-guard'

export function generateMetadata({ params }: PageProps<'/venues/[venueId]/songs/settings'>) {
  return venueScreenMetadata(params, 'songs-settings')
}

export default async function SongsSettingsPage({
  params,
  searchParams,
}: PageProps<'/venues/[venueId]/songs/settings'>) {
  const context = await venuePageGuard((await params).venueId, 'songs-settings')
  const query = await searchParams
  const settings = await openSettingsScreen(context, 'songs-settings', query)
  return (
    <VenueSettingsScreen
      context={context}
      screen="songs-settings"
      settings={settings}
      query={query}
    />
  )
}
