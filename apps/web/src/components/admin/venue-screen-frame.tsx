// The frame of every screen of a venue in the admin (#460): the breadcrumb, the screen's title with
// the guest address under it (the Studio's title is its menu's name instead, #1367), the Publish bar and its warnings (D96, D97), a shared device's row of
// screens (D122 §7), the screen, and Tonight's Publish part at its foot (RR-80). Each screen is
// a page of its own (`/venues/<id>/<screen>`); this is what they share, so the screen's page only
// says what it draws. It is drawn after `venuePageGuard`, which answers first.
import { type VenueScreen, venuePath } from '@restro/core'
import { MusicIcon } from 'lucide-react'
import type { Metadata } from 'next'
import Link from 'next/link'
import { getTranslations } from 'next-intl/server'
import type { ReactNode } from 'react'

import { AdminHeader } from '@/components/admin/admin-header'
import { StudioTitle } from '@/composer/studio-title'
import { TonightPublish, VenueHeader } from '@/publish/venue-header'
import { getPool } from '@/server/db'
import { publishKeysToShow } from '@/server/publish/access'
import { guestPathOf } from '@/server/publish/summary'
import { requireTenant } from '@/server/session'
import type { VenuePageContext } from '@/server/venue-page-guard'
import { offersPublishBar, venueScreensOf } from '@/server/venue-screen-rules'
import { getVenue } from '@/server/venues'

import { DeviceScreenRow } from './device-screen-row'
import { songsOfferedBy } from './venue-bar-defs'
import { settingsModuleOfScreen, sharedDeviceTabsOf, tabOfScreen } from './workspace-tab-defs'

/** The open screen's name: the page's title and the browser tab's (D161, WCAG 2.4.2). */
export async function screenNameOf(screen: VenueScreen): Promise<string> {
  const t = await getTranslations()
  const module = settingsModuleOfScreen(screen)
  if (module !== null) return t(`nav.settingsOf.${module}`)
  // The DJ's screen is no tab of the venue's page: its own name is the module's (#526).
  if (screen === 'songs') return t('songs.title')
  // Filling in from a file is a page under the Studio with a name of its own (D208).
  if (screen === 'studio-fill') return t('fill.title')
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
  menu,
  namesMenu,
  children,
}: {
  context: VenuePageContext
  screen: VenueScreen
  /** The menu the address names: the Studio's title, and a page under it leads back to it. */
  menu?: string
  /** False where the Studio's view is about the venue, not one menu (Tags). */
  namesMenu?: boolean
  /** The screen itself, in its own Suspense with its skeleton. */
  children: ReactNode
}) {
  const { organization, venue, viewer } = context
  const sharedDevice = viewer.sharedDevice
  const publishKeys = await publishKeysToShow(venue.id)
  const publishes = publishKeys.includes('publish.now')
  const tonight = screen === 'tonight'
  // A DJ-only device has the song requests alone: no row (K10, #717).
  const deviceRights = {
    tonight: viewer.tonight,
    reservations: viewer.reservations,
    songs: viewer.songs,
  }
  const deviceTabs = sharedDeviceTabsOf(deviceRights, viewer.modules)
  const songsOffer = songsOfferedBy({
    sharedDevice: sharedDevice && !viewer.songsOnly,
    deviceTabs,
    screens: venueScreensOf(viewer),
  })
  const [guestPath, tNav, tSongs] = await Promise.all([
    guestPathOf(getPool(), organization.id, venue.slug),
    getTranslations('nav'),
    getTranslations('songs'),
  ])

  // The open screen's name (the venue is in the breadcrumb and the sidebar's switcher, D161) and
  // the guest address `/m/<organisation>/<venue>` (D84). A shared device has no sidebar (Tonight,
  // and Reservations where it may): its title stays the venue's name.
  const title =
    screen === 'studio' ? (
      <StudioTitle
        tenantId={organization.id}
        venueId={venue.id}
        venueName={venue.name}
        menu={menu}
        {...(namesMenu === false ? { namesMenu } : {})}
      />
    ) : (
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

  // A page under the Studio names it in its breadcrumb, as the way back (D208).
  const under =
    screen === 'studio-fill'
      ? [
          { label: venue.name, href: venuePath(venue.id) },
          { label: await screenNameOf('studio'), href: venuePath(venue.id, 'studio', { menu }) },
        ]
      : []

  return (
    <>
      <AdminHeader
        trail={[{ label: tNav('venues'), href: '/venues' }, ...under]}
        current={under.length > 0 ? await screenNameOf(screen) : venue.name}
      />
      <div className="mx-auto w-full max-w-7xl flex-1 space-y-6 px-4 py-6 sm:px-6 lg:px-8">
        {/* The Publish bar top right and the warnings under the header (D96, D97), but on Tonight,
            where the night's work comes first and they follow it, for who may publish (RR-80). */}
        <VenueHeader
          tenantId={organization.id}
          venueId={venue.id}
          guestPath={guestPath}
          canPublish={publishes}
          offerPublish={offersPublishBar(screen, viewer)}
          title={title}
        />
        {/* The DJ's screen is reached from Tonight (#526), for whoever holds the song queue where the
            venue has song requests on. The side menu has the DJ's entry as well (#885),
            and this link is kept beside it on purpose (Menu design, 12-04). */}
        {/* Not where the device's row offers them; and below 768 px not where the phone's bar does
            (#717). By what is offered, not by a breakpoint: a fifth bar screen would put the
            songs behind More, and the link then shows again. */}
        {tonight && viewer.songs && songsOffer !== 'row' ? (
          <Link
            href={venuePath(venue.id, 'songs')}
            className={`inline-flex min-h-11 items-center gap-2 text-sm font-medium underline-offset-4 hover:underline${songsOffer === 'bar' ? ' max-md:hidden' : ''}`}
            data-testid="tonight-songs-link"
          >
            <MusicIcon aria-hidden className="size-4" />
            {tSongs('title')}
          </Link>
        ) : null}
        {/* A shared device's row, on the song screen too so it has a way back (#717); the booth's
            own DJ-only device has the one screen and no row (#526). */}
        {sharedDevice && !viewer.songsOnly ? (
          <DeviceScreenRow
            venueId={venue.id}
            current={screen}
            rights={deviceRights}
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
        {tonight && !sharedDevice && (publishes || publishKeys.includes('publish.held')) ? (
          <TonightPublish
            tenantId={organization.id}
            venueId={venue.id}
            guestPath={guestPath}
            canPublish={publishes}
          />
        ) : null}
      </div>
    </>
  )
}
