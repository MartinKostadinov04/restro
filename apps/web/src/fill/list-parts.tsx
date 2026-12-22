'use client'

// The pieces the groups of steps 2 and 3 share (D208): the line that says who chose, and showing
// 20 of a long group with "Show all", focus on the first one that appears.
import { useTranslations } from 'next-intl'
import { useLayoutEffect, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

import type { FillRowTag } from './draft'

/** How many of a long group are shown before "Show all". */
export const SHOWN = 20

/** Who chose: Restro, the person, or nobody yet. */
export function ChoiceTag({ id, tag }: { id: string; tag: FillRowTag }) {
  const t = useTranslations('fill')
  return (
    <p
      id={id}
      className={cn(
        'mt-1 text-xs',
        tag === 'unsure' || tag === 'unknown'
          ? 'font-semibold text-warning'
          : tag === 'chosen'
            ? 'text-success'
            : 'text-muted-foreground',
      )}
    >
      {t(tag)}
    </p>
  )
}

/**
 * The first 20 of a group, and the one just used wherever it moved, so the focus never loses its
 * control. `controlOf` names the control of an entry by its id.
 */
export function useShowAll<T>(
  entries: readonly T[],
  controlOf: (entry: T) => string,
  keep?: (entry: T) => boolean,
) {
  const [all, setAll] = useState(false)
  const focus = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (focus.current === null) return
    document.getElementById(focus.current)?.focus()
    focus.current = null
  })
  const shown = all ? entries : entries.filter((entry, at) => at < SHOWN || keep?.(entry) === true)
  const expand = () => {
    const first = entries.find((entry) => !shown.includes(entry))
    focus.current = first === undefined ? null : controlOf(first)
    setAll(true)
  }
  return { shown, hidden: entries.length - shown.length, expand }
}

export function ShowAll({ count, onClick }: { count: number; onClick: () => void }) {
  const t = useTranslations('fill')
  return (
    <Button type="button" variant="outline" className="mt-2 scroll-mb-32" onClick={onClick}>
      {t('showAll', { count })}
    </Button>
  )
}
