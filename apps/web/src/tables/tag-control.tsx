'use client'

// The three-way control of a table's tag (D194 §2): Not assigned, Guest, Payment, three buttons of
// which the set one is pressed. One tap sets it.
// A person who may not tag (no `settings.payment_tables`) reads the tag as a badge. The row's New
// badge is not part of it.
import { useTranslations } from 'next-intl'

import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'
import type { TableTagView } from '@/server/tables/view'

const TAGS: readonly TableTagView[] = ['not_assigned', 'guest', 'payment']

export function TagControl({
  tag,
  name,
  disabled,
  canTag,
  onChoose,
  onSame,
}: {
  tag: TableTagView
  /** The bare number or name, for a language that puts "маса" before it. */
  name: string
  disabled: boolean
  canTag: boolean
  onChoose: (tag: TableTagView) => void
  /** The tag already set was pressed: nothing changes, but it is a button on the row (New clears). */
  onSame?: () => void
}) {
  const t = useTranslations('tables')
  if (!canTag) {
    return (
      <Badge variant={tag === 'guest' ? 'success' : 'outline'} data-testid="tag-badge">
        {t(`manager.tag.${tag}`)}
      </Badge>
    )
  }
  return (
    <fieldset
      aria-label={t('manager.tagLabel', { name })}
      className="inline-flex shrink-0 rounded-md border bg-muted/40 p-0.5"
      data-tag-control
      data-testid="tag-control"
    >
      {TAGS.map((value) => {
        const checked = value === tag
        return (
          <button
            key={value}
            type="button"
            aria-pressed={checked}
            disabled={disabled}
            onClick={() => {
              if (checked) onSame?.()
              else onChoose(value)
            }}
            data-testid={`tag-${value}`}
            className={cn(
              'tap-area rounded-[5px] px-2.5 py-1 text-xs font-medium whitespace-nowrap outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring disabled:opacity-50 phone:min-h-11',
              checked
                ? 'bg-background text-foreground shadow-xs'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {t(`manager.tag.${value}`)}
          </button>
        )
      })}
    </fieldset>
  )
}
