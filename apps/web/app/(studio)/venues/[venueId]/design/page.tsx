// /venues/<id>/design: the Design page (D129), a page of its own outside the admin frame (no
// sidebar): the panel and the preview take the whole window. It is behind the sign-in like the rest
// of the admin: the proxy sends a visitor without a session to /login, and this page checks the
// session and the venue itself (`venuePageGuard`). A shared device has no Studio and is sent to
// Tonight (D122). Any other member of the organisation may look; owners and admins may change it.
import { getTranslations } from 'next-intl/server'

import { DesignPage } from '@/design/design-page'
import { getAssetStore } from '@/server/assets'
import { composerMenusOf } from '@/server/composer/menu'
import { getPool } from '@/server/db'
import { loadDesign } from '@/server/design/service'
import { loadMyStyles } from '@/server/design/styles'
import { requireTenant } from '@/server/session'
import { venuePageGuard } from '@/server/venue-page-guard'
import { getVenue } from '@/server/venues'

export async function generateMetadata({ params }: PageProps<'/venues/[venueId]/design'>) {
  const { organization } = await requireTenant()
  const venue = await getVenue(organization.id, (await params).venueId)
  const t = await getTranslations('design')
  return { title: venue ? `${t('title')} · ${venue.name}` : t('title') }
}

export default async function VenueDesignPage({
  params,
  searchParams,
}: PageProps<'/venues/[venueId]/design'>) {
  // Another tenant's venue and a made-up id both come back as a 404 (row-level security).
  const { organization, venue } = await venuePageGuard((await params).venueId, 'design')
  const query = await searchParams
  const [initial, myStyles, { current }] = await Promise.all([
    loadDesign(getPool(), organization.id, venue, getAssetStore, organization.role),
    loadMyStyles(getPool(), organization.id, venue.id),
    composerMenusOf(organization.id, venue.id, query.menu),
  ])
  return (
    <DesignPage
      venueId={venue.id}
      venueName={venue.name}
      initial={initial}
      myStyles={myStyles}
      menuId={current?.id ?? null}
    />
  )
}
