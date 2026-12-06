// /venues/<id>/tables: Table manager, the venue's tables and their codes.
import { Suspense } from 'react'

import { VenueScreenFrame, venueScreenMetadata } from '@/components/admin/venue-screen-frame'
import { keepScreenAddress, venuePageGuard } from '@/server/venue-page-guard'
import { TablesSkeleton } from '@/tables/tables-skeleton'
import { TablesTab } from '@/tables/tables-tab'

export function generateMetadata({ params }: PageProps<'/venues/[venueId]/tables'>) {
  return venueScreenMetadata(params, 'tables')
}

export default async function TablesPage({
  params,
  searchParams,
}: PageProps<'/venues/[venueId]/tables'>) {
  const context = await venuePageGuard((await params).venueId, 'tables')
  keepScreenAddress(context, 'tables', await searchParams)
  const { organization, venue, user, sessionId } = context
  return (
    <VenueScreenFrame context={context} screen="tables">
      <Suspense fallback={<TablesSkeleton />}>
        <TablesTab
          tenantId={organization.id}
          role={organization.role}
          venue={venue}
          userId={user.id}
          sessionId={sessionId}
          email={user.email}
        />
      </Suspense>
    </VenueScreenFrame>
  )
}
