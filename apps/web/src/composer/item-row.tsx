'use client'

import { Draggable } from '@hello-pangea/dnd'
// One item in a section's list (or in Unsorted): a drag handle, the name (opens the item sheet),
// the price, the shown-to-guests switch and the "more" menu. The switch shows whether
// guests see the item now (./truth.ts); when something other than the owner's own choice keeps it
// off it cannot be pressed, and one line under the name says why. A row carries no badge (#1366):
// what is left to finish is the line over the list, and the rest is in the item's panel. On a phone
// the price stands under the name, and the two of them open the item.
import { formatMoney, type NodeId } from '@restro/core'
import { GripVerticalIcon, PencilIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useEffect, useId, useRef } from 'react'

import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { useIsMobile } from '@/hooks/use-mobile'
import { mayRename } from '@/lib/held'
import { cn } from '@/lib/utils'

import { useComposer } from './composer-context'
import { itemName } from './labels'
import { useReasonText } from './reason-text'
import { RenameField, useFocusAfterRename } from './rename-field'
import { ItemMenu } from './row-menus'
import { itemSwitch } from './truth'

export function ItemRow({
  itemId,
  sectionId,
  index,
  folded = false,
}: {
  itemId: NodeId
  /** The section whose list this row is in; `null` in Unsorted. */
  sectionId: NodeId | null
  index: number
  /** The row is in a section the POS dropped: the head says why, once, and nothing is dragged. */
  folded?: boolean
}) {
  const t = useTranslations('composer')
  const {
    view,
    locale,
    can,
    openItem,
    toggleItemHidden,
    setSoldOut,
    selected,
    toggleSelected,
    narrowed,
    hasTill,
    renaming,
    startRename,
    renameItem,
    languages,
  } = useComposer()
  const pencil = useFocusAfterRename(renaming?.kind === 'item' && renaming.id === itemId)
  const reasonText = useReasonText()
  const reasonId = useId()
  const nameId = useId()
  const priceId = useId()
  const phone = useIsMobile()
  // The row "Back on sale" was pressed in: the button goes with the mark, and takes focus with it.
  const pressedIn = useRef<Element | null>(null)
  const soldOut = view.items[itemId]?.soldOutTonight === true
  useEffect(() => {
    const row = pressedIn.current
    if (!row || soldOut) return
    pressedIn.current = null
    if (document.activeElement !== document.body) return
    const next =
      row.querySelector<HTMLElement>('[data-testid="item-visible"]:not(:disabled)') ??
      row.querySelector<HTMLElement>('[data-testid="item-menu"]')
    next?.focus()
  }, [soldOut])
  const item = view.items[itemId]
  if (!item) return null
  const places = can('menu.item_place')
  // Ticking leads only to bulk changes: moving and the payment mode.
  const ticks = places || can('menu.item_pay_rule')
  const name = itemName(view, itemId, t('unnamedItem'))
  const shownSwitch = itemSwitch(item)
  const reason = folded ? null : shownSwitch.reason
  const isSelected = selected.has(itemId)
  const selecting = selected.size > 0
  const price = item.price
    ? formatMoney(item.price.amount_minor, item.price.currency, locale)
    : t('noPrice')
  // Items made by hand are renamed in place (D89); a till's item is named in its sheet.
  const renamable =
    mayRename(can, 'menu.item_name', languages, locale) && !hasTill && item.origin === 'owned'
  const editing = renamable && renaming?.kind === 'item' && renaming.id === itemId

  const reasonLine = reason ? (
    <div
      className={cn(
        'flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs break-words text-muted-foreground',
        // On a phone the column is too narrow for the button: the line takes the row's width.
        phone && 'order-last basis-full',
      )}
      data-testid="item-reason"
    >
      <span id={reasonId} className="min-w-0">
        {reasonText(reason, item)}
      </span>
      {reason.kind === 'soldOut' && can('menu.item_sold_out') ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 max-w-full shrink whitespace-normal phone:h-auto phone:min-h-11"
          onClick={(event) => {
            pressedIn.current = event.currentTarget.closest('li')
            setSoldOut([itemId], false)
          }}
          aria-label={t('soldOut.unmarkFor', { name })}
          data-testid="item-back-on-sale"
        >
          {t('soldOut.unmark')}
        </Button>
      ) : null}
    </div>
  ) : null

  return (
    // Reordering a narrowed list would compute its places from a partial list: off while narrowed.
    // No drag without `menu.item_place`.
    <Draggable
      draggableId={`item:${itemId}`}
      index={index}
      isDragDisabled={!places || folded || narrowed !== null}
    >
      {(drag, snapshot) => (
        <li
          ref={drag.innerRef}
          {...drag.draggableProps}
          data-testid="item-row"
          data-item-id={itemId}
          data-hidden-by={item.hiddenBy ?? undefined}
          data-selected={isSelected ? 'true' : undefined}
          className={cn(
            'group mb-2 flex items-center gap-2 rounded-lg border bg-card px-2 py-2 text-card-foreground shadow-xs sm:gap-3 sm:px-3',
            phone && 'flex-wrap',
            isSelected && 'border-primary bg-primary/5',
            snapshot.isDragging && 'shadow-lg ring-2 ring-ring',
          )}
        >
          {/* Ticking leads only to bulk changes, and dragging is a change: neither for a member. */}
          {ticks ? (
            <>
              {/* Shown on hover and focus (always on a touch screen, and once something is ticked). */}
              {/* A native checkbox takes no pseudo-element, so on a phone its label is the 44 px target (D123). */}
              <label className="flex shrink-0 items-center justify-center phone:size-11">
                <input
                  type="checkbox"
                  checked={isSelected}
                  onChange={() => toggleSelected(itemId)}
                  aria-label={t('selection.select', { name })}
                  data-testid="item-select"
                  className={cn(
                    'size-4 shrink-0 accent-primary focus-visible:opacity-100',
                    !isSelected &&
                      !selecting &&
                      'opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100',
                  )}
                />
              </label>
              {folded || !places ? null : (
                // A div, not a button: the library does not start a drag from an interactive element.
                // biome-ignore lint/a11y/useAriaPropsSupportedByRole: the handle props add role="button" and tabIndex
                <div
                  {...drag.dragHandleProps}
                  // Off while narrowed, so not shown.
                  hidden={narrowed !== null}
                  data-testid="item-drag"
                  aria-label={t('actions.dragItem', { name })}
                  className="flex size-8 shrink-0 cursor-grab items-center justify-center rounded-md phone:size-11 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring focus-visible:outline-none active:cursor-grabbing"
                >
                  <GripVerticalIcon className="size-4" aria-hidden />
                </div>
              )}
            </>
          ) : null}

          <div
            className={cn(
              'grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)] gap-1',
              !shownSwitch.on && 'opacity-70',
            )}
          >
            {editing ? (
              <RenameField
                initial={item.name}
                label={t('rename.itemLabel', { name })}
                onSave={(next) => renameItem(itemId, next)}
                onCancel={() => startRename(null)}
                testId="item-rename-field"
              />
            ) : (
              <div className="flex min-w-0 items-center gap-0.5">
                <button
                  type="button"
                  onClick={() => openItem(itemId)}
                  className={cn(
                    'tap-area min-w-0 rounded-sm text-left text-sm font-medium focus-visible:ring-[3px] focus-visible:ring-ring focus-visible:outline-none',
                    phone ? 'flex min-h-11 flex-1 flex-col justify-center' : 'hover:underline',
                  )}
                  data-testid="item-open"
                  // On a phone the price stands inside: the button keeps the name, and the price
                  // describes it.
                  aria-labelledby={phone ? nameId : undefined}
                  aria-describedby={phone ? priceId : undefined}
                >
                  <span
                    id={nameId}
                    // On a phone a name wraps rather than being cut to a few letters.
                    className={cn('block w-full', phone ? 'break-words' : 'truncate')}
                  >
                    {name}
                  </span>
                  {phone ? (
                    <span
                      id={priceId}
                      className="block font-normal tabular-nums text-muted-foreground"
                      data-testid="item-price"
                    >
                      {price}
                    </span>
                  ) : null}
                </button>
                {/* Not on a phone: it would leave the name no room. "…" has Rename. */}
                {renamable && !phone ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    ref={pencil}
                    className="size-7 shrink-0 text-muted-foreground opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                    aria-label={t('rename.item', { name })}
                    onClick={() => startRename({ kind: 'item', id: itemId })}
                    data-testid="item-rename-start"
                  >
                    <PencilIcon aria-hidden />
                  </Button>
                ) : null}
              </div>
            )}
            {phone ? null : reasonLine}
          </div>

          {phone ? null : (
            <span
              className="shrink-0 text-sm tabular-nums text-muted-foreground"
              data-testid="item-price"
            >
              {price}
            </span>
          )}

          {/* A person who may not edit reads the same truth and cannot press it. */}
          <Switch
            className="shrink-0"
            checked={shownSwitch.on}
            disabled={!can('menu.item_hide') || shownSwitch.blocked}
            onCheckedChange={() => toggleItemHidden(itemId)}
            aria-label={t('visibility.toggleItem', { name })}
            aria-describedby={reason ? reasonId : undefined}
            data-testid="item-visible"
          />

          {/* For a member it only opens the item, and marks sold out with that right. */}
          <ItemMenu
            itemId={itemId}
            sectionId={sectionId}
            // Where there is no pencil, a rename gives the focus back to "…".
            triggerRef={phone ? pencil : undefined}
          />
          {phone ? reasonLine : null}
        </li>
      )}
    </Draggable>
  )
}
