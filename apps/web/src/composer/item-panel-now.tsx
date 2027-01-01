'use client'

// The item panel as the composer opens it (#1369): what the composer knows about the item stands
// above the page. The switch and the sold-out button are the row's own, so they save at once with
// Undo; everything under them waits for Save. "…" also moves the item, as the row's menu does.
import type { NodeId } from '@restro/core'
import { BanIcon, Undo2Icon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useId } from 'react'

import { Button } from '@/components/ui/button'
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@/components/ui/dropdown-menu'
import { Switch } from '@/components/ui/switch'

import { useComposer } from './composer-context'
import { ItemSheet, type ItemSheetProps } from './item-sheet'
import { itemName, sectionTitle } from './labels'
import { useReasonText } from './reason-text'
import { finishGaps, languageOfKind } from './to-finish'
import { itemSwitch, listedSections } from './truth'
import type { ComposerView } from './view-model'

/** The section whose list holds the item; null when it is in Unsorted. */
function sectionOf(view: ComposerView, itemId: NodeId): NodeId | null {
  const found = Object.entries(view.placements).find(([, list]) =>
    list.some((placement) => placement.itemId === itemId),
  )
  return found ? (found[0] as NodeId) : null
}

/** The section and the ones above it, the outermost first. */
function chainOf(view: ComposerView, sectionId: NodeId | null): NodeId[] {
  const chain: NodeId[] = []
  for (
    let id = sectionId;
    id !== null && !chain.includes(id);
    id = view.sections[id]?.parentId ?? null
  ) {
    chain.unshift(id)
  }
  return chain
}

/** The switch as on the row, why it cannot be pressed, and sold out tonight. */
export function ItemPanelNow({ itemId }: { itemId: NodeId }) {
  const t = useTranslations('composer')
  const panel = useTranslations('itemSheet.panel')
  const sale = useTranslations('itemSheet.details.sale')
  const { view, can, toggleItemHidden, setSoldOut } = useComposer()
  const reasonText = useReasonText()
  const reasonId = useId()
  const noteId = useId()
  const item = view.items[itemId]
  if (!item) return null
  const source = view.tillLabel
  const shown = itemSwitch(item)
  const chain = chainOf(view, sectionOf(view, itemId))
  const hidden = chain.find((id) => view.sections[id]?.hidden)
  const offSaleNote =
    item.offSale === 'till'
      ? sale('offSaleTillNote', { source })
      : item.offSale === 'other'
        ? sale('offSaleOtherNote')
        : null
  return (
    <section className="grid min-w-0 gap-3 rounded-lg border bg-card p-3" data-testid="panel-now">
      <div className="flex min-h-11 items-center justify-between gap-3">
        <span className="min-w-0 text-sm font-semibold break-words">{panel('shownToGuests')}</span>
        <Switch
          // 24 px tall for a mouse (WCAG 2.5.8), the track still drawn as it is.
          className="shrink-0 border-y-[3px] bg-clip-padding data-[size=default]:h-6"
          checked={shown.on}
          disabled={!can('menu.item_hide') || shown.blocked}
          onCheckedChange={() => toggleItemHidden(itemId)}
          aria-label={t('visibility.toggleItem', {
            name: itemName(view, itemId, t('unnamedItem')),
          })}
          aria-describedby={shown.reason ? reasonId : undefined}
          data-testid="panel-visible"
        />
      </div>
      {shown.reason ? (
        <p id={reasonId} className="text-xs text-muted-foreground" data-testid="panel-reason">
          {reasonText(shown.reason, item)}
        </p>
      ) : null}
      {offSaleNote ? (
        <p className="text-xs text-muted-foreground" data-testid="sale-note">
          {offSaleNote}
        </p>
      ) : null}
      {hidden !== undefined ? (
        <p className="text-sm text-warning" data-testid="panel-warning">
          {panel('sectionHidden', {
            section: sectionTitle(view, hidden, t('untitledSection')),
          })}
        </p>
      ) : chain.length === 0 ? (
        <p className="text-sm text-warning" data-testid="panel-warning">
          {panel('inUnsorted')}
        </p>
      ) : null}
      {can('menu.item_sold_out') && item.offSale === null ? (
        <div className="grid justify-items-start gap-2">
          <Button
            type="button"
            variant="outline"
            className="h-auto min-h-11 max-w-full whitespace-normal"
            aria-describedby={noteId}
            onClick={() => setSoldOut([itemId], !item.soldOutTonight)}
            data-testid={item.soldOutTonight ? 'sale-unmark' : 'sale-mark'}
          >
            {item.soldOutTonight ? <Undo2Icon aria-hidden /> : <BanIcon aria-hidden />}
            {item.soldOutTonight ? sale('unmark') : t('badges.soldOutTonight')}
          </Button>
          <p id={noteId} className="text-xs text-muted-foreground" data-testid="sale-note">
            {item.soldOutTonight ? sale('lapsesNote') : sale('markNote')}
          </p>
        </div>
      ) : null}
    </section>
  )
}

/** "Move to…" and "Move to Unsorted", as in the row's "…". */
function MoveEntries({ itemId }: { itemId: NodeId }) {
  const t = useTranslations('composer')
  const { view, can, moveItemToSection } = useComposer()
  if (!can('menu.item_place')) return null
  const from = sectionOf(view, itemId)
  const targets = listedSections(view).filter(({ id }) => id !== from)
  return (
    <>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger className="min-h-11" disabled={targets.length === 0}>
          {t('actions.moveTo')}
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="max-h-80 min-w-52 overflow-y-auto">
          {targets.map(({ id, depth }) => (
            <DropdownMenuItem
              key={id}
              className="min-h-11"
              data-testid="move-target"
              onSelect={() => moveItemToSection(itemId, from, id)}
            >
              <span style={{ paddingInlineStart: `${Math.max(0, depth - 1) * 0.75}rem` }}>
                {sectionTitle(view, id, t('untitledSection'))}
              </span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      {from !== null ? (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            className="min-h-11"
            onSelect={() => moveItemToSection(itemId, from, null)}
          >
            {t('actions.removeFromSection')}
          </DropdownMenuItem>
        </>
      ) : null}
    </>
  )
}

export function ComposerItemSheet({
  itemId,
  ...props
}: Omit<
  ItemSheetProps,
  'itemId' | 'place' | 'now' | 'menu' | 'onReopen' | 'toFinish' | 'jumpTo' | 'jumpGaps'
> & { itemId: NodeId }) {
  const t = useTranslations('composer')
  const { view, openItem, shownLanguages, narrowed } = useComposer()
  const chain = chainOf(view, sectionOf(view, itemId))
  // The list may be narrowed by a language guests do not see (#1374): the panel opens on its field
  // and says nothing more about that language.
  const sought = narrowed === null ? null : languageOfKind(narrowed)
  const place =
    chain.length === 0
      ? t('unsorted')
      : chain.map((id) => sectionTitle(view, id, t('untitledSection'))).join(' › ')
  return (
    <ItemSheet
      {...props}
      itemId={itemId}
      place={place}
      now={<ItemPanelNow itemId={itemId} />}
      storedKey={String(view.items[itemId]?.hiddenBySetting === true)}
      menu={<MoveEntries itemId={itemId} />}
      onReopen={() => openItem(itemId)}
      toFinish={finishGaps(view, itemId, shownLanguages)}
      jumpTo={narrowed}
      jumpGaps={finishGaps(view, itemId, sought ? [...shownLanguages, sought] : shownLanguages)}
    />
  )
}
