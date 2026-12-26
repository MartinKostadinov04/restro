'use client'

// The Publish bar, top right of the venue page on every tab (D96, D97). One menu: a Publish
// button with the number of changes, greyed with the reason when there is nothing to publish or
// the person may not. Several menus: the button opens a list with one row per menu, its name, the
// areas it is routed to in brackets (the live menu says "venue address") and its change count;
// a row that cannot be published is greyed with the reason. Either way a confirmation lists the
// changes before anything is published. "Open the guest page" stands beside it, off while the
// address is switched off. A page with unsaved edits of its own (the Design page's draft, #1039)
// holds Publish back (`PublishHeldBack`): the bar says where the venue stands, with no button.
import { ChevronDownIcon, ExternalLinkIcon, RocketIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { createContext, useContext, useEffect, useId, useRef, useState } from 'react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { WRAPS } from '@/lib/wrapping'
import type { PublishBarMenu, PublishBarView, PublishBlock } from '@/server/publish/view'

import { publishBlock, targetOf, useBlockReason } from './publish-button'
import { PublishConfirm } from './publish-confirm'
import { usePublisherContext } from './publisher-context'
import { VenueMoreMenu } from './venue-more-menu'

/** A menu row with whether, and why not, it can be published now. */
interface Row {
  readonly menu: PublishBarMenu
  readonly block: PublishBlock | null
}

/**
 * True while the page around the bar has unsaved edits of its own (the Design page's draft, #1039):
 * Publish would put live something other than what is on screen, so the bar shows its state line
 * and no Publish button, and the page's own save (Done) is the only action.
 */
const HeldBackContext = createContext(false)
export const PublishHeldBack = HeldBackContext.Provider

/** The change count a row shows: what differs, or everything for a first publish. */
const countOf = (menu: PublishBarMenu): number => menu.changes ?? 0

export function PublishBar({
  view,
  onlyWhatWorks: tonightWay = false,
}: {
  view: PublishBarView
  /**
   * Tonight's way (RR-80, operational-screens.md): never a disabled control, so what can't be
   * pressed now isn't drawn, nor the words on why. With nothing to press the bar is not there.
   * A role that may not publish gets it too (RR-90): never a disabled control for a role that may
   * not act. Outside Tonight that role still gets the line on where the venue stands, without the
   * button and without a reason (S27, D146).
   */
  onlyWhatWorks?: boolean
}) {
  const onlyWhatWorks = tonightWay || !view.canPublish
  const t = useTranslations('publish.bar')
  const reasonOf = useBlockReason()
  const publisher = usePublisherContext()
  const reasonId = useId()
  const heldBack = useContext(HeldBackContext)
  const [asking, setAsking] = useState<PublishBarMenu | null>(null)

  const busy = publisher.busy
  // Where each menu stands, whoever looks: the role decides only whether the button is drawn.
  const venueState = { ...view, canPublish: true }
  const rows: Row[] = view.menus.map((menu) => ({
    menu,
    block: publishBlock(targetOf(menu, venueState), busy || menu.busy !== null),
  }))
  const several = rows.length > 1
  const open = rows.filter((row) => row.block === null)
  const single = rows[0]
  // The venue: busy, or nothing any menu has to publish, or (null) something waiting.
  const state: PublishBlock | null = busy
    ? 'busy'
    : open.length > 0
      ? null
      : (single?.block ?? 'up_to_date')
  // The button itself: off for the role, or for the venue's state.
  const block: PublishBlock | null = view.canPublish ? state : 'role'
  const total = open.reduce((sum, row) => sum + countOf(row.menu), 0)

  // "Version N is live" answers the press; once the published menu's draft changes again it no
  // longer holds, so it goes rather than stand beside "1 change waiting" (S5). Only that menu
  // counts: a change to another menu of the venue leaves it. After an Approve the menu is not
  // known here: the note stays until the person closes it.
  const outcome = publisher.outcome
  const publishedMenu = outcome?.kind === 'published' ? outcome.menu : undefined
  const publishedRow =
    publishedMenu === undefined
      ? undefined
      : rows.find((row) =>
          publishedMenu.menuId === null ? row.menu.live : row.menu.menuId === publishedMenu.menuId,
        )
  const draftCount = publishedRow === undefined ? null : countOf(publishedRow.menu)
  const draftSame = publishedRow === undefined ? null : publishedRow.menu.identical
  const draftAtPublish = useRef<{ readonly count: number; readonly same: boolean } | null>(null)
  const { dismiss } = publisher
  useEffect(() => {
    if (draftCount === null || draftSame === null) {
      draftAtPublish.current = null
      return
    }
    const before = draftAtPublish.current
    if (before === null) draftAtPublish.current = { count: draftCount, same: draftSame }
    else if (draftCount > before.count || (before.same && !draftSame)) dismiss()
  }, [draftCount, draftSame, dismiss])

  // One line on where the venue stands (S27). The words differ by role only where they would
  // tell someone who may not publish what publishing does (RR-90: never a reason to a role that
  // may not act, so never "Only an owner or admin can publish").
  const reason = ((): string => {
    if (single === undefined) return t('reason.noMenu')
    if (state === 'busy') return reasonOf('busy', null)
    if (state !== null) {
      return several ? t('reason.allUpToDate') : reasonOf(state, single.menu.blocked)
    }
    if (!several && !single.menu.published) {
      return view.canPublish ? t('firstPublish') : t('guestNothing')
    }
    if (!several && single.menu.identical) {
      if (view.canPublish) return view.addressServed ? t('pausedSame') : t('addressOffSame')
      return view.addressServed ? t('state.paused') : t('state.addressOff')
    }
    return total > 0 ? t('waiting', { count: total }) : t('minor')
  })()

  const confirm = (menu: PublishBarMenu) => {
    setAsking(null)
    publisher.publish(menu.live ? undefined : menu.menuId)
  }

  // A role that may not publish, in the page header (S27): the state line without the button.
  // Tonight's way draws nothing it cannot act on, so it has no such line.
  const stateOnly = !view.canPublish && !tonightWay

  const label = busy ? t('publishing') : t('publish')
  const icon = <RocketIcon aria-hidden className={busy ? 'animate-pulse' : undefined} />
  const count =
    block === null && total > 0 ? (
      <Badge variant="secondary" className="ml-0.5 px-1.5" data-testid="publish-count">
        {total}
      </Badge>
    ) : null

  const liveMenu = rows.find((row) => row.menu.live)?.menu
  const guestOff = view.guestPath === null || !view.addressServed || liveMenu?.published !== true
  const offerGuest = !onlyWhatWorks || !guestOff
  const offerPublish = !heldBack && (!onlyWhatWorks || block === null)
  // "…" with Unpublish (#1041): a Live venue, a role that may, never on Tonight's bar.
  const offerMore = view.canPublish && view.venueLive && !tonightWay
  const offerReason = offerPublish || block === 'busy' || stateOnly || heldBack
  if (!offerGuest && !offerReason && !offerMore) return null
  // Before the first publish of a single menu, the reason line already says guests see nothing:
  // the guest link's hint would say it twice (S5).
  const saysFirstPublish =
    !several && block === null && single !== undefined && !single.menu.published
  const guestHint =
    view.guestPath === null
      ? null
      : !view.addressServed
        ? t('guestOff')
        : liveMenu?.published !== true && !saysFirstPublish
          ? t('guestNothing')
          : null

  return (
    <div
      className="grid max-w-full grid-cols-[minmax(0,1fr)] justify-items-start gap-1.5 sm:shrink-0 sm:justify-items-end"
      data-testid="publish-bar"
    >
      {/* One line from `sm` up, beside the title; a phone may wrap them. */}
      <div className="flex max-w-full flex-wrap items-center gap-2 sm:flex-nowrap">
        {!offerGuest ? null : guestOff ? (
          <Button
            type="button"
            variant="outline"
            disabled
            className={WRAPS}
            aria-describedby={guestHint === null ? undefined : `${reasonId}-guest`}
            data-testid="guest-link"
          >
            <ExternalLinkIcon aria-hidden />
            {t('openGuest')}
          </Button>
        ) : (
          <Button asChild variant="outline" className={WRAPS}>
            <a
              href={view.guestPath ?? undefined}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="guest-link"
            >
              <ExternalLinkIcon aria-hidden />
              {t('openGuest')}
            </a>
          </Button>
        )}
        {!offerPublish ? null : several ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild disabled={block !== null}>
              <Button
                type="button"
                className={WRAPS}
                aria-describedby={reasonId}
                data-testid="publish-button"
              >
                {icon}
                {label}
                {count}
                <ChevronDownIcon aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-72">
              <DropdownMenuLabel>{t('choose')}</DropdownMenuLabel>
              {(onlyWhatWorks ? open : rows).map(({ menu, block: rowBlock }) => {
                const where = [...(menu.live ? [t('venueAddress')] : []), ...menu.areas]
                return (
                  <DropdownMenuItem
                    key={menu.menuId}
                    disabled={rowBlock !== null}
                    onSelect={() => setAsking(menu)}
                    className="flex items-start justify-between gap-3"
                    data-testid="publish-menu-row"
                    data-menu={menu.menuId}
                  >
                    <span className="grid gap-0.5">
                      <span className="font-medium">
                        {menu.name}
                        {where.length > 0 ? (
                          <span className="font-normal text-muted-foreground">
                            {' '}
                            ({where.join(', ')})
                          </span>
                        ) : null}
                      </span>
                      {rowBlock !== null ? (
                        <span className="text-xs text-muted-foreground">
                          {reasonOf(rowBlock, menu.blocked)}
                        </span>
                      ) : !menu.published ? (
                        <span className="text-xs text-muted-foreground">{t('firstPublish')}</span>
                      ) : null}
                    </span>
                    {rowBlock === null && countOf(menu) > 0 ? (
                      <Badge variant="secondary">{t('count', { count: countOf(menu) })}</Badge>
                    ) : null}
                  </DropdownMenuItem>
                )
              })}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <Button
            type="button"
            disabled={block !== null || single === undefined}
            onClick={() => (single === undefined ? null : setAsking(single.menu))}
            className={WRAPS}
            aria-describedby={reasonId}
            data-testid="publish-button"
          >
            {icon}
            {label}
            {count}
          </Button>
        )}
        {offerMore ? (
          <VenueMoreMenu
            venueId={view.venueId}
            venueName={view.venueName}
            disabled={busy || rows.some((row) => row.menu.busy !== null)}
          />
        ) : null}
      </div>
      {offerReason ? (
        <p
          id={reasonId}
          className="text-xs text-muted-foreground sm:max-w-xs sm:text-right"
          data-testid="publish-block-reason"
          data-block={block ?? 'none'}
        >
          {reason}
        </p>
      ) : null}
      {guestHint !== null && !onlyWhatWorks ? (
        <p
          id={`${reasonId}-guest`}
          className="text-xs text-muted-foreground sm:max-w-xs sm:text-right"
          data-testid="guest-link-hint"
        >
          {guestHint}
        </p>
      ) : null}
      <PublishConfirm
        venueId={view.venueId}
        menu={asking}
        several={several}
        paused={view.paused}
        addressServed={view.addressServed}
        busy={busy}
        onConfirm={confirm}
        onClose={() => setAsking(null)}
      />
    </div>
  )
}
