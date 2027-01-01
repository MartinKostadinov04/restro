// /venues/<id>/studio/fill: "Fill in from a file" (D208), names, texts, alcohol %, portions and
// pictures of many items, and the names of sections, from a list, on the menu `?menu=` names. For
// whoever holds `menu.fill_from_file`; each column asks what the same change asks by hand (D220).
// Nothing here writes; the page's actions are `server/fill/actions.ts`.
import { venuePath } from '@restro/core'
import { notFound, redirect } from 'next/navigation'

import { VenueScreenFrame, venueScreenMetadata } from '@/components/admin/venue-screen-frame'
import { FillPage } from '@/fill/fill-page'
import { menuKeysToShow, menuToShow } from '@/server/composer/access'
import { composerMenusOf } from '@/server/composer/menu'
import { getPool } from '@/server/db'
import { readFillPage } from '@/server/fill/page'
import { keepScreenAddress, venuePageGuard } from '@/server/venue-page-guard'

export function generateMetadata({ params }: PageProps<'/venues/[venueId]/studio/fill'>) {
  return venueScreenMetadata(params, 'studio-fill')
}

export default async function FillFromFilePage({
  params,
  searchParams,
}: PageProps<'/venues/[venueId]/studio/fill'>) {
  const context = await venuePageGuard((await params).venueId, 'studio-fill')
  const query = await searchParams
  keepScreenAddress(context, 'studio-fill', query)
  const { organization, venue } = context
  const held = await menuKeysToShow(venue.id)
  if (!held.includes('menu.fill_from_file')) notFound()
  const see = await menuToShow(venue.id)
  const { current } = await composerMenusOf(see, query.menu)
  // A venue without a menu has nothing to fill in: the Studio says so.
  if (!current) redirect(venuePath(venue.id, 'studio'))
  const scope = { pool: getPool(), tenantId: organization.id, venueId: venue.id, see }
  const own = await readFillPage({ ...scope, menuId: current.id }, venue)
  if (own === null) notFound()

  const menu = query.menu ? current.id : undefined

  return (
    <VenueScreenFrame context={context} screen="studio-fill" menu={menu}>
      <FillPage
        key={current.id}
        venueId={venue.id}
        menuId={current.id}
        venueSlug={venue.slug}
        timeZone={venue.timezone}
        serviceDayEndsAt={venue.serviceDayEndsAt}
        studioHref={venuePath(venue.id, 'studio', { menu })}
        held={held}
        {...own}
      />
    </VenueScreenFrame>
  )
}
