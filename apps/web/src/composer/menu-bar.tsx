'use client'

// The top of Structure (brief S6, D88): which of the venue's menus it edits. The switcher lists the
// venue's menus in use (a binned one is not offered), the live one marked; choosing one opens it
// (`?menu=`), and the open section and item are the old menu's, so they go. Menus are added, renamed,
// ordered and binned in Settings > General. The layout for all menus is part of the design (D129): it
// lives on the Design page, saved by Done with the rest.
import { venuePath } from '@restro/core'
import { FileUpIcon, SettingsIcon } from 'lucide-react'
import Link from 'next/link'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { useId, useTransition } from 'react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'

import { ITEM_PARAM, SECTION_PARAM } from './item-param'

/** A menu as the switcher lists it. */
export interface MenuChoice {
  readonly id: string
  /** The header name; null = the venue's name. */
  readonly name: string | null
  readonly live: boolean
}

/** The query parameter that names the composer's menu. */
export const MENU_PARAM = 'menu'

export function MenuBar({
  venueId,
  venueName,
  menus,
  currentId,
  fillHref,
}: {
  venueId: string
  /** What a menu without a header name is called. */
  venueName: string
  menus: readonly MenuChoice[]
  currentId: string
  /** "Fill in from a file" on this menu (D208), for whoever may edit a menu with items. */
  fillHref?: string
}) {
  const t = useTranslations('composer.menuBar')
  const tFill = useTranslations('fill')
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const ids = useId()
  const [, startNavigation] = useTransition()

  const nameOf = (menu: MenuChoice) => menu.name ?? venueName
  // The trigger names the open menu from the first paint: Radix fills an empty SelectValue from
  // the option list only once the page has hydrated, which left it blank for seconds (S35).
  const current = menus.find((menu) => menu.id === currentId)

  function openMenu(menuId: string) {
    if (menuId === currentId) return
    const params = new URLSearchParams(searchParams.toString())
    params.set(MENU_PARAM, menuId)
    // The open section and item belong to the menu that was open.
    params.delete(SECTION_PARAM)
    params.delete(ITEM_PARAM)
    startNavigation(() => router.replace(`${pathname}?${params.toString()}`, { scroll: false }))
  }

  return (
    <section
      className="grid gap-4 rounded-lg border bg-card p-4 text-card-foreground"
      aria-label={t('label')}
      data-testid="menu-bar"
    >
      <div className="grid min-w-0 gap-1.5">
        <Label htmlFor={`${ids}-menu`}>{t('menu')}</Label>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Select value={currentId} onValueChange={openMenu}>
            <SelectTrigger
              id={`${ids}-menu`}
              // A long menu name wraps beside its live mark instead of being cut to "Club Bi…" (#787):
              // the trigger grows from its usual height, and the name takes the room the mark leaves.
              className="w-full min-w-0 data-[size=default]:h-auto data-[size=default]:min-h-9 phone:data-[size=default]:h-auto phone:data-[size=default]:min-h-11 sm:w-72 *:data-[slot=select-value]:line-clamp-none *:data-[slot=select-value]:min-w-0 *:data-[slot=select-value]:text-left"
              data-testid="menu-switcher"
            >
              <SelectValue>
                {current === undefined ? undefined : (
                  <>
                    <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">
                      {nameOf(current)}
                    </span>
                    {current.live ? (
                      <Badge variant="success" className="ml-1 shrink-0">
                        {t('live')}
                      </Badge>
                    ) : null}
                  </>
                )}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              {menus.map((menu) => (
                <SelectItem key={menu.id} value={menu.id} data-testid="menu-option">
                  <span className="min-w-0 [overflow-wrap:anywhere]">{nameOf(menu)}</span>
                  {menu.live ? (
                    <Badge variant="success" className="ml-1 shrink-0" data-testid="menu-live">
                      {t('live')}
                    </Badge>
                  ) : null}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {fillHref === undefined ? null : (
            <Button asChild variant="outline" size="sm">
              <Link href={fillHref}>
                <FileUpIcon aria-hidden />
                {tFill('button')}
              </Link>
            </Button>
          )}
          <Button asChild variant="ghost" size="sm" className="text-muted-foreground">
            <Link href={venuePath(venueId, 'settings')}>
              <SettingsIcon aria-hidden />
              {t('manage')}
            </Link>
          </Button>
        </div>
      </div>
    </section>
  )
}
