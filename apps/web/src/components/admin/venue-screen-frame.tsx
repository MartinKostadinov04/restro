// The frame of every screen of a venue in the admin (#460): the breadcrumb, the screen's title with
// the guest address under it, the Publish bar and its warnings (D96, D97), a shared device's row of
// two screens (D122 §7), the screen, and Tonight's Publish part at its foot (RR-80). Each screen is
// a page of its own (`/venues/<id>/<screen>`); this is what they share, so the screen's page only
// says what it draws. It is drawn after `venuePageGuard`, which answers first.
import type { VenueScreen } from '@restro/core'
import type { Metadata } from 'next'
import { getTranslations } from 'next-intl/server'
import type { ReactNode } from 'react'

import { AdminHeader } from '@/components/admin/admin-header'
import { TonightPublish, VenueHeader } from '@/publish/venue-header'
import { getPool } from '@/server/db'
import { guestPathOf } from '@/server/publish/summary'
import { canPublishMenu } from '@/server/roles'
import { requireTenant } from '@/server/session'
import type { VenuePageContext } from '@/server/venue-page-guard'
import { getVenue } from '@/server/venues'

import { DeviceScreenRow } from './device-screen-row'
import { settingsModuleOfScreen, tabOfScreen } from './workspace-tab-defs'

/** The open screen's name: the page's title and the browser tab's (D161, WCAG 2.4.2). */
export async function screenNameOf(screen: VenueScreen): Promise<string> {
  const t = await getTranslations()
  const module = settingsModuleOfScreen(screen)
  if (module !== null) return t(`nav.settingsOf.${module}`)
  const tab = tabOfScreen(screen)
  return tab === null ? '' : t(`workspace.tabs.${tab}`)
}

/** The browser tab's title of a venue's screen: the screen, then the venue. */
export async function venueScreenMetadata(
  params: Promise<{ venueId: string }>,
  screen: VenueScreen,
): Promise<Metadata> {
  const { organization } = await requireTenant()
  const venue = await getVenue(organization.id, (await params).venueId)
  if (!venue) return { title: (await getTranslations('venues'))('title') }
  // Named from the address alone: a screen the person may not open is sent elsewhere by the page.
  return { title: `${await screenNameOf(screen)} · ${venue.name}` }
}

export async function VenueScreenFrame({
  context,
  screen,
  children,
}: {
  context: VenuePageContext
  screen: VenueScreen
  /** The screen itself, in its own Suspense with its skeleton. */
  children: ReactNode
}) {
  const { organization, venue, viewer } = context
  const sharedDevice = viewer.sharedDevice
  const tonight = screen === 'tonight'
  const [guestPath, tNav] = await Promise.all([
    guestPathOf(getPool(), organization.id, venue.slug),
    getTranslations('nav'),
  ])

  // The open screen's name (the venue is in the breadcrumb and the sidebar's switcher, D161) and
  // the guest address `/m/<organisation>/<venue>` (D84). A shared device has no sidebar (Tonight,
  // and Reservations where it may): its title stays the venue's name.
  const title = (
    <>
      <h1
        className="text-2xl font-semibold tracking-tight [overflow-wrap:anywhere]"
        data-testid="venue-screen-title"
      >
        {sharedDevice ? venue.name : await screenNameOf(screen)}
      </h1>
      {guestPath === null ? null : (
        <code
          className="mt-2 inline-block max-w-full break-all rounded-md bg-muted px-2 py-1 font-mono text-xs text-muted-foreground ring-1 ring-border"
          data-testid="venue-header-address"
        >
          {guestPath}
        </code>
      )}
    </>
  )

  return (
    <>
      <AdminHeader trail={[{ label: tNav('venues'), href: '/venues' }]} current={venue.name} />
      <div className="mx-auto w-full max-w-7xl flex-1 space-y-6 px-4 py-6 sm:px-6 lg:px-8">
        {/* The Publish bar top right and the warnings under the header (D96, D97), but on Tonight,
            where the night's work comes first and they follow it, for who may publish (RR-80). */}
        <VenueHeader
          tenantId={organization.id}
          venueId={venue.id}
          guestPath={guestPath}
          canPublish={canPublishMenu(organization.role)}
          offerPublish={!sharedDevice && !tonight}
          title={title}
        />
        {sharedDevice ? (
          <DeviceScreenRow
            venueId={venue.id}
            current={screen}
            rights={{ reservations: viewer.reservations }}
            modules={viewer.modules}
          >
            {children}
          </DeviceScreenRow>
        ) : (
          // On a person's own sign-in the sidebar opens the screens (D161). No `loading.tsx` above
          // this: it answers a deleted venue with 200, not 404, and leaves a hidden copy of the
          // screen (CI, 11-19); the screen's own Suspense shows its skeleton.
          children
        )}
        {tonight && !sharedDevice && canPublishMenu(organization.role) ? (
          <TonightPublish tenantId={organization.id} venueId={venue.id} guestPath={guestPath} />
        ) : null}
      </div>
    </>
  )
}
