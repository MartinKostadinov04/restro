// /venues/<id>/tonight: Tonight, the night's work (D122 §7); a shared device opens here.
import { Suspense } from 'react'

import { VenueScreenFrame, venueScreenMetadata } from '@/components/admin/venue-screen-frame'
import { TonightSkeleton } from '@/ordering/tonight-skeleton'
import { TonightTab } from '@/ordering/tonight-tab'
import { keepScreenAddress, venuePageGuard } from '@/server/venue-page-guard'

export function generateMetadata({ params }: PageProps<'/venues/[venueId]/tonight'>) {
  return venueScreenMetadata(params, 'tonight')
}

export default async function TonightPage({
  params,
  searchParams,
}: PageProps<'/venues/[venueId]/tonight'>) {
  const context = await venuePageGuard((await params).venueId, 'tonight')
  const query = await searchParams
  keepScreenAddress(context, 'tonight', query)
  const { organization, venue, user, sessionId, viewer } = context
  return (
    <VenueScreenFrame context={context} screen="tonight">
      <Suspense fallback={<TonightSkeleton />}>
        <TonightTab
          tenantId={organization.id}
          venue={venue}
          userId={user.id}
          email={user.email}
          sessionId={sessionId}
          viewer={viewer}
          view={typeof query.view === 'string' ? query.view : undefined}
          day={typeof query.day === 'string' ? query.day : undefined}
          entry={typeof query.entry === 'string' ? query.entry : undefined}
        />
      </Suspense>
    </VenueScreenFrame>
  )
}
