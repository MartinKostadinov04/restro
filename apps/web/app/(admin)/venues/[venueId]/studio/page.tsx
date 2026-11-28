// /venues/<id>/studio: the Studio, the venue's menu (Structure here, Design its own page; D129).
import { venuePath } from '@restro/core'
import { redirect } from 'next/navigation'
import { Suspense } from 'react'

import { VenueScreenFrame, venueScreenMetadata } from '@/components/admin/venue-screen-frame'
import { ComposerSkeleton } from '@/composer/composer-skeleton'
import { ComposerTab } from '@/composer/composer-tab'
import { keepScreenAddress, venuePageGuard } from '@/server/venue-page-guard'

export function generateMetadata({ params }: PageProps<'/venues/[venueId]/studio'>) {
  return venueScreenMetadata(params, 'studio')
}

export default async function StudioPage({
  params,
  searchParams,
}: PageProps<'/venues/[venueId]/studio'>) {
  const context = await venuePageGuard((await params).venueId, 'studio')
  const query = await searchParams
  // The old Design subtab is the Design page now, on the same menu (D129).
  if (query.sub === 'design') {
    redirect(
      venuePath(context.venue.id, 'design', {
        menu: typeof query.menu === 'string' ? query.menu : undefined,
      }),
    )
  }
  keepScreenAddress(context, 'studio', query)
  const { organization, venue } = context
  return (
    <VenueScreenFrame context={context} screen="studio">
      <Suspense fallback={<ComposerSkeleton />}>
        <ComposerTab
          tenantId={organization.id}
          role={organization.role}
          venue={venue}
          menu={query.menu}
        />
      </Suspense>
    </VenueScreenFrame>
  )
}
