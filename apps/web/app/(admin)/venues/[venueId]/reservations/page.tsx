// /venues/<id>/reservations: the night's reservations, for whoever works them (D141, #326).
import { Suspense } from 'react'

import { VenueScreenFrame, venueScreenMetadata } from '@/components/admin/venue-screen-frame'
import { ReservationsSkeleton } from '@/reservations/reservations-skeleton'
import { ReservationsTab } from '@/reservations/reservations-tab'
import { keepScreenAddress, venuePageGuard } from '@/server/venue-page-guard'

export function generateMetadata({ params }: PageProps<'/venues/[venueId]/reservations'>) {
  return venueScreenMetadata(params, 'reservations')
}

export default async function ReservationsPage({
  params,
  searchParams,
}: PageProps<'/venues/[venueId]/reservations'>) {
  const context = await venuePageGuard((await params).venueId, 'reservations')
  const query = await searchParams
  keepScreenAddress(context, 'reservations', query)
  const { organization, venue, user, sessionId, viewer } = context
  return (
    <VenueScreenFrame context={context} screen="reservations">
      <Suspense fallback={<ReservationsSkeleton />}>
        <ReservationsTab
          tenantId={organization.id}
          venue={venue}
          userId={user.id}
          email={user.email}
          sessionId={sessionId}
          viewer={viewer}
          view={typeof query.view === 'string' ? query.view : undefined}
          day={typeof query.day === 'string' ? query.day : undefined}
          guest={typeof query.guest === 'string' ? query.guest : undefined}
        />
      </Suspense>
    </VenueScreenFrame>
  )
}
