'use client'

// What a Save did (D208), from the server's answers, never from the preview: how many items were
// written, which were left out and why, and Undo.
import { useTranslations } from 'next-intl'
import { useEffect, useRef } from 'react'

import { Button } from '@/components/ui/button'

import type { SaveSummary, UndoState } from './run'
import { Undo } from './undo'

export function Result({
  summary,
  nameOf,
  total,
  heldBack,
  undo,
  studioHref,
  onUndo,
  onAnother,
}: {
  summary: SaveSummary
  nameOf: (itemId: string) => string
  /** How many items the upload has. */
  total: number
  /** The items left out before sending, their picture not being ready. */
  heldBack: readonly string[]
  undo: UndoState | undefined
  studioHref: string
  onUndo: () => void
  onAnother: () => void
}) {
  const t = useTranslations('fill')
  const heading = useRef<HTMLHeadingElement>(null)
  // The bar with Save is gone: the focus goes to what it did.
  useEffect(() => heading.current?.focus(), [])
  const left = [
    ['changedSince', summary.changed],
    ['itemGone', summary.gone],
    ['itemRefused', summary.refused],
    ['leftForPicture', [...heldBack, ...summary.notReady]],
  ] as const

  return (
    <section
      aria-labelledby="fill-saved"
      className="space-y-3 rounded-lg border bg-card p-4 [overflow-wrap:anywhere]"
      data-testid="fill-result"
    >
      <h2 id="fill-saved" ref={heading} tabIndex={-1} className="text-base font-semibold">
        {t('saved', { count: summary.saved })}
      </h2>
      {summary.saved > 0 && undo?.status !== 'done' && undo?.status !== 'already' ? (
        <p className="text-sm text-muted-foreground">{t('publishAfter')}</p>
      ) : null}
      {summary.closed ? <p className="text-sm text-warning">{t('uploadClosed')}</p> : null}
      {left.flatMap(([message, ids]) =>
        ids.map((itemId) => (
          <p key={itemId} className="text-sm text-warning">
            {t(message, { item: nameOf(itemId) })}
          </p>
        )),
      )}
      {summary.saved > 0 ? <Undo state={undo} total={total} onUndo={onUndo} /> : null}
      <div className="flex flex-wrap gap-2 pt-2">
        <Button type="button" variant="outline" onClick={onAnother}>
          {t('otherList')}
        </Button>
        {/* A full page load: the Studio reads the menu again. */}
        <Button asChild variant="ghost">
          <a href={studioHref}>{t('back')}</a>
        </Button>
      </div>
    </section>
  )
}
