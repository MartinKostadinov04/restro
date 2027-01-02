'use client'

// The right-hand side: the open section (or Unsorted) with its items in order. The items are a
// Droppable list: drag the handle (or use the keyboard) to reorder; drop on a row of the tree to
// move to another section.
import { Droppable } from '@hello-pangea/dnd'
import type { NodeId } from '@restro/core'
import {
  InboxIcon,
  LayoutListIcon,
  ListChecksIcon,
  PencilIcon,
  PlusIcon,
  XIcon,
} from 'lucide-react'
import { useLocale, useTranslations } from 'next-intl'
import { useEffect, useId, useRef } from 'react'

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
import { mayRename } from '@/lib/held'
import { cn } from '@/lib/utils'
import { HiddenBadge, IssuesBadge, NameFromTillBadge, OriginBadge } from './badges'

import { useComposer } from './composer-context'
import { UNSORTED_KEY } from './dnd'
import { FinishLine } from './finish-line'
import { ItemRow } from './item-row'
import { languageName } from './item-sheet-support'
import { ItemToolbar } from './item-toolbar'
import { sectionTitle } from './labels'
import { useSectionLineText } from './reason-text'
import { RenameField, useFocusAfterRename } from './rename-field'
import { SectionMenu } from './row-menus'
import { finishKinds, isKind, languageOfKind, untitledIn } from './to-finish'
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
  const { view, narrowed, setNarrowed, shownLanguages, openNames, can, canCreateItem, hasTill } =
    useComposer()
  const uiLanguage = useLocale()
  const line = useRef<HTMLElement>(null)
  const empty = sectionId === null ? 'noUnsorted' : 'noItems'
  // What an empty section says depends on where its items come from: the POS, or this screen. A
  // member (RR-70) has no drag or "New item": the line says who fills the section instead.
  const emptyDescription =
    sectionId === null
      ? 'empty.noUnsorted.description'
      : !can('menu.item_place')
        ? canCreateItem
          ? 'empty.noItems.descriptionCreate'
          : 'empty.noItems.descriptionMember'
        : hasTill
          ? 'empty.noItems.descriptionTill'
          : canCreateItem
            ? 'empty.noItems.description'
            : 'empty.noItems.descriptionReadOnly'
  const folded = sectionId !== null && foldedIds(view).has(sectionId)
  // A section the POS dropped has no such line, so nothing narrows it.
  const kind = folded ? null : narrowed
  const kinds = folded ? [] : finishKinds(view, ids, shownLanguages)
  // The narrowed list keeps the stored order.
  const visible = kind === null ? ids : ids.filter((id) => isKind(view, id, kind))
  const section = sectionId === null || folded ? undefined : view.sections[sectionId]
  const untitled = section ? untitledIn(section, shownLanguages) : []
  // Narrowed by a language guests do not see (#1374): the line does not say it, so this does.
  const hidden = kind === null ? null : languageOfKind(kind)
  const unsaid = hidden !== null && !shownLanguages.includes(hidden) ? hidden : null
  const lacking =
    (can('menu.section_name') || can('menu.item_translate')) &&
    sectionId !== null &&
    ids.length > 0 &&
    untitled.length > 0
      ? { locales: untitled, open: () => openNames(sectionId) }
      : null
  // A row that left the narrowed list with the focus in it: the line takes the focus.
  const shown = visible.join(' ')
  // biome-ignore lint/correctness/useExhaustiveDependencies: `shown` is when a row can leave
  useEffect(() => {
    if (kind === null || document.activeElement !== document.body) return
    const next = line.current?.querySelector<HTMLElement>('[aria-pressed="true"]') ?? line.current
    next?.focus()
  }, [shown, kind])
  return (
    <>
      {folded || ids.length === 0 ? null : (
        <FinishLine
          lineRef={line}
          total={ids.length}
          kinds={kinds.map((entry) => ({ kind: entry.kind, count: entry.ids.length }))}
          narrowed={kind}
          onNarrow={setNarrowed}
          lacking={lacking}
        />
      )}
      {kind !== null ? (
        <div
          className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground"
          data-testid="finish-showing"
        >
          <span role="status">
            {t('toolbar.showing', { shown: visible.length, total: ids.length })}
            {unsaid === null || visible.length === 0
              ? null
              : ` · ${t('todo.translation', {
                  count: visible.length,
                  language: languageName(unsaid, uiLanguage),
                })}`}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="phone:min-h-11"
            onClick={() => {
              // This button goes: its link in the line, or else the line, takes the focus.
              const link = line.current?.querySelector<HTMLElement>(`[data-kind="${kind}"]`)
              ;(link ?? line.current)?.focus()
              setNarrowed(null)
            }}
            data-testid="finish-clear"
          >
            <XIcon aria-hidden />
            {t('toolbar.clearFilter')}
          </Button>
        </div>
      ) : null}
      <ItemToolbar visibleIds={visible} />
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
              <Empty className="min-h-40" data-testid="finish-done">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <ListChecksIcon aria-hidden />
                  </EmptyMedia>
                  <EmptyDescription>{t('todo.allDone')}</EmptyDescription>
                </EmptyHeader>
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
    can,
    toggleSectionHidden,
    setSectionLayout,
    renaming,
    startRename,
    renameSection,
    languages,
    locale,
  } = useComposer()
  const editing =
    mayRename(can, 'menu.section_name', languages, locale) &&
    renaming?.kind === 'section' &&
    renaming.id === sectionId
  const typed = renaming?.kind === 'section' ? renaming.typed : undefined
  const pencil = useFocusAfterRename(editing)
  const discardLabel = useTranslations('itemSheet.panel')('discard')
  const lineText = useSectionLineText()
  const lineId = useId()
  const section = view.sections[sectionId]
  if (!section) return null
  const title = sectionTitle(view, sectionId, t('untitledSection'))
  const horizontal = section.layout === 'horizontal'
  const shownSwitch = sectionSwitch(view, sectionId)
  return (
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div className="grid min-w-0 gap-1.5">
        {editing ? (
          <RenameField
            initial={section.title}
            typed={typed}
            cancelLabel={typed === undefined ? undefined : discardLabel}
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
            {mayRename(can, 'menu.section_name', languages, locale) ? (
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
          {section.nameFromTill ? (
            <NameFromTillBadge
              target="section"
              readOnly={!can('menu.section_name') && !can('menu.item_translate')}
            />
          ) : null}
          {section.hidden ? <HiddenBadge hiddenBy="status" /> : null}
          <IssuesBadge issues={section.issues} mainLocale={languages[0]} />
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
            disabled={!can('menu.section_hide') || shownSwitch.blocked}
            onCheckedChange={() => toggleSectionHidden(sectionId)}
            aria-label={t('visibility.toggleSection')}
            aria-describedby={shownSwitch.line ? lineId : undefined}
            data-testid="section-visible"
          />
          <span>{t('visibility.toggleSection')}</span>
        </label>
        {/* D92: a horizontal section is a row guests scroll sideways (the guest page's strip).
            Not on a phone: there it is "Horizontal row" in the section's "…" menu, so the header
            holds one switch, not two that look alike. */}
        {can('menu.section_layout') ? (
          <label
            htmlFor={layoutId}
            className="hidden items-center gap-2 text-sm text-muted-foreground sm:flex"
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
        ) : null}
        <SectionMenu sectionId={sectionId} />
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
  const { view, selection, newSection, can } = useComposer()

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
              {t(
                can('menu.section_add')
                  ? 'empty.noSections.description'
                  : 'empty.noSections.descriptionReadOnly',
              )}
            </EmptyDescription>
          </EmptyHeader>
          {can('menu.section_add') ? (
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
        tabIndex={-1}
      >
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="grid gap-1.5">
            <h2 className="text-lg font-semibold tracking-tight" data-testid="pane-title">
              {t('unsorted')}
            </h2>
            <p className="text-sm text-muted-foreground">
              {/* A member has no drag or "Move to…": only what the list is. */}
              {t(can('menu.item_place') ? 'unsortedHint' : 'unsortedHintReadOnly')}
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
      tabIndex={-1}
    >
      <SectionHeader sectionId={selection} />
      <ItemList
        sectionId={selection}
        ids={(view.placements[selection] ?? []).map((p) => p.itemId)}
      />
    </section>
  )
}
