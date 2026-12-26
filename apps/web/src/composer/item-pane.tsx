'use client'

// The right-hand side: the open section (or Unsorted) with its items in order. The items are a
// Droppable list: drag the handle (or use the keyboard) to reorder; drop on a row of the tree to
// move to another section.
import { Droppable } from '@hello-pangea/dnd'
import type { NodeId } from '@restro/core'
import {
  FilterXIcon,
  InboxIcon,
  LayoutListIcon,
  ListChecksIcon,
  PencilIcon,
  PlusIcon,
} from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useId } from 'react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'

import { HiddenBadge, IssuesBadge, NameFromTillBadge, OriginBadge } from './badges'
import { useComposer } from './composer-context'
import { UNSORTED_KEY } from './dnd'
import { ItemRow } from './item-row'
import { ItemToolbar } from './item-toolbar'
import { sectionTitle } from './labels'
import { useSectionLineText } from './reason-text'
import { RenameField, useFocusAfterRename } from './rename-field'
import { SectionMenu } from './row-menus'
import { filterByTags } from './tag-filter'
import { foldedIds, sectionSwitch } from './truth'

/** "New item" for a section (`null` = Unsorted); nothing for a person who may not create items. */
function NewItemButton({
  sectionId,
  testId,
  variant = 'outline',
}: {
  sectionId: NodeId | null
  testId: string
  variant?: 'outline' | 'default'
}) {
  const t = useTranslations('composer')
  const { newItem, canCreateItem } = useComposer()
  if (!canCreateItem) return null
  return (
    <Button
      type="button"
      variant={variant}
      size="sm"
      onClick={() => newItem(sectionId)}
      data-testid={testId}
    >
      <PlusIcon aria-hidden />
      {t('newItem.button')}
    </Button>
  )
}

function ItemList({ sectionId, ids }: { sectionId: NodeId | null; ids: readonly NodeId[] }) {
  const t = useTranslations('composer')
  const { view, tagFilter, clearTagFilter, canEdit, canCreateItem, hasTill } = useComposer()
  const empty = sectionId === null ? 'noUnsorted' : 'noItems'
  // What an empty section says depends on where its items come from: the POS, or this screen. A
  // member (RR-70) has no drag or "New item": the line says who fills the section instead.
  const emptyDescription =
    sectionId === null
      ? 'empty.noUnsorted.description'
      : !canEdit
        ? 'empty.noItems.descriptionMember'
        : hasTill
          ? 'empty.noItems.descriptionTill'
          : canCreateItem
            ? 'empty.noItems.description'
            : 'empty.noItems.descriptionReadOnly'
  // The tag filter shows only some of the items; the order is the list's.
  const visible = filterByTags(view, ids, tagFilter)
  const folded = sectionId !== null && foldedIds(view).has(sectionId)
  return (
    <>
      <ItemToolbar visibleIds={visible} totalCount={ids.length} />
      <Droppable droppableId={`items:${sectionId ?? UNSORTED_KEY}`} type="ITEM">
        {(provided, snapshot) => (
          <div
            ref={provided.innerRef}
            {...provided.droppableProps}
            data-testid="item-list"
            className={cn('min-h-40 rounded-lg', snapshot.isDraggingOver && 'bg-accent/40')}
          >
            {visible.length > 0 ? (
              <ul>
                {visible.map((id, index) => (
                  <ItemRow
                    key={id}
                    itemId={id}
                    sectionId={sectionId}
                    index={index}
                    folded={folded}
                  />
                ))}
              </ul>
            ) : ids.length > 0 ? (
              <Empty className="min-h-40" data-testid="filter-empty">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <FilterXIcon aria-hidden />
                  </EmptyMedia>
                  <EmptyTitle>{t('empty.noMatches.title')}</EmptyTitle>
                  <EmptyDescription>{t('empty.noMatches.description')}</EmptyDescription>
                </EmptyHeader>
                <Button type="button" variant="outline" size="sm" onClick={clearTagFilter}>
                  {t('toolbar.clearFilter')}
                </Button>
              </Empty>
            ) : (
              <Empty className="min-h-40" data-testid="item-list-empty">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    {sectionId === null ? (
                      <ListChecksIcon aria-hidden />
                    ) : (
                      <InboxIcon aria-hidden />
                    )}
                  </EmptyMedia>
                  <EmptyTitle>{t(`empty.${empty}.title`)}</EmptyTitle>
                  <EmptyDescription>
                    {t(emptyDescription, { source: view.tillLabel })}
                  </EmptyDescription>
                </EmptyHeader>
                {canCreateItem ? (
                  <EmptyContent>
                    <NewItemButton sectionId={sectionId} testId="new-item-empty" />
                  </EmptyContent>
                ) : null}
              </Empty>
            )}
            {provided.placeholder}
          </div>
        )}
      </Droppable>
    </>
  )
}

function SectionHeader({ sectionId }: { sectionId: NodeId }) {
  const t = useTranslations('composer')
  const visibleId = useId()
  const layoutId = useId()
  const {
    view,
    canEdit,
    toggleSectionHidden,
    setSectionLayout,
    renaming,
    startRename,
    renameSection,
  } = useComposer()
  const editing = canEdit && renaming?.kind === 'section' && renaming.id === sectionId
  const pencil = useFocusAfterRename(editing)
  const lineText = useSectionLineText()
  const lineId = useId()
  const section = view.sections[sectionId]
  if (!section) return null
  const title = sectionTitle(view, sectionId, t('untitledSection'))
  const count = view.placements[sectionId]?.length ?? 0
  const horizontal = section.layout === 'horizontal'
  const shownSwitch = sectionSwitch(view, sectionId)
  const folded = shownSwitch.line?.kind === 'gone'
  return (
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div className="grid min-w-0 gap-1.5">
        {editing ? (
          <RenameField
            initial={section.title}
            label={t('rename.sectionLabel', { name: title })}
            onSave={(next) => renameSection(sectionId, next)}
            onCancel={() => startRename(null)}
            testId="section-rename-field"
          />
        ) : (
          <div className="flex min-w-0 items-center gap-1">
            <h2 className="truncate text-lg font-semibold tracking-tight" data-testid="pane-title">
              {title}
            </h2>
            {canEdit ? (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                ref={pencil}
                className="size-8 shrink-0 text-muted-foreground"
                aria-label={t('rename.section', { name: title })}
                onClick={() => startRename({ kind: 'section', id: sectionId })}
                data-testid="section-rename-start"
              >
                <PencilIcon aria-hidden />
              </Button>
            ) : null}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-1.5">
          <OriginBadge origin={section.origin} />
          {section.nameFromTill ? <NameFromTillBadge target="section" readOnly={!canEdit} /> : null}
          {section.hidden ? <HiddenBadge hiddenBy="status" /> : null}
          <IssuesBadge issues={section.issues} />
          <span className="text-sm text-muted-foreground">{t('itemCount', { count })}</span>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <NewItemButton sectionId={sectionId} testId="new-item" />
        {/* Every switch keeps its words in sight, on a phone too (WCAG 3.3.2); the words are its label. */}
        <label
          htmlFor={visibleId}
          className="flex items-center gap-2 text-sm text-muted-foreground"
        >
          <Switch
            id={visibleId}
            checked={shownSwitch.on}
            disabled={!canEdit || shownSwitch.blocked}
            onCheckedChange={() => toggleSectionHidden(sectionId)}
            aria-label={t('visibility.toggleSection')}
            aria-describedby={shownSwitch.line ? lineId : undefined}
            data-testid="section-visible"
          />
          <span>{t('visibility.toggleSection')}</span>
        </label>
        {canEdit ? (
          <>
            {/* D92: a horizontal section is a row guests scroll sideways (the guest page's strip).
                Not on a phone: there it is "Horizontal row" in the section's "…" menu, so the header
                holds one switch, not two that look alike. */}
            <label
              htmlFor={layoutId}
              className={cn(
                'hidden items-center gap-2 text-sm text-muted-foreground sm:flex',
                folded && 'sm:hidden',
              )}
            >
              <Switch
                id={layoutId}
                checked={horizontal}
                onCheckedChange={(checked) =>
                  setSectionLayout(sectionId, checked ? 'horizontal' : 'vertical')
                }
                aria-label={t('layout.horizontal')}
                data-testid="section-layout"
              />
              <span>{t('layout.horizontal')}</span>
            </label>
            <SectionMenu sectionId={sectionId} />
          </>
        ) : null}
      </div>
      {shownSwitch.line ? (
        <p id={lineId} className="w-full text-sm text-muted-foreground" data-testid="section-line">
          {lineText(shownSwitch.line)}
        </p>
      ) : null}
    </header>
  )
}

export function ItemPane() {
  const t = useTranslations('composer')
  const { view, selection, newSection, canEdit } = useComposer()

  if (selection === null || (selection !== UNSORTED_KEY && !view.sections[selection])) {
    // A menu with no section at all (a venue just made): offer the first one.
    if (view.rootIds.length === 0) {
      return (
        <Empty className="min-h-72" data-testid="pane-no-sections">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <LayoutListIcon aria-hidden />
            </EmptyMedia>
            <EmptyTitle>{t('empty.noSections.title')}</EmptyTitle>
            <EmptyDescription>
              {t(canEdit ? 'empty.noSections.description' : 'empty.noSections.descriptionReadOnly')}
            </EmptyDescription>
          </EmptyHeader>
          {canEdit ? (
            <EmptyContent>
              <Button
                type="button"
                onClick={() => newSection(null)}
                data-testid="new-section-empty"
              >
                {t('empty.noSections.action')}
              </Button>
            </EmptyContent>
          ) : null}
        </Empty>
      )
    }
    return (
      <Empty className="min-h-72" data-testid="pane-empty">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <LayoutListIcon aria-hidden />
          </EmptyMedia>
          <EmptyTitle>{t('empty.noSelection.title')}</EmptyTitle>
          <EmptyDescription>{t('empty.noSelection.description')}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  }

  if (selection === UNSORTED_KEY) {
    return (
      <section
        className="grid gap-4"
        aria-label={t('listLabel', { section: t('unsorted') })}
        data-testid="item-pane"
        data-pane="unsorted"
      >
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="grid gap-1.5">
            <h2 className="text-lg font-semibold tracking-tight" data-testid="pane-title">
              {t('unsorted')}
            </h2>
            <p className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
              <Badge variant="secondary">
                {t('itemCount', { count: view.unsortedIds.length })}
              </Badge>
              {/* A member has no drag or "Move to…": only what the list is. */}
              {t(canEdit ? 'unsortedHint' : 'unsortedHintReadOnly')}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <NewItemButton sectionId={null} testId="new-item" />
          </div>
        </header>
        <ItemList sectionId={null} ids={view.unsortedIds} />
      </section>
    )
  }

  return (
    <section
      className="grid gap-4"
      aria-label={t('listLabel', { section: sectionTitle(view, selection, t('untitledSection')) })}
      data-testid="item-pane"
      data-pane={selection}
    >
      <SectionHeader sectionId={selection} />
      <ItemList
        sectionId={selection}
        ids={(view.placements[selection] ?? []).map((p) => p.itemId)}
      />
    </section>
  )
}
