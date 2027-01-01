// /venues/<id>/design: the Design page (D129), a page of its own outside the admin frame (no
// sidebar): the panel and the preview take the whole window. It is behind the sign-in like the rest
// of the admin: the proxy sends a visitor without a session to /login, and this page checks the
// session and the venue itself (`venuePageGuard`). A shared device has no Studio and is sent to
// Tonight (D122). Any other member of the organisation may look; owners and admins may change it.
// Its header carries the venue header's Publish bar (#1039): Done saves the design, Publish sends it.
// The guard answers before anything streams, and the skeleton shows only after it (no `loading.tsx`,
// which would send a 200 before a 404).
import type { NodeId } from '@restro/core'
import { getTranslations } from 'next-intl/server'
import { type CSSProperties, Suspense } from 'react'

import { DrawnOrganization } from '@/components/admin/drawn-organization'
import { TeamBar } from '@/components/admin/team-bar'
import { itemCountOf, studioDocument, studioMenus } from '@/composer/studio-reads'
import { DesignPage } from '@/design/design-page'
import { DesignSkeleton } from '@/design/design-skeleton'
import { fillHrefOf } from '@/fill/entry'
import { PagePublishBar } from '@/publish/venue-header'
import { getAssetStore } from '@/server/assets'
import { menuKeysToShow, menuToShow } from '@/server/composer/access'
import { getPool } from '@/server/db'
import { designRightsToShow } from '@/server/design/access'
import { loadDesign } from '@/server/design/service'
import { loadMyStyles } from '@/server/design/styles'
import { publishKeysToShow } from '@/server/publish/access'
import { guestPathOf } from '@/server/publish/summary'
import { requireTenant } from '@/server/session'
import { type VenuePageContext, venuePageGuard } from '@/server/venue-page-guard'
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
  const context = await venuePageGuard((await params).venueId, 'design')
  const query = await searchParams
  return (
    <Suspense fallback={<DesignSkeleton />}>
      <LoadedDesignPage context={context} menu={query.menu} />
    </Suspense>
  )
}

/** The Design page once its design, the person's saved styles and the open menu are read. */
async function LoadedDesignPage({
  context: { organization, venue },
  menu,
}: {
  context: VenuePageContext
  menu: string | string[] | undefined
}) {
  const [{ restroTeam }, { styleKeys, ...initial }, myStyles, { menus, current }, guestPath] =
    await Promise.all([
      requireTenant(),
      designRightsToShow(venue.id).then(async (rights) => ({
        ...(await loadDesign(getPool(), organization.id, venue, getAssetStore, rights.edit)),
        styleKeys: rights.styleKeys,
      })),
      loadMyStyles(getPool(), organization.id, venue.id),
      menuToShow(venue.id).then((see) => studioMenus(see, menu)),
      guestPathOf(getPool(), organization.id, venue.slug),
    ])
  const held = await menuKeysToShow(venue.id)
  const items =
    current === null ? 0 : itemCountOf(await studioDocument(organization.id, current.id as NodeId))
  const page = (
    <DesignPage
      venueId={venue.id}
      venueName={venue.name}
      initial={initial}
      styleKeys={styleKeys}
      myStyles={myStyles}
      menuId={current?.id ?? null}
      menus={menus.map(({ id, name, live }) => ({ id, name, live }))}
      fillHref={
        current === null
          ? undefined
          : fillHrefOf(held.includes('menu.fill_from_file'), venue.id, current.id, items)
      }
      publishBar={
        // The venue header's Publish bar (#1039), so a saved design is published from here.
        <PagePublishBar
          tenantId={organization.id}
          venueId={venue.id}
          guestPath={guestPath}
          canPublish={(await publishKeysToShow(venue.id)).includes('publish.now')}
        />
      }
    />
  )
  return (
    <DrawnOrganization key={organization.id} id={organization.id}>
      {restroTeam ? (
        // The page fills the window, so it leaves out what the bar takes (its `md:h-12`).
        <div style={{ '--team-bar': '3rem' } as CSSProperties}>
          <TeamBar organization={organization.name} />
          {page}
        </div>
      ) : (
        page
      )}
    </DrawnOrganization>
  )
}
