'use client'

// The menu's name in the Studio's title (#1367, D217), on Structure and on Design: a menu of the
// venue's menus in use (a binned one is not offered), the open one ticked and the one guests land on
// marked, then "Fill in from a file" on the open menu (D208) and "Manage menus". Choosing a menu
// opens it (`?menu=`); the open section and item are the old menu's, so they go. Menus are added,
// renamed, ordered and binned in Settings > General.
import { venuePath } from '@restro/core'
import { ChevronDownIcon, FileUpIcon, SettingsIcon } from 'lucide-react'
import { usePathname, useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { useTransition } from 'react'

import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'

import { ITEM_PARAM, SECTION_PARAM } from './item-param'

/** A menu as the list shows it. */
export interface MenuChoice {
  readonly id: string
  /** The header name; null = the venue's name. */
  readonly name: string | null
  readonly live: boolean
}

/** The query parameter that names the composer's menu. */
export const MENU_PARAM = 'menu'

/**
 * A page with unsaved edits, or a step of its own to undo, holds a way out: true when it took
 * `go` over, to run it itself (or not). `switch` keeps the page, on another menu; `leave` leaves it.
 */
export type HoldMenu = (go: () => void, kind: 'switch' | 'leave') => boolean

export function MenuName({
  venueId,
  venueName,
  menus,
  currentId,
  fillHref,
  hold,
}: {
  venueId: string
  /** What a menu without a header name is called. */
  venueName: string
  menus: readonly MenuChoice[]
  currentId: string
  /** "Fill in from a file" on this menu (D208), for whoever may edit a menu with items. */
  fillHref?: string
  hold?: HoldMenu
}) {
  const t = useTranslations('composer.menuBar')
  const tFill = useTranslations('fill')
  const router = useRouter()
  const pathname = usePathname()
  const [, startNavigation] = useTransition()

  const nameOf = (menu: MenuChoice) => menu.name ?? venueName
  const current = menus.find((menu) => menu.id === currentId)

  function openMenu(menuId: string) {
    if (menuId === currentId) return
    const go = () => {
      // Read when it runs: a held switch runs after the page has moved its own address.
      const params = new URLSearchParams(window.location.search)
      params.set(MENU_PARAM, menuId)
      // The open section and item belong to the menu that was open.
      params.delete(SECTION_PARAM)
      params.delete(ITEM_PARAM)
      startNavigation(() => router.replace(`${pathname}?${params.toString()}`, { scroll: false }))
    }
    if (!hold?.(go, 'switch')) go()
  }

  function leaveFor(href: string) {
    const go = () => router.push(href)
    if (!hold?.(go, 'leave')) go()
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          // It gives way to a narrow line: a long name is cut, and still read out whole.
          className="min-w-0 shrink px-2 text-lg phone:min-h-11"
          data-testid="menu-switcher"
        >
          <span className="truncate">{current === undefined ? venueName : nameOf(current)}</span>
          <ChevronDownIcon aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-72 max-w-[calc(100vw-2rem)]">
        <DropdownMenuLabel>{t('menus')}</DropdownMenuLabel>
        {menus.map((menu) => (
          <DropdownMenuCheckboxItem
            key={menu.id}
            // One of them is open: a radio to assistive technology, drawn with a tick.
            role="menuitemradio"
            checked={menu.id === currentId}
            onSelect={() => openMenu(menu.id)}
            data-testid="menu-option"
          >
            <span className="grid min-w-0">
              <span className="[overflow-wrap:anywhere]">{nameOf(menu)}</span>
              {menu.live ? (
                <span className="text-xs text-muted-foreground" data-testid="menu-live">
                  {t('live')}
                </span>
              ) : null}
            </span>
          </DropdownMenuCheckboxItem>
        ))}
        <DropdownMenuSeparator />
        {fillHref === undefined ? null : (
          <DropdownMenuItem className="pl-8" onSelect={() => leaveFor(fillHref)}>
            <FileUpIcon aria-hidden className="absolute left-2" />
            {tFill('button')}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem
          className="pl-8"
          onSelect={() => leaveFor(venuePath(venueId, 'settings'))}
        >
          <SettingsIcon aria-hidden className="absolute left-2" />
          {t('manage')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
