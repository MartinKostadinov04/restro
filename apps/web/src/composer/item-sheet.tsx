'use client'

// The item panel (#1369): the side sheet (a full-height drawer on a phone) the composer opens for
// one item, one page from top to bottom. Ported from the Platform's builder (Ontology/Show.jsx and
// RenderGraph.jsx: a side Sheet next to the tree); changed: every field goes through the resolver's
// provenance, what a person types waits in a draft, and one Save builds one change set for
// `apply()`, the photo with everything else (#1371): a chosen file is uploaded as Save runs. The
// history is read behind the "…" and takes the page's place until Back.
//
// Data (U4): a client component that asks a server action for the item's data when it opens, and
// gets the refreshed data back from every save, so what it shows is always what the resolver says
// after the save, not what a control held.
//
//   <ItemSheet itemId={id} />                          open until the page goes away
//   <ItemSheet itemId={id} open onOpenChange={...} />  controlled
//
// The venue comes from the page's route (`/venues/[venueId]`), or from the `venueId` prop where
// there is no such route (the development harness). What the composer knows and this component
// does not (the switch, sold out tonight, the item's place) comes in as props.
import type { Locale } from '@restro/core'
import { ArrowLeftIcon, HistoryIcon, MoreHorizontalIcon } from 'lucide-react'
import { useParams } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Skeleton } from '@/components/ui/skeleton'
import { type EnvironmentTag, FieldEnvironmentProvider, type TagDraft } from '@/fields/environment'
import { pickLocalized } from '@/fields/localized'
import { TillLabelProvider } from '@/fields/till-label'
import { useIsMobile } from '@/hooks/use-mobile'
import { isAdminLocale, toDataLocale } from '@/i18n/locales'
import { useLeaveWarning } from '@/lib/use-leave-warning'
import {
  loadItemSheetAction,
  saveItemAction,
  undoItemSaveAction,
} from '@/server/item-sheet/actions'
import type { ItemSheetData, ItemUndoStep, SheetTarget } from '@/server/item-sheet/types'
import { useFieldMay } from './field-may'
import {
  changesOf,
  type Draft,
  EMPTY_DRAFT,
  fieldOf,
  forgetLoaded,
  forgetUpload,
  keepUpload,
} from './item-panel-draft'
import { type Fold, foldOf, ItemPanelFields } from './item-panel-fields'
import { ItemPanelFinish } from './item-panel-finish'
import { ItemPanelPhoto } from './item-panel-photo'
import { ItemSheetHistoryTab } from './item-sheet-history-tab'
import { ItemSheetIssues } from './item-sheet-issues'
import type { UploadFailure } from './item-sheet-support'
import { uploadImage } from './item-sheet-upload'
import { ResponsiveSheet } from './responsive-sheet'
import { type FinishGap, type FinishKind, languageOfKind } from './to-finish'
import { useBackGuard } from './use-back-guard'

export interface ItemSheetProps {
  /** The item's node id (`nd_…`). */
  itemId: string
  /** The venue (`vn_…`); defaults to the `venueId` of the page's route. */
  venueId?: string
  /** The menu the composer has open (brief S6); absent = the venue's live menu. */
  menuId?: string
  /**
   * The person may not change the menu (RR-70): the panel shows the item and offers no edit,
   * upload or save. The server refuses such a write anyway.
   */
  readOnly?: boolean
  /** Open or closed; open when omitted. */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** The venue's active tags, for the tags editor (the composer passes them). */
  tags?: readonly EnvironmentTag[]
  /** Creates a tag in the venue's list and resolves with it once saved; null if it was not. */
  onCreateTag?: (draft: TagDraft) => Promise<EnvironmentTag | null>
  /** The item's place, "Section › Subsection", under its name. */
  place?: string
  /** The switch and the sold-out button, which save at once (the composer's own actions). */
  now?: ReactNode
  /**
   * Changes when the switch changed something the page below shows, the ordering setting it
   * cleared (#1370): the panel reads again and keeps what was typed.
   */
  storedKey?: string
  /** More entries of the "…" menu, after History (the composer's moves). */
  menu?: ReactNode
  /** Something was saved: the screen behind the panel may reload. */
  onSaved?: () => void
  /** Opens this item's panel again, for the Undo of what closing threw away. */
  onReopen?: () => void
  /** What is left to finish on this item, as the composer finds it (`finishGaps`). */
  toFinish?: readonly FinishGap[]
  /** The kind the open list is narrowed to: the panel opens on the item's first line of it. */
  jumpTo?: FinishKind | null
  /** Where `jumpTo` is looked for, when it is more than what the panel lists. Default `toFinish`. */
  jumpGaps?: readonly FinishGap[]
}

type Loaded =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly data: ItemSheetData }
  | { readonly status: 'missing' }
  | { readonly status: 'error' }

/** What the leave question threw away, per item, while its Undo may still reopen the panel. */
const thrownAway = new Map<string, Draft>()
const THROWN_AWAY_TOAST = 'item_discard_closed'
/** One message for what failed: it goes with a good attempt or with what was typed. */
const FAILED_TOAST = 'item_panel_failed'

export function ItemSheet({
  itemId,
  venueId: venueIdProp,
  menuId,
  readOnly = false,
  open = true,
  onOpenChange,
  tags,
  onCreateTag,
  place,
  now,
  storedKey,
  menu,
  onSaved,
  onReopen,
  toFinish = [],
  jumpTo = null,
  jumpGaps = toFinish,
}: ItemSheetProps) {
  const t = useTranslations('itemSheet')
  const panel = useTranslations('itemSheet.panel')
  const composer = useTranslations('composer')
  const owner = useTranslations('ownerSettings')
  const frame = useTranslations('adminFrame.error')
  const design = useTranslations('design.parts')
  const uiLocale = useLocale()
  const dataLocale: Locale = toDataLocale(isAdminLocale(uiLocale) ? uiLocale : 'bg')
  const phone = useIsMobile()
  const params = useParams<{ venueId?: string }>()
  const venueId = venueIdProp ?? (typeof params.venueId === 'string' ? params.venueId : undefined)
  // Where the actions look: the venue, and the composer's menu when there is one.
  const target = useMemo<SheetTarget | undefined>(
    () =>
      venueId === undefined ? undefined : menuId === undefined ? venueId : { venueId, menuId },
    [venueId, menuId],
  )
  const [loaded, setLoaded] = useState<Loaded>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const [busy, setBusy] = useState(false)
  const [draft, setDraft] = useState<Draft>(() => thrownAway.get(itemId) ?? EMPTY_DRAFT)
  /** Save was pressed with a value that is none: the sentences under those fields show. */
  const [tried, setTried] = useState(false)
  const [asking, setAsking] = useState(false)
  const [view, setView] = useState<'page' | 'history'>('page')
  const [chosenLanguage, setLanguage] = useState<Locale | null>(null)
  const [folds, setFolds] = useState<ReadonlySet<Fold>>(new Set<Fold>(['attributes']))
  const [focus, setFocus] = useState<string | null>(null)
  /** 0 to 1 while Save sends the chosen photo. */
  const [progress, setProgress] = useState<number | null>(null)
  /** Why the chosen photo was refused; it stays until another attempt succeeds or it is let go. */
  const [photoError, setPhotoError] = useState<UploadFailure | null>(null)
  /** Where the page stood when the history took its place. */
  const pageScroll = useRef(0)
  const scroller = useRef<HTMLDivElement>(null)
  const more = useRef<HTMLButtonElement>(null)
  /** Stops the upload under way when the panel goes away (#1405). */
  const upload = useRef<AbortController | null>(null)
  useEffect(() => () => upload.current?.abort(), [])
  // False once the panel is closed, for an Undo pressed after that.
  const shown = useRef(open)
  useEffect(() => {
    shown.current = open
    return () => {
      shown.current = false
    }
  }, [open])

  // An item panel opening ends the offer to reopen another: it would drop what is typed here.
  useEffect(() => {
    thrownAway.delete(itemId)
    toast.dismiss(THROWN_AWAY_TOAST)
  }, [itemId])

  // Fetch the item's data whenever the panel opens for an item.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is the "try again" trigger
  useEffect(() => {
    if (!open) return
    if (target === undefined) {
      setLoaded({ status: 'error' })
      return
    }
    let cancelled = false
    setLoaded({ status: 'loading' })
    loadItemSheetAction({ target, itemId })
      .then((data) => {
        if (!cancelled) setLoaded(data ? { status: 'ready', data } : { status: 'missing' })
      })
      .catch(() => {
        if (!cancelled) setLoaded({ status: 'error' })
      })
    return () => {
      cancelled = true
    }
  }, [open, target, itemId, attempt])

  const data = loaded.status === 'ready' ? loaded.data : null
  // The name of the item's till: `{source}` in the sentences (brief CF-03).
  const source = data?.tillLabel ?? ''
  const language =
    chosenLanguage ??
    (data
      ? data.enabledLocales.includes(dataLocale)
        ? dataLocale
        : data.defaultLocale
      : dataLocale)

  const may = useFieldMay()
  const changes = useMemo(() => (data ? changesOf(data, draft) : null), [data, draft])
  const changed = !readOnly && changes !== null && changes.edits.length + changes.invalid.length > 0
  useLeaveWarning(changed)
  // Nothing is sent from the guard's own history entry: after a server action there, stepping
  // back and then refreshing reloads the whole page (Next 16). So the entry is given up while
  // `busy`, every save waits for that, and a refused save takes it again. The switch, sold out and
  // a new tag run from that entry: tried in a browser, they reload nothing and keep the draft.
  const release = useBackGuard(
    changed && (!busy || progress !== null),
    () => {
      if (!busy) setAsking(true)
    },
    changed && busy,
  )

  const setData = useCallback(
    (next: ItemSheetData) => setLoaded({ status: 'ready', data: next }),
    [],
  )

  const sentence = (error: string) => t(`errors.${error}`, { source })
  const fail = (words: string) =>
    toast.error(words, {
      id: FAILED_TOAST,
      duration: Number.POSITIVE_INFINITY,
      closeButton: true,
    })
  // Never as an attempt starts: Sonner would take the next failure away with the dismissed one.
  const clearFailure = () => toast.dismiss(FAILED_TOAST)

  /** What is stored now, after a refusal because somebody else changed it (#829). */
  async function reload() {
    if (!target) return
    const fresh = await loadItemSheetAction({ target, itemId }).catch(() => undefined)
    if (fresh) setData(fresh)
  }

  const readKey = useRef(storedKey)
  // biome-ignore lint/correctness/useExhaustiveDependencies: only the key says to read again
  useEffect(() => {
    if (readKey.current === storedKey) return
    readKey.current = storedKey
    void reload()
  }, [storedKey])

  function undoSave(steps: readonly ItemUndoStep[]) {
    if (!target) return
    setBusy(true)
    release()
      .then(() => undoItemSaveAction({ target, itemId, steps: [...steps] }))
      .then(async (result) => {
        if (!result.ok) {
          fail(sentence(result.error))
          if (result.error === 'stale_value') await reload()
          return
        }
        clearFailure()
        setData(result.data)
        onSaved?.()
      })
      .catch(() => fail(t('errors.failed')))
      .finally(() => setBusy(false))
  }

  /** Saves everything typed as one change; true when nothing typed is left unsaved. */
  async function save(): Promise<boolean> {
    if (!target || !data || !changes) return false
    const [invalid] = changes.invalid
    if (invalid) {
      setTried(true)
      setFocus(invalid)
      return false
    }
    if (changes.edits.length === 0) {
      clearFailure()
      setPhotoError(null)
      setDraft(EMPTY_DRAFT)
      return true
    }
    // A save of the payment mode alone says what it always said when it fails.
    const paymentOnly = changes.edits.every((edit) => edit.fieldKey === 'payment_mode')
    setBusy(true)
    try {
      let { input } = changes
      const { file, assetId } = draft.photo ?? {}
      if (file && !assetId) {
        setProgress(0)
        upload.current = new AbortController()
        const { signal } = upload.current
        const sent = await uploadImage(file, { onProgress: setProgress, signal })
        setProgress(null)
        if (!sent.ok) {
          setPhotoError(sent.error)
          setFocus('image')
          return false
        }
        // Kept, so a save that is then refused does not send the file again.
        setDraft((current) => keepUpload(current, file, sent.assetId))
        input = changesOf(data, keepUpload(draft, file, sent.assetId)).input
      }
      // After the upload, so the browser's Back stays held while the file goes up.
      await release()
      const result = await saveItemAction({ target, itemId, input })
      if (result.ok) {
        clearFailure()
        setPhotoError(null)
        setData(result.data)
        setDraft(EMPTY_DRAFT)
        setTried(false)
        onSaved?.()
        const undo = result.undo ?? []
        // The bar goes with what it saved.
        more.current?.focus({ preventScroll: true })
        // `action` is always sent: a toast of the same id would otherwise keep the last Undo.
        toast.success(owner('st_saved'), {
          id: `item_save:${itemId}`,
          action:
            undo.length > 0 ? { label: panel('undo'), onClick: () => undoSave(undo) } : undefined,
        })
        return true
      }
      const { error, fieldKey } = result
      const definition = fieldKey ? fieldOf(data, fieldKey)?.definition : undefined
      const words =
        paymentOnly && (error === 'failed' || error === 'refused')
          ? owner('pf_err_save')
          : error === 'stale_value'
            ? panel('staleSave')
            : sentence(error)
      if (error === 'asset_not_found') setDraft(forgetUpload)
      fail(
        definition
          ? `${pickLocalized(definition.label, dataLocale) ?? definition.key}: ${words}`
          : words,
      )
      if (error === 'stale_value') {
        await reload()
        setDraft((current) =>
          fieldKey ? forgetLoaded(current, fieldKey) : { ...current, loaded: {} },
        )
      }
      if (fieldKey) {
        const text = changes.edits.find((edit) => edit.fieldKey === fieldKey && 'locale' in edit)
        if (text && 'locale' in text && text.locale) setLanguage(text.locale as Locale)
        setFocus(fieldKey)
      }
      return false
    } catch {
      fail(paymentOnly ? owner('pf_err_save') : t('errors.failed'))
      return false
    } finally {
      setBusy(false)
    }
  }

  // The field a refusal or a bad value is about gets the focus, its fold opened first.
  useEffect(() => {
    if (focus === null || busy) return
    const fold = foldOf(focus)
    if (fold && !folds.has(fold)) {
      setFolds(new Set([...folds, fold]))
      return
    }
    // From the history, the page first: it restores its scroll position, and the landing below
    // runs after that.
    if (view !== 'page') {
      setView('page')
      return
    }
    const field = scroller.current?.querySelector<HTMLElement>(`[data-panel-field="${focus}"]`)
    const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    const control =
      field?.querySelector<HTMLElement>('input:checked, input:not([type=radio]), textarea') ??
      field?.querySelector<HTMLElement>('button[aria-pressed]')
    field?.scrollIntoView?.({ block: 'center', behavior: still ? 'auto' : 'smooth' })
    control?.focus({ preventScroll: true })
    setFocus(null)
  }, [focus, busy, folds, view])

  /** A line of "to finish": the language it is about, then its field. */
  function jump(gap: FinishGap) {
    const { kind, field } = gap
    if (!data) return
    const stale = fieldOf(data, field)?.overTill?.find((text) => text.stale)
    const locale =
      languageOfKind(kind) ??
      (kind === 'ownname'
        ? (gap.locales?.[0] ?? data.defaultLocale)
        : kind === 'changed'
          ? stale?.locale
          : undefined)
    if (locale) setLanguage(locale)
    setFocus(field)
  }

  const jumped = useRef(false)
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when the item's data arrives
  useEffect(() => {
    if (!data || jumped.current) return
    jumped.current = true
    const gap = jumpGaps.find((candidate) => candidate.kind === jumpTo)
    if (gap) jump(gap)
  }, [data])

  function toggleFold(fold: Fold) {
    setFolds((current) => {
      const next = new Set(current)
      if (!next.delete(fold)) next.add(fold)
      return next
    })
  }

  function openHistory() {
    pageScroll.current = scroller.current?.scrollTop ?? 0
    setView('history')
  }

  // The history starts at its top; Back returns to where the page stood.
  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = view === 'history' ? 0 : pageScroll.current
  }, [view])

  function discard() {
    clearFailure()
    setPhotoError(null)
    const thrown = draft
    setDraft(EMPTY_DRAFT)
    setTried(false)
    // The bar goes with what it discards.
    more.current?.focus({ preventScroll: true })
    offerBack(thrown)
  }

  /** The Undo of what was thrown away; once the panel is closed it opens the item again. */
  function offerBack(thrown: Draft) {
    toast(panel('discarded'), {
      id: THROWN_AWAY_TOAST,
      action: {
        label: panel('undo'),
        onClick: () => {
          if (shown.current) {
            // Never over something typed since.
            setDraft((current) => (current === EMPTY_DRAFT ? thrown : current))
            return
          }
          thrownAway.set(itemId, thrown)
          onReopen?.()
        },
      },
    })
  }

  async function close() {
    await release()
    onOpenChange?.(false)
  }

  function requestClose() {
    // Nothing closes and nothing is asked while a save is under way: its answer is not in yet.
    if (busy) stay()
    else if (changed) setAsking(true)
    else void close()
  }

  /** Closing without what was typed: its Undo opens the item again with it. */
  function discardAndClose() {
    clearFailure()
    const thrown = draft
    if (changed && onReopen) offerBack(thrown)
    setDraft(EMPTY_DRAFT)
    setPhotoError(null)
    setAsking(false)
    void close()
  }

  function stay() {
    setAsking(false)
    // A drawer dragged down stays where the finger left it: put it back.
    const drawer = phone
      ? document.querySelector<HTMLElement>('[data-testid="item-sheet"]')
      : undefined
    if (drawer) {
      drawer.style.transition = ''
      drawer.style.transform = ''
    }
  }

  async function saveAndClose() {
    setAsking(false)
    if (changed && !(await save())) return
    await close()
  }

  const assetUrls = useMemo(
    () => (data?.image?.url ? { [data.image.assetId]: data.image.url } : {}),
    [data?.image?.assetId, data?.image?.url],
  )

  const title = data ? data.title || t('untitled') : t('loadingTitle')
  const errors: Record<string, string | undefined> = {}
  if (tried && changes) {
    for (const fieldKey of changes.invalid) {
      errors[fieldKey] =
        fieldKey === 'price'
          ? composer('newItem.priceInvalid')
          : panel(fieldKey === 'abv' ? 'alcoholRange' : 'aboveZero')
    }
  }

  return (
    <ResponsiveSheet
      open={open}
      onOpenChange={(next) => {
        if (!next) requestClose()
      }}
      testId="item-sheet"
      sheetClassName="sm:max-w-2xl"
      drawerClassName="h-[100dvh] max-h-[100dvh]! mt-0! rounded-t-none!"
      titleTestId="item-sheet-title"
      title={title}
      busy={loaded.status === 'loading' || busy}
      description={data ? (place ?? '') : t('description')}
      headerAction={
        data ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                ref={more}
                type="button"
                variant="ghost"
                size="icon"
                className="size-11"
                aria-label={composer('actions.more', { name: title })}
                data-testid="item-panel-menu"
              >
                <MoreHorizontalIcon aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-56">
              <DropdownMenuItem className="min-h-11" onSelect={openHistory}>
                <HistoryIcon aria-hidden />
                {panel('history')}
              </DropdownMenuItem>
              {menu}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null
      }
    >
      {loaded.status === 'loading' ? (
        <div
          className="grid min-h-0 flex-1 content-start gap-4 p-4"
          data-testid="item-sheet-loading"
        >
          <Skeleton className="h-11 w-full" />
          <Skeleton className="h-40 w-full" />
          <Skeleton className="h-11 w-full" />
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-36 w-full" />
        </div>
      ) : null}
      {loaded.status === 'missing' || loaded.status === 'error' ? (
        <div className="grid justify-items-start gap-3 p-4">
          <p
            role="alert"
            className="text-sm text-muted-foreground"
            data-testid="item-sheet-problem"
          >
            {t(loaded.status === 'missing' ? 'missing' : 'loadError')}
          </p>
          {loaded.status === 'error' ? (
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => setAttempt((count) => count + 1)}
            >
              {frame('retry')}
            </Button>
          ) : null}
        </div>
      ) : null}

      {data ? (
        <TillLabelProvider label={data.tillLabel}>
          <FieldEnvironmentProvider
            enabledLocales={data.enabledLocales}
            currency={data.currency as 'EUR'}
            timezone={data.timezone}
            assetUrls={assetUrls}
            defaultLocale={data.defaultLocale}
            tags={tags}
            createTag={onCreateTag}
          >
            <div
              ref={scroller}
              tabIndex={-1}
              className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto p-4 outline-none"
              data-testid="item-panel"
            >
              {view === 'history' ? (
                <div className="grid min-w-0 grid-cols-1 gap-3">
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 justify-self-start"
                    autoFocus
                    onClick={() => {
                      setView('page')
                      more.current?.focus({ preventScroll: true })
                    }}
                  >
                    <ArrowLeftIcon aria-hidden />
                    {design('back')}
                  </Button>
                  <h2 className="text-base font-semibold">{panel('history')}</h2>
                  {venueId ? (
                    <ItemSheetHistoryTab
                      venueId={venueId}
                      itemId={itemId}
                      revision={data.revision}
                    />
                  ) : null}
                </div>
              ) : null}
              {/* The page stays mounted behind the history, to be found as it was left. */}
              <div hidden={view !== 'page'} className="grid min-w-0 gap-6">
                {readOnly ? (
                  <p className="text-sm text-muted-foreground" data-testid="item-sheet-read-only">
                    {composer('readOnly')}
                  </p>
                ) : null}
                <ItemPanelFinish
                  data={data}
                  languages={data.enabledLocales}
                  draft={draft}
                  gaps={toFinish}
                  onJump={jump}
                />
                <ItemSheetIssues data={data} said={toFinish} />
                {now}
                <ItemPanelFields
                  data={data}
                  languages={data.enabledLocales}
                  draft={draft}
                  onDraft={(change) => setDraft(change)}
                  readOnly={readOnly}
                  busy={busy}
                  language={language}
                  onLanguage={setLanguage}
                  errors={errors}
                  folds={folds}
                  onFold={toggleFold}
                  photo={
                    <ItemPanelPhoto
                      data={data}
                      draft={draft}
                      onDraft={(change) => setDraft(change)}
                      readOnly={readOnly || !may('image')}
                      busy={busy}
                      language={language}
                      open={folds.has('photo')}
                      onToggle={() => toggleFold('photo')}
                      progress={progress}
                      failure={photoError}
                      onFailure={setPhotoError}
                    />
                  }
                />
              </div>
            </div>
            {changed ? (
              <div
                className="flex flex-wrap gap-2 border-t bg-background p-3"
                data-testid="item-panel-bar"
              >
                <Button
                  type="button"
                  variant="outline"
                  className="h-auto min-h-11 flex-1 whitespace-normal"
                  disabled={busy}
                  onClick={discard}
                >
                  {panel('discard')}
                </Button>
                <Button
                  type="button"
                  className="h-auto min-h-11 flex-1 whitespace-normal"
                  disabled={busy}
                  onClick={() => void save()}
                >
                  {panel('save')}
                </Button>
              </div>
            ) : null}
          </FieldEnvironmentProvider>
        </TillLabelProvider>
      ) : null}

      {asking ? (
        <Dialog open onOpenChange={(next) => !next && stay()}>
          <DialogContent className="max-w-md" data-testid="item-panel-leave">
            <DialogHeader>
              <DialogTitle>{panel('unsavedTitle')}</DialogTitle>
              <DialogDescription className="break-words">{title}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                className="h-auto min-h-11 whitespace-normal"
                onClick={stay}
              >
                {panel('stay')}
              </Button>
              <Button
                type="button"
                variant="outline"
                className="h-auto min-h-11 whitespace-normal"
                onClick={discardAndClose}
              >
                {panel('discard')}
              </Button>
              <Button
                type="button"
                className="h-auto min-h-11 whitespace-normal"
                disabled={busy}
                onClick={() => void saveAndClose()}
              >
                {panel('saveAndClose')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </ResponsiveSheet>
  )
}
