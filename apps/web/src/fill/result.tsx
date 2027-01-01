'use client'

// What a Save did (D208), from the server's answers, never from the preview: how many items
// and sections were written, which were left out and why, and Undo.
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
  /** How many items and sections the upload has. */
  total: number
  /** The items left out before sending, their picture not being ready. */
  heldBack: readonly string[]
  undo: UndoState | undefined
  studioHref: string
  onUndo: () => void
  onAnother: () => void
}) {
  const t = useTranslations('fill')
  const tOwner = useTranslations('ownerSettings')
  const { saved, savedSections } = summary
  const sections = savedSections > 0 ? ` · ${t('sections', { count: savedSections })}` : ''
  const some = saved + savedSections > 0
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
        {saved === 0 && savedSections > 0 ? tOwner('st_saved') : t('saved', { count: saved })}
        {sections}
      </h2>
      {some && undo?.status !== 'done' && undo?.status !== 'already' ? (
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
      {summary.notAllowed.map((itemId) => (
        <p key={itemId} className="text-sm text-warning">
          {nameOf(itemId)}: {t('notAllowed')}
        </p>
      ))}
      {summary.archivedTags.map((word) => (
        <p key={word} className="text-sm text-warning">
          {word}: {t('tagArchived')}
        </p>
      ))}
      {summary.emptied.map((name) => (
        <p key={name} className="text-sm text-warning">
          {t('attributeStays', { name })}
        </p>
      ))}
      {some ? <Undo state={undo} total={total} onUndo={onUndo} /> : null}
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
