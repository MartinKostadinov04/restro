'use client'

// The Studio's Tags view (D217): the venue's tags on the left, the chosen tag on the right, and on
// top the guests' filter. Every change shows at once and is written by a server action (rule 1); a
// single reversible write says so with Undo, which writes the inverse only while the thing still
// stands as the change left it (operational-screens.md, Undo).
import {
  DEFAULT_TAG_COLOR,
  type GuestFeatures,
  type Locale,
  type LocalizedText,
  MAX_TAG_NAME_LENGTH,
  type NodeId,
  newId,
  TAG_COLORS,
  type TagId,
} from '@restro/core'
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PlusIcon,
  XIcon,
} from 'lucide-react'
import { useSearchParams } from 'next/navigation'
import { useFormatter, useLocale, useTranslations } from 'next-intl'
import { type FormEvent, useEffect, useOptimistic, useRef, useState, useTransition } from 'react'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { pickLocalized } from '@/fields/localized'
import { TAG_COLOR_CLASSES, TagChip } from '@/fields/tag-chip'
import { isAdminLocale, toDataLocale } from '@/i18n/locales'
import { cn } from '@/lib/utils'
import { STAYS } from '@/service/use-settings-run'

import type { ActionResult } from './action-result'
import { AddItemsSheet } from './add-items-sheet'
import { GuestFilterLine } from './guest-filter-line'
import { replaceSearchParams, TAG_PARAM, UNTRANSLATED_PARAM } from './item-param'
import { languageName } from './item-sheet-support'
import { NamesPanel } from './names-panel'
import { RenameField, useFocusAfterRename } from './rename-field'
import {
  createTagAction,
  moveTagAction,
  setTagArchivedAction,
  setTagItemsAction,
  updateTagAction,
} from './tag-actions'
import { TagGap } from './tag-gap'
import { TagList } from './tag-list'
import { beforeIdForDrop } from './tag-order'
import {
  itemsOfTag,
  nextTag,
  type TagRow,
  type TagsData,
  type TagsOp,
  tagCounts,
  tagsReducer,
} from './tags-data'
import { TryFilterSheet } from './try-filter-sheet'
import { lackingLanguages } from './untranslated'

export interface TagsViewProps {
  readonly venueId: string
  /** The open menu (`?menu=`, else the live one): the filter is tried on it. */
  readonly menuId: NodeId | null
  readonly data: TagsData
  /** The venue's menu languages, the main one first. */
  readonly locales: readonly Locale[]
  /** The ones guests see; the others are still being written, so nothing is missing in them. */
  readonly shownLocales: readonly Locale[]
  /** The person may change the tags themselves (`menu.tags_edit`). */
  readonly canEdit: boolean
  /** The person may put a tag on an item and take it off (`menu.item_tags`). */
  readonly canAssign: boolean
  readonly features: GuestFeatures
  /** The person may change the venue's guest features. */
  readonly canSwitchFilter: boolean
}

interface Undo {
  readonly id: string
  readonly text: string
  readonly op: TagsOp
  readonly write: () => Promise<ActionResult>
  /** True while the thing still stands as the change left it. */
  readonly stillCurrent: (now: TagsData) => boolean
}

/** Equal whatever order the database gave a name's languages back in. */
function sameValue(a: unknown, b: unknown): boolean {
  const flat = (value: unknown) =>
    typeof value === 'object' && value !== null ? Object.entries(value).sort() : value
  return JSON.stringify(flat(a)) === JSON.stringify(flat(b))
}

export function TagsView({
  venueId,
  menuId,
  data: serverData,
  locales: languages,
  shownLocales,
  canEdit,
  canAssign,
  features,
  canSwitchFilter,
}: TagsViewProps) {
  const t = useTranslations('composer')
  const words = useTranslations('composer.tagsView')
  const fields = useTranslations('fields.tags')
  const owner = useTranslations('ownerSettings')
  const toasts = useTranslations('songs.toasts')
  const uiLocale = useLocale()
  const format = useFormatter()
  const locale = toDataLocale(isAdminLocale(uiLocale) ? uiLocale : 'bg')
  // A rename writes the language on screen; one the venue does not use is its main one.
  const mainLocale = languages[0] ?? 'bg_BG'
  const renameLocale = languages.includes(locale) ? locale : mainLocale

  const [data, applyOptimistic] = useOptimistic(serverData, tagsReducer)
  const [, startTransition] = useTransition()
  const latest = useRef(data)
  latest.current = data
  // An Undo checks what is on screen, so its toast goes when the view does.
  const undoIds = useRef(new Set<string>())
  useEffect(
    () => () => {
      for (const id of undoIds.current) toast.dismiss(id)
    },
    [],
  )

  const [chosen, setChosen] = useState<TagId | null>(null)
  const [creating, setCreating] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [naming, setNaming] = useState(false)
  /** The language whose field the panel opens on, where "Translate" opened it (#1374). */
  const [namingIn, setNamingIn] = useState<Locale>()
  const [adding, setAdding] = useState(false)
  const [trying, setTrying] = useState(false)
  const pencil = useFocusAfterRename(renaming)
  const heading = useRef<HTMLHeadingElement>(null)
  const addButton = useRef<HTMLButtonElement>(null)
  const listColumn = useRef<HTMLDivElement>(null)
  // "Rename" opens its field once the menu has closed: an open menu keeps the focus to itself.
  const renameAfterClose = useRef(false)

  // "Translate" in the venue's settings (#1374): the tag, its names on that language's field. Once.
  const searchParams = useSearchParams()
  const arriving = searchParams.get(UNTRANSLATED_PARAM)
  // biome-ignore lint/correctness/useExhaustiveDependencies: what arrived, not what has moved since
  useEffect(() => {
    if (arriving === null) return
    const tag = data.tags.find((one) => one.id === searchParams.get(TAG_PARAM))
    replaceSearchParams({ [UNTRANSLATED_PARAM]: null, [TAG_PARAM]: null })
    const language = languages.find((one) => one === arriving)
    if (tag === undefined || language === undefined) return
    setChosen(tag.id)
    if (!canEdit) return
    setNamingIn(language)
    setNaming(true)
  }, [arriving])

  const nameOf = (tag: TagRow) => pickLocalized(tag.label, locale) ?? ''
  const selected =
    data.tags.find((tag) => tag.id === chosen) ??
    data.tags.find((tag) => !tag.archived) ??
    data.tags[0] ??
    null
  const counts = tagCounts(data)
  /**
   * The languages guests don't see a tag in (D220). A menu in one language can have one too: a tag
   * named only in a language that was removed.
   */
  const lacking = (tag: TagRow): string | null => {
    const missing = lackingLanguages(tag, shownLocales)
    if (missing.length === 0) return null
    const named = missing.map((language) => languageName(language, uiLocale))
    return format.list(named, { type: 'conjunction' })
  }
  const hiddenIn = selected === null ? null : lacking(selected)

  /** A control that removed itself must not leave focus on the page's body. */
  function rescueFocus(find: () => HTMLElement | null | undefined) {
    setTimeout(() => {
      const active = document.activeElement
      if (active === null || active === document.body || !active.isConnected) find()?.focus()
    })
  }

  function mutate(op: TagsOp, write: () => Promise<ActionResult>, after?: () => void) {
    return new Promise<boolean>((resolve) => {
      startTransition(async () => {
        applyOptimistic(op)
        let result: ActionResult
        try {
          result = await write()
        } catch {
          result = { ok: false, error: 'failed' }
        }
        if (!result.ok) toast.error(t(`errors.${result.error}`, { source: '' }), STAYS)
        else after?.()
        resolve(result.ok)
      })
    })
  }

  function offerUndo(undo: Undo) {
    undoIds.current.add(undo.id)
    toast.success(undo.text, {
      id: undo.id,
      action: {
        label: toasts('undo'),
        onClick: () => {
          if (!undo.stillCurrent(latest.current)) {
            toast.error(t('errors.stale'), STAYS)
            return
          }
          void mutate(undo.op, undo.write)
        },
      },
    })
  }

  const tagNow = (now: TagsData, id: TagId) => now.tags.find((tag) => tag.id === id)

  /** Saves a tag's name in one or more languages, or its colour; Undo saves it as it was. */
  function change(tag: TagRow, patch: Partial<Pick<TagRow, 'label' | 'color'>>, text: string) {
    const key = patch.label === undefined ? 'color' : 'label'
    const write = (next: typeof patch) => () => updateTagAction({ venueId, id: tag.id, ...next })
    const before = key === 'label' ? { label: tag.label } : { color: tag.color }
    return mutate({ type: 'upsert', tag: { ...tag, ...patch } }, write(patch), () =>
      offerUndo({
        id: `tag-${key}:${tag.id}`,
        text,
        op: { type: 'upsert', tag: { ...tag, ...before } },
        write: write(before),
        stillCurrent: (now) => sameValue(tagNow(now, tag.id)?.[key], patch[key]),
      }),
    )
  }

  function move(tagId: TagId, beforeId: TagId | null) {
    const back = nextTag(data, tagId)
    const write = (before: TagId | null) => () =>
      moveTagAction({ venueId, id: tagId, beforeId: before })
    void mutate({ type: 'move', tagId, beforeId }, write(beforeId), () =>
      offerUndo({
        id: `tag-move:${tagId}`,
        text: t('undo.reordered'),
        op: { type: 'move', tagId, beforeId: back },
        write: write(back),
        stillCurrent: (now) => nextTag(now, tagId) === beforeId,
      }),
    )
  }

  /** One place up or down: the menu's way to reorder without dragging (WCAG 2.5.7). */
  function step(tagId: TagId, by: -1 | 1) {
    const listed = data.tags.filter((tag) => !tag.archived).map((tag) => tag.id)
    const at = listed.indexOf(tagId)
    if (at < 0) return
    move(tagId, beforeIdForDrop(listed, tagId, at + by))
  }

  function archive(tag: TagRow, archived: boolean) {
    const name = nameOf(tag)
    const write = (next: boolean) => () =>
      setTagArchivedAction({ venueId, id: tag.id, archived: next })
    setChosen(tag.id)
    void mutate({ type: 'upsert', tag: { ...tag, archived } }, write(archived), () =>
      offerUndo({
        id: `tag-archive:${tag.id}`,
        text: words(archived ? 'archivedToast' : 'restoredToast', { n: name }),
        op: { type: 'upsert', tag: { ...tag, archived: !archived } },
        write: write(!archived),
        stillCurrent: (now) => tagNow(now, tag.id)?.archived === archived,
      }),
    )
    // The row leaves its list, and its menu with it.
    rescueFocus(() => heading.current)
  }

  async function create(name: string) {
    const tag: TagRow = {
      id: newId('tg'),
      label: { [mainLocale]: name } as LocalizedText,
      color: DEFAULT_TAG_COLOR,
      archived: false,
    }
    setCreating(false)
    setChosen(tag.id)
    rescueFocus(() => listColumn.current?.querySelector<HTMLElement>('[data-testid="tag-new"]'))
    await mutate(
      { type: 'upsert', tag },
      () => createTagAction({ venueId, id: tag.id, label: tag.label, color: tag.color }),
      // No Undo: a tag is never deleted, only archived.
      () => toast.success(words('created', { n: name }), { id: `tag-new:${tag.id}` }),
    )
  }

  function writeItems(tagId: TagId, add: NodeId[], remove: NodeId[]) {
    return () => setTagItemsAction({ venueId, tagId, add, remove })
  }

  /** "Add items" as one change; its Undo writes the opposite one. */
  function saveItems(tagId: TagId, add: NodeId[], remove: NodeId[]) {
    return mutate({ type: 'items', tagId, add, remove }, writeItems(tagId, add, remove), () =>
      offerUndo({
        id: `tag-items:${tagId}`,
        text: owner('st_saved'),
        op: { type: 'items', tagId, add: remove, remove: add },
        write: writeItems(tagId, remove, add),
        stillCurrent: (now) =>
          add.every((id) => now.items[id]?.tags.includes(tagId) === true) &&
          remove.every((id) => now.items[id]?.tags.includes(tagId) === false),
      }),
    )
  }

  function untag(tag: TagRow, itemId: NodeId, itemName: string) {
    const listed = itemsOfTag(data, tag.id)
    const at = listed.findIndex((item) => item.id === itemId)
    const next = listed[at + 1] ?? listed[at - 1]
    void mutate(
      { type: 'items', tagId: tag.id, add: [], remove: [itemId] },
      writeItems(tag.id, [], [itemId]),
      () =>
        offerUndo({
          id: `untag:${tag.id}:${itemId}`,
          text: words('untagged', { n: itemName }),
          op: { type: 'items', tagId: tag.id, add: [itemId], remove: [] },
          write: writeItems(tag.id, [itemId], []),
          stillCurrent: (now) => now.items[itemId]?.tags.includes(tag.id) === false,
        }),
    )
    rescueFocus(
      () =>
        (next ? document.querySelector<HTMLElement>(`[data-untag="${next.id}"]`) : null) ??
        addButton.current,
    )
  }

  const menuOf = (tag: TagRow) => {
    const listed = data.tags.filter((other) => !other.archived)
    const at = listed.findIndex((other) => other.id === tag.id)
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-8 shrink-0"
            aria-label={t('actions.more', { name: nameOf(tag) })}
            data-testid="tag-menu"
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
            data-testid="tag-rename-item"
            onSelect={() => {
              setChosen(tag.id)
              renameAfterClose.current = true
            }}
          >
            <PencilIcon aria-hidden />
            {t('actions.rename')}
          </DropdownMenuItem>
          {tag.archived ? null : (
            <>
              {at > 0 ? (
                <DropdownMenuItem data-testid="tag-move-up" onSelect={() => step(tag.id, -1)}>
                  <ArrowUpIcon aria-hidden />
                  {t('actions.moveUp')}
                </DropdownMenuItem>
              ) : null}
              {at < listed.length - 1 ? (
                <DropdownMenuItem data-testid="tag-move-down" onSelect={() => step(tag.id, 1)}>
                  <ArrowDownIcon aria-hidden />
                  {t('actions.moveDown')}
                </DropdownMenuItem>
              ) : null}
            </>
          )}
          <DropdownMenuItem
            data-testid={tag.archived ? 'tag-restore' : 'tag-archive'}
            onSelect={() => archive(tag, !tag.archived)}
          >
            {tag.archived ? <ArchiveRestoreIcon aria-hidden /> : <ArchiveIcon aria-hidden />}
            {tag.archived ? t('tags.restoreShort') : words('archive')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    )
  }

  return (
    <div className="grid min-w-0 gap-4" data-testid="tags-view">
      <GuestFilterLine
        venueId={venueId}
        features={features}
        canEdit={canSwitchFilter}
        onTry={() => setTrying(true)}
      />
      <div className="grid min-w-0 gap-6 lg:grid-cols-[18rem_minmax(0,1fr)]">
        <div ref={listColumn} className="min-w-0">
          <TagList
            tags={data.tags}
            names={nameOf}
            counts={counts}
            lacking={lacking}
            selected={selected?.id ?? null}
            canEdit={canEdit}
            onSelect={(id) => {
              setChosen(id)
              setRenaming(false)
            }}
            onMove={move}
            onNew={() => setCreating(true)}
            menuOf={menuOf}
            creating={
              creating ? (
                <NewTagForm
                  onCreate={(name) => void create(name)}
                  onCancel={() => {
                    setCreating(false)
                    rescueFocus(() =>
                      listColumn.current?.querySelector<HTMLElement>('[data-testid="tag-new"]'),
                    )
                  }}
                />
              ) : null
            }
          />
        </div>
        {selected === null ? null : (
          <section className="grid min-w-0 content-start gap-4" data-testid="tag-detail">
            <div className="flex min-w-0 items-center gap-1">
              {renaming && canEdit ? (
                <RenameField
                  key={selected.id}
                  testId="tag-rename"
                  // A tag with no name in this language starts with the one it has in another, and
                  // saving that as it is gives it the name (D220).
                  initial={selected.label[renameLocale] ?? ''}
                  typed={selected.label[renameLocale] ?? nameOf(selected)}
                  label={words('tagName')}
                  maxLength={MAX_TAG_NAME_LENGTH}
                  className="flex-1"
                  onCancel={() => setRenaming(false)}
                  onSave={(name) => {
                    setRenaming(false)
                    void change(
                      selected,
                      { label: { ...selected.label, [renameLocale]: name } },
                      t('undo.renamed', { name }),
                    )
                  }}
                />
              ) : (
                <>
                  <h2
                    ref={heading}
                    tabIndex={-1}
                    className="min-w-0 text-lg font-semibold [overflow-wrap:anywhere]"
                  >
                    {nameOf(selected)}
                  </h2>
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
                        data-testid="tag-pencil"
                      >
                        <PencilIcon aria-hidden />
                      </Button>
                      <span className="ml-auto">{menuOf(selected)}</span>
                    </>
                  ) : null}
                </>
              )}
            </div>
            <OtherLanguages
              tag={selected}
              locale={locale}
              languages={languages}
              onOpen={
                canEdit
                  ? () => {
                      setNamingIn(undefined)
                      setNaming(true)
                    }
                  : undefined
              }
            />
            {hiddenIn === null ? null : (
              <TagGap className="text-sm">{words('notSeen', { languages: hiddenIn })}</TagGap>
            )}
            {selected.archived ? (
              <p className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
                {words('archivedSay')}
              </p>
            ) : (
              <fieldset className="m-0 grid min-w-0 gap-2 border-0 p-0">
                <legend className="mb-2 text-sm font-semibold">{fields('colour')}</legend>
                {canEdit ? (
                  <div className="flex flex-wrap gap-2">
                    {TAG_COLORS.map((color) => (
                      <button
                        key={color}
                        type="button"
                        aria-pressed={selected.color === color}
                        aria-label={fields(`colours.${color}`)}
                        onClick={() => {
                          if (color !== selected.color) {
                            void change(selected, { color }, owner('st_saved'))
                          }
                        }}
                        className={cn(
                          'flex size-11 items-center justify-center rounded-md border outline-none focus-visible:ring-[3px] focus-visible:ring-ring',
                          selected.color === color && 'border-ring ring-2 ring-ring',
                        )}
                        data-testid={`tag-colour-${color}`}
                      >
                        <span
                          className={cn('size-6 rounded-full border', TAG_COLOR_CLASSES[color])}
                          aria-hidden
                        />
                      </button>
                    ))}
                  </div>
                ) : (
                  <TagChip color={selected.color}>{fields(`colours.${selected.color}`)}</TagChip>
                )}
              </fieldset>
            )}
            <TaggedItems
              data={data}
              tag={selected}
              // An archived tag's items stay as they are: taking one off could not be undone.
              canEdit={canAssign && !selected.archived}
              addRef={addButton}
              onAdd={() => setAdding(true)}
              onRemove={(itemId, itemName) => untag(selected, itemId, itemName)}
            />
          </section>
        )}
      </div>
      {naming && selected ? (
        <NamesPanel
          key={selected.id}
          locales={languages}
          focusLocale={namingIn}
          values={selected.label}
          posNames={{}}
          onClose={() => {
            setNaming(false)
            rescueFocus(() => document.querySelector<HTMLElement>('[data-testid="tag-names"]'))
          }}
          onSave={(next, changed) => {
            const label: LocalizedText = { ...selected.label }
            for (const language of changed) {
              const text = next[language]?.trim() ?? ''
              if (text === '') delete label[language]
              else label[language] = text
            }
            return changed.length === 0
              ? Promise.resolve(true)
              : change(selected, { label }, owner('st_saved'))
          }}
        />
      ) : null}
      {adding && selected ? (
        <AddItemsSheet
          data={data}
          tagId={selected.id}
          tagName={nameOf(selected)}
          onClose={() => {
            setAdding(false)
            // The sheet is gone with its own return of the focus.
            rescueFocus(() => addButton.current)
          }}
          onSave={(add, remove) => saveItems(selected.id, add, remove)}
        />
      ) : null}
      <TryFilterSheet
        open={trying}
        onOpenChange={setTrying}
        venueId={venueId}
        menuId={menuId}
        tags={data.tags}
      />
    </div>
  )
}

/** "New tag": its name in the venue's main language; colour and the other languages come after. */
function NewTagForm({
  onCreate,
  onCancel,
}: {
  onCreate: (name: string) => void
  onCancel: () => void
}) {
  const words = useTranslations('composer.tagsView')
  const rename = useTranslations('composer.rename')
  const [name, setName] = useState('')
  function submit(event: FormEvent) {
    event.preventDefault()
    if (name.trim() !== '') onCreate(name.trim())
  }
  return (
    <form
      onSubmit={submit}
      className="grid gap-2 rounded-lg border bg-card p-3"
      data-testid="tag-create"
    >
      <Input
        // biome-ignore lint/a11y/noAutofocus: the field the person just asked for
        autoFocus
        value={name}
        maxLength={MAX_TAG_NAME_LENGTH}
        aria-label={words('tagName')}
        placeholder={words('tagName')}
        className="phone:min-h-11"
        onChange={(event) => setName(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            onCancel()
          }
        }}
      />
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="outline" size="sm" onClick={onCancel}>
          {rename('cancel')}
        </Button>
        <Button type="submit" size="sm" disabled={name.trim() === ''} data-testid="tag-add">
          {words('add')}
        </Button>
      </div>
    </form>
  )
}

/** The tag's name in the venue's other languages, and the panel that edits them (#1366). */
function OtherLanguages({
  tag,
  locale,
  languages,
  onOpen,
}: {
  tag: TagRow
  locale: Locale
  languages: readonly Locale[]
  onOpen: (() => void) | undefined
}) {
  const t = useTranslations('composer')
  if (languages.length < 2) return null
  // The line names one language, in the words of this screen's: Bulgarian to an English reader and
  // English to a Bulgarian one. Any other set of languages has the button alone.
  const [other, ...more] = languages.filter((language) => language !== locale)
  const named =
    other !== undefined &&
    more.length === 0 &&
    languages.includes(locale) &&
    other === (locale === 'bg_BG' ? 'en_US' : 'bg_BG')
  const text = other === undefined ? undefined : tag.label[other]
  return (
    <p className="flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground">
      {named ? (
        <span className="[overflow-wrap:anywhere]">
          {text ? t('tagsView.otherName', { n: text }) : t('tagsView.otherNone')}
        </span>
      ) : null}
      {onOpen ? (
        <Button
          type="button"
          variant="link"
          size="sm"
          className="h-auto p-0 phone:min-h-11"
          onClick={onOpen}
          data-testid="tag-names"
        >
          {t('names.menu')}
        </Button>
      ) : null}
    </p>
  )
}

/** The items that hold the chosen tag, over all menus. */
function TaggedItems({
  data,
  tag,
  canEdit,
  addRef,
  onAdd,
  onRemove,
}: {
  data: TagsData
  tag: TagRow
  canEdit: boolean
  addRef: React.Ref<HTMLButtonElement>
  onAdd: () => void
  onRemove: (itemId: NodeId, itemName: string) => void
}) {
  const t = useTranslations('composer.tagsView')
  const items = itemsOfTag(data, tag.id)
  const manyMenus = new Set(data.places.map((place) => place.menu)).size > 1
  return (
    <div className="grid min-w-0 gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold" data-testid="tag-items-heading">
          {t('itemsWithTag', { n: items.length })}
        </h3>
        {canEdit ? (
          <Button
            ref={addRef}
            type="button"
            variant="outline"
            size="sm"
            onClick={onAdd}
            data-testid="tag-add-items"
          >
            <PlusIcon aria-hidden />
            {t('addItems')}
          </Button>
        ) : null}
      </div>
      {items.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('noItems')}</p>
      ) : (
        <ul className="grid gap-1" data-testid="tag-items">
          {items.map((item) => (
            <li
              key={item.id}
              className="flex min-h-11 min-w-0 items-center gap-2 rounded-md border px-3 py-1"
              data-testid="tag-item"
              data-item-id={item.id}
            >
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                <span className="block text-sm font-medium">{item.name}</span>
                <span className="block text-xs text-muted-foreground">
                  {manyMenus ? `${item.place.section} · ${item.place.menu}` : item.place.section}
                </span>
              </span>
              {canEdit ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-8 shrink-0"
                  aria-label={t('removeFromItem', { n: item.name })}
                  onClick={() => onRemove(item.id, item.name)}
                  data-untag={item.id}
                >
                  <XIcon aria-hidden />
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
