'use client'

// "Fill in from a file" (D208): the three steps, then Save, its result and Undo. The draft lives
// here, in the browser; nothing is written before Save. The server is asked for the list, for the
// preview of what the rows would do, and to write them, always in batches (`./run`).
import { serviceDate } from '@restro/core'
import { useTranslations } from 'next-intl'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'

import { UnsavedBadge } from '@/components/admin/unsaved-badge'
import { Button } from '@/components/ui/button'
import { useLeaveWarning } from '@/lib/use-leave-warning'
import {
  type FillRunView,
  finishFillRunAction,
  listFillRunsAction,
  loadFillListAction,
  previewFillAction,
  saveFillRowsAction,
  startFillRunAction,
  undoFillRunAction,
} from '@/server/fill/actions'
import type { FillRowPreview } from '@/server/fill/service'

import { ChooseStep, type FillCheck, type FillEntry, isListed } from './choose-step'
import { fillColumnKeys } from './columns'
import {
  chooseColumn,
  chooseRow,
  draftOf,
  exampleOf,
  type FillChosen,
  type FillDraft,
  type FillNames,
  type FillSentRow,
  filledRows,
  isTicked,
  PICTURES,
  rowViews,
  rowWaits,
  sentRows,
  unusableOf,
  withTicks,
} from './draft'
import { EarlierUploads } from './earlier-uploads'
import { Example } from './example'
import { useFieldName } from './field-name'
import { fillFileName } from './file'
import { FilesStep, type FillFileError } from './files-step'
import { MatchStep } from './match-step'
import { type FillRead, type FillTable, readFillList } from './read'
import { Result } from './result'
import { FILL_LIMITS, type FillCell, type FillList } from './rows'
import { previewAll, type SaveRun, saveRun, summaryOf, type UndoState, undoRun } from './run'
import { writeFillCsv, writeFillJson } from './write'

export interface FillPageProps {
  readonly venueId: string
  readonly menuId: string
  readonly venueSlug: string
  readonly timeZone: string
  /** When the venue's day ends, for the date in a downloaded file's name. */
  readonly serviceDayEndsAt: string
  /** The POS by its name, for the texts that name it; '' for a venue without one. */
  readonly source: string
  /** The venue publishes by itself after a sync, and that is not paused. */
  readonly publishesItself: boolean
  readonly names: FillNames
  readonly studioHref: string
}

type Step = 1 | 2 | 3

/** The preview of a row that names an item of the menu. */
type Answered = Exclude<FillRowPreview, { kind: 'left_out' }>

/** A row as Save sends it: with the values the preview read, which the server writes over. */
type SaveRow = FillSentRow & { readonly loaded: Answered['loaded'] }

interface Saving {
  readonly run: SaveRun<SaveRow>
  readonly status: 'saving' | 'stopped' | 'done'
}

const NONE: Pick<FillDraft, 'table' | 'columns' | 'candidates' | 'choices'> = {
  table: { headings: [], rows: [] },
  columns: [],
  candidates: [],
  choices: new Map(),
}

export function FillPage(props: FillPageProps) {
  const { venueId, menuId } = props
  const scope = useMemo(() => ({ venueId, menuId }), [venueId, menuId])
  const t = useTranslations('fill')
  const tComposer = useTranslations('composer')
  const fieldName = useFieldName()

  const [draft, setDraft] = useState<FillDraft | null>(null)
  const [step, setStep] = useState<Step>(1)
  const [reading, setReading] = useState(false)
  const [fileError, setFileError] = useState<FillFileError | null>(null)
  const [downloadFailed, setDownloadFailed] = useState(false)
  const [saving, setSaving] = useState<Saving | null>(null)
  const [runs, setRuns] = useState<readonly FillRunView[]>([])
  const [undos, setUndos] = useState<ReadonlyMap<string, UndoState>>(new Map())
  const [checked, setChecked] = useState<{
    rows: readonly FillSentRow[]
    answers: readonly FillRowPreview[] | null
  } | null>(null)
  const [attempt, setAttempt] = useState(0)
  /** What "Try again" does after a check that failed. */
  const again = useRef<(() => Promise<void>) | null>(null)
  const sending = useRef(false)
  const focusStep = useRef(false)

  const saved = saving?.status === 'done'
  useLeaveWarning(draft !== null && !saved)

  const { table, columns, candidates, choices } = draft ?? NONE
  const filled = useMemo(() => filledRows({ table, columns }), [table, columns])
  const views = useMemo(() => rowViews(filled, candidates, choices), [filled, candidates, choices])
  const sent = useMemo(() => sentRows(views), [views])

  // Step 3 asks what the rows would do, again whenever they are others.
  const wanted = step === 3 ? sent : null
  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` asks the same rows again
  useEffect(() => {
    if (wanted === null) return undefined
    let stale = false
    setChecked(null)
    previewAll(wanted, (batch) => previewFillAction({ ...scope, rows: batch })).then((answers) => {
      if (!stale) setChecked({ rows: wanted, answers })
    })
    return () => {
      stale = true
    }
  }, [wanted, attempt, scope])

  const refreshRuns = useCallback(async () => {
    try {
      const answer = await listFillRunsAction(scope)
      if (answer.ok) setRuns(answer.runs)
    } catch {
      // The list of earlier uploads is extra: without it the page works as it did.
    }
  }, [scope])
  useEffect(() => {
    refreshRuns()
  }, [refreshRuns])

  // A button that leads to another step is gone with its step: the focus goes to the step's name.
  useEffect(() => {
    if (!focusStep.current) return
    focusStep.current = false
    document.getElementById(`fill-step-${step}`)?.focus()
  })
  function go(next: Step) {
    focusStep.current = true
    setStep(next)
  }

  function reset() {
    setDraft(null)
    setSaving(null)
    setChecked(null)
    setFileError(null)
    go(1)
  }

  async function loadList(name: string, read: FillTable) {
    setReading(true)
    setFileError(null)
    let list: FillList | undefined
    try {
      const answer = await loadFillListAction(scope)
      if (answer.ok) list = answer.list
    } catch {
      // Said below, with "Try again".
    }
    setReading(false)
    if (list === undefined) {
      again.current = () => loadList(name, read)
      setFileError('checkFailed')
      return
    }
    setDraft(draftOf(name, read, list))
    setSaving(null)
    go(2)
  }

  async function takeFile(file: File) {
    setFileError(null)
    // A file over the limit is not even read.
    if (file.size > FILL_LIMITS.listBytes) return setFileError('tooBig')
    setReading(true)
    const bytes = await file.arrayBuffer().catch(() => null)
    let read: FillRead
    try {
      read =
        bytes === null
          ? { ok: false, reason: 'unreadable' }
          : await readFillList(new Uint8Array(bytes))
    } catch {
      // The Excel reader did not load, which says nothing about the file.
      again.current = () => takeFile(file)
      setReading(false)
      setFileError('checkFailed')
      return
    }
    if (!read.ok) {
      setReading(false)
      setFileError(
        read.reason === 'no_headings'
          ? 'noHeadings'
          : read.reason === 'unreadable'
            ? 'unreadable'
            : 'tooBig',
      )
      return
    }
    await loadList(file.name, read.table)
  }

  async function download(format: 'csv' | 'json') {
    setDownloadFailed(false)
    try {
      const answer = await loadFillListAction(scope)
      if (!answer.ok) throw new Error('refused')
      const { list } = answer
      const headings = Object.fromEntries(
        fillColumnKeys(list.languages, PICTURES).map((key) => [
          key,
          key === 'code' || key === 'section' || key === 'name' || key === 'price'
            ? t(`file.${key}`)
            : fieldName(key),
        ]),
      )
      const words = {
        headings: headings as Parameters<typeof writeFillCsv>[1]['headings'],
        unsorted: tComposer('unsorted'),
        // Only the picture columns use these, and no list has them yet.
        yes: '',
        no: '',
        guide: t('file.guide'),
      }
      const write = format === 'csv' ? writeFillCsv : writeFillJson
      const blob = new Blob([write(list, words, PICTURES)], {
        type: format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json',
      })
      const link = document.createElement('a')
      link.href = URL.createObjectURL(blob)
      const day = serviceDate(new Date(), props.timeZone, props.serviceDayEndsAt)
      link.download = fillFileName(props.venueSlug, day, format)
      link.click()
      // After the click has taken the address.
      setTimeout(() => URL.revokeObjectURL(link.href), 0)
    } catch {
      setDownloadFailed(true)
    }
  }

  function chosen({ draft: next, swapped }: FillChosen) {
    setDraft(next)
    if (swapped) toast(t('swapped'))
  }

  async function send(run: SaveRun<SaveRow>) {
    if (sending.current) return
    sending.current = true
    setSaving({ run, status: 'saving' })
    const result = await saveRun(
      run,
      {
        start: (itemIds) => startFillRunAction({ ...scope, itemIds }),
        save: (runId, rows) => saveFillRowsAction({ ...scope, runId, rows }),
        finish: (runId) => finishFillRunAction({ ...scope, runId }),
      },
      (next) => setSaving({ run: next, status: 'saving' }),
    )
    setSaving({ run: result.run, status: result.end === 'finished' ? 'done' : 'stopped' })
    sending.current = false
    refreshRuns()
  }

  async function undo(runId: string) {
    const after = await undoRun(
      undos.get(runId),
      (from) => undoFillRunAction({ ...scope, runId, from }),
      (state) => setUndos((all) => new Map(all).set(runId, state)),
    )
    if (after.status !== 'failed') refreshRuns()
  }

  /** Cancel: nothing was sent, or what was written is shown with its Undo. */
  function cancel() {
    const runId = saving?.run.runId
    if (saving && runId) {
      finishFillRunAction({ ...scope, runId }).catch(() => undefined)
      if (summaryOf(saving.run).saved > 0) return setSaving({ run: saving.run, status: 'done' })
      // An answer may have been lost: the page does not say that nothing was changed.
      reset()
      refreshRuns()
      return
    }
    reset()
    toast(t('cancelled'))
  }

  const itemNames = useMemo(
    () => new Map(draft?.list.items.map((item) => [item.code, item.name ?? ''])),
    [draft?.list],
  )
  const nameOf = (itemId: string) => itemNames.get(itemId) ?? ''

  // What the preview said, item by item, in the menu's order.
  const check: FillCheck =
    checked === null || checked.rows !== sent
      ? 'checking'
      : checked.answers === null
        ? 'failed'
        : 'ready'
  const entries: FillEntry[] = []
  const gone: string[] = []
  const answerOf = new Map<string, Answered>()
  const goneIds = new Set<string>()
  if (draft && check === 'ready') {
    sent.forEach((row, at) => {
      const answer = checked?.answers?.[at]
      if (answer === undefined) return
      if (answer.kind === 'left_out') {
        goneIds.add(row.itemId)
        gone.push(nameOf(row.itemId))
        return
      }
      answerOf.set(row.itemId, answer)
      if (!isListed(answer.cells)) return
      entries.push({
        itemId: row.itemId,
        name: answer.item.name ?? nameOf(row.itemId),
        cells: answer.cells,
        sent: row.cells,
        ticked: isTicked(draft.ticks, row.itemId, answer.cells),
      })
    })
    const place = new Map(draft.list.items.map((item, at) => [item.code, at]))
    entries.sort((a, b) => (place.get(a.itemId) ?? 0) - (place.get(b.itemId) ?? 0))
  }
  const listed = new Set(entries.map((entry) => entry.itemId))
  const unchanged =
    draft && check === 'ready'
      ? draft.list.items
          .filter((item) => !listed.has(item.code) && !goneIds.has(item.code))
          .map((item) => item.name ?? '')
      : []
  const ticked = entries.filter((entry) => entry.ticked)

  function save() {
    if (saving) return void send(saving.run)
    const on = new Set(ticked.map((entry) => entry.itemId))
    const rows = sent.flatMap((row): SaveRow[] => {
      const loaded = answerOf.get(row.itemId)?.loaded
      return on.has(row.itemId) && loaded ? [{ ...row, loaded }] : []
    })
    if (rows.length > 0) send({ rows, runId: null, answers: [] })
  }

  const example = (() => {
    if (draft === null || step === 1) return null
    const brought = views.find((view) => view.itemId !== null)?.itemId
    const itemId = draft.shown ?? brought ?? draft.list.items[0]?.code
    const item = draft.list.items.find((one) => one.code === itemId)
    if (item === undefined) return null
    const blocked = new Set<FillCell>(
      unusableOf(answerOf.get(item.code)?.cells ?? []).map((cell) => cell.cell),
    )
    const cells = views.find((view) => view.itemId === item.code)?.cells
    return (
      <Example
        list={draft.list}
        itemId={item.code}
        example={exampleOf(item, cells, draft.menuLanguage, props.names, blocked)}
        language={draft.menuLanguage}
        onShow={(shown) => setDraft({ ...draft, shown })}
        onLanguage={(menuLanguage) => setDraft({ ...draft, menuLanguage })}
      />
    )
  })()

  const waiting =
    columns.filter((column) => column.meaning === 'ask').length + views.filter(rowWaits).length
  const frozen = saving !== null

  if (saved && saving) {
    return (
      <Result
        summary={summaryOf(saving.run)}
        nameOf={nameOf}
        total={saving.run.rows.length}
        undo={undos.get(saving.run.runId ?? '')}
        studioHref={props.studioHref}
        onUndo={() => undo(saving.run.runId ?? '')}
        onAnother={reset}
      />
    )
  }

  return (
    <div className="@container space-y-6" data-testid="fill-page">
      <p className="text-sm text-muted-foreground">{t('intro')}</p>
      <div className="flex flex-wrap items-center gap-2">
        <ol className="flex flex-wrap gap-1">
          {([1, 2, 3] as const).map((one) => (
            <li key={one}>
              <Button
                id={`fill-step-${one}`}
                type="button"
                variant={one === step ? 'secondary' : 'ghost'}
                size="sm"
                className="h-auto min-h-8 whitespace-normal phone:h-auto phone:min-h-11"
                aria-current={one === step ? 'step' : undefined}
                disabled={(one > 1 && draft === null) || (frozen && one !== step)}
                onClick={() => setStep(one)}
              >
                {t(one === 1 ? 'stepFiles' : one === 2 ? 'stepMatch' : 'stepChoose')}
              </Button>
            </li>
          ))}
        </ol>
        {draft !== null && step !== 3 ? <UnsavedBadge /> : null}
      </div>

      {step === 1 || draft === null ? (
        <div className="max-w-2xl space-y-6">
          <FilesStep
            fileName={draft?.fileName}
            reading={reading}
            error={fileError}
            downloadFailed={downloadFailed}
            onFile={takeFile}
            onRetry={() => again.current?.()}
            onDownload={download}
          />
          <EarlierUploads runs={runs} timeZone={props.timeZone} undos={undos} onUndo={undo} />
          {/* A full page load: the browser warns first while a list is unsaved. */}
          <Button asChild variant="ghost">
            <a href={props.studioHref}>{t('back')}</a>
          </Button>
        </div>
      ) : (
        <>
          <div className="grid gap-6 @3xl:grid-cols-[minmax(0,1fr)_20rem] @3xl:items-start">
            <div className="min-w-0">
              {step === 2 ? (
                <MatchStep
                  draft={draft}
                  views={views}
                  onColumn={(at, meaning) => chosen(chooseColumn(draft, at, meaning))}
                  onRow={(index, itemId) => chosen(chooseRow(draft, views, index, itemId))}
                />
              ) : (
                <fieldset disabled={frozen} className="min-w-0">
                  <ChooseStep
                    check={check}
                    entries={entries}
                    unchanged={unchanged}
                    gone={gone}
                    source={props.source}
                    publishesItself={props.publishesItself}
                    onTick={(entry, on) =>
                      setDraft({ ...withTicks(draft, [entry], on), shown: entry.itemId })
                    }
                    onTickAll={(on) => setDraft(withTicks(draft, entries, on))}
                    onRetry={() => setAttempt((one) => one + 1)}
                  />
                </fieldset>
              )}
            </div>
            {example}
          </div>

          <div
            className="sticky bottom-[var(--venue-bar-offset,0px)] z-10 flex flex-wrap items-center justify-end gap-2 border-t bg-background py-3"
            data-testid="fill-bar"
          >
            <p
              role={saving?.status === 'stopped' ? 'alert' : 'status'}
              className="min-w-0 flex-1 basis-56 text-sm [overflow-wrap:anywhere]"
            >
              {step === 2
                ? waiting > 0
                  ? t('barWaiting', { count: waiting })
                  : t('barDone')
                : saving
                  ? t(saving.status === 'saving' ? 'saving' : 'stopped', {
                      done: saving.run.answers.length,
                      total: saving.run.rows.length,
                    })
                  : t('barChosen', { count: ticked.length })}
            </p>
            <div className="flex gap-2">
              <Button
                type="button"
                variant="outline"
                disabled={saving?.status === 'saving'}
                onClick={cancel}
              >
                {t('cancel')}
              </Button>
              {step === 2 ? (
                <Button type="button" onClick={() => go(3)}>
                  {t('chooseItems')}
                </Button>
              ) : (
                <Button
                  type="button"
                  disabled={!saving && ticked.length === 0}
                  // While it saves the button keeps the focus and does nothing.
                  aria-disabled={saving?.status === 'saving' || undefined}
                  onClick={saving?.status === 'saving' ? undefined : save}
                >
                  {t('save')}
                </Button>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  )
}
