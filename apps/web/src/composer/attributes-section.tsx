'use client'

// The venue's attributes in the Studio's Tags view (#1447), under its tags and laid out as they
// are: the list in the venue's order on the left, the chosen attribute on the right with its name
// and who sees it. On a phone the list is one select. An attribute is made from a column of a file,
// so there is no "New" here; an item's text under one is changed in the item panel.
import {
  type AttributeKey,
  type Locale,
  type LocalizedText,
  MAX_ATTRIBUTE_NAME_LENGTH,
} from '@restro/core'
import { ArrowDownIcon, ArrowUpIcon, MoreHorizontalIcon, PencilIcon } from 'lucide-react'
import { useFormatter, useLocale, useTranslations } from 'next-intl'
import { useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Segmented } from '@/design/segmented'
import { pickLocalized } from '@/fields/localized'
import { isAdminLocale, toDataLocale } from '@/i18n/locales'

import { moveAttributeAction, updateAttributeAction } from './attribute-actions'
import {
  type AttributeRow,
  attributesReducer,
  nextAttribute,
  unnamedLanguages,
  withNames,
} from './attributes-data'
import { languageName } from './item-sheet-support'
import { NamesPanel } from './names-panel'
import { OtherLanguages } from './other-languages'
import { RenameField, useFocusAfterRename } from './rename-field'
import { SortableRows } from './sortable-rows'
import { TagGap } from './tag-gap'
import { beforeIdForDrop } from './tag-order'
import { rescueFocus, useUndoable } from './use-undoable'

export interface AttributesSectionProps {
  readonly venueId: string
  /** In the venue's order. */
  readonly attributes: readonly AttributeRow[]
  /** The venue's menu languages, the main one first. */
  readonly locales: readonly Locale[]
  /** The ones guests see. */
  readonly shownLocales: readonly Locale[]
  /** The person may change the attributes themselves (`menu.attributes_edit`). */
  readonly canEdit: boolean
}

export function AttributesSection({
  venueId,
  attributes,
  locales: languages,
  shownLocales,
  canEdit,
}: AttributesSectionProps) {
  const t = useTranslations('composer')
  const words = useTranslations('composer.attributes')
  const tags = useTranslations('composer.tags')
  const view = useTranslations('composer.tagsView')
  const owner = useTranslations('ownerSettings')
  const uiLocale = useLocale()
  const format = useFormatter()
  const locale = toDataLocale(isAdminLocale(uiLocale) ? uiLocale : 'bg')
  // A rename writes the language on screen; one the venue does not use is its main one.
  const renameLocale = languages.includes(locale) ? locale : (languages[0] ?? 'bg_BG')
  const { data: rows, mutate, offerUndo } = useUndoable(attributes, attributesReducer)

  const [chosen, setChosen] = useState<AttributeKey | null>(null)
  const [renaming, setRenaming] = useState(false)
  const [naming, setNaming] = useState(false)
  const pencil = useFocusAfterRename(renaming)
  // "Rename" opens its field once the menu has closed: an open menu keeps the focus to itself.
  const renameAfterClose = useRef(false)

  const nameOf = (row: AttributeRow) => pickLocalized(row.label, locale) ?? ''
  const rowOf = (key: AttributeKey) => rows.find((row) => row.key === key)
  const selected = rows.find((row) => row.key === chosen) ?? rows[0] ?? null
  const keys = rows.map((row) => row.key)

  const lacking = (row: AttributeRow): string | null => {
    const missing = unnamedLanguages(row, shownLocales)
    if (missing.length === 0) return null
    const named = missing.map((language) => languageName(language, uiLocale))
    return format.list(named, { type: 'conjunction' })
  }
  const hiddenIn = selected === null ? null : lacking(selected)

  function choose(key: AttributeKey) {
    setChosen(key)
    setRenaming(false)
  }

  /**
   * Saves the name in the languages that changed, or who sees it; Undo saves it as it was. Only
   * those languages are sent, so a name somebody else gave in another one stays.
   */
  function change(
    row: AttributeRow,
    next: { readonly label: LocalizedText } | { readonly guestsSee: boolean },
    text: string,
  ) {
    const back =
      'label' in next
        ? {
            label: Object.fromEntries(
              Object.keys(next.label).map((language) => [
                language,
                row.label[language as Locale] ?? '',
              ]),
            ),
          }
        : { guestsSee: row.guestsSee }
    const write = (value: typeof next) => () =>
      updateAttributeAction({ venueId, key: row.key, ...value })
    const withValue = (value: typeof next) => ({
      type: 'change' as const,
      attribute: {
        ...row,
        ...('label' in value ? { label: withNames(row.label, value.label) } : value),
      },
    })
    const stands = (now: AttributeRow | undefined) =>
      now !== undefined &&
      ('label' in next
        ? Object.entries(next.label).every(
            ([language, name]) => (now.label[language as Locale] ?? '') === name,
          )
        : now.guestsSee === next.guestsSee)
    return mutate(withValue(next), write(next), () =>
      offerUndo({
        id: `attribute-${'label' in next ? 'label' : 'guestsSee'}:${row.key}`,
        text,
        op: withValue(back),
        write: write(back),
        stillCurrent: (now) => stands(now.find(({ key }) => key === row.key)),
      }),
    )
  }

  function move(key: AttributeKey, beforeKey: AttributeKey | null) {
    const back = nextAttribute(rows, key)
    const write = (before: AttributeKey | null) => () =>
      moveAttributeAction({ venueId, key, beforeKey: before })
    void mutate({ type: 'move', key, beforeKey }, write(beforeKey), () =>
      offerUndo({
        id: `attribute-move:${key}`,
        text: t('undo.reordered'),
        op: { type: 'move', key, beforeKey: back },
        write: write(back),
        stillCurrent: (now) => nextAttribute(now, key) === beforeKey,
      }),
    )
  }

  const menuOf = (row: AttributeRow) => {
    const at = keys.indexOf(row.key)
    const step = (by: -1 | 1) => move(row.key, beforeIdForDrop(keys, row.key, at + by))
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-8 shrink-0"
            aria-label={t('actions.more', { name: nameOf(row) })}
            data-testid="attribute-menu"
          >
            <MoreHorizontalIcon aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          onCloseAutoFocus={(event) => {
            if (!renameAfterClose.current) return
            renameAfterClose.current = false
            event.preventDefault()
            setRenaming(true)
          }}
        >
          <DropdownMenuItem
            data-testid="attribute-rename-item"
            onSelect={() => {
              setChosen(row.key)
              renameAfterClose.current = true
            }}
          >
            <PencilIcon aria-hidden />
            {t('actions.rename')}
          </DropdownMenuItem>
          {at > 0 ? (
            <DropdownMenuItem data-testid="attribute-move-up" onSelect={() => step(-1)}>
              <ArrowUpIcon aria-hidden />
              {t('actions.moveUp')}
            </DropdownMenuItem>
          ) : null}
          {at < keys.length - 1 ? (
            <DropdownMenuItem data-testid="attribute-move-down" onSelect={() => step(1)}>
              <ArrowDownIcon aria-hidden />
              {t('actions.moveDown')}
            </DropdownMenuItem>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    )
  }

  /** What an attribute lacks, under its name. */
  const gap = (row: AttributeRow) => {
    const missing = lacking(row)
    return missing === null ? null : (
      <TagGap className="text-xs font-normal">
        {view('notTranslated', { languages: missing })}
      </TagGap>
    )
  }

  const pick = (row: AttributeRow) => (
    <Button
      type="button"
      variant="ghost"
      className="h-auto min-h-9 min-w-0 flex-1 flex-col items-stretch justify-center gap-1 px-2 whitespace-normal phone:min-h-11"
      aria-current={row.key === selected?.key ? 'true' : undefined}
      onClick={() => choose(row.key)}
      data-testid="attribute-pick"
    >
      <span className="flex min-w-0 items-center justify-between gap-2">
        <span className="min-w-0 text-left [overflow-wrap:anywhere]">{nameOf(row)}</span>
        <span className="shrink-0 text-xs font-normal text-muted-foreground">
          {words('onItems', { count: row.items })}
        </span>
      </span>
      {gap(row)}
    </Button>
  )

  return (
    <section className="grid min-w-0 gap-3" data-testid="attributes-section">
      <h2 className="text-base font-semibold">{words('title')}</h2>
      {selected === null ? (
        <p className="max-w-prose text-sm text-muted-foreground" data-testid="attributes-empty">
          {words('empty')}
        </p>
      ) : (
        <div className="grid min-w-0 gap-6 lg:grid-cols-[18rem_minmax(0,1fr)]">
          <div className="min-w-0">
            <div className="min-w-0 lg:hidden">
              <Select value={selected.key} onValueChange={(value) => choose(value as AttributeKey)}>
                <SelectTrigger
                  // A long name is cut with "…", never wider than the phone.
                  className="w-full min-w-0 *:data-[slot=select-value]:block *:data-[slot=select-value]:min-w-0 *:data-[slot=select-value]:truncate *:data-[slot=select-value]:text-left"
                  aria-label={words('title')}
                  data-testid="attribute-select"
                >
                  {/* The name alone: what it lacks stands in the chosen attribute below. */}
                  <SelectValue>{nameOf(selected)}</SelectValue>
                </SelectTrigger>
                <SelectContent className="max-w-[calc(100vw-1.25rem)]">
                  {rows.map((row) => (
                    <SelectItem key={row.key} value={row.key} className="phone:min-h-11">
                      <span className="grid min-w-0 gap-1">
                        <span className="min-w-0 [overflow-wrap:anywhere]">{nameOf(row)}</span>
                        {gap(row)}
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="hidden lg:block">
              <SortableRows
                ids={keys}
                selected={selected.key}
                canEdit={canEdit}
                label={words('title')}
                hint={t('dnd.instructions')}
                dragLabel={(key) => {
                  const row = rowOf(key)
                  return tags('drag', { name: row ? nameOf(row) : '' })
                }}
                testId="attribute-list"
                rowTestId="attribute-row"
                idAttribute="data-attribute-key"
                onMove={move}
              >
                {(key) => {
                  const row = rowOf(key)
                  return row === undefined ? null : (
                    <>
                      {pick(row)}
                      {canEdit ? menuOf(row) : null}
                    </>
                  )
                }}
              </SortableRows>
            </div>
          </div>
          <div className="grid min-w-0 content-start gap-4" data-testid="attribute-detail">
            <div className="flex min-w-0 items-center gap-1">
              {renaming && canEdit ? (
                <RenameField
                  key={selected.key}
                  testId="attribute-rename"
                  // One with no name in this language starts with the name it has in another, and
                  // saving that as it is gives it the name (D220).
                  initial={selected.label[renameLocale] ?? ''}
                  typed={selected.label[renameLocale] ?? nameOf(selected)}
                  label={t('rename.itemLabel', { name: nameOf(selected) })}
                  maxLength={MAX_ATTRIBUTE_NAME_LENGTH}
                  className="flex-1"
                  onCancel={() => setRenaming(false)}
                  onSave={(name) => {
                    setRenaming(false)
                    void change(
                      selected,
                      { label: { [renameLocale]: name } },
                      t('undo.renamed', { name }),
                    )
                  }}
                />
              ) : (
                <>
                  <h3 className="min-w-0 text-lg font-semibold [overflow-wrap:anywhere]">
                    {nameOf(selected)}
                  </h3>
                  {canEdit ? (
                    <>
                      <Button
                        ref={pencil}
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-8 shrink-0"
                        aria-label={t('rename.item', { name: nameOf(selected) })}
                        onClick={() => setRenaming(true)}
                        data-testid="attribute-pencil"
                      >
                        <PencilIcon aria-hidden />
                      </Button>
                      <span className="ml-auto">{menuOf(selected)}</span>
                    </>
                  ) : null}
                </>
              )}
            </div>
            <p className="text-sm text-muted-foreground lg:hidden">
              {words('onItems', { count: selected.items })}
            </p>
            <OtherLanguages
              label={selected.label}
              locale={locale}
              languages={languages}
              testId="attribute-names"
              onOpen={canEdit ? () => setNaming(true) : undefined}
            />
            {hiddenIn === null ? null : (
              <TagGap className="text-sm">{words('notSeen', { languages: hiddenIn })}</TagGap>
            )}
            <div className="grid min-w-0 justify-items-start gap-2">
              <p className="text-sm font-semibold">{words('whoSees')}</p>
              {canEdit ? (
                <Segmented
                  label={words('whoSees')}
                  value={selected.guestsSee ? 'guests' : 'staff'}
                  options={[
                    { value: 'guests', label: words('guestsSee') },
                    { value: 'staff', label: words('staffSee') },
                  ]}
                  onChange={(value) => {
                    const guestsSee = value === 'guests'
                    if (guestsSee !== selected.guestsSee) {
                      void change(selected, { guestsSee }, owner('st_saved'))
                    }
                  }}
                />
              ) : (
                <p className="text-sm">{words(selected.guestsSee ? 'guestsSee' : 'staffSee')}</p>
              )}
              <p
                role="status"
                className="text-sm text-muted-foreground empty:hidden"
                data-testid="attribute-after-publish"
              >
                {selected.afterPublish ? words('afterPublish') : null}
              </p>
            </div>
          </div>
        </div>
      )}
      {naming && selected ? (
        <NamesPanel
          key={selected.key}
          locales={languages}
          values={selected.label}
          posNames={{}}
          maxLength={MAX_ATTRIBUTE_NAME_LENGTH}
          onClose={() => {
            setNaming(false)
            rescueFocus(() =>
              document.querySelector<HTMLElement>('[data-testid="attribute-names"]'),
            )
          }}
          onSave={(next, changed) => {
            const label = Object.fromEntries(
              changed.map((language) => [language, next[language]?.trim() ?? '']),
            )
            return changed.length === 0
              ? Promise.resolve(true)
              : change(selected, { label }, owner('st_saved'))
          }}
        />
      ) : null}
    </section>
  )
}
