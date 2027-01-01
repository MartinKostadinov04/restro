'use client'

// Undoing an upload (D208): its button, and what the server's answers say came back.
import { useTranslations } from 'next-intl'
import { useEffect, useRef } from 'react'

import { Button } from '@/components/ui/button'

import type { UndoState } from './run'

/**
 * The button stays while the Undo can still be pressed: after one that stopped halfway, pressing
 * it again goes on. `total` is how many items and sections the upload has.
 */
export function Undo({
  state,
  total,
  describedBy,
  onUndo,
}: {
  state: UndoState | undefined
  total: number
  describedBy?: string
  onUndo: () => void
}) {
  const t = useTranslations('fill')
  const status = state?.status
  const over = status === 'done' || status === 'already'
  const said = useRef<HTMLParagraphElement>(null)
  // The button goes when there is nothing left this person may undo: the focus it had goes to what was done.
  useEffect(() => {
    if (over && document.activeElement === document.body) said.current?.focus()
  }, [over])
  const named = (left: UndoState['left'] | undefined) =>
    [...(left ?? [])].filter(([, name]) => name !== undefined)
  const names = named(state?.left).map(([, name]) => name)
  const notAllowed = named(state?.notAllowed)
  const { restored = 0, restoredSections = 0 } = state ?? {}
  const emptied = status === 'done' ? (state?.emptied ?? []) : []
  const stays = (state?.left.size ?? 0) + (state?.notAllowed.size ?? 0) > 0
  // The sections after the items, or alone when no item came back.
  const all = [
    ...(restored > 0 || restoredSections === 0 ? [t('undone', { count: restored })] : []),
    ...(restoredSections > 0
      ? [`${t('uploadUndone')} · ${t('sections', { count: restoredSections })}`]
      : []),
  ].join(' ')
  // Numbers would promise too much: an item that came back may have kept something of the upload.
  const done = stays && restored + restoredSections > 0 ? t('undonePart') : all

  return (
    <div className="flex flex-col items-start gap-2" data-testid="fill-undo">
      {over ? null : (
        <Button
          type="button"
          variant="outline"
          aria-describedby={describedBy}
          // Not `disabled`, which drops the focus: a press while it runs does nothing.
          aria-disabled={status === 'running' || undefined}
          onClick={status === 'running' ? undefined : onUndo}
        >
          {t('undo')}
        </Button>
      )}
      <p ref={said} role="status" tabIndex={-1} className="text-sm empty:hidden">
        {status === 'running'
          ? t('undoing', { done: Math.min(state?.handled ?? 0, total), total })
          : status === 'done'
            ? done
            : status === 'already'
              ? t('alreadyUndone')
              : ''}
      </p>
      {names.length > 0 && status !== 'running' ? (
        <p className="text-sm [overflow-wrap:anywhere]">
          {t('leftAlone', { items: names.join(', ') })}
        </p>
      ) : null}
      {status === 'running'
        ? null
        : notAllowed.map(([itemId, name]) => (
            <p key={itemId} className="text-sm [overflow-wrap:anywhere]">
              {name}: {t('notAllowed')}
            </p>
          ))}
      {emptied.map((name) => (
        <p key={name} className="text-sm [overflow-wrap:anywhere]">
          {t('attributeStays', { name })}
        </p>
      ))}
      {status === 'failed' ? (
        <p role="alert" className="text-sm text-destructive">
          {t('undoFailed')}
        </p>
      ) : null}
    </div>
  )
}
