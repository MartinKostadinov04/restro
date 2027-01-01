'use client'

// What the Studio's lists (tags, attributes) share when they write: the change shows at once, a
// refusal rolls it back with a toast, and a reversible write offers Undo, which writes the inverse
// only while the thing still stands as the change left it (operational-screens.md, Undo).
import { useTranslations } from 'next-intl'
import { useEffect, useOptimistic, useRef, useTransition } from 'react'
import { toast } from 'sonner'

import { STAYS } from '@/service/use-settings-run'

import type { ActionResult } from './action-result'

export interface Undo<Data, Op> {
  readonly id: string
  readonly text: string
  readonly op: Op
  readonly write: () => Promise<ActionResult>
  /** True while the thing still stands as the change left it. */
  readonly stillCurrent: (now: Data) => boolean
}

/** Equal whatever order the database gave a name's languages back in. */
export function sameValue(a: unknown, b: unknown): boolean {
  const flat = (value: unknown) =>
    typeof value === 'object' && value !== null ? Object.entries(value).sort() : value
  return JSON.stringify(flat(a)) === JSON.stringify(flat(b))
}

/** A control that removed itself must not leave focus on the page's body. */
export function rescueFocus(find: () => HTMLElement | null | undefined) {
  setTimeout(() => {
    const active = document.activeElement
    if (active === null || active === document.body || !active.isConnected) find()?.focus()
  })
}

export function useUndoable<Data, Op>(serverData: Data, reducer: (data: Data, op: Op) => Data) {
  const t = useTranslations('composer')
  const toasts = useTranslations('songs.toasts')
  const [data, applyOptimistic] = useOptimistic(serverData, reducer)
  const [, startTransition] = useTransition()
  const latest = useRef(data)
  latest.current = data
  // An Undo checks what is on screen, so its toast goes when the view does.
  const undoIds = useRef(new Set<string>())
  useEffect(
    () => () => {
      for (const id of undoIds.current) toast.dismiss(id)
    },
    [],
  )

  function mutate(op: Op, write: () => Promise<ActionResult>, after?: () => void) {
    return new Promise<boolean>((resolve) => {
      startTransition(async () => {
        applyOptimistic(op)
        let result: ActionResult
        try {
          result = await write()
        } catch {
          result = { ok: false, error: 'failed' }
        }
        if (!result.ok) toast.error(t(`errors.${result.error}`, { source: '' }), STAYS)
        else after?.()
        resolve(result.ok)
      })
    })
  }

  function offerUndo(undo: Undo<Data, Op>) {
    undoIds.current.add(undo.id)
    toast.success(undo.text, {
      id: undo.id,
      action: {
        label: toasts('undo'),
        onClick: () => {
          if (!undo.stillCurrent(latest.current)) {
            toast.error(t('errors.stale'), STAYS)
            return
          }
          void mutate(undo.op, undo.write)
        },
      },
    })
  }

  return { data, mutate, offerUndo }
}
