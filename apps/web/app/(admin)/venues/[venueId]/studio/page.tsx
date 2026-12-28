// /venues/<id>/studio: the Studio, the venue's menu (Structure here, Design its own page; D129).
import { Suspense } from 'react'

import { VenueScreenFrame, venueScreenMetadata } from '@/components/admin/venue-screen-frame'
import { ComposerSkeleton } from '@/composer/composer-skeleton'
import { ComposerTab } from '@/composer/composer-tab'
import { composerViewOf } from '@/composer/subtabs'
import { keepScreenAddress, venuePageGuard } from '@/server/venue-page-guard'
import { marksSoldOutInStudio, venuePersonOf } from '@/server/venue-viewer'

export function generateMetadata({ params }: PageProps<'/venues/[venueId]/studio'>) {
  return venueScreenMetadata(params, 'studio')
}

export default async function StudioPage({
  params,
  searchParams,
}: PageProps<'/venues/[venueId]/studio'>) {
  const context = await venuePageGuard((await params).venueId, 'studio')
  const query = await searchParams
  // The old Design subtab (`sub=design`) is sent on to the Design page, on the same menu (D129).
  keepScreenAddress(context, 'studio', query)
  const { organization, venue } = context
  const canMarkSoldOut = await marksSoldOutInStudio(venuePersonOf(context), venue)
  const view = composerViewOf(query.sub)
  return (
    <VenueScreenFrame
      context={context}
      screen="studio"
      menu={typeof query.menu === 'string' ? query.menu : undefined}
      namesMenu={view !== 'tags'}
    >
      <Suspense fallback={<ComposerSkeleton />}>
        <ComposerTab
          tenantId={organization.id}
          role={organization.role}
          canMarkSoldOut={canMarkSoldOut}
          venue={venue}
          menu={query.menu}
          view={view}
        />
      </Suspense>
    </VenueScreenFrame>
  )
}
