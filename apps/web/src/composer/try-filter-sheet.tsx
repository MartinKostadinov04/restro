'use client'

// "See what guests get" (D217): the guests' filter, tried on the open menu as a publish would build
// it now. The items, the tags and diets offered, and the rule that matches them are the guest
// page's own: the same view model and the same `matchesFilters`.
import type { LiveOverlay, MenuSnapshot, NodeId } from '@restro/core'
import { matchesFilters, type ViewItem, type ViewSection } from '@restro/shell'
import { useLocale, useTranslations } from 'next-intl'
import { useEffect, useId, useMemo, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import { faceEntry } from '@/faces/registry'
import { TagChip } from '@/fields/tag-chip'
import { isAdminLocale } from '@/i18n/locales'
import { previewLocaleOf, previewViewOf } from '@/publish/draft-face'
import { previewDraftAction } from '@/server/publish/actions'

import { ResponsiveSheet } from './responsive-sheet'
import type { TagRow } from './tags-data'

type Draft =
  | { readonly state: 'loading' }
  | { readonly state: 'ready'; readonly snapshot: MenuSnapshot; readonly overlay: LiveOverlay }
  | {
      readonly state: 'error'
      readonly error: 'failed' | 'nothing_visible' | 'blocked' | 'no_menu'
    }

/** Every item on the menu in reading order, once. */
function itemsOf(sections: readonly ViewSection[]): ViewItem[] {
  const seen = new Map<NodeId, ViewItem>()
  const walk = (list: readonly ViewSection[]) => {
    for (const section of list) {
      for (const item of section.items) if (!seen.has(item.id)) seen.set(item.id, item)
      walk(section.sections)
    }
  }
  walk(sections)
  return [...seen.values()]
}

const toggled = (set: ReadonlySet<string>, key: string): Set<string> => {
  const next = new Set(set)
  if (!next.delete(key)) next.add(key)
  return next
}

export function TryFilterSheet({
  open,
  onOpenChange,
  venueId,
  menuId,
  tags: venueTags,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  venueId: string
  menuId: NodeId | null
  /** The venue's tags, for the colour of each chip on an item. */
  tags: readonly TagRow[]
}) {
  const t = useTranslations('composer.tagsView')
  const words = useTranslations('composer.tags')
  const preview = useTranslations('publish.previewDialog')
  const uiLocale = useLocale()
  const [draft, setDraft] = useState<Draft>({ state: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const [chosen, setChosen] = useState<{ tags: Set<string>; dietary: Set<string> }>(() => ({
    tags: new Set(),
    dietary: new Set(),
  }))
  const body = useRef<HTMLDivElement>(null)
  const hintId = useId()

  // Built again each time it opens: the menu may have changed since last time.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` only restarts the load
  useEffect(() => {
    if (!open) return
    let cancelled = false
    setDraft({ state: 'loading' })
    setChosen({ tags: new Set(), dietary: new Set() })
    previewDraftAction({ venueId, ...(menuId === null ? {} : { menuId }) }).then(
      (result) => {
        if (cancelled) return
        setDraft(
          result.ok
            ? { state: 'ready', snapshot: result.snapshot, overlay: result.overlay }
            : { state: 'error', error: result.error },
        )
      },
      () => {
        if (!cancelled) setDraft({ state: 'error', error: 'failed' })
      },
    )
    return () => {
      cancelled = true
    }
  }, [open, venueId, menuId, attempt])

  const view = useMemo(() => {
    if (draft.state !== 'ready') return null
    return previewViewOf({
      snapshot: draft.snapshot,
      overlay: draft.overlay,
      locale: previewLocaleOf(draft.snapshot, isAdminLocale(uiLocale) ? uiLocale : 'bg'),
      now: new Date(),
      manifest: faceEntry(undefined).manifest,
      services: false,
    })
  }, [draft, uiLocale])

  const items = view === null ? [] : itemsOf(view.sections)
  const hits = items.filter((item) => matchesFilters(item, chosen))
  const filtering = chosen.tags.size > 0 || chosen.dietary.size > 0
  const colorOf = new Map<string, TagRow['color']>(venueTags.map((tag) => [tag.id, tag.color]))

  function clear() {
    setChosen({ tags: new Set(), dietary: new Set() })
    // The button goes with the last choice: the first choice takes the focus.
    body.current?.querySelector<HTMLElement>('[data-filter-choice]')?.focus()
  }

  const group = (
    heading: string,
    hint: string,
    options: readonly { key: string; label: string }[],
    set: ReadonlySet<string>,
    change: (key: string) => void,
  ) =>
    options.length === 0 ? null : (
      <fieldset
        aria-describedby={`${hintId}-${options[0]?.key}`}
        className="m-0 grid min-w-0 gap-2 border-0 p-0"
      >
        <legend className="text-sm font-semibold">{heading}</legend>
        <p id={`${hintId}-${options[0]?.key}`} className="text-sm text-muted-foreground">
          {hint}
        </p>
        <div className="flex flex-wrap gap-2">
          {options.map((option) => (
            <Button
              key={option.key}
              type="button"
              variant={set.has(option.key) ? 'default' : 'outline'}
              size="sm"
              className="h-auto min-h-8 max-w-full whitespace-normal break-words phone:min-h-11"
              aria-pressed={set.has(option.key)}
              onClick={() => change(option.key)}
              data-filter-choice
            >
              {option.label}
            </Button>
          ))}
        </div>
      </fieldset>
    )

  return (
    <ResponsiveSheet
      open={open}
      onOpenChange={onOpenChange}
      testId="filter-try-sheet"
      sheetClassName="sm:max-w-md"
      title={t('seeAsGuest')}
      description={t('trySub')}
    >
      <div ref={body} className="min-h-0 flex-1 overflow-y-auto p-4">
        {draft.state === 'loading' ? (
          <p role="status" className="py-12 text-center text-sm text-muted-foreground">
            {preview('loading')}
          </p>
        ) : draft.state === 'error' ? (
          <div className="grid justify-items-center gap-3 py-12 text-center text-sm">
            <p role="alert">{preview(draft.error)}</p>
            {draft.error === 'failed' ? (
              <Button type="button" variant="outline" onClick={() => setAttempt((n) => n + 1)}>
                {preview('retry')}
              </Button>
            ) : null}
          </div>
        ) : view === null ? null : (
          <div className="grid gap-5">
            {view.filters.tags.length === 0 && view.filters.dietary.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t('noneOffered')}</p>
            ) : null}
            {group(
              words('title'),
              t('tagsAny'),
              view.filters.tags.map((tag) => ({ key: tag.id, label: tag.label.text })),
              chosen.tags,
              (key) => setChosen((now) => ({ ...now, tags: toggled(now.tags, key) })),
            )}
            {group(
              t('diet'),
              t('dietAll'),
              view.filters.dietary.map((entry) => ({ key: entry.code, label: entry.label.text })),
              chosen.dietary,
              (key) => setChosen((now) => ({ ...now, dietary: toggled(now.dietary, key) })),
            )}
            <div className="grid gap-2">
              <div className="flex min-h-11 flex-wrap items-center justify-between gap-2">
                <p className="text-sm font-semibold" role="status" data-testid="filter-try-count">
                  {words('usedBy', { count: hits.length })}
                </p>
                {filtering ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={clear}
                    data-testid="filter-try-clear"
                  >
                    {t('clear')}
                  </Button>
                ) : null}
              </div>
              {hits.length === 0 ? (
                <p className="text-sm text-muted-foreground">{t('noMatches')}</p>
              ) : (
                <ul className="grid gap-2" data-testid="filter-try-items">
                  {hits.map((item) => (
                    <li key={item.id} className="grid gap-1 rounded-md border px-3 py-2">
                      <span className="flex justify-between gap-3">
                        <span className="min-w-0 break-words text-sm font-medium">
                          {item.name.text}
                        </span>
                        <span className="shrink-0 text-sm text-muted-foreground">
                          {item.price?.text}
                        </span>
                      </span>
                      {item.tags.length === 0 ? null : (
                        <span className="flex flex-wrap gap-1">
                          {item.tags.map((tag) => (
                            <TagChip key={tag.id} color={colorOf.get(tag.id) ?? 'muted'}>
                              {tag.label.text}
                            </TagChip>
                          ))}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}
      </div>
    </ResponsiveSheet>
  )
}
