'use client'

// The phone's bottom bar (D161, #464): below 768 px, every page of a venue has the places the
// person works from at the foot of the screen, one thumb away: the service screens of the modules
// that are on, the Studio, and More for the rest (venue-bar-defs.ts decides which). The sidebar's
// ☰ sheet keeps working beside it. A shared device is not given one: its own row of two screens
// (device-screen-row.tsx) is the same choice already, at every width.
//
// The bar is fixed to the window's foot, so the page ends with a spacer as tall as it, nothing is
// ever left under it, and what takes focus is scrolled clear of it (`scroll-padding`, WCAG 2.4.11;
// globals.css). The Studio's selection bar lifts above it through the same `--venue-bar-height`.
import { type VenueScreen, venuePath, venueScreenOfPath } from '@restro/core'
import { EllipsisIcon } from 'lucide-react'
import Link from 'next/link'
import { usePathname, useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { useState } from 'react'

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { designPagePath } from '@/composer/design-path'

import { type VenueBar, venueBarOf } from './venue-bar-defs'
import { openVenueId } from './venue-nav'
import type { VenueNavEntry } from './venue-nav-defs'

/** What the bar needs of a venue: its id and the screens the person opens there (D157). */
export interface VenueBarVenue {
  readonly id: string
  readonly screens: readonly VenueScreen[]
}

const ITEM =
  'relative before:absolute before:inset-x-4 before:top-0 before:h-0.5 before:bg-primary before:opacity-0 aria-[current=page]:before:opacity-100 flex min-h-14 min-w-0 flex-col items-center justify-center gap-0.5 px-1 py-1.5 text-xs font-medium leading-tight text-muted-foreground outline-none transition-colors focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-[current=page]:text-primary data-[state=open]:text-foreground [&_svg]:size-5 [&_svg]:shrink-0'

function BarLink({
  venueId,
  entry,
  open,
  onTap,
}: {
  venueId: string
  entry: VenueNavEntry
  open: boolean
  onTap: () => void
}) {
  const t = useTranslations()
  return (
    <Link
      href={venuePath(venueId, entry.screen)}
      className={ITEM}
      aria-current={open ? 'page' : undefined}
      data-nav={entry.key}
      onClick={(event) => {
        // A modified or middle click opens another browser tab: this one stays put.
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
          return
        onTap()
      }}
    >
      <entry.icon aria-hidden />
      <span className="max-w-full truncate">{t(entry.labelKey)}</span>
    </Link>
  )
}

function MoreMenu({
  venueId,
  more,
  open,
  menu,
}: {
  venueId: string
  more: VenueBar['more']
  /** The open screen is one of these. */
  open: boolean
  /** The Studio's open menu, which travels to the Design page (D129). */
  menu: string | null
}) {
  const t = useTranslations('nav')
  const tAll = useTranslations()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className={ITEM}
        aria-current={open ? 'page' : undefined}
        data-nav="more"
        data-testid="venue-bar-more"
      >
        <EllipsisIcon aria-hidden />
        <span className="max-w-full truncate">{t('more')}</span>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="end" className="min-w-56">
        {more.map((entry) => {
          // A Settings says whose it is, as the sidebar's does.
          const name = tAll(entry.tooltipKey ?? entry.labelKey)
          return (
            <DropdownMenuItem key={entry.key} asChild>
              {entry.screen === 'design' ? (
                // A whole page load, as from the Studio's own views (composer-subtabs.tsx): the
                // browser's warning about unsaved edits fires for it.
                <a href={designPagePath(venueId, menu)} data-nav={entry.key}>
                  <entry.icon aria-hidden />
                  {name}
                </a>
              ) : (
                <Link href={venuePath(venueId, entry.screen)} data-nav={entry.key}>
                  <entry.icon aria-hidden />
                  {name}
                </Link>
              )}
            </DropdownMenuItem>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** The bar, on a venue's page: nothing elsewhere, and nothing with fewer than two destinations. */
export function VenueBottomBar({ venues }: { venues: readonly VenueBarVenue[] }) {
  const t = useTranslations('nav')
  const pathname = usePathname()
  const search = useSearchParams()
  const venueId = openVenueId(pathname)
  const screen = venueScreenOfPath(pathname)?.screen ?? null
  // The entry tapped shows as open at once, while the page is on its way (the path catches up).
  const [tapped, setTapped] = useState<{ key: string; from: VenueScreen | null } | null>(null)

  const venue = venues.find((one) => one.id === venueId)
  const bar = venue === undefined ? null : venueBarOf(venue.screens)
  if (venue === undefined || bar === null) return null

  const pending = tapped !== null && tapped.from === screen ? tapped.key : null
  const isOpen = (entry: VenueNavEntry) =>
    pending !== null ? pending === entry.key : entry.screen === screen
  const moreOpen =
    pending !== null
      ? bar.more.some((entry) => entry.key === pending)
      : bar.more.some((entry) => entry.screen === screen)
  const count = bar.bar.length + (bar.more.length > 0 ? 1 : 0)

  return (
    <>
      {/* Where the page ends above the bar, so nothing is left under it. */}
      <div aria-hidden className="h-(--venue-bar-height) shrink-0 md:hidden" />
      <nav
        aria-label={t('venueBar')}
        data-testid="venue-bottom-bar"
        data-venue-bottom-bar
        className="fixed inset-x-0 bottom-0 z-30 border-t bg-background pb-[env(safe-area-inset-bottom)] md:hidden"
      >
        <div
          className="mx-auto grid max-w-lg"
          style={{ gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))` }}
        >
          {bar.bar.map((entry) => (
            <BarLink
              key={entry.key}
              venueId={venue.id}
              entry={entry}
              open={isOpen(entry)}
              onTap={() => setTapped({ key: entry.key, from: screen })}
            />
          ))}
          {bar.more.length > 0 ? (
            <MoreMenu
              venueId={venue.id}
              more={bar.more}
              open={moreOpen}
              menu={search.get('menu')}
            />
          ) : null}
        </div>
      </nav>
    </>
  )
}
