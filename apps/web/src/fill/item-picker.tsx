'use client'

// Choosing an item, or a section, of the menu (D208): a list that can be searched, not a Select, which would hold
// every item once per row. The WAI-ARIA combobox of `reservations/guest-suggest.tsx`, in a popover:
// the search box keeps the focus, the arrow keys move the highlight, Enter takes it, Escape closes,
// and the focus returns to the button that opened it.
import { ChevronsUpDownIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useId, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'

import type { FillListItem } from './rows'

/** What is chosen from: the items of the menu, or its sections. */
export type PickerItem = Pick<FillListItem, 'code' | 'name' | 'names' | 'section' | 'price'>

const fold = (text: string) => text.normalize('NFC').toLowerCase().trim()

/** The items with `query` in one of their names. */
export function itemsFound(items: readonly PickerItem[], query: string): PickerItem[] {
  const wanted = fold(query)
  return items.filter(
    (item) => wanted === '' || item.names.some((name) => fold(name).includes(wanted)),
  )
}

export function ItemPicker({
  id,
  labelledBy,
  label,
  describedBy,
  items,
  value,
  placeholder,
  allowNone = false,
  noneFound,
  onChoose,
}: {
  id: string
  /** The element that names what is being chosen (a row's own text). */
  labelledBy?: string
  /** Or the name itself, when nothing on the screen says it. */
  label?: string
  /** The line under the control that says who chose. */
  describedBy?: string
  items: readonly PickerItem[]
  value: string | null
  /** Shown while no item is chosen. */
  placeholder: string
  /** "Not used" is one of the choices. */
  allowNone?: boolean
  /** Said when nothing has the searched name; else that no item has. */
  noneFound?: string
  onChoose: (itemId: string | null) => void
}) {
  const t = useTranslations('fill')
  const listId = useId()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)

  const chosen = items.find((item) => item.code === value)
  const found = open ? itemsFound(items, query) : []
  const options: (PickerItem | null)[] = allowNone && query === '' ? [null, ...found] : found
  const optionId = (at: number) => `${listId}-${at}`

  function show(next: boolean) {
    setOpen(next)
    setQuery('')
    // It opens on the item chosen now, so Enter alone changes nothing.
    const at = items.findIndex((item) => item.code === value)
    setActive(at < 0 ? 0 : at + (allowNone ? 1 : 0))
  }
  function take(at: number) {
    const option = options[at]
    if (option === undefined) return
    show(false)
    onChoose(option?.code ?? null)
  }
  function move(at: number) {
    setActive(at)
    document.getElementById(optionId(at))?.scrollIntoView({ block: 'nearest' })
  }

  return (
    <Popover open={open} onOpenChange={show}>
      <PopoverTrigger asChild>
        <Button
          id={id}
          type="button"
          variant="outline"
          aria-label={label === undefined ? undefined : `${label}: ${chosen?.name ?? placeholder}`}
          aria-labelledby={labelledBy === undefined ? undefined : `${labelledBy} ${id}-value`}
          aria-describedby={describedBy}
          className="h-auto min-h-9 w-full min-w-0 scroll-mb-32 justify-between py-1.5 whitespace-normal phone:h-auto phone:min-h-11"
        >
          <span
            id={`${id}-value`}
            className={cn(
              'min-w-0 text-left [overflow-wrap:anywhere]',
              chosen === undefined && 'text-muted-foreground',
            )}
          >
            {chosen?.name ?? placeholder}
          </span>
          <ChevronsUpDownIcon aria-hidden className="opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-[min(20rem,calc(100vw-2rem))] p-2"
        onOpenAutoFocus={() => move(active)}
      >
        <Input
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={options.length > 0 ? optionId(active) : undefined}
          aria-label={t('search')}
          placeholder={t('search')}
          autoComplete="off"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            setActive(0)
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' && options.length > 0) {
              event.preventDefault()
              move((active + 1) % options.length)
            } else if (event.key === 'ArrowUp' && options.length > 0) {
              event.preventDefault()
              move(active <= 0 ? options.length - 1 : active - 1)
            } else if (event.key === 'Enter') {
              event.preventDefault()
              take(active)
            }
          }}
        />
        <div
          id={listId}
          role="listbox"
          aria-label={t('search')}
          className="mt-2 max-h-64 overflow-y-auto"
        >
          {options.map((item, at) => (
            <div
              key={item?.code ?? ''}
              id={optionId(at)}
              role="option"
              tabIndex={-1}
              aria-selected={at === active}
              className={cn(
                'flex min-h-11 cursor-pointer flex-col justify-center rounded-sm px-2 py-1.5 text-sm',
                at === active && 'bg-accent text-accent-foreground',
              )}
              // The search box keeps the focus: a tap picks without blurring it first.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => take(at)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  take(at)
                }
              }}
            >
              <span className="[overflow-wrap:anywhere]">{item?.name ?? t('notUsed')}</span>
              {/* What tells two items of one name apart. */}
              {item === null ? null : (
                <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                  {[item.section, item.price].filter(Boolean).join(' · ')}
                </span>
              )}
            </div>
          ))}
        </div>
        {found.length === 0 ? (
          <p role="status" className="px-2 py-1.5 text-sm text-muted-foreground">
            {noneFound ?? t('noItem')}
          </p>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}
