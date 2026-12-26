'use client'

// The strip above an item list (brief S3-06): "select all" for the items the list shows now.
import type { NodeId } from '@restro/core'
import { useTranslations } from 'next-intl'
import { useEffect, useRef } from 'react'

import { useComposer } from './composer-context'

export function ItemToolbar({
  visibleIds,
}: {
  /** The items the list shows now (narrowed or not). */
  visibleIds: readonly NodeId[]
}) {
  const t = useTranslations('composer.toolbar')
  const { canEdit, payFirstDefault, selected, selectItems } = useComposer()
  const checkbox = useRef<HTMLInputElement>(null)
  const tickedHere = visibleIds.filter((id) => selected.has(id)).length
  const all = visibleIds.length > 0 && tickedHere === visibleIds.length

  // A checkbox's "some" state is a property, not an attribute.
  useEffect(() => {
    if (checkbox.current) checkbox.current.indeterminate = tickedHere > 0 && !all
  }, [tickedHere, all])

  // Ticking leads only to setting how several items are paid (D217): not for a member, who changes
  // nothing (RR-70), nor where that can't be set.
  if (!canEdit || payFirstDefault === null) return null
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2" data-testid="item-toolbar">
      <label className="flex items-center gap-2 text-sm text-muted-foreground phone:gap-0">
        {/* A native checkbox takes no pseudo-element: on a phone it sits in a 44 px box, as in an item row (D123). */}
        <span className="flex shrink-0 items-center justify-center phone:size-11">
          <input
            ref={checkbox}
            type="checkbox"
            className="size-4 accent-primary"
            checked={all}
            disabled={visibleIds.length === 0}
            onChange={() => selectItems(visibleIds, !all)}
            data-testid="select-all"
          />
        </span>
        {t('selectAll')}
      </label>
    </div>
  )
}
