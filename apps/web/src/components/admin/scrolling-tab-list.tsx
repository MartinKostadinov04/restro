'use client'

// A row of views that scrolls sideways (#464, K8): on a phone the choices are always in sight, not
// behind a dropdown. A row wider than its box is cut off mid-label at the edge it goes on past, with
// a fade there as the cue that it scrolls; the open view is kept in sight (scrolled to when it
// changes, and on first drawing); the arrow keys move between the views (Radix's roving focus, and
// the browser keeps the focused one in view, clear of the fade by `scroll-px`). A view keeps its own
// text's width: the row scrolls, it never squeezes the labels into one another (#1368).
import { type ComponentProps, useCallback, useEffect, useRef, useState } from 'react'

import { TabsList } from '@/components/ui/tabs'
import { cn } from '@/lib/utils'

/** How far from an edge counts as at the edge, in px (sub-pixel scrolling). */
const EDGE = 2

export function ScrollingTabList({
  current,
  className,
  children,
  ...props
}: ComponentProps<typeof TabsList> & {
  /** The open view's value: the row scrolls it into sight when it changes. */
  current: string
}) {
  const listRef = useRef<HTMLDivElement>(null)
  const [more, setMore] = useState({ before: false, after: false })

  const measure = useCallback(() => {
    const list = listRef.current
    if (list === null) return
    const before = list.scrollLeft > EDGE
    const after = list.scrollLeft + list.clientWidth < list.scrollWidth - EDGE
    setMore((was) => (was.before === before && was.after === after ? was : { before, after }))
  }, [])

  // Keep the open view in sight: when it changes (or the row first appears), scroll the row (never
  // the page) until it is whole and clear of the fades.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `current` is the trigger, not an input
  useEffect(() => {
    const list = listRef.current
    const active = list?.querySelector<HTMLElement>('[role=tab][data-state=active]')
    if (list && active) {
      const margin = 32
      const left = active.offsetLeft - margin
      const right = active.offsetLeft + active.offsetWidth + margin
      if (left < list.scrollLeft) list.scrollLeft = Math.max(0, left)
      else if (right > list.scrollLeft + list.clientWidth)
        list.scrollLeft = right - list.clientWidth
    }
    measure()
  }, [current, measure])

  useEffect(() => {
    const list = listRef.current
    if (list === null || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(list)
    return () => observer.disconnect()
  }, [measure])

  return (
    <div className="relative max-w-full" data-testid="scrolling-tab-row">
      <TabsList
        ref={listRef}
        onScroll={measure}
        className={cn(
          'relative max-w-full justify-start overflow-x-auto overflow-y-hidden scroll-px-8 [scrollbar-width:none] group-data-[orientation=horizontal]/tabs:h-auto [&::-webkit-scrollbar]:hidden *:min-h-8 *:flex-none',
          className,
        )}
        {...props}
      >
        {children}
      </TabsList>
      {/* The cue: the label at the edge fades out under it. It takes no taps. */}
      <span
        aria-hidden
        data-edge="before"
        data-visible={more.before}
        className="pointer-events-none absolute inset-y-0 left-0 w-8 rounded-l-lg bg-gradient-to-r from-muted to-transparent opacity-0 transition-opacity data-[visible=true]:opacity-100"
      />
      <span
        aria-hidden
        data-edge="after"
        data-visible={more.after}
        className="pointer-events-none absolute inset-y-0 right-0 w-8 rounded-r-lg bg-gradient-to-l from-muted to-transparent opacity-0 transition-opacity data-[visible=true]:opacity-100"
      />
    </div>
  )
}
