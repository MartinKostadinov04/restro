'use client'

// The "more" menus of an item row and a section row. They hold the actions that drag and drop
// cannot reach everywhere: move to another section (also from a phone, or by keyboard), take an
// item out of its section, hide a section, move a section under another or to the top; and the
// structure edits of brief S6 (D89, D92): rename, lay a section out as a horizontal row, delete a
// section of the venue's own or an item made by hand.
import { MAX_SECTION_DEPTH, type NodeId } from '@restro/core'
import {
  ArrowDownIcon,
  ArrowUpIcon,
  BanIcon,
  EyeIcon,
  EyeOffIcon,
  LanguagesIcon,
  MoreHorizontalIcon,
  PencilIcon,
  Trash2Icon,
  Undo2Icon,
} from 'lucide-react'
import { useTranslations } from 'next-intl'
import { type Ref, useRef } from 'react'

import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'

import { mayRename } from '@/lib/held'

import { useComposer } from './composer-context'
import { itemName, sectionTitle } from './labels'
import { canDeleteSection, depthOf, moveTargets } from './tree'
import { foldedIds, listedSections, sectionSwitch, shownChildIds } from './truth'

function Indent({ depth, children }: { depth: number; children: React.ReactNode }) {
  return (
    <span style={{ paddingInlineStart: `${Math.max(0, depth - 1) * 0.75}rem` }}>{children}</span>
  )
}

/** Actions of one item row. `sectionId` is the section whose list the row is in (`null` = Unsorted). */
export function ItemMenu({
  itemId,
  sectionId,
  triggerRef,
}: {
  itemId: NodeId
  sectionId: NodeId | null
  /** The "…" button, for the row that hands it the focus after a rename. */
  triggerRef?: Ref<HTMLButtonElement> | undefined
}) {
  const t = useTranslations('composer')
  const {
    view,
    openItem,
    moveItemToSection,
    setSoldOut,
    hasTill,
    can,
    startRename,
    deleteItem,
    moveItemUp,
    moveItemDown,
    narrowed,
    locale,
    languages,
  } = useComposer()
  // "Rename" opens the name field in the row. The field starts once the menu has closed: while the
  // menu is open it holds the focus, and when it closes it gives the focus back to its button (S7).
  const renameAfterClose = useRef(false)
  const name = itemName(view, itemId, t('unnamedItem'))
  const targets = listedSections(view).filter(({ id }) => id !== sectionId)
  const item = view.items[itemId]
  // Sold out tonight (D46): marked and unmarked with its own permission; an item the till has off sale has no control,
  // since ours can only add caution (rule 5) and "back on sale" would be a lie.
  const soldOutControl =
    can('menu.item_sold_out') && item !== undefined && item.offSale === null
      ? item.soldOutTonight
        ? 'unmark'
        : 'mark'
      : null
  // Items made by hand are renamed in place and deleted here (D89); a till's item keeps its name
  // in the till, with ours over it in the sheet, and leaves only when the till drops it.
  const handMade = !hasTill && item?.origin === 'owned'
  // Up and down within a section's list: not in Unsorted (it is in name order) and not while the
  // list is filtered (its places would be worked out from a partial list), as dragging is.
  const list = sectionId === null || narrowed !== null ? [] : (view.placements[sectionId] ?? [])
  const place = list.findIndex((placement) => placement.itemId === itemId)
  const places = can('menu.item_place')
  const canMoveUp = places && place > 0
  const canMoveDown = places && place >= 0 && place < list.length - 1
  // Everybody opens the item; the rest ask their own permission.
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-8 shrink-0"
          aria-label={t('actions.more', { name })}
          data-testid="item-menu"
          ref={triggerRef}
        >
          <MoreHorizontalIcon aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="max-h-96 min-w-56"
        onCloseAutoFocus={(event) => {
          if (!renameAfterClose.current) return
          renameAfterClose.current = false
          event.preventDefault()
          startRename({ kind: 'item', id: itemId })
        }}
      >
        <DropdownMenuItem onSelect={() => openItem(itemId)}>
          {t('actions.open', { name })}
        </DropdownMenuItem>
        {mayRename(can, 'menu.item_name', languages, locale) && handMade ? (
          <DropdownMenuItem
            data-testid="item-rename"
            onSelect={() => {
              renameAfterClose.current = true
            }}
          >
            <PencilIcon aria-hidden />
            {t('actions.rename')}
          </DropdownMenuItem>
        ) : null}
        {soldOutControl !== null ? (
          <DropdownMenuItem
            data-testid={soldOutControl === 'mark' ? 'item-mark-sold-out' : 'item-unmark-sold-out'}
            onSelect={() => setSoldOut([itemId], soldOutControl === 'mark')}
          >
            {soldOutControl === 'mark' ? <BanIcon aria-hidden /> : <Undo2Icon aria-hidden />}
            {soldOutControl === 'mark' ? t('soldOut.mark') : t('soldOut.unmark')}
          </DropdownMenuItem>
        ) : null}
        {canMoveUp && sectionId !== null ? (
          <DropdownMenuItem
            data-testid="item-move-up"
            onSelect={() => moveItemUp(itemId, sectionId)}
          >
            <ArrowUpIcon aria-hidden />
            {t('actions.moveUp')}
          </DropdownMenuItem>
        ) : null}
        {canMoveDown && sectionId !== null ? (
          <DropdownMenuItem
            data-testid="item-move-down"
            onSelect={() => moveItemDown(itemId, sectionId)}
          >
            <ArrowDownIcon aria-hidden />
            {t('actions.moveDown')}
          </DropdownMenuItem>
        ) : null}
        {places ? (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger disabled={targets.length === 0}>
              {t('actions.moveTo')}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="max-h-80 min-w-52 overflow-y-auto">
              {targets.map(({ id, depth }) => (
                <DropdownMenuItem
                  key={id}
                  data-testid="move-target"
                  onSelect={() => moveItemToSection(itemId, sectionId, id)}
                >
                  <Indent depth={depth}>{sectionTitle(view, id, t('untitledSection'))}</Indent>
                </DropdownMenuItem>
              ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        ) : null}
        {places && sectionId !== null ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => moveItemToSection(itemId, sectionId, null)}>
              {t('actions.removeFromSection')}
            </DropdownMenuItem>
          </>
        ) : null}
        {can('menu.item_delete') && handMade ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              data-testid="item-delete"
              onSelect={() => deleteItem(itemId)}
            >
              <Trash2Icon aria-hidden />
              {t('actions.deleteItem')}
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * Actions of one section: rename, hide or show, lay out as a row, move under another section or
 * to the top level, delete (the venue's own sections only).
 */
export function SectionMenu({ sectionId }: { sectionId: NodeId }) {
  const t = useTranslations('composer')
  const {
    view,
    select,
    toggleSectionHidden,
    moveSectionTo,
    newSection,
    setSectionLayout,
    startRename,
    deleteSection,
    moveSectionUp,
    moveSectionDown,
    can,
    languages,
    openNames,
    locale,
  } = useComposer()
  // As in the item's menu: the title field starts once the menu has closed (S7).
  const renameAfterClose = useRef(false)
  // The panel opens once focus is back on the "…", which is where closing it returns.
  const namesAfterClose = useRef(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const section = view.sections[sectionId]
  const name = sectionTitle(view, sectionId, t('untitledSection'))
  if (!section) return null
  // A section the POS dropped stays where it is: it is renamed, and deleted if it is ours.
  const folded = foldedIds(view)
  const gone = folded.has(sectionId)
  const targets = moveTargets(view, sectionId).filter(({ id }) => id === null || !folded.has(id))
  const siblings = shownChildIds(view, section.parentId)
  const place = siblings.indexOf(sectionId)
  // The names dialog holds every language; renaming in place writes one.
  const names = can('menu.section_name') || can('menu.item_translate')
  const renames = mayRename(can, 'menu.section_name', languages, locale)
  // Hide and show go with the switch: not offered where it cannot be pressed.
  const canToggle = can('menu.section_hide') && !sectionSwitch(view, sectionId).blocked
  const lays = can('menu.section_layout')
  const adds = can('menu.section_add') && !gone
  const moves = can('menu.section_move')
  const deletes = can('menu.section_delete') && canDeleteSection(view, sectionId)
  if (!names && !renames && !canToggle && !lays && !adds && !moves && !deletes) return null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          ref={trigger}
          type="button"
          variant="ghost"
          size="icon"
          className="size-8 shrink-0"
          aria-label={t('actions.more', { name })}
          data-testid="section-menu"
        >
          <MoreHorizontalIcon aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="max-h-96 min-w-56"
        onCloseAutoFocus={(event) => {
          if (namesAfterClose.current) {
            namesAfterClose.current = false
            event.preventDefault()
            trigger.current?.focus()
            openNames(sectionId)
            return
          }
          if (!renameAfterClose.current) return
          renameAfterClose.current = false
          event.preventDefault()
          startRename({ kind: 'section', id: sectionId })
        }}
      >
        {renames ? (
          <DropdownMenuItem
            data-testid="section-rename"
            onSelect={() => {
              // The title is edited in the open section's header.
              select(sectionId)
              renameAfterClose.current = true
            }}
          >
            <PencilIcon aria-hidden />
            {t('actions.rename')}
          </DropdownMenuItem>
        ) : null}
        {names &&
        !gone &&
        section.names &&
        (languages.length > 1 || (section.names.stale?.length ?? 0) > 0) ? (
          <DropdownMenuItem
            data-testid="section-names"
            onSelect={() => {
              select(sectionId)
              namesAfterClose.current = true
            }}
          >
            <LanguagesIcon aria-hidden />
            {t('names.menu')}
          </DropdownMenuItem>
        ) : null}
        {canToggle ? (
          <DropdownMenuItem onSelect={() => toggleSectionHidden(sectionId)}>
            {section.hidden ? <EyeIcon aria-hidden /> : <EyeOffIcon aria-hidden />}
            {section.hidden ? t('visibility.showSection') : t('visibility.hideSection')}
          </DropdownMenuItem>
        ) : null}
        {lays ? (
          <DropdownMenuCheckboxItem
            checked={section.layout === 'horizontal'}
            onCheckedChange={(checked) =>
              setSectionLayout(sectionId, checked === true ? 'horizontal' : 'vertical')
            }
            data-testid="section-layout-item"
          >
            {t('layout.horizontal')}
          </DropdownMenuCheckboxItem>
        ) : null}
        {adds ? (
          <DropdownMenuItem
            disabled={depthOf(view, sectionId) >= MAX_SECTION_DEPTH}
            onSelect={() => newSection(sectionId)}
          >
            {t('actions.newInside')}
          </DropdownMenuItem>
        ) : null}
        {gone || !moves ? null : (
          <>
            {place > 0 ? (
              <DropdownMenuItem
                data-testid="section-move-up"
                onSelect={() => moveSectionUp(sectionId)}
              >
                <ArrowUpIcon aria-hidden />
                {t('actions.moveUp')}
              </DropdownMenuItem>
            ) : null}
            {place >= 0 && place < siblings.length - 1 ? (
              <DropdownMenuItem
                data-testid="section-move-down"
                onSelect={() => moveSectionDown(sectionId)}
              >
                <ArrowDownIcon aria-hidden />
                {t('actions.moveDown')}
              </DropdownMenuItem>
            ) : null}
          </>
        )}
        {moves ? (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger disabled={targets.length === 0}>
              {t('actions.moveTo')}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="max-h-80 min-w-52 overflow-y-auto">
              {targets.map(({ id, depth }) => (
                <DropdownMenuItem
                  key={id ?? 'top'}
                  data-testid="move-target"
                  onSelect={() => moveSectionTo(sectionId, id)}
                >
                  <Indent depth={depth + 1}>
                    {id === null
                      ? t('actions.topLevel')
                      : sectionTitle(view, id, t('untitledSection'))}
                  </Indent>
                </DropdownMenuItem>
              ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        ) : null}
        {deletes ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              data-testid="section-delete"
              onSelect={() => deleteSection(sectionId)}
            >
              <Trash2Icon aria-hidden />
              {t('actions.deleteSection')}
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
