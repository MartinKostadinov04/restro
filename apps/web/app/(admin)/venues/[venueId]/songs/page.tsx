// /venues/<id>/songs: the DJ's screen, for whoever holds the song queue (D171, #526).
import { Suspense } from 'react'

import { VenueScreenFrame, venueScreenMetadata } from '@/components/admin/venue-screen-frame'
import { keepScreenAddress, venuePageGuard } from '@/server/venue-page-guard'
import { SongsSkeleton } from '@/songs/songs-skeleton'
import { SongsTab } from '@/songs/songs-tab'

export function generateMetadata({ params }: PageProps<'/venues/[venueId]/songs'>) {
  return venueScreenMetadata(params, 'songs')
}

export default async function SongsPage({
  params,
  searchParams,
}: PageProps<'/venues/[venueId]/songs'>) {
  const context = await venuePageGuard((await params).venueId, 'songs')
  keepScreenAddress(context, 'songs', await searchParams)
  const { organization, venue, user, sessionId } = context
  return (
    <VenueScreenFrame context={context} screen="songs">
      <Suspense fallback={<SongsSkeleton />}>
        <SongsTab tenantId={organization.id} venue={venue} userId={user.id} sessionId={sessionId} />
      </Suspense>
    </VenueScreenFrame>
  )
}
