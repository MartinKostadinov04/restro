'use client'

import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { type ReactNode, useOptimistic, useTransition } from 'react'

import { Tabs, TabsContent, TabsTrigger } from '@/components/ui/tabs'

import { ScrollingTabList } from './scrolling-tab-list'

import {
  firstSectionOf,
  NO_SETTINGS_RIGHTS,
  SETTINGS_SECTION_DEFS,
  type SettingsModule,
  type SettingsRights,
  type SettingsSectionValue,
  settingsSectionAt,
  settingsSectionsOf,
  type WorkspaceTabDef,
} from './workspace-tab-defs'

/**
 * The tab a URL parameter names, and the way to choose another. The current tab is *derived* from
 * the URL (the Platform set it while rendering); a choice shows at once (`useOptimistic`) while
 * `router.replace` writes the parameter, keeping the others but those named in `drop` (another
 * tab's state, C1), and the page catches up. The tab an absent parameter means (`unwritten`) is
 * written as no parameter, the address the page itself keeps for it. Exported for Tonight's and
 * Reservations' views.
 */
export function useUrlTab<V extends string>(
  param: string,
  resolve: (requested: string | null) => V,
  isValue: (value: string) => value is V,
  drop: readonly string[] = [],
  unwritten?: V,
): readonly [V, (value: string) => void] {
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const [, startTransition] = useTransition()

  const fromUrl = resolve(searchParams.get(param))
  const [current, show] = useOptimistic(fromUrl)

  // The tabs activate on a click or Enter only (`activationMode="manual"`), so one choice fires
  // once: no remembered "last asked" to fall out of step with the URL (C6, C7).
  function select(value: string) {
    if (!isValue(value) || value === current) return
    const params = new URLSearchParams(searchParams.toString())
    for (const key of drop) params.delete(key)
    if (value === unwritten) params.delete(param)
    else params.set(param, value)
    const search = params.toString()
    startTransition(() => {
      show(value)
      router.replace(search === '' ? pathname : `${pathname}?${search}`, { scroll: false })
    })
  }
  return [current, select] as const
}

/**
 * A row of views drawn from one list, and the panels. The row is the same at every width: on a
 * phone it scrolls sideways inside itself, with its last label cut off and a fade at the edge, and
 * keeps the open view in sight (ScrollingTabList, #464, K8) — no dropdown, so every view is one tap
 * away and visible.
 */
export function UrlTabs<V extends string>({
  defs,
  current,
  select,
  contents,
  label,
  listClassName,
  beside,
}: {
  defs: readonly (WorkspaceTabDef & { readonly value: V })[]
  current: V
  select: (value: string) => void
  contents: Partial<Record<V, ReactNode>>
  label: string
  listClassName?: string
  /** Shown at the end of the row of tabs. */
  beside?: ReactNode
}) {
  const t = useTranslations()
  const list =
    defs.length > 1 ? (
      <ScrollingTabList current={current} className={listClassName} aria-label={label}>
        {defs.map(({ value, labelKey, icon: Icon }) => (
          <TabsTrigger key={value} value={value}>
            <Icon aria-hidden />
            {t(labelKey)}
          </TabsTrigger>
        ))}
      </ScrollingTabList>
    ) : null
  return (
    <Tabs value={current} onValueChange={select} activationMode="manual">
      {/* One tab is no choice: a device whose role is off the door has Tonight alone (D141). */}
      {beside === undefined ? (
        list
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">{list}</div>
          {beside}
        </div>
      )}
      {defs.map(({ value }) => (
        <TabsContent key={value} value={value} className="pt-2">
          {contents[value]}
        </TabsContent>
      ))}
    </Tabs>
  )
}

/**
 * The sections of one module's Settings (D156), mirrored in the URL as `?section=` on that module's
 * Settings screen (#460; none for its first section). Ported from the Platform's PassportEdit.jsx
 * (27-75, 157-179) with its two defects fixed: the list is declared once (workspace-tab-defs.ts),
 * and the current section is *derived* from the URL instead of being set while rendering. The
 * venue's (General, Staff and roles, Publish, Versioning), Ordering's (Hours, Ordering, Paying,
 * Alerts) or Reservations' one, which needs no row.
 */
export function SettingsSections({
  hasTill,
  rights = NO_SETTINGS_RIGHTS,
  module,
  contents,
}: {
  hasTill: boolean
  /** What the person holds: Staff and roles and Alerts show only with their right. */
  rights?: SettingsRights
  /** The module whose sections the row offers; the sidebar opens the others. */
  module: SettingsModule
  /** The content of each section the venue has. */
  contents: Partial<Record<SettingsSectionValue, ReactNode>>
}) {
  const t = useTranslations('workspace')
  const sections = settingsSectionsOf(hasTill, rights, module)
  const defs = SETTINGS_SECTION_DEFS.filter((def) => sections.includes(def.value))
  const [current, select] = useUrlTab<SettingsSectionValue>(
    'section',
    (requested) => settingsSectionAt(module, requested, { hasTill, rights }),
    (value): value is SettingsSectionValue => sections.some((section) => section === value),
    // The payment provider's return (#116) is Paying's: leaving Paying leaves it behind.
    ['connection'],
    firstSectionOf(module, rights, hasTill),
  )
  return (
    <UrlTabs
      defs={defs}
      current={current}
      select={select}
      contents={contents}
      label={t('switchSection')}
    />
  )
}
