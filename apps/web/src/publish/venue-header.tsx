// The venue page's header (D96, D97): the venue's name and guest address (the page's), the
// Publish bar top right, the answer to the last press, and the warnings that need action, the
// same on every tab. The bar and the warnings read the page's one publish state, which builds
// every menu's draft: they stream in under Suspense boundaries of their own, so the name, the
// address and the tabs never wait for them, and are drawn once.
import { venueStateOf } from '@restro/core'
import { type ReactNode, Suspense } from 'react'

import { Skeleton } from '@/components/ui/skeleton'
import { publishKeysToShow, publishStateToShow } from '@/server/publish/access'
import { venuePublishState } from '@/server/publish/summary'
import { busyOfMenus, type PublishBarView } from '@/server/publish/view'
import { getVenue } from '@/server/venues'

import { PublishBar } from './publish-bar'
import { PublisherProvider, PublisherStateSync, PublishOutcome } from './publisher-context'
import { VenueWarnings } from './venue-warnings'

/** The bar, with the publish state the header's publisher follows (a server component). */
async function HeaderBar({
  tenantId,
  venueId,
  guestPath,
  canPublish,
  onlyWhatWorks = false,
}: {
  tenantId: string
  venueId: string
  guestPath: string | null
  canPublish: boolean
  onlyWhatWorks?: boolean
}) {
  const proof = await publishStateToShow(venueId)
  if (proof === null) return null
  const [state, venue, keys] = await Promise.all([
    venuePublishState(proof),
    getVenue(tenantId, venueId),
    publishKeysToShow(venueId),
  ])
  // Live as the All venues card says it: not unpublished, and the live menu has a published version.
  const venueLive =
    venue !== null &&
    venueStateOf({
      archivedAt: null,
      unpublishedAt: venue.unpublishedAt,
      livePublished: state.menus.some((menu) => menu.live && menu.published),
    }) === 'live'
  const view: PublishBarView = {
    venueId,
    venueName: venue?.name ?? '',
    venueLive,
    canPublish,
    unpublishes: keys.includes('venue.offline'),
    addressServed: state.addressServed,
    paused: state.paused,
    guestPath,
    lastRun: state.lastRun,
    menus: state.menus.map(({ held: _held, ...menu }) => menu),
  }
  // A person's publish of any menu waiting for the worker, else files being written after a return.
  const busy = busyOfMenus(state.menus)
  return (
    <>
      <PublisherStateSync state={{ lastRun: state.lastRun, busy }} />
      <PublishBar view={view} onlyWhatWorks={onlyWhatWorks} />
    </>
  )
}

/** The bar's place while the publish state is read. */
function BarSkeleton() {
  return (
    <div className="flex gap-2" aria-hidden data-testid="publish-bar-skeleton">
      <Skeleton className="h-9 w-40" />
      <Skeleton className="h-9 w-28" />
    </div>
  )
}

/**
 * The venue header's bar for a page of its own outside the venue frame (the Design page, #1039):
 * the same bar reading the same publish state, streamed in under its own Suspense. The page draws
 * it inside its `PublisherProvider`, with `PublishOutcome` under its header.
 */
export function PagePublishBar({
  tenantId,
  venueId,
  guestPath,
  canPublish,
}: {
  tenantId: string
  venueId: string
  guestPath: string | null
  canPublish: boolean
}) {
  return (
    <Suspense fallback={<BarSkeleton />}>
      <HeaderBar
        tenantId={tenantId}
        venueId={venueId}
        guestPath={guestPath}
        canPublish={canPublish}
      />
    </Suspense>
  )
}

/**
 * Publish on Tonight (RR-80): the night's work comes first, so for someone who may publish the bar
 * and its warnings come after it, with only what can be pressed now, and for anyone else not at all.
 * With nothing to show the section isn't there.
 */
export function TonightPublish({
  tenantId,
  venueId,
  guestPath,
  canPublish,
}: {
  tenantId: string
  venueId: string
  guestPath: string | null
  /** `publish.now`. */
  canPublish: boolean
}) {
  return (
    <PublisherProvider venueId={venueId}>
      <section className="grid gap-4 border-t pt-6 empty:hidden" data-testid="tonight-publish">
        <Suspense fallback={null}>
          <HeaderBar
            tenantId={tenantId}
            venueId={venueId}
            guestPath={guestPath}
            canPublish={canPublish}
            onlyWhatWorks
          />
        </Suspense>
        <PublishOutcome />
        <Suspense fallback={null}>
          <VenueWarnings venueId={venueId} />
        </Suspense>
      </section>
    </PublisherProvider>
  )
}

export function VenueHeader({
  tenantId,
  venueId,
  guestPath,
  canPublish,
  offerPublish = true,
  title,
}: {
  tenantId: string
  venueId: string
  /** The guest address `/m/<organisation>/<venue>` (D84), or null. */
  guestPath: string | null
  /** `publish.now`. */
  canPublish: boolean
  /**
   * False on a shared device (RR-83) and on Tonight (RR-80): no bar and no publish warnings, only
   * the name and address.
   */
  offerPublish?: boolean
  /** The venue's name and address, drawn by the page. */
  title: ReactNode
}) {
  return (
    <PublisherProvider venueId={venueId}>
      <div className="grid gap-4">
        {/* min-w-0: the grid's track would otherwise grow to a long menu name (#1367). */}
        <div className="flex min-w-0 flex-col gap-4 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between">
          {/* The title gives way first, down to 16rem: a long menu name is cut and the buttons
              stay beside it; where both do not fit (a tablet) the bar takes a row of its own
              (#1368). */}
          <div className="min-w-0 sm:flex-[1_1_16rem]">{title}</div>
          {offerPublish ? (
            <Suspense fallback={<BarSkeleton />}>
              <HeaderBar
                tenantId={tenantId}
                venueId={venueId}
                guestPath={guestPath}
                canPublish={canPublish}
              />
            </Suspense>
          ) : null}
        </div>
        <PublishOutcome />
        {offerPublish ? (
          <Suspense fallback={null}>
            <VenueWarnings venueId={venueId} />
          </Suspense>
        ) : null}
      </div>
    </PublisherProvider>
  )
}
