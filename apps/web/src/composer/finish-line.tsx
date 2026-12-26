'use client'

// The line under a section's head (#1366, D217): how many items it holds, then one link per kind
// of thing left to finish, each with its count, and for a section without a language a link to the
// names panel. A kind narrows the list to its items; pressed again it shows all. A control that
// goes hands its focus to another one of this line.
import type { Locale } from '@restro/core'
import { useLocale, useTranslations } from 'next-intl'
import { type RefObject, useEffect, useRef } from 'react'

import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

import { useComposer } from './composer-context'
import { languageName } from './item-sheet-support'
import { type FinishKind, languageOfKind } from './to-finish'

/** The languages a section has no title in, and how to open the panel that gives it one. */
export interface Lacking {
  readonly locales: readonly Locale[]
  readonly open: () => void
}

const linkClass =
  'h-auto min-h-8 whitespace-normal px-2 py-1 text-left font-normal text-foreground underline decoration-ring underline-offset-4 phone:min-h-11'

export function FinishLine({
  lineRef,
  total,
  kinds,
  narrowed,
  onNarrow,
  lacking,
}: {
  lineRef: RefObject<HTMLElement | null>
  total: number
  /** The kinds to show, in order; the pressed one stays with 0 until it is pressed again. */
  kinds: readonly { kind: FinishKind; count: number }[]
  narrowed: FinishKind | null
  onNarrow: (kind: FinishKind | null) => void
  lacking: Lacking | null
}) {
  const t = useTranslations('composer')
  const { view } = useComposer()
  const uiLanguage = useLocale()
  const focused = useRef<Element | null>(null)
  const shape = `${kinds.map((entry) => entry.kind).join(' ')} ${lacking?.locales.join(' ') ?? ''}`

  // A link that went with the focus on it (nothing left, or the language filled in).
  // biome-ignore lint/correctness/useExhaustiveDependencies: `shape` is when a link can go
  useEffect(() => {
    const line = lineRef.current
    if (!line || !focused.current || focused.current.isConnected) return
    if (document.activeElement !== document.body) return
    ;(line.querySelector<HTMLElement>('button') ?? line).focus()
  }, [shape, lineRef])

  const label = (kind: FinishKind, count: number) => {
    const locale = languageOfKind(kind)
    if (locale) {
      return t('todo.translation', { count, language: languageName(locale, uiLanguage) })
    }
    return t(`todo.${kind as 'changed' | 'allergens' | 'ownname'}`, {
      count,
      source: view.tillLabel,
    })
  }
  const first = lacking?.locales[0]

  return (
    <section
      ref={lineRef}
      aria-label={t('todo.label')}
      tabIndex={-1}
      className="flex w-full flex-wrap items-center gap-x-1 gap-y-1 rounded-md text-sm text-muted-foreground focus-visible:ring-[3px] focus-visible:ring-ring focus-visible:outline-none"
      data-testid="finish-line"
      onFocus={(event) => {
        focused.current = event.target
      }}
      onBlur={(event) => {
        // A removed node blurs to nowhere: only a move elsewhere gives the focus up.
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) {
          focused.current = null
        }
      }}
    >
      <span data-testid="finish-count">
        {total === 0 ? t('todo.none') : t('itemCount', { count: total })}
        {kinds.length > 0 || first ? ` · ${t('todo.label')}` : null}
      </span>
      {kinds.map(({ kind, count }) => (
        <Button
          key={kind}
          type="button"
          variant="ghost"
          size="sm"
          className={cn(
            linkClass,
            kind === 'changed' && 'font-semibold',
            narrowed === kind &&
              'bg-primary text-primary-foreground no-underline hover:bg-primary/90 hover:text-primary-foreground',
          )}
          aria-pressed={narrowed === kind}
          onClick={() => onNarrow(narrowed === kind ? null : kind)}
          data-testid="finish-kind"
          data-kind={kind}
        >
          {kind === 'changed' ? (
            <span className="size-1.5 shrink-0 rounded-full bg-warning" aria-hidden />
          ) : null}
          {label(kind, count)}
        </Button>
      ))}
      {lacking && first ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={linkClass}
          onClick={lacking.open}
          data-testid="finish-title"
        >
          {lacking.locales.length === 1
            ? t('todo.titleWithout', { language: languageName(first, uiLanguage) })
            : t('todo.titleWithoutMany', { count: lacking.locales.length })}
        </Button>
      ) : null}
    </section>
  )
}
