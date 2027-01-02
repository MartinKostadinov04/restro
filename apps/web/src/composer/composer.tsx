'use client'

// The composer: the section tree on the left, the items of the open section on the right, drag
// and drop between them. The server hands it a view (./view-model.ts); every change is applied to
// that view at once (useOptimistic + ./reducer.ts) while a server action (./actions.ts) writes
// it through apply(). If the action fails, the optimistic view is dropped: the base view never
// changed, so the screen goes back by itself and a toast says why.
//
// Layout and interaction are ported from the Platform's builder (tree + side sheet + drag-and-drop
// lists, Ontology/Show.jsx and RenderGraph.jsx); the layout lives apart from the schema here
// (placements and sort keys), where the Platform freezes it inside the ontology.
//
// It is the Structure subtab of the venue's composer (D92) and edits one menu, the one in the URL
// (`?menu=`, brief S6): every action names it. What a venue may do depends on its source (D89,
// D90, D92): one without a till creates, renames and deletes sections and items; one with a till
// moves, reorders, hides, renames over the till's text and has sections of its own.
import {
  DragDropContext,
  type DragStart,
  type DragUpdate,
  type DropResult,
  type ResponderProvided,
} from '@hello-pangea/dnd'
import {
  type Currency,
  isId,
  type Locale,
  type LocalizedText,
  type NodeId,
  newId,
  type PaymentMode,
  type SectionLayout,
  type TagId,
} from '@restro/core'
import { PlusIcon } from 'lucide-react'
import { useRouter, useSearchParams } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { useEffect, useMemo, useOptimistic, useRef, useState, useTransition } from 'react'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { pickLocalized } from '@/fields/localized'
import { parseMoneyInput } from '@/fields/money-input'
import { TillLabelProvider } from '@/fields/till-label'
import { refreshIfReachable } from '@/hooks/use-timed-refresh'
import { isAdminLocale, toDataLocale } from '@/i18n/locales'
import { canOf, type MenuKey, mayName, SHEET_KEYS, STRUCTURE_KEYS } from '@/lib/held'
import { cn } from '@/lib/utils'
import type { ActionResult } from './action-result'
import {
  createItemAction,
  createSectionAction,
  deleteItemAction,
  deleteSectionAction,
  moveItemsAction,
  moveSectionAction,
  placeItemAction,
  renameItemAction,
  renameSectionAction,
  restoreItemAction,
  restoreSectionAction,
  setItemHiddenAction,
  setSectionHiddenAction,
  setSectionLayoutAction,
  undoSectionNamesAction,
} from './actions'
import {
  type ComposerActions,
  ComposerProvider,
  type RenameTarget,
  type Selection,
  type TagDraft,
} from './composer-context'
import {
  DROP_TARGET_ATTR,
  parseDraggable,
  parseItemDroppable,
  parseSectionList,
  resolveDrop,
  resolvePointerDrop,
  UNSORTED_KEY,
} from './dnd'
import { FieldMayContext, fieldMayOf } from './field-may'
import { ItemPane } from './item-pane'
import { ComposerItemSheet } from './item-panel-now'
import {
  ITEM_PARAM,
  NAMES_PARAM,
  replaceSearchParams,
  SECTION_PARAM,
  UNTRANSLATED_PARAM,
} from './item-param'
import { itemName, sectionTitle } from './labels'
import { changedNames, namesAfter, namesWrite, sameNames } from './names'
import { type NameAnswers, NamesPanel } from './names-panel'
import { NewItemDialog } from './new-item-dialog'
import { NewSectionDialog } from './new-section-dialog'
import { setItemPaymentModeAction } from './payment-mode-actions'
import { type KeyedId, keyAtEnd, planKeys } from './plan'
import { type ComposerOp, reduceView } from './reducer'
import { SectionTree } from './section-tree'
import { SelectionBar } from './selection-bar'
import { setItemsSoldOutAction } from './sold-out-actions'
import { SoldOutChip } from './sold-out-chip'
import { InTabRow } from './tab-row'
import { createTagAction } from './tag-actions'
import type { FinishKind } from './to-finish'
import { childIdsOf } from './tree'
import { goneRows, itemSwitch, listedSections, shownChildIds, storedIndex } from './truth'
import {
  deletedItemOf,
  deletedSectionOf,
  type ItemMove,
  inverseItemMove,
  inverseItemsMove,
  inverseSectionMove,
  itemHiddenIs,
  itemMoveKind,
  itemMoveStands,
  itemsMoveStands,
  planItemsMove,
  restoredSections,
  type SectionMove,
  sectionMoveStands,
  type UndoPlan,
} from './undo'
import { useOpenItem } from './use-open-item'
import type {
  ComposerIssue,
  ComposerItem,
  ComposerNames,
  ComposerSection,
  ComposerTag,
  ComposerView,
} from './view-model'

interface ComposerProps {
  readonly venueId: string
  /** The menu the composer edits (`?menu=`, brief S6): every action names it. */
  readonly menuId: NodeId
  readonly view: ComposerView
  readonly defaultLocale: Locale
  /** Every listed language, the main one first; guests may see fewer (D218). */
  readonly enabledLocales: readonly Locale[]
  /** The languages guests see, the main one first: the reminders ask for these. */
  readonly shownLocales: readonly Locale[]
  /** The venue's currency: the price of a new item is in it. */
  readonly currency: Currency
  /** The menu permissions the person holds at the venue (D212); each control asks its own. */
  readonly held: readonly MenuKey[]
  /** The venue has a till: its items come from the till only, none are made by hand (D66). */
  readonly hasTill: boolean
  /** The venue's item default where pay first can take effect (D122 §8); null = no such row. */
  readonly payFirstDefault: PaymentMode | null
}

/**
 * The section to open first: the one in the URL, else the first one still in the list, else
 * Unsorted. With every section dropped by the POS and nothing unsorted, none: the fold opens.
 */
function initialSelection(view: ComposerView, requested: string | null): Selection | null {
  if (requested === UNSORTED_KEY) return UNSORTED_KEY
  if (requested !== null && isId('nd', requested) && view.sections[requested]) return requested
  return shownChildIds(view, null)[0] ?? (view.unsortedIds.length > 0 ? UNSORTED_KEY : null)
}

/** One refusal per section on screen at a time, the panel's and the row's alike. */
const staleToast = (sectionId: NodeId) => `names-stale:${sectionId}`

export function Composer({
  venueId,
  menuId,
  view: serverView,
  defaultLocale,
  enabledLocales,
  shownLocales,
  currency,
  held,
  hasTill,
  payFirstDefault,
}: ComposerProps) {
  const t = useTranslations('composer')
  const can = useMemo(() => canOf(held), [held])
  // A new item or section is refused whole when it carries a name its maker may not write.
  const namedLocales = can('menu.item_translate') ? enabledLocales : [defaultLocale]
  const changesSomething = STRUCTURE_KEYS.some(can)
  const itemPanel = useTranslations('itemSheet.panel')
  const owner = useTranslations('ownerSettings')
  const modes = useTranslations('options.payment_mode')
  const uiLocale = useLocale()
  const locale = toDataLocale(isAdminLocale(uiLocale) ? uiLocale : 'bg')
  const searchParams = useSearchParams()
  const router = useRouter()
  const [view, applyOptimistic] = useOptimistic(serverView, reduceView)
  const [, startTransition] = useTransition()

  const [requested, setRequested] = useState<Selection | null>(() =>
    initialSelection(serverView, searchParams.get(SECTION_PARAM)),
  )
  const [collapsed, setCollapsed] = useState<ReadonlySet<NodeId>>(new Set())
  const [dialog, setDialog] = useState<{ open: boolean; parentId: NodeId | null }>({
    open: false,
    parentId: null,
  })
  const [itemDialog, setItemDialog] = useState<{ open: boolean; sectionId: NodeId | null }>({
    open: false,
    sectionId: null,
  })

  // A section that vanished (or a first visit) falls back to the first one.
  const selection: Selection | null =
    requested === UNSORTED_KEY || (requested !== null && view.sections[requested])
      ? requested
      : initialSelection(view, null)
  const [openItemId, showItem] = useOpenItem(searchParams.get(ITEM_PARAM))

  const expanded = useMemo(
    () => new Set((Object.keys(view.sections) as NodeId[]).filter((id) => !collapsed.has(id))),
    [view.sections, collapsed],
  )

  // Ticked items (bulk tags) and the narrowing belong to the screen, not to the document.
  const [ticked, setTicked] = useState<ReadonlySet<NodeId>>(new Set())
  // What the open list is narrowed to, and in which section: never carried to another one.
  const [narrow, setNarrow] = useState<{ at: Selection | null; kind: FinishKind } | null>(null)
  // The section whose name in every language is open in the panel.
  const [naming, setNaming] = useState<NodeId | null>(null)
  /** The language whose field the panel opens on, where "Translate" opened it (#1374). */
  const [namingIn, setNamingIn] = useState<Locale>()
  const namesOpener = useRef<HTMLElement | null>(null)
  // The name being edited in place.
  const [renaming, setRenaming] = useState<RenameTarget | null>(null)
  const namesAtRename = useRef<ComposerNames | undefined>(undefined)
  /** A rename in the row refused over newer names, until the server's page has sent them. */
  const refusedRename = useRef<{ sectionId: NodeId; over: ComposerNames } | null>(null)
  // The next Save of that field is over the first newer names, once: what changes after them
  // is for that Save to be refused over.
  useEffect(() => {
    const refused = refusedRename.current
    const now = refused && serverView.sections[refused.sectionId]?.names
    if (!refused || !now || sameNames(now, refused.over)) return
    namesAtRename.current = now
    refusedRename.current = null
  })
  // A rename writes the language the composer shows; one the venue does not use is its main one.
  const renameLocale = enabledLocales.includes(locale) ? locale : defaultLocale
  const languages = [defaultLocale, ...enabledLocales.filter((other) => other !== defaultLocale)]
  // The open list's items in its order: only they count as ticked, so the bar never holds one the
  // list no longer shows (moved away from its row's "…", or gone).
  const openIds = useMemo(
    () =>
      selection === null
        ? []
        : selection === UNSORTED_KEY
          ? view.unsortedIds
          : (view.placements[selection] ?? []).map((placement) => placement.itemId),
    [selection, view.unsortedIds, view.placements],
  )
  const selected = useMemo(
    () => new Set(openIds.filter((id) => ticked.has(id) && view.items[id] !== undefined)),
    [openIds, ticked, view.items],
  )

  // "Translate" in the venue's settings (#1374): the section narrowed to what lacks the language,
  // or its names on that language's field. Once: the address drops what it asked, so neither a
  // reload nor Back does it again.
  const arriving = searchParams.get(UNTRANSLATED_PARAM)
  // biome-ignore lint/correctness/useExhaustiveDependencies: what arrived, not what has moved since
  useEffect(() => {
    if (arriving === null) return
    const names = searchParams.has(NAMES_PARAM)
    const named = searchParams.get(SECTION_PARAM)
    const at = initialSelection(view, named)
    replaceSearchParams({ [UNTRANSLATED_PARAM]: null, [NAMES_PARAM]: null })
    const language = enabledLocales.find((one) => one === arriving)
    // A section that is gone: the one shown in its place was not asked for.
    if (language === undefined || (named !== null && named !== at)) return
    setRequested(at)
    if (!names) {
      setNarrow({ at, kind: `translation:${language}` })
    } else if (
      (can('menu.section_name') || can('menu.item_translate')) &&
      at !== null &&
      at !== UNSORTED_KEY
    ) {
      setNamingIn(language)
      setNaming(at)
    }
  }, [arriving])

  // The view as it is now, for an Undo pressed some seconds after the change it takes back.
  const latestView = useRef(view)
  latestView.current = view

  /**
   * Applies a change on screen now and writes it in the background; a refusal rolls it back.
   * Resolves true when the write was saved (callers that must wait for it, such as a new tag the
   * item sheet is about to use, await it). A change that can be taken back says so in a toast with
   * Undo (`undo`).
   */
  function mutate(
    op: ComposerOp | null,
    write: () => Promise<ActionResult>,
    undo?: UndoPlan<ActionResult>,
    /**
     * A rename, which is refused where the name changed meanwhile: the item panel's sentence, not
     * Undo's, on screen until it is closed, the rename succeeds or what was typed is dropped.
     */
    rename?: { readonly sectionId: NodeId; readonly onStale: () => void },
  ): Promise<boolean> {
    return new Promise((resolve) => {
      startTransition(async () => {
        if (op !== null) applyOptimistic(op)
        let result: ActionResult
        try {
          result = await write()
        } catch {
          result = { ok: false, error: 'failed' }
        }
        if (result.ok && rename !== undefined) toast.dismiss(staleToast(rename.sectionId))
        if (!result.ok && result.error === 'stale' && rename !== undefined) {
          toast.error(itemPanel('staleSave'), {
            id: staleToast(rename.sectionId),
            duration: Number.POSITIVE_INFINITY,
            closeButton: true,
          })
          rename.onStale()
        } else if (!result.ok) {
          toast.error(t(`errors.${result.error}`, { source: view.tillLabel }))
        } else if (result.warning === 'live_not_queued') toast.warning(t('soldOut.liveLater'))
        if (result.ok && undo !== undefined) offerUndo(undo)
        resolve(result.ok)
      })
    })
  }

  /**
   * The toast that says what happened and takes it back with one tap (operational-screens.md,
   * Undo): the inverse is written through the same server actions, so it is one more change set.
   * It is only sent while the thing still stands as the change left it; otherwise the Undo says so
   * and writes nothing, never over a newer change.
   */
  function offerUndo(undo: UndoPlan<ActionResult>) {
    toast.success(undo.text, {
      id: undo.id,
      action: {
        label: owner('st_undo'),
        onClick: () => {
          if (!undo.stillCurrent(latestView.current)) {
            toast.error(t('errors.stale'), {
              duration: Number.POSITIVE_INFINITY,
              closeButton: true,
            })
            return
          }
          void mutate(undo.op, undo.write)
        },
      },
    })
  }

  /** The panel's Save: the changed languages, in one change set, so one Undo takes all back. */
  function saveNames(
    sectionId: NodeId,
    next: LocalizedText,
    typed: Locale[],
    /** The names the panel showed: what the save must still find there. */
    loaded: ComposerNames,
    onStale: () => void,
    answers: NameAnswers,
  ): Promise<boolean> {
    const { keep, take } = answers
    const rename = { sectionId, onStale }
    const answered = keep.length + take.length > 0
    const names = view.sections[sectionId]?.names
    if (!names) return Promise.resolve(false)
    // Only what was typed over: a language that moved on meanwhile keeps its name. The POS's own
    // text typed as ours stores nothing (D64), so it reads as an empty field.
    const own: LocalizedText = { ...names.own }
    for (const language of typed) {
      const text = next[language]?.trim() ?? ''
      if (text === '' || text === names.pos[language]) delete own[language]
      else own[language] = text
    }
    const changed = changedNames(names.own, own)
    if (changed.length === 0 && !answered) return Promise.resolve(true)
    // A name taken from the POS is no longer ours: the screen shows that at once.
    for (const language of take) delete own[language]
    const change = (values: LocalizedText, over: ComposerNames) => ({
      op: {
        type: 'setSectionNames' as const,
        sectionId,
        own: values,
        changed: [...changed, ...take],
        locale,
        mainLocale: defaultLocale,
      },
      write: () =>
        renameSectionAction({
          venueId,
          menuId,
          sectionId,
          ...namesWrite(changed, values, names.pos),
          loaded: over,
        }),
    })
    const { op, write } = change(own, loaded)
    // An answer is taken back with the reference to the POS's text it replaced, which only the
    // server holds: the save says what to send back.
    if (answered) {
      let steps: Extract<ActionResult, { ok: true }>['undo']
      const answer = async () => {
        const result = await renameSectionAction({
          venueId,
          menuId,
          sectionId,
          ...namesWrite(changed, own, names.pos),
          loaded,
          keep,
          take,
        })
        if (result.ok) steps = result.undo
        return result
      }
      return mutate(
        op,
        answer,
        {
          id: `names:${sectionId}`,
          text: owner('st_saved'),
          stillCurrent: () => true,
          op: null,
          write: () =>
            undoSectionNamesAction({ venueId, menuId, sectionId, steps: [...(steps ?? [])] }),
        },
        rename,
      )
    }
    const id = `names:${sectionId}`
    // A section's first name has no Undo: the server refuses a rename that leaves it with none.
    const unnamed = [names.own, names.pos].every((texts) => Object.values(texts).every((v) => !v))
    if (unnamed) {
      return mutate(op, write, undefined, rename).then((saved) => {
        if (saved) toast.success(owner('st_saved'), { id })
        return saved
      })
    }
    return mutate(
      op,
      write,
      {
        id,
        text: owner('st_saved'),
        stillCurrent: (now) =>
          changedNames(now.sections[sectionId]?.names?.own ?? {}, own).length === 0,
        ...change(names.own, { own, pos: names.pos }),
      },
      rename,
    )
  }

  // The panel closed: focus goes back to what opened it, or, where that is gone (the link of a
  // language now filled in), to the section's "…".
  const namedBefore = useRef(false)
  useEffect(() => {
    if (naming !== null) {
      namedBefore.current = true
      return undefined
    }
    if (!namedBefore.current) return undefined
    namedBefore.current = false
    const timer = setTimeout(() => {
      if (document.activeElement !== document.body) return
      const opener = namesOpener.current
      const next = opener?.isConnected
        ? opener
        : document.querySelector<HTMLElement>(
            '[data-testid="item-pane"] [data-testid="section-menu"]',
          )
      next?.focus()
    })
    return () => clearTimeout(timer)
  }, [naming])

  const select = (next: Selection) => {
    setRequested(next)
    setTicked(new Set())
    setNarrow(null)
    replaceSearchParams({ [SECTION_PARAM]: next })
  }

  /** A tag as the view shows it, from what the form or the sheet gave. */
  function tagOf(id: TagId, draft: TagDraft, archived: boolean): ComposerTag {
    return {
      id,
      name: pickLocalized(draft.label, locale) ?? '',
      label: draft.label,
      color: draft.color,
      archived,
    }
  }

  /** Keys that put `itemId` at `index` of a section's list (the end if no index). */
  function itemKeys(toSectionId: NodeId, itemId: NodeId, index: number | undefined) {
    const others: KeyedId<NodeId>[] = (view.placements[toSectionId] ?? [])
      .filter((placement) => placement.itemId !== itemId)
      .map((placement) => ({ id: placement.itemId, key: placement.sortKey }))
    return index === undefined
      ? [{ id: itemId, key: keyAtEnd(others) }]
      : planKeys(others, itemId, index)
  }

  function placeItem(
    itemId: NodeId,
    fromSectionId: NodeId | null,
    toSectionId: NodeId | null,
    index?: number,
  ) {
    const keys = toSectionId === null ? [] : itemKeys(toSectionId, itemId, index)
    const move: ItemMove = { itemId, fromSectionId, toSectionId, keys }
    const inverse = inverseItemMove(view, move)
    mutate(
      { type: 'placeItem', itemId, fromSectionId, toSectionId, keys },
      () => placeItemAction({ venueId, menuId, itemId, fromSectionId, toSectionId, keys }),
      inverse === null
        ? undefined
        : {
            id: `move:${itemId}`,
            text:
              itemMoveKind(move) === 'reordered'
                ? t('undo.reordered')
                : toSectionId === null
                  ? t('undo.movedUnsorted')
                  : t('undo.movedTo', {
                      name: itemName(view, itemId, t('unnamedItem')),
                      section: sectionTitle(view, toSectionId, t('untitledSection')),
                    }),
            stillCurrent: (now) => itemMoveStands(now, move),
            op: { type: 'placeItem', ...inverse },
            write: () => placeItemAction({ venueId, menuId, ...inverse }),
          },
    )
  }

  /** Every ticked item of the open list, to the end of another section, in one change (#1450). */
  function moveSelected(toSectionId: NodeId | null) {
    const ids = [...selected]
    if (selection === null || ids.length === 0) return
    const from = selection === UNSORTED_KEY ? null : selection
    const move = planItemsMove(view, ids, from, toSectionId)
    const inverse = inverseItemsMove(view, move)
    const count = ids.length
    const undo: UndoPlan<ActionResult> | undefined =
      inverse === null
        ? undefined
        : {
            id: `move-items:${from ?? UNSORTED_KEY}`,
            text:
              toSectionId === null
                ? t('undo.movedManyUnsorted', { count })
                : t('undo.movedMany', {
                    count,
                    section: sectionTitle(view, toSectionId, t('untitledSection')),
                  }),
            stillCurrent: (now) => itemsMoveStands(now, move),
            op: { type: 'moveItems', ...inverse },
            write: () => moveItemsAction({ venueId, menuId, ...inverse }),
          }
    void mutate(
      { type: 'moveItems', ...move },
      () => moveItemsAction({ venueId, menuId, ...move }),
      undo,
    ).then((saved) => {
      // Refused: they are back where they were, still ticked.
      if (!saved) return
      setTicked((current) => new Set([...current].filter((id) => !ids.includes(id))))
    })
    focusList.current = true
  }

  // The bar goes with what was moved, and the focus it held would be lost: it goes to the list.
  const focusList = useRef(false)
  useEffect(() => {
    if (!focusList.current || selected.size > 0) return undefined
    focusList.current = false
    // After the closing menu has had its own go at the focus.
    const timer = setTimeout(() => {
      if (document.activeElement !== document.body) return
      document.querySelector<HTMLElement>('[data-testid="item-pane"]')?.focus()
    })
    return () => clearTimeout(timer)
  }, [selected.size])

  /** One step up or down in the list the item is in (the "…" menu's Move up and Move down). */
  function stepItem(itemId: NodeId, sectionId: NodeId, step: -1 | 1) {
    const list = view.placements[sectionId] ?? []
    const at = list.findIndex((placement) => placement.itemId === itemId)
    if (at < 0 || at + step < 0 || at + step >= list.length) return
    placeItem(itemId, sectionId, sectionId, at + step)
  }

  function moveSection(sectionId: NodeId, parentId: NodeId | null, index?: number) {
    const others: KeyedId<NodeId>[] = childIdsOf(view, parentId)
      .filter((id) => id !== sectionId)
      .map((id) => ({ id, key: view.sections[id]?.sortKey ?? '' }))
    // `index` counts the sections a person sees; the folded ones keep their places between them.
    const keys =
      index === undefined
        ? [{ id: sectionId, key: keyAtEnd(others) }]
        : planKeys(
            others,
            sectionId,
            storedIndex(
              childIdsOf(view, parentId),
              shownChildIds(view, parentId),
              sectionId,
              index,
            ),
          )
    const move: SectionMove = { sectionId, parentId, keys }
    const inverse = inverseSectionMove(view, move)
    const reordered = view.sections[sectionId]?.parentId === parentId
    mutate(
      { type: 'moveSection', sectionId, parentId, keys },
      () => moveSectionAction({ venueId, menuId, sectionId, parentId, keys }),
      inverse === null
        ? undefined
        : {
            id: `move:${sectionId}`,
            text: reordered
              ? t('undo.reordered')
              : parentId === null
                ? t('undo.movedTop')
                : t('undo.movedTo', {
                    name: sectionTitle(view, sectionId, t('untitledSection')),
                    section: sectionTitle(view, parentId, t('untitledSection')),
                  }),
            stillCurrent: (now) => sectionMoveStands(now, move),
            op: { type: 'moveSection', ...inverse },
            write: () => moveSectionAction({ venueId, menuId, ...inverse }),
          },
    )
    if (parentId !== null) {
      setCollapsed((current) => {
        const next = new Set(current)
        next.delete(parentId)
        return next
      })
    }
  }

  /** One step up or down among the sections of the same parent. */
  function stepSection(sectionId: NodeId, step: -1 | 1) {
    const parentId = view.sections[sectionId]?.parentId ?? null
    const siblings = shownChildIds(view, parentId)
    const at = siblings.indexOf(sectionId)
    if (at < 0 || at + step < 0 || at + step >= siblings.length) return
    moveSection(sectionId, parentId, at + step)
  }

  function createSection(parentId: NodeId | null, title: LocalizedText) {
    const id = newId('nd')
    const siblings = childIdsOf(view, parentId).map((sibling) => ({
      id: sibling,
      key: view.sections[sibling]?.sortKey ?? '',
    }))
    const sortKey = keyAtEnd(siblings)
    const section: ComposerSection = {
      id,
      parentId,
      title: title[locale] ?? title[defaultLocale] ?? Object.values(title)[0] ?? '',
      origin: 'owned',
      hidden: false,
      shown: false,
      ownShown: true,
      sortKey,
      childIds: [],
      issues: [],
      nameFromTill: false,
      layout: 'vertical',
    }
    mutate({ type: 'addSection', section }, () =>
      createSectionAction({ venueId, menuId, id, parentId, title, sortKey }),
    )
    select(id)
    if (parentId !== null) {
      setCollapsed((current) => {
        const next = new Set(current)
        next.delete(parentId)
        return next
      })
    }
  }

  // Items made by hand are for venues without a till, and for owners and admins.
  const mayCreateItem = can('menu.item_add') && !hasTill

  /**
   * Creates an item by hand at the end of a section (or in Unsorted), then opens its sheet so the
   * person can fill in allergens, description and photo. The price goes to the server as typed;
   * the screen shows it at once, converted by the same rule (core's money module).
   */
  function createItem(sectionId: NodeId | null, name: LocalizedText, price: string) {
    const id = newId('nd')
    const others: KeyedId<NodeId>[] =
      sectionId === null
        ? []
        : (view.placements[sectionId] ?? []).map((placement) => ({
            id: placement.itemId,
            key: placement.sortKey,
          }))
    const sortKey = keyAtEnd(others)
    const money = parseMoneyInput(price, currency)
    // What the resolver will say about a new item: no allergens yet (V4), and a missing name in
    // each language guests see that has none (V7). Shown at once so the badge does not flash in.
    const issues: ComposerIssue[] = [
      { code: 'V4', severity: 'warning', fieldKey: 'allergens' },
      ...shownLocales
        .filter((language) => !name[language])
        .map(
          (language): ComposerIssue => ({
            code: 'V7',
            severity: 'warning',
            fieldKey: 'name',
            locale: language,
          }),
        ),
    ]
    const item: ComposerItem = {
      id,
      name: name[locale] ?? name[defaultLocale] ?? Object.values(name)[0] ?? '',
      price: money === undefined || money === 'invalid' ? null : money,
      origin: 'owned',
      hiddenBy: null,
      shown: false,
      ownShown: true,
      issues,
      tags: [],
      dietary: [],
      soldOutTonight: false,
      offSale: null,
      nameFromTill: false,
      reviewFields: [],
    }
    void mutate({ type: 'addItem', item, sectionId, sortKey, locale }, () =>
      createItemAction({
        venueId,
        menuId,
        id,
        sectionId,
        name,
        ...(price === '' ? {} : { price }),
        sortKey,
      }),
    ).then((saved) => {
      if (saved) showItem(id)
    })
  }

  const actions: ComposerActions = {
    select,
    openItem: showItem,
    toggleExpanded: (sectionId) =>
      setCollapsed((current) => {
        const next = new Set(current)
        if (!next.delete(sectionId)) next.add(sectionId)
        return next
      }),
    toggleItemHidden: (itemId) => {
      const item = view.items[itemId]
      // The till's hide (and any other layer's) is not ours to undo (rule 5).
      if (!item || itemSwitch(item).blocked) return
      const hidden = item.hiddenBy === null
      const name = itemName(view, itemId, t('unnamedItem'))
      // Undo of showing a new item puts it back as new, not as hidden by a person.
      const held = item.hiddenBy === 'new_from_till' ? { held: true } : {}
      // Nor does it lose the ordering setting that hid it, or a hide beside it (#1370).
      const setting = item.hiddenBySetting
        ? { setting: item.hiddenBy === 'setting' ? ('alone' as const) : ('also' as const) }
        : {}
      mutate(
        { type: 'setItemHidden', itemId, hidden },
        () => setItemHiddenAction({ venueId, menuId, itemId, hidden }),
        {
          id: `hide:${itemId}`,
          text: t(hidden ? 'undo.hidden' : 'undo.shown', { name }),
          // A show would clear a setting somebody chose since our hide.
          stillCurrent: (now) =>
            itemHiddenIs(now, itemId, hidden) && !(hidden && now.items[itemId]?.hiddenBySetting),
          op: { type: 'setItemHidden', itemId, hidden: !hidden, ...held, ...setting },
          write: () =>
            setItemHiddenAction({ venueId, menuId, itemId, hidden: !hidden, ...held, ...setting }),
        },
      )
    },
    toggleSectionHidden: (sectionId) => {
      const section = view.sections[sectionId]
      if (!section) return
      const hidden = !section.hidden
      mutate(
        { type: 'setSectionHidden', sectionId, hidden },
        () => setSectionHiddenAction({ venueId, menuId, sectionId, hidden }),
        {
          id: `hide:${sectionId}`,
          text: t(hidden ? 'undo.hidden' : 'undo.shown', {
            name: sectionTitle(view, sectionId, t('untitledSection')),
          }),
          stillCurrent: (now) => now.sections[sectionId]?.hidden === hidden,
          op: { type: 'setSectionHidden', sectionId, hidden: !hidden },
          write: () => setSectionHiddenAction({ venueId, menuId, sectionId, hidden: !hidden }),
        },
      )
    },
    setSectionLayout: (sectionId, layout: SectionLayout) => {
      const section = view.sections[sectionId]
      if (!section || section.layout === layout) return
      mutate({ type: 'setSectionLayout', sectionId, layout }, () =>
        setSectionLayoutAction({ venueId, menuId, sectionId, layout }),
      )
    },
    startRename: (target) => {
      // What the field opens over, for the save to check (#1370).
      namesAtRename.current =
        target?.kind === 'section' ? view.sections[target.id]?.names : undefined
      refusedRename.current = null
      // Closing a field that was refused drops what was typed, and the refusal with it.
      if (renaming?.kind === 'section' && renaming.typed !== undefined) {
        toast.dismiss(staleToast(renaming.id))
      }
      setRenaming(target)
    },
    renameSection: (sectionId, title) => {
      setRenaming(null)
      const names = view.sections[sectionId]?.names
      const shown = namesAtRename.current ?? names
      const loaded = shown && { own: shown.own, pos: shown.pos }
      // After a refusal the next Save is over the newer names it was refused for.
      const onStale = () => {
        namesAtRename.current = loaded
        refusedRename.current = loaded === undefined ? null : { sectionId, over: loaded }
        setRenaming({ kind: 'section', id: sectionId, typed: title })
      }
      // Undo puts back what was stored: the name shown, or, when the title shown is another
      // language's (none stored in this one), nothing: the language is cleared.
      const before = view.sections[sectionId]?.title ?? ''
      const wasStored = view.sections[sectionId]?.titleFromOtherLanguage !== true
      mutate(
        { type: 'renameSection', sectionId, title, locale: renameLocale },
        () =>
          renameSectionAction({
            venueId,
            menuId,
            sectionId,
            title: { [renameLocale]: title },
            ...(loaded === undefined ? {} : { loaded }),
          }),
        before === '' || renameLocale !== locale
          ? undefined
          : {
              id: `rename:${sectionId}`,
              text: t('undo.renamed', { name: title }),
              stillCurrent: (now) => now.sections[sectionId]?.title === title,
              op: { type: 'renameSection', sectionId, title: before, locale: renameLocale },
              write: () =>
                renameSectionAction({
                  venueId,
                  menuId,
                  sectionId,
                  title: wasStored ? { [renameLocale]: before } : {},
                  ...(wasStored ? {} : { clear: [renameLocale] }),
                  ...(names === undefined
                    ? {}
                    : { loaded: namesAfter(names, renameLocale, title) }),
                }),
            },
        { sectionId, onStale },
      )
    },
    renameItem: (itemId, name) => {
      setRenaming(null)
      const before = view.items[itemId]?.name ?? ''
      const wasStored = view.items[itemId]?.nameFromOtherLanguage !== true
      mutate(
        { type: 'renameItem', itemId, name, locale: renameLocale },
        () => renameItemAction({ venueId, menuId, itemId, name: { [renameLocale]: name } }),
        before === '' || renameLocale !== locale
          ? undefined
          : {
              id: `rename:${itemId}`,
              text: t('undo.renamed', { name }),
              stillCurrent: (now) => now.items[itemId]?.name === name,
              op: { type: 'renameItem', itemId, name: before, locale: renameLocale },
              write: () =>
                renameItemAction({
                  venueId,
                  menuId,
                  itemId,
                  name: wasStored ? { [renameLocale]: before } : {},
                  ...(wasStored ? {} : { clear: [renameLocale] }),
                }),
            },
      )
    },
    // Delete asks nothing: the toast takes it back (D107), through the restore actions.
    deleteSection: (sectionId) => {
      const deleted = deletedSectionOf(view, sectionId)
      if (deleted === null) return
      mutate(
        { type: 'deleteSection', sectionId },
        () => deleteSectionAction({ venueId, menuId, sectionId }),
        {
          id: `delete:${sectionId}`,
          text: t('undo.deletedSection', {
            name: sectionTitle(view, sectionId, t('untitledSection')),
          }),
          stillCurrent: (now) => now.sections[sectionId] === undefined,
          op: {
            type: 'restoreSection',
            sections: deleted.sections,
            placements: deleted.placements,
          },
          write: () =>
            restoreSectionAction({
              venueId,
              menuId,
              sections: restoredSections(deleted),
              parentId: deleted.parentId,
              placements: deleted.placements,
            }),
        },
      )
    },
    deleteItem: (itemId) => {
      const deleted = deletedItemOf(view, itemId)
      if (deleted === null) return
      if (openItemId === itemId) showItem(null)
      mutate({ type: 'deleteItem', itemId }, () => deleteItemAction({ venueId, menuId, itemId }), {
        id: `delete:${itemId}`,
        text: t('undo.deletedItem'),
        stillCurrent: (now) => now.items[itemId] === undefined,
        op: { type: 'restoreItem', item: deleted.item, placements: deleted.placements },
        write: () =>
          restoreItemAction({
            venueId,
            menuId,
            itemId,
            hidden: deleted.item.hiddenBy === 'status',
          }),
      })
    },
    moveItemUp: (itemId, sectionId) => stepItem(itemId, sectionId, -1),
    moveItemDown: (itemId, sectionId) => stepItem(itemId, sectionId, 1),
    moveSectionUp: (sectionId) => stepSection(sectionId, -1),
    moveSectionDown: (sectionId) => stepSection(sectionId, 1),
    moveItemToSection: (itemId, fromSectionId, toSectionId) =>
      placeItem(itemId, fromSectionId, toSectionId),
    moveSelectedTo: moveSelected,
    moveSectionTo: (sectionId, parentId) => moveSection(sectionId, parentId),
    newSection: (parentId = null) => setDialog({ open: true, parentId }),
    newItem: (sectionId) => {
      if (mayCreateItem) setItemDialog({ open: true, sectionId })
    },

    createTag: (id, draft) =>
      mutate({ type: 'upsertTag', tag: tagOf(id, draft, false) }, () =>
        createTagAction({ venueId, id, label: draft.label, color: draft.color }),
      ),

    setPaymentMode: (itemIds, mode) => {
      if (payFirstDefault === null || itemIds.length === 0) return
      const inSentence = (value: PaymentMode) =>
        uiLocale === 'bg' ? modes(value).toLocaleLowerCase('bg') : modes(value)
      startTransition(async () => {
        let result: ActionResult
        try {
          result = await setItemPaymentModeAction({ venueId, itemIds: [...itemIds], mode })
        } catch {
          result = { ok: false, error: 'failed' }
        }
        if (!result.ok) {
          toast.error(
            result.error === 'failed' || result.error === 'rejected'
              ? owner('pf_err_save')
              : t(`errors.${result.error}`, { source: view.tillLabel }),
          )
          return
        }
        // In a sentence: lower case in Bulgarian, "Като на заведението" too (the plan's words).
        const same = owner('pf_i_same', { mode: inSentence(payFirstDefault) })
        toast.success(
          owner('pf_sel_toast', {
            count: itemIds.length,
            mode:
              mode === null
                ? uiLocale === 'bg'
                  ? same.toLocaleLowerCase('bg')
                  : same
                : inSentence(mode),
          }),
        )
      })
    },

    setSoldOut: (itemIds, soldOut) => {
      if (!can('menu.item_sold_out')) return
      // An item the till has off sale is not ours to touch (rule 5): nothing to mark or clear.
      const ids = itemIds.filter(
        (id) => view.items[id] !== undefined && view.items[id]?.offSale === null,
      )
      if (ids.length === 0) return
      // Undo goes back only for the items this changed.
      const changed = ids.filter((id) => view.items[id]?.soldOutTonight !== soldOut)
      void mutate(
        { type: 'setSoldOut', itemIds: ids, soldOut },
        () => setItemsSoldOutAction({ venueId, itemIds: ids, soldOut }),
        changed.length === 0
          ? undefined
          : {
              id: `sold_out:${changed.join(',')}`,
              text: t(soldOut ? 'undo.soldOut' : 'undo.backOnSale', {
                count: changed.length,
                name: itemName(view, changed[0] as NodeId, t('unnamedItem')),
              }),
              stillCurrent: (now) =>
                changed.every((id) => now.items[id]?.soldOutTonight === soldOut),
              op: { type: 'setSoldOut', itemIds: changed, soldOut: !soldOut },
              write: () => setItemsSoldOutAction({ venueId, itemIds: changed, soldOut: !soldOut }),
            },
      )
    },

    toggleSelected: (itemId) =>
      setTicked((current) => {
        const next = new Set(current)
        if (!next.delete(itemId)) next.add(itemId)
        return next
      }),
    selectItems: (itemIds, on) =>
      setTicked((current) => {
        const next = new Set(current)
        for (const id of itemIds) {
          if (on) next.add(id)
          else next.delete(id)
        }
        return next
      }),
    clearSelection: () => setTicked(new Set()),
    setNarrowed: (kind) => setNarrow(kind === null ? null : { at: selection, kind }),
    openNames: (sectionId) => {
      namesOpener.current = document.activeElement as HTMLElement | null
      setNamingIn(undefined)
      setNaming(sectionId)
    },
  }

  /** The venue's active tags, for the tags editor of the item sheet. */
  const sheetTags = view.tagIds.flatMap((id) => {
    const tag = view.tags[id]
    return tag && !tag.archived ? [{ id: tag.id, name: tag.name, color: tag.color }] : []
  })
  /** A new tag from the item sheet: saved first, so the item save that follows can use it. */
  async function createSheetTag(draft: TagDraft) {
    const id = newId('tg')
    const saved = await actions.createTag(id, draft)
    return saved ? { id, name: pickLocalized(draft.label, locale) ?? '', color: draft.color } : null
  }

  // --- drag and drop ---------------------------------------------------------------------------
  function describe(draggableId: string): string {
    const dragged = parseDraggable(draggableId)
    if (!dragged) return ''
    return dragged.kind === 'item'
      ? itemName(view, dragged.id, t('unnamedItem'))
      : sectionTitle(view, dragged.id, t('untitledSection'))
  }

  function listSize(droppableId: string): number {
    const items = parseItemDroppable(droppableId)
    if (items?.kind === 'list') {
      return items.sectionId === null
        ? view.unsortedIds.length
        : (view.placements[items.sectionId]?.length ?? 0)
    }
    const list = parseSectionList(droppableId)
    return list ? shownChildIds(view, list.parentId).length : 0
  }

  // While an item is dragged with a mouse or a finger, follow the pointer: a tree row can only be
  // reached by the pointer (the dragged row is wider than the tree, so its centre cannot).
  const overRef = useRef<string | null>(null)
  const [overTarget, setOverTarget] = useState<string | null>(null)
  const stopPointer = useRef<(() => void) | null>(null)
  useEffect(() => () => stopPointer.current?.(), [])

  function followPointer() {
    stopPointer.current?.()
    const onMove = (event: PointerEvent) => {
      const row = document
        .elementsFromPoint(event.clientX, event.clientY)
        .map((element) => element.closest(`[${DROP_TARGET_ATTR}]`))
        .find((element) => element !== null)
      const next = row?.getAttribute(DROP_TARGET_ATTR) ?? null
      if (next !== overRef.current) {
        overRef.current = next
        setOverTarget(next)
      }
    }
    window.addEventListener('pointermove', onMove)
    stopPointer.current = () => window.removeEventListener('pointermove', onMove)
  }

  /** Ends the tracking; returns the tree row the pointer was over at the end, if any. */
  function stopFollowingPointer(): string | null {
    stopPointer.current?.()
    stopPointer.current = null
    const over = overRef.current
    overRef.current = null
    setOverTarget(null)
    return over
  }

  function onDragStart(start: DragStart, provided: ResponderProvided) {
    if (parseDraggable(start.draggableId)?.kind === 'item') followPointer()
    provided.announce(
      t('dnd.lifted', {
        name: describe(start.draggableId),
        position: start.source.index + 1,
        total: listSize(start.source.droppableId),
      }),
    )
  }

  function onDragUpdate(update: DragUpdate, provided: ResponderProvided) {
    const { destination } = update
    if (!destination) return
    const name = describe(update.draggableId)
    const target = parseItemDroppable(destination.droppableId)
    if (target?.kind === 'target') {
      const section =
        target.sectionId === null
          ? t('unsorted')
          : sectionTitle(view, target.sectionId, t('untitledSection'))
      provided.announce(t('dnd.overSection', { name, section }))
      return
    }
    provided.announce(
      t('dnd.moved', {
        name,
        position: destination.index + 1,
        total: listSize(destination.droppableId),
      }),
    )
  }

  function onDragEnd(result: DropResult, provided: ResponderProvided) {
    const name = describe(result.draggableId)
    const over = stopFollowingPointer()
    if (over !== null && result.reason === 'DROP') {
      // The pointer is on a tree row: the item goes to that section, wherever the library put it.
      const target = resolvePointerDrop(result, over)
      if (target?.kind === 'placeItem') {
        placeItem(target.itemId, target.fromSectionId, target.toSectionId)
        const section =
          target.toSectionId === null
            ? t('unsorted')
            : sectionTitle(view, target.toSectionId, t('untitledSection'))
        provided.announce(t('dnd.droppedInSection', { name, section }))
      } else {
        provided.announce(t('dnd.cancelled', { name }))
      }
      return
    }
    const intent = resolveDrop(result)
    if (!result.destination) {
      provided.announce(t('dnd.cancelled', { name }))
      return
    }
    if (intent === null) {
      provided.announce(
        t('dnd.dropped', {
          name,
          position: result.source.index + 1,
          total: listSize(result.source.droppableId),
        }),
      )
      return
    }
    if (intent.kind === 'moveSection') {
      moveSection(intent.sectionId, intent.parentId, intent.index)
      provided.announce(
        t('dnd.dropped', {
          name,
          position: intent.index + 1,
          total: shownChildIds(view, intent.parentId).length,
        }),
      )
      return
    }
    placeItem(intent.itemId, intent.fromSectionId, intent.toSectionId, intent.index)
    if (intent.toSectionId !== intent.fromSectionId) {
      const section =
        intent.toSectionId === null
          ? t('unsorted')
          : sectionTitle(view, intent.toSectionId, t('untitledSection'))
      provided.announce(t('dnd.droppedInSection', { name, section }))
    } else {
      provided.announce(
        t('dnd.dropped', {
          name,
          position: (intent.index ?? 0) + 1,
          total: listSize(result.destination.droppableId),
        }),
      )
    }
  }

  const sectionOptions = listedSections(view)
  const goneOptions = goneRows(view)
  const named = naming === null ? undefined : view.sections[naming]

  return (
    <TillLabelProvider label={view.tillLabel}>
      <ComposerProvider
        value={{
          ...actions,
          view,
          selection,
          expanded,
          locale,
          overTarget,
          selected,
          narrowed: narrow !== null && narrow.at === selection ? narrow.kind : null,
          languages,
          shownLanguages: shownLocales,
          can,
          canCreateItem: mayCreateItem,
          hasTill,
          payFirstDefault,
          renaming,
        }}
      >
        <DragDropContext
          onDragStart={onDragStart}
          onDragUpdate={onDragUpdate}
          onDragEnd={onDragEnd}
          dragHandleUsageInstructions={t('dnd.instructions')}
        >
          <div
            // The selection bar is fixed to the bottom of the screen: while it shows, the page
            // scrolls far enough for the last rows to clear it (taller on a phone, where it wraps).
            // One column on a phone that never grows past the screen (`grid-cols-1` is
            // minmax(0, 1fr)): a long badge wraps instead of widening the page (WCAG 1.4.10).
            className={cn(
              'grid grid-cols-1 gap-6 lg:grid-cols-[20rem_minmax(0,1fr)]',
              selected.size > 0 && 'pb-52 sm:pb-24',
            )}
            data-testid="composer"
          >
            {changesSomething ? null : (
              // Why there is no edit control (RR-70): said once, not on every row.
              <p
                className="text-sm text-muted-foreground lg:col-span-2"
                data-testid="composer-read-only"
              >
                {t('readOnly')}
              </p>
            )}
            <aside className="grid min-w-0 content-start gap-3">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-muted-foreground">{t('sections')}</h2>
                {can('menu.section_add') ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => actions.newSection(null)}
                    data-testid="new-section"
                  >
                    <PlusIcon aria-hidden />
                    {t('newSection')}
                  </Button>
                ) : null}
              </div>

              {/* Small screens: a picker instead of the tree (its drops need room). */}
              <div className="lg:hidden">
                <Select
                  value={selection ?? ''}
                  onValueChange={(value) => select(value as Selection)}
                >
                  <SelectTrigger
                    className="w-full"
                    aria-label={t('chooseSection')}
                    data-testid="section-picker"
                  >
                    {/* Named from the first paint, not once Radix has hydrated (S35). */}
                    <SelectValue placeholder={t('chooseSection')}>
                      {selection === null
                        ? undefined
                        : selection === UNSORTED_KEY
                          ? `${t('unsorted')} (${view.unsortedIds.length})`
                          : sectionTitle(view, selection, t('untitledSection'))}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {sectionOptions.map(({ id, depth }) => (
                        <SelectItem key={id} value={id}>
                          <span style={{ paddingInlineStart: `${(depth - 1) * 0.75}rem` }}>
                            {sectionTitle(view, id, t('untitledSection'))}
                          </span>
                        </SelectItem>
                      ))}
                      <SelectItem value={UNSORTED_KEY}>
                        {t('unsorted')} ({view.unsortedIds.length})
                      </SelectItem>
                    </SelectGroup>
                    {goneOptions.length > 0 ? (
                      <SelectGroup>
                        <SelectLabel>{t('goneFold', { source: view.tillLabel })}</SelectLabel>
                        {goneOptions.map(({ id, depth }) => (
                          <SelectItem key={id} value={id}>
                            <span style={{ paddingInlineStart: `${depth * 0.75}rem` }}>
                              {sectionTitle(view, id, t('untitledSection'))}
                            </span>
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    ) : null}
                  </SelectContent>
                </Select>
              </div>
              <div className="hidden lg:block">
                <SectionTree />
              </div>
            </aside>

            <ItemPane />
          </div>
        </DragDropContext>

        {/* The sold-out button sits beside Structure and Design, for the whole menu. */}
        <InTabRow>
          <SoldOutChip />
        </InTabRow>

        <SelectionBar />
        {named?.names ? (
          <NamesPanel
            key={named.id}
            locales={languages}
            mayWrite={(language) => mayName(can, 'menu.section_name', languages, language)}
            focusLocale={namingIn}
            values={named.names.own}
            posNames={named.names.pos}
            saved={serverView.sections[named.id]?.names ?? named.names}
            hints={{
              main: defaultLocale,
              stale: named.names.stale ?? [],
              noGuestName: named.names.noGuestName === true,
            }}
            onSave={(next, typed, loaded, onStale, answers) =>
              saveNames(named.id, next, typed, loaded, onStale, answers)
            }
            onClose={() => {
              toast.dismiss(staleToast(named.id))
              setNaming(null)
            }}
          />
        ) : null}
        {openItemId ? (
          <FieldMayContext value={fieldMayOf(can, defaultLocale)}>
            <ComposerItemSheet
              key={openItemId}
              itemId={openItemId}
              menuId={menuId}
              readOnly={!SHEET_KEYS.some(can)}
              tags={sheetTags}
              {...(can('menu.tags_edit') ? { onCreateTag: createSheetTag } : {})}
              onSaved={() => void refreshIfReachable(router.refresh)}
              onOpenChange={(open) => {
                if (open) return
                showItem(null)
                // The sheet saves through its own actions; reload the composer's view so names,
                // badges and issue counts match what was saved. With no connection the screen stays.
                void refreshIfReachable(router.refresh)
              }}
            />
          </FieldMayContext>
        ) : null}

        <NewItemDialog
          open={itemDialog.open}
          onOpenChange={(open) => setItemDialog((current) => ({ ...current, open }))}
          defaultLocale={defaultLocale}
          enabledLocales={namedLocales}
          currency={currency}
          withPrice={can('menu.item_price')}
          sectionLabel={
            itemDialog.sectionId === null
              ? t('unsorted')
              : sectionTitle(view, itemDialog.sectionId, t('untitledSection'))
          }
          onCreate={({ name, price }) => createItem(itemDialog.sectionId, name, price)}
        />

        <NewSectionDialog
          open={dialog.open}
          onOpenChange={(open) => setDialog((current) => ({ ...current, open }))}
          view={view}
          defaultLocale={defaultLocale}
          enabledLocales={namedLocales}
          initialParentId={dialog.parentId}
          onCreate={({ parentId, title }) => createSection(parentId, title)}
        />
      </ComposerProvider>
    </TillLabelProvider>
  )
}
