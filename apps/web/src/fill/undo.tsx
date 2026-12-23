'use client'

// Undoing an upload (D208): its button, and what the server's answers say came back.
import { useTranslations } from 'next-intl'
import { useEffect, useRef } from 'react'

import { Button } from '@/components/ui/button'

import type { UndoState } from './run'

/**
 * The button stays while the Undo can still be pressed: after one that stopped halfway, pressing
 * it again goes on. `total` is how many items the upload has.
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
  // The button goes when there is nothing left to undo: the focus it had goes to what was done.
  useEffect(() => {
    if (over && document.activeElement === document.body) said.current?.focus()
  }, [over])
  const names = [...(state?.left.values() ?? [])].filter((name) => name !== undefined)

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
            ? t('undone', { count: state?.restored ?? 0 })
            : status === 'already'
              ? t('alreadyUndone')
              : ''}
      </p>
      {names.length > 0 && status !== 'running' ? (
        <p className="text-sm [overflow-wrap:anywhere]">
          {t('leftAlone', { items: names.join(', ') })}
        </p>
      ) : null}
      {status === 'failed' ? (
        <p role="alert" className="text-sm text-destructive">
          {t('undoFailed')}
        </p>
      ) : null}
    </div>
  )
}
