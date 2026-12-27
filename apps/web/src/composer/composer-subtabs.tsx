'use client'

// The Studio's views, Structure, Design and Tags (D129, D217), with the same scrolling row of views
// as the Settings sections (#464). Structure and Tags are views of this page, each with an address
// of its own (`?sub=tags`), and a choice adds to the history, so the browser's Back returns to the
// view before. Design is a page of its own, and choosing it leaves for that page. A whole page
// load, on purpose: from then on the browser's Back leaves a document, so the page's warning about
// unsaved edits fires for it too.
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { type ReactNode, useOptimistic, useState, useTransition } from 'react'

import { UrlTabs } from '@/components/admin/workspace-tabs'

import { ComposerSkeleton } from './composer-skeleton'
import { designPagePath } from './design-path'
import { ITEM_PARAM } from './item-param'
import { MENU_PARAM } from './menu-bar'
import { COMPOSER_SUBTAB_DEFS, type ComposerPageView, SUBTAB_PARAM } from './subtabs'
import { TabRowProvider } from './tab-row'

export function ComposerSubtabs({
  venueId,
  view,
  content,
}: {
  venueId: string
  /** The view the address names, and `content` is it. */
  view: ComposerPageView
  content: ReactNode
}) {
  const t = useTranslations('composer.subtabs')
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const [current, show] = useOptimistic(view)
  const [, startTransition] = useTransition()
  const menu = searchParams.get(MENU_PARAM)
  // Where the open tab puts its own control beside the tabs (./tab-row.tsx).
  const [row, setRow] = useState<HTMLElement | null>(null)

  function select(value: string) {
    if (value === 'design') {
      window.location.assign(designPagePath(venueId, menu))
      return
    }
    if (value === current || (value !== 'structure' && value !== 'tags')) return
    const params = new URLSearchParams(searchParams.toString())
    params.delete(ITEM_PARAM)
    if (value === 'tags') params.set(SUBTAB_PARAM, value)
    else params.delete(SUBTAB_PARAM)
    const search = params.toString()
    startTransition(() => {
      show(value)
      router.push(search === '' ? pathname : `${pathname}?${search}`, { scroll: false })
    })
  }

  const drawn =
    current === view ? <TabRowProvider value={row}>{content}</TabRowProvider> : <ComposerSkeleton />
  return (
    <div data-testid="composer-subtabs">
      <UrlTabs
        defs={COMPOSER_SUBTAB_DEFS}
        current={current}
        select={select}
        contents={{ [current]: drawn }}
        label={t('label')}
        beside={<div ref={setRow} className="flex shrink-0 items-center" />}
      />
    </div>
  )
}
