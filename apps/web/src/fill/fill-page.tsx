'use client'

// "Fill in from a file" (D208): its steps, then Save, its result and Undo. The step "Words" is there
// only when the file has words a person settles, or is told about (D220). The draft lives
// here, in the browser; nothing is written before Save. The server is asked for the list, for the
// preview of what the rows would do, and to write them, always in batches (`./run`). Pictures go
// up while the person is choosing (`./use-pictures`), and Save waits for those of the ticked items
// (`./wait`) before it opens the run.
import {
  type FillListName,
  findAttributeByName,
  type LocalizedText,
  newAttributeKey,
  serviceDate,
  type VenueKey,
} from '@restro/core'
import { useTranslations } from 'next-intl'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'

import { UnsavedBadge } from '@/components/admin/unsaved-badge'
import { Button } from '@/components/ui/button'
import type { UploadFailure } from '@/composer/item-sheet-support'
import { pickLocalized } from '@/fields/localized'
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
import type { FillAnswer } from '@/server/fill/plan'
import type { FillRowPreview } from '@/server/fill/service'

import { ChooseStep, type FillCheck, type FillEntry, isListed } from './choose-step'
import { optionsNowOf } from './columns'
import {
  attributeOf,
  changesOf,
  chooseColumn,
  choosePicture,
  chooseRow,
  draftOf,
  exampleOf,
  type FillChosen,
  type FillDraft,
  type FillNames,
  type FillSentRow,
  filledRows,
  isTicked,
  leaveOptions,
  nameOption,
  nothingAllowed,
  optionsLeft,
  pictureViews,
  rowViews,
  rowWaits,
  sentRows,
  settleWords,
  tooManyTags,
  unusableOf,
  withAnswers,
  withOptions,
  withTicks,
  wordsLeft,
} from './draft'
import { EarlierUploads } from './earlier-uploads'
import { Example } from './example'
import { excelFile } from './excel-file'
import { useFieldName } from './field-name'
import { type FillColumn, fillFileName } from './file'
import { FilesStep, type FillFileError } from './files-step'
import { MatchStep } from './match-step'
import {
  type AttributeProblems,
  attributeProblems,
  chooseNew,
  keyed,
  type NewAttribute,
  nameColumn,
  newAttributes,
  offersIn,
  showTo,
  withoutBlocked,
} from './new-attributes'
import { type FillOptionsItem, optionsIn } from './options'
import { PictureWait } from './picture-wait'
import { isPicture, sameFile, takePictures } from './pictures'
import { type FillRead, readFillList } from './read'
import { Result } from './result'
import { attributesIn, FILL_LIMITS, type FillCell, type FillList } from './rows'
import { previewAll, type SaveRun, saveRun, summaryOf, type UndoState, undoRun } from './run'
import { PAGE_DEPS, usePictures } from './use-pictures'
import { type FillToSave, picturesNow, readyRows, waitForPictures } from './wait'
import { mayFill, wordsIn } from './words'
import { WordsStep } from './words-step'
import { writeFillCsv, writeFillJson, writtenColumns } from './write'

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
  /** The menu permissions the person holds here: what they may not change is shown as left out. */
  readonly held: readonly string[]
}

/** The steps by name: how many there are, and so their numbers, depends on the file. */
type Step = 'files' | 'match' | 'words' | 'choose'
const STEP_NAMES = {
  files: 'stepFiles',
  match: 'stepMatch',
  words: 'stepWords',
  choose: 'stepChoose',
} as const satisfies Record<Step, string>

/** The preview of a row that names an item of the menu. */
type Answered = Exclude<FillRowPreview, { kind: 'left_out' }>

/** A row as Save sends it: with the values the preview read, which the server writes over. */
type SaveRow = FillSentRow & Pick<Answered, 'loaded' | 'options'>

interface Saving {
  readonly run: SaveRun<SaveRow>
  readonly status: 'saving' | 'stopped' | 'done'
}

/** A Save that waits for pictures: the ticked rows, and the pictures it waits for. */
interface Waiting {
  readonly chosen: readonly FillToSave<SaveRow>[]
  readonly keys: readonly number[]
  readonly stuck: boolean
}

type Notes = Pick<ReturnType<typeof takePictures>, 'refused' | 'tooMany'>

/** The tables of a file. */
type Tables = Parameters<typeof draftOf>[1]
const NO_LIST: Pick<FillList, 'tags' | 'items' | 'languages' | 'attributes'> = {
  tags: [],
  items: [],
  languages: [],
  attributes: [],
}
/** And so without what the upload would make. */
const NO_ATTRIBUTES: Omit<AttributeProblems, 'of'> & {
  readonly made: readonly NewAttribute[]
  readonly problems: AttributeProblems['of']
} = { made: [], problems: new Map(), blocked: new Set() }
const NO_NOTES: Notes = { refused: [], tooMany: false }

const NONE: Pick<
  FillDraft,
  | 'table'
  | 'columns'
  | 'candidates'
  | 'choices'
  | 'guesses'
  | 'prices'
  | 'sections'
  | 'may'
  | 'refused'
  | 'answers'
  | 'options'
  | 'pictures'
  | 'pictureChoices'
> = {
  table: { headings: [], rows: [] },
  columns: [],
  candidates: [],
  choices: new Map(),
  guesses: [],
  prices: [],
  sections: undefined,
  may: () => false,
  refused: new Set(),
  answers: new Map(),
  options: { said: new Map(), left: new Set() },
  pictures: [],
  pictureChoices: new Map(),
}

export function FillPage(props: FillPageProps) {
  const { venueId, menuId } = props
  const scope = useMemo(() => ({ venueId, menuId }), [venueId, menuId])
  const t = useTranslations('fill')
  const tComposer = useTranslations('composer')
  const tAttributes = useTranslations('composer.attributes')
  const tWorkspace = useTranslations('workspace')
  const tUpload = useTranslations('itemSheet.media.errors')
  const tOwner = useTranslations('ownerSettings')
  const { queue, states, reset: dropUploads } = usePictures(venueId)

  const [draft, setDraft] = useState<FillDraft | null>(null)
  const [step, setStep] = useState<Step>('files')
  const [reading, setReading] = useState(false)
  const [fileError, setFileError] = useState<FillFileError | null>(null)
  const [downloadFailed, setDownloadFailed] = useState<'excel' | 'other' | null>(null)
  const [preparing, setPreparing] = useState(false)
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
  const [notes, setNotes] = useState<Notes>(NO_NOTES)
  const [waiting, setWaiting] = useState<Waiting | null>(null)
  /** The items a Save left out because their picture wasn't ready. */
  const [heldBack, setHeldBack] = useState<readonly string[]>([])
  const waitStop = useRef<AbortController | null>(null)
  const sending = useRef(false)
  const focusStep = useRef(false)

  const saved = saving?.status === 'done'
  useLeaveWarning(draft !== null && !saved)

  // Leaving the page ends a Save that waits.
  useEffect(() => () => waitStop.current?.abort(), [])

  // One and the same over the page's life, so that an answer redraws its own item alone.
  const onName = useCallback(
    (itemId: string, key: string, optionId: string, name: number | null) =>
      setDraft((before) => before && nameOption(before, itemId, key, optionId, name)),
    [],
  )
  const onLeave = useCallback(
    (item: FillOptionsItem) => setDraft((before) => before && leaveOptions(before, item)),
    [],
  )

  const { table, columns, candidates, choices, pictures: files, pictureChoices } = draft ?? NONE
  const { sections, refused, answers, options: named, may, guesses, prices } = draft ?? NONE
  const list = draft?.list ?? NO_LIST
  const { tags } = list
  const filled = useMemo(() => filledRows({ table, columns }, refused), [table, columns, refused])
  const views = useMemo(() => rowViews(filled, candidates, choices), [filled, candidates, choices])
  const sectionViews = useMemo(
    () =>
      sections === undefined
        ? []
        : rowViews(
            filledRows(sections, refused),
            sections.candidates,
            sections.choices,
            'sections',
          ),
    [sections, refused],
  )
  const offers = useMemo(
    () => offersIn('items', { table, guesses, prices }, list, views),
    [table, guesses, prices, list, views],
  )
  const attributes = useMemo(() => {
    if (draft === null) return NO_ATTRIBUTES
    const { of: problems, blocked } = attributeProblems(draft, offers)
    return { made: newAttributes(draft), problems, blocked }
  }, [draft, offers])
  const { made, problems } = attributes
  // By what is in it, so that the rows are not worked out again for each letter of a name.
  const waits = [...attributes.blocked].join()
  // biome-ignore lint/correctness/useExhaustiveDependencies: `waits` is what `attributes.blocked` holds
  const used = useMemo(() => withoutBlocked(views, attributes.blocked), [views, waits])
  const fieldName = useFieldName([...list.attributes, ...made], list.languages[0])
  // Pictures the person may not change are neither matched nor sent.
  const pictured = useMemo(
    () => (refused.has('picture') ? [] : pictureViews(files, candidates, views, pictureChoices)),
    [files, candidates, views, pictureChoices, refused],
  )
  const unanswered = useMemo(
    () => [...sentRows(used, pictured, optionsNowOf(table)), ...sentRows(sectionViews)],
    [used, pictured, table, sectionViews],
  )
  // Only the words of the rows that are sent: one that is not used asks nothing.
  const words = useMemo(() => wordsIn(unanswered, tags, may), [unanswered, tags, may])
  const differing = useMemo(() => optionsIn(unanswered, list, may), [unanswered, list, may])
  const sent = useMemo(
    () => withOptions(withAnswers(unanswered, answers), differing, named),
    [unanswered, answers, differing, named],
  )
  const toSettle = wordsLeft(words, answers)
  const toMatch = optionsLeft(differing, named)
  const tooMany = tooManyTags(words, may)
  /** Until then there is no way on from the words. */
  const wordsDone = toSettle === 0 && toMatch === 0 && !tooMany
  const steps: readonly Step[] = [
    'files',
    'match',
    ...(words.questions.length + words.made.length + words.archived.length + differing.length > 0
      ? (['words'] as const)
      : []),
    'choose',
  ]

  /** The picture of each item that has one. */
  const pictureOf = useMemo(
    () =>
      new Map(
        pictured.flatMap(({ itemId, index }) =>
          itemId === null ? [] : [[itemId, index] as const],
        ),
      ),
    [pictured],
  )
  const withItem = useMemo(() => [...pictureOf.values()].sort((a, b) => a - b), [pictureOf])
  useEffect(() => {
    if (!refused.has('picture')) queue.add(files)
  }, [queue, files, refused])
  useEffect(() => {
    queue.want(withItem)
  }, [queue, withItem])

  // What the preview is told of each row's picture: a stored one by its id, else that it is on its
  // way. That does not change as a picture goes up, so the list is not checked again for it.
  const assets = sent
    .map(({ itemId }) => {
      const key = pictureOf.get(itemId)
      if (key === undefined) return ''
      const state = states.get(key)
      if (state === undefined || state.at === 'checking') return 'wait'
      return state.at === 'stored' && state.found ? state.assetId : 'pending'
    })
    .join()
  const asked = useMemo(() => {
    const each = assets.split(',')
    if (each.includes('wait')) return null
    return sent.map((row, at) => (each[at] ? { ...row, asset: each[at] } : row))
  }, [sent, assets])

  // The last step asks what the rows would do, again whenever they are others.
  const wanted = step === 'choose' && saving === null && waiting === null ? asked : null
  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` asks the same rows again
  useEffect(() => {
    if (wanted === null) return undefined
    let stale = false
    let taken = false
    setChecked(null)
    const asked = { attributes: wantedBy(wanted) }
    previewAll(wanted, async (batch) => {
      const answer = await previewFillAction({ ...scope, ...asked, rows: batch })
      taken ||= !answer.ok && answer.error === 'name_taken'
      return answer
    }).then(async (answers) => {
      if (stale || (taken && (await showTaken()))) return
      setChecked({ rows: wanted, answers })
    })
    return () => {
      stale = true
    }
  }, [wanted, attempt, scope])

  /** The attributes to be made for these rows, as the server is asked for them. */
  function wantedBy(rows: readonly Pick<FillSentRow, 'cells'>[]) {
    const named = new Set(rows.flatMap(({ cells }) => attributesIn(cells)))
    return made.flatMap(({ key, label, guestsSee }) =>
      named.has(key) ? [{ key, label, guestsSee }] : [],
    )
  }

  /**
   * Somebody made an attribute by a name of this upload in the meantime: the page goes back to where
   * it is called something, and says so there. False = the venue's attributes could not be read.
   */
  async function showTaken(): Promise<boolean> {
    const answer = await loadFillListAction(scope).catch(() => null)
    if (!answer?.ok) return false
    const { attributes } = answer.list
    setDraft((before) => before && { ...before, list: { ...before.list, attributes } })
    setSaving(null)
    go('match')
    return true
  }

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
    tried.current = []
    setDraft(null)
    setSaving(null)
    setChecked(null)
    setFileError(null)
    setNotes(NO_NOTES)
    setWaiting(null)
    setHeldBack([])
    dropUploads()
    go('files')
  }

  /** `added`: the pictures that came with the list. Those in hand stay, with their choices. */
  async function loadList(name: string | undefined, read: Tables, added: readonly File[]) {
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
      again.current = () => loadList(name, read, added)
      setFileError('checkFailed')
      return
    }
    const holds = (key: VenueKey) => props.held.includes(key)
    const next = draftOf(name, read, list, mayFill(holds, list.languages[0] ?? 'bg_BG'))
    setDraft((before) => ({
      ...next,
      pictures: [...(before?.pictures ?? []), ...added],
      pictureChoices: before?.pictureChoices ?? next.pictureChoices,
    }))
    setSaving(null)
    go('match')
  }

  /** Pictures join those in hand; of several lists, the first is taken. */
  async function takeFiles(taken: File[]) {
    // A dropped folder may hold none that can be used.
    if (taken.length === 0) return setFileError('emptyFolder')
    setFileError(null)
    const { pictures: added, refused, tooMany } = takePictures(files, taken.filter(isPicture))
    setNotes({ refused, tooMany })
    const file = taken.find((one) => !isPicture(one))
    if (file === undefined) {
      if (added.length === 0) return
      if (draft === null) return loadList(undefined, {}, added)
      setDraft({ ...draft, pictures: [...draft.pictures, ...added] })
      return go('match')
    }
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
      again.current = () => takeFiles(taken)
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
            : read.reason === 'too_many_columns'
              ? 'tooManyColumns'
              : 'tooBig',
      )
      return
    }
    await loadList(file.name, read, added)
  }

  /** The list of the menu as it is now, and what a written file calls its columns. */
  async function listToWrite() {
    const answer = await loadFillListAction(scope)
    if (!answer.ok) throw new Error('refused')
    const { list } = answer
    const headingOf = (key: FillColumn, of: FillListName) =>
      key === 'code' ||
      key === 'section' ||
      key === 'name' ||
      key === 'price' ||
      key === 'picture_now' ||
      key === 'options_now'
        ? t(`file.${key}`)
        : fieldName(key, false, of, {
            attributes: list.attributes,
            main: list.languages[0] ?? 'bg_BG',
          })
    // The sections' columns first: a column both lists have is called as the items call it.
    const headings = Object.fromEntries(
      (['sections', 'items'] as const).flatMap((of) =>
        writtenColumns(list, of).map((key) => [key, headingOf(key, of)]),
      ),
    )
    const words = {
      headings: headings as Parameters<typeof writeFillCsv>[1]['headings'],
      unsorted: tComposer('unsorted'),
      yes: t('file.yes'),
      no: t('file.no'),
      guide: t('file.guide'),
      staffOnly: tAttributes('staffSee'),
    }
    return { list, words }
  }

  function give(blob: Blob, format: 'xlsx' | 'csv' | 'json') {
    const link = document.createElement('a')
    link.href = URL.createObjectURL(blob)
    const day = serviceDate(new Date(), props.timeZone, props.serviceDayEndsAt)
    link.download = fillFileName(props.venueSlug, day, format)
    link.click()
    // After the click has taken the address.
    setTimeout(() => URL.revokeObjectURL(link.href), 0)
  }

  async function downloadExcel() {
    const { list, words } = await listToWrite()
    const blob = await excelFile(list, {
      ...words,
      sheets: {
        items: t('file.sheetItems'),
        sections: t('file.sheetSections'),
        help: t('file.sheetHelp'),
      },
      help: [t('file.helpGrey'), t('file.helpEmpty'), t('file.helpSemicolon')],
    })
    give(blob, 'xlsx')
  }

  async function download(format: 'xlsx' | 'csv' | 'json') {
    setDownloadFailed(null)
    if (format === 'xlsx') setPreparing(true)
    try {
      if (format === 'xlsx') await downloadExcel()
      else {
        const { list, words } = await listToWrite()
        const write = format === 'csv' ? writeFillCsv : writeFillJson
        const type = format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json'
        give(new Blob([write(list, words)], { type }), format)
      }
    } catch {
      setDownloadFailed(format === 'xlsx' ? 'excel' : 'other')
    } finally {
      if (format === 'xlsx') setPreparing(false)
    }
  }

  function chosen({ draft: next, swapped }: FillChosen) {
    setDraft(next)
    if (swapped) toast(t('swapped'))
  }

  /** The names of the attributes sent to be made without an answer that says what became of them. */
  const tried = useRef<readonly LocalizedText[]>([])
  /** The venue's attributes before the first of them was sent: this upload made none of these. */
  const hadBefore = useRef<ReadonlySet<string>>(new Set())

  async function send(run: SaveRun<SaveRow>) {
    // Every ticked item was left out for its picture: there is no upload to open.
    if (run.rows.length === 0) return setSaving({ run, status: 'done' })
    if (sending.current) return
    sending.current = true
    setSaving({ run, status: 'saving' })
    let taken = false
    const result = await saveRun(
      run,
      {
        start: async (rows) => {
          const attributes = wantedBy(rows)
          const itemIds = rows.map(({ itemId }) => itemId)
          // Until an answer says so, each of these may have been made or not.
          const earlier = tried.current
          if (earlier.length === 0)
            hadBefore.current = new Set(list.attributes.map(({ key }) => key))
          tried.current = [...earlier, ...attributes.map(({ label }) => label)]
          const answer = await startFillRunAction({ ...scope, itemIds, attributes })
          if (!answer.ok) {
            taken = answer.error === 'name_taken'
            return answer
          }
          tried.current = []
          const own = new Map(answer.attributes.map((one) => [one.asked, one.key]))
          // An earlier try of this Save may have made one: it is there by now, or was found. Only
          // the venue's list says whether it has values, so somebody else's could be among them.
          const now =
            earlier.length === 0 ? null : await loadFillListAction(scope).catch(() => null)
          // As on Cancel: without the list, nothing is known of what the lost try made.
          if (earlier.length > 0 && now?.ok !== true) sayUnchecked()
          const ours = (key: string) => now?.ok === true && madeAndEmpty(key, now.list)
          const byEarlier = (label: LocalizedText) =>
            findAttributeByName(
              earlier.map((one) => ({ label: one })),
              label,
            ) !== undefined
          return {
            ok: true,
            runId: answer.runId,
            rows: rows.map((row) => keyed(row, (key) => own.get(key) ?? key)),
            made: [
              ...goingBy(earlier).filter(({ key }) => ours(key)),
              ...answer.attributes.flatMap(({ asked, key, made: isNew }) => {
                const label = made.find((one) => one.key === asked)?.label ?? {}
                const stays = isNew || (byEarlier(label) && ours(key))
                return stays ? [{ key, name: nameIn(label) }] : []
              }),
            ],
          }
        },
        save: (runId, rows) => saveFillRowsAction({ ...scope, runId, rows }),
        finish: (runId) => finishFillRunAction({ ...scope, runId }),
      },
      (next) => setSaving({ run: next, status: 'saving' }),
    )
    sending.current = false
    if (taken && (await showTaken())) return
    setSaving({ run: result.run, status: result.end === 'finished' ? 'done' : 'stopped' })
    refreshRuns()
  }

  /** Whether an attribute was made is not known: where to look. */
  function sayUnchecked() {
    const place = `${tWorkspace('tabs.studio')} › ${tComposer('subtabs.tags')}`
    toast(t('startUnchecked', { place }))
  }

  function nameIn(label: LocalizedText, languages = list.languages): string {
    return pickLocalized(label, languages[0] ?? 'bg_BG') ?? ''
  }

  /** Those of the venue's attributes that go by one of these names. */
  function goingBy(
    labels: readonly LocalizedText[],
    from: Pick<FillList, 'attributes' | 'languages'> = list,
  ) {
    return from.attributes.flatMap(({ key, label }) => {
      const named = labels.some((one) => findAttributeByName([{ label }], one) !== undefined)
      return named ? [{ key, name: nameIn(label, from.languages) }] : []
    })
  }

  /** One this upload may have made, with no value on anything the list holds. */
  function madeAndEmpty(key: string, { items }: FillList): boolean {
    return (
      !hadBefore.current.has(key) &&
      !items.some((item) => Object.keys(item).some((cell) => cell.startsWith(`${key}.`)))
    )
  }

  async function undo(runId: string) {
    const after = await undoRun(
      undos.get(runId),
      (from) => undoFillRunAction({ ...scope, runId, from }),
      (state) => setUndos((all) => new Map(all).set(runId, state)),
    )
    if (after.status !== 'failed') refreshRuns()
  }

  /** Sends the ticked rows; an item whose picture is not ready is not among them. */
  function write(chosen: readonly FillToSave<SaveRow>[]) {
    const { rows, held } = readyRows(chosen, queue.states())
    setWaiting(null)
    setHeldBack(held)
    send({ rows, runId: null, answers: [] })
  }

  async function wait(chosen: readonly FillToSave<SaveRow>[]) {
    waitStop.current?.abort()
    const stop = new AbortController()
    waitStop.current = stop
    const keys = chosen.flatMap(({ picture }) => (picture?.changes ? [picture.key] : []))
    setWaiting({ chosen, keys, stuck: false })
    const end = await waitForPictures(
      { ...PAGE_DEPS, look: () => picturesNow(queue.states(), keys), ask: queue.ask },
      stop.signal,
    )
    if (end === 'ready') write(chosen)
    else if (end === 'stuck') setWaiting({ chosen, keys, stuck: true })
  }

  /** Cancel: nothing was sent, or what was written is shown with its Undo. */
  function cancel() {
    waitStop.current?.abort()
    const runId = saving?.run.runId
    if (saving && runId) {
      finishFillRunAction({ ...scope, runId }).catch(() => undefined)
      if (saving.run.answers.some(({ kind }) => kind === 'saved'))
        return setSaving({ run: saving.run, status: 'done' })
      // An answer may have been lost: the page does not say that nothing was changed.
      reset()
      refreshRuns()
      return
    }
    const labels = tried.current
    reset()
    if (labels.length === 0) toast(t('cancelled'))
    else sayMade(labels)
  }

  /**
   * After a Save that never opened: "Nothing was changed" is not known, so the venue is asked which
   * of its attributes are there by now. None of them: nothing is said. No answer: that is said.
   */
  async function sayMade(labels: readonly LocalizedText[]) {
    const answer = await loadFillListAction(scope).catch(() => null)
    if (!answer?.ok) return sayUnchecked()
    for (const { key, name } of goingBy(labels, answer.list)) {
      if (madeAndEmpty(key, answer.list)) toast(t('attributeStays', { name }))
    }
  }

  const sectionNames = useMemo(
    () => new Map(draft?.list.sections.map((one) => [one.code, one.section ?? ''])),
    [draft?.list],
  )
  const itemNames = useMemo(
    () => new Map(draft?.list.items.map((item) => [item.code, item.name ?? ''])),
    [draft?.list],
  )
  const isSection = (id: string) => sectionNames.has(id)
  const nameOf = (id: string) => itemNames.get(id) ?? sectionNames.get(id) ?? ''

  // What the preview said, item by item and then section by section, in the
  // menu's order. Once Save is pressed it stands.
  const check: FillCheck =
    checked === null || (saving === null && checked.rows !== asked)
      ? 'checking'
      : checked.answers === null
        ? 'failed'
        : 'ready'
  const entries: FillEntry[] = []
  const gone: string[] = []
  const answerOf = new Map<string, Answered>()
  const goneIds = new Set<string>()
  const inHand = new Set(files.map((file) => sameFile(file.name)))
  const problemOf = (key: number) => {
    const state = states.get(key)
    return state?.at === 'failed'
      ? { file: files[key]?.name ?? '', reason: tUpload(state.reason as UploadFailure) }
      : undefined
  }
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
      const key = pictureOf.get(row.itemId)
      const named = row.cells.picture
      const cells = answer.cells.flatMap((cell): FillAnswer[] => {
        if (cell.cell !== 'picture') return [cell]
        // A file that is here, but given to another item or to none, is not missing.
        if (cell.answer === 'unusable') return named && inHand.has(sameFile(named)) ? [] : [cell]
        // The file stands for the picture, so that a tick does not hold for another one.
        return [{ ...cell, after: String(key) }]
      })
      if (!isListed(cells)) return
      const gets = changesOf(cells).some((change) => change.cell === 'picture')
      const own = key !== undefined && gets ? key : undefined
      const file = own === undefined ? undefined : files[own]
      const problem = own === undefined ? undefined : problemOf(own)
      entries.push({
        itemId: row.itemId,
        name: answer.item.name ?? nameOf(row.itemId),
        cells,
        sent: row.cells,
        ticked: isTicked(draft.ticks, row.itemId, cells),
        picture: file && {
          file,
          now: draft.list.items.find((item) => item.code === row.itemId)?.picture_url,
        },
        problem: problem && t('pictureFailed', problem),
      })
    })
    const place = new Map([...itemNames.keys(), ...sectionNames.keys()].map((id, at) => [id, at]))
    entries.sort((a, b) => (place.get(a.itemId) ?? 0) - (place.get(b.itemId) ?? 0))
  }
  const listed = new Set(entries.map((entry) => entry.itemId))
  // What the file says nothing about: of sections only when it has a list of them, and the same
  // for items.
  const unchanged =
    draft && check === 'ready'
      ? [
          ...(table.headings.length > 0 || files.length > 0 ? itemNames : []),
          ...(sections === undefined ? [] : sectionNames),
        ].flatMap(([id, name]) => (listed.has(id) || goneIds.has(id) ? [] : [name]))
      : []
  const ticked = entries.filter((entry) => entry.ticked)
  const tickedSections = ticked.filter((entry) => isSection(entry.itemId)).length
  const tickedItems = ticked.length - tickedSections

  function save() {
    if (saving) return void send(saving.run)
    const on = new Set(ticked.map((entry) => entry.itemId))
    const chosen = sent.flatMap((row): FillToSave<SaveRow>[] => {
      const { loaded, options } = answerOf.get(row.itemId) ?? {}
      const entry = ticked.find((one) => one.itemId === row.itemId)
      if (!on.has(row.itemId) || !loaded || !entry) return []
      const key = pictureOf.get(row.itemId)
      const changes = changesOf(entry.cells).some((change) => change.cell === 'picture')
      const picture = key === undefined ? undefined : { key, changes }
      // A new attribute is made for a text it gets, not for one that can't be used.
      const gets = new Set(changesOf(entry.cells).map(({ cell }) => attributeOf(cell)))
      const kept = keyed({ ...row, loaded }, (one) =>
        made.some((other) => other.key === one) && !gets.has(one) ? null : one,
      )
      return [{ row: { ...kept, ...(options ? { options } : {}) }, picture }]
    })
    if (chosen.length === 0) return
    if (chosen.some(({ picture }) => picture?.changes)) wait(chosen)
    else write(chosen)
  }

  const example = (() => {
    // A file of sections alone changes no item to show.
    if (draft === null || step === 'files' || (table.headings.length === 0 && files.length === 0)) {
      return null
    }
    const brought = [...views, ...pictured].find((view) => view.itemId !== null)?.itemId
    const itemId = draft.shown ?? brought ?? draft.list.items[0]?.code
    const item = draft.list.items.find((one) => one.code === itemId)
    if (item === undefined) return null
    const blocked = new Set<FillCell>(
      unusableOf(answerOf.get(item.code)?.cells ?? []).map((cell) => cell.cell),
    )
    const cells = views.find((view) => view.itemId === item.code)?.cells
    const key = pictureOf.get(item.code)
    const [main] = draft.list.languages
    return (
      <Example
        list={draft.list}
        itemId={item.code}
        example={exampleOf(item, cells, draft.menuLanguage, props.names, blocked, main)}
        file={key === undefined || blocked.has('picture') ? undefined : files[key]}
        language={draft.menuLanguage}
        onShow={(shown) => setDraft({ ...draft, shown })}
        onLanguage={(menuLanguage) => setDraft({ ...draft, menuLanguage })}
      />
    )
  })()

  const toChoose =
    columns.filter((column) => column.meaning === 'ask').length +
    (sections?.columns.filter((column) => column.meaning === 'ask').length ?? 0) +
    problems.size +
    pictured.filter(rowWaits).length +
    views.filter(rowWaits).length +
    sectionViews.filter(rowWaits).length
  const noWay = draft !== null && nothingAllowed(draft)
  const viewsOf: Record<FillListName, typeof views> = { items: views, sections: sectionViews }
  const frozen = saving !== null
  const uploaded = withItem.filter((key) => states.get(key)?.at === 'stored').length

  if (saved && saving) {
    return (
      <Result
        summary={summaryOf(saving.run, isSection, words.archived)}
        nameOf={nameOf}
        total={saving.run.rows.length}
        heldBack={heldBack}
        undo={undos.get(saving.run.runId ?? '')}
        studioHref={props.studioHref}
        onUndo={() => undo(saving.run.runId ?? '')}
        onAnother={reset}
      />
    )
  }

  if (waiting) {
    const unready = waiting.keys.filter((key) => {
      const state = states.get(key)
      return state?.at !== 'stored' || !state.ready
    })
    const names = unready.map((key) => files[key]?.name ?? '')
    const failed = unready.flatMap((key) => problemOf(key) ?? [])
    return (
      <PictureWait
        ready={waiting.keys.length - unready.length}
        total={waiting.keys.length}
        stuck={waiting.stuck ? { files: names, failed } : null}
        onRetry={() => {
          queue.retry(waiting.keys)
          wait(waiting.chosen)
        }}
        onWithout={() => write(waiting.chosen)}
        onCancel={cancel}
      />
    )
  }

  return (
    <div className="@container space-y-6" data-testid="fill-page">
      <p className="text-sm text-muted-foreground">{t('intro')}</p>
      <div className="flex flex-wrap items-center gap-2">
        <ol className="flex flex-wrap gap-1">
          {steps.map((one, at) => (
            <li key={one}>
              <Button
                id={`fill-step-${one}`}
                type="button"
                variant={one === step ? 'secondary' : 'ghost'}
                size="sm"
                className="h-auto min-h-8 whitespace-normal phone:h-auto phone:min-h-11"
                aria-current={one === step ? 'step' : undefined}
                disabled={
                  (one !== 'files' && draft === null) ||
                  ((one === 'words' || one === 'choose') && noWay) ||
                  (one === 'choose' && !wordsDone) ||
                  (frozen && one !== step)
                }
                onClick={() => setStep(one)}
              >
                {at + 1}. {t(STEP_NAMES[one])}
              </Button>
            </li>
          ))}
        </ol>
        {draft !== null && step !== 'choose' ? <UnsavedBadge /> : null}
      </div>

      {notes.refused.length === 0 && !notes.tooMany ? null : (
        <div role="alert" className="space-y-1 text-sm text-warning [overflow-wrap:anywhere]">
          {notes.refused.map(({ name, reason }, at) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: two files may have one name
            <p key={at}>{t('pictureFailed', { file: name, reason: tUpload(reason) })}</p>
          ))}
          {notes.tooMany ? <p>{t('tooManyPictures')}</p> : null}
        </div>
      )}

      {step === 'files' || draft === null ? (
        <div className="max-w-2xl space-y-6">
          <FilesStep
            fileName={draft?.fileName}
            pictures={files.length}
            reading={reading}
            error={fileError}
            downloadFailed={downloadFailed}
            preparing={preparing}
            onFiles={takeFiles}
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
              {step === 'match' ? (
                <MatchStep
                  draft={draft}
                  views={views}
                  sectionViews={sectionViews}
                  source={props.source}
                  pictures={pictured}
                  uploads={states}
                  offers={offers}
                  problems={problems}
                  made={made}
                  fieldName={fieldName}
                  onNew={(at) => chosen(chooseNew(draft, at, newAttributeKey()))}
                  onName={(at, name) => setDraft(nameColumn(draft, at, name))}
                  onSees={({ key }, guestsSee) => setDraft(showTo(draft, key, guestsSee))}
                  onColumn={(list, at, meaning) => chosen(chooseColumn(draft, at, meaning, list))}
                  onPicture={(index, itemId) =>
                    chosen(choosePicture(draft, pictured, index, itemId))
                  }
                  onRow={(list, index, itemId) =>
                    chosen(chooseRow(draft, viewsOf[list], index, itemId, list))
                  }
                />
              ) : step === 'words' ? (
                <WordsStep
                  words={words}
                  answers={answers}
                  mayAdd={may('new_tags')}
                  tooMany={tooMany}
                  onSettle={(key, allergens) => setDraft(settleWords(draft, key, allergens))}
                  items={differing}
                  named={named}
                  source={props.source}
                  onName={onName}
                  onLeave={onLeave}
                />
              ) : (
                <fieldset disabled={frozen} className="min-w-0">
                  <ChooseStep
                    check={check}
                    entries={entries}
                    fieldName={fieldName}
                    pictures={pictured.length > 0}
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
            <div className="min-w-0 flex-1 basis-56 text-sm [overflow-wrap:anywhere]">
              <p role={saving?.status === 'stopped' ? 'alert' : 'status'}>
                {step === 'match'
                  ? noWay
                    ? t('nothingAllowed')
                    : toChoose > 0
                      ? t('barWaiting', { count: toChoose })
                      : t('barDone')
                  : step === 'words'
                    ? toSettle + toMatch > 0
                      ? [
                          ...(toSettle > 0 ? [t('wordsLeft', { count: toSettle })] : []),
                          ...(toMatch > 0 ? [t('toChoose', { count: toMatch })] : []),
                        ].join(' · ')
                      : tooMany
                        ? t('tooManyNewTags', { count: words.made.length })
                        : t('barDone')
                    : saving
                      ? t(saving.status === 'saving' ? 'saving' : 'stopped', {
                          done: saving.run.answers.length,
                          total: saving.run.rows.length,
                        })
                      : tickedItems === 0 && tickedSections > 0
                        ? `${tOwner('pa_unsaved')} · ${t('sections', { count: tickedSections })}`
                        : [
                            t('barChosen', { count: tickedItems }),
                            ...(tickedSections > 0
                              ? [t('sections', { count: tickedSections })]
                              : []),
                          ].join(' · ')}
              </p>
              {uploaded < withItem.length && !saving ? (
                <p className="text-muted-foreground" data-testid="fill-uploaded">
                  {t('uploaded', { done: uploaded, total: withItem.length })}
                </p>
              ) : null}
            </div>
            <div className="flex gap-2">
              <Button
                type="button"
                variant="outline"
                disabled={saving?.status === 'saving'}
                onClick={cancel}
              >
                {t('cancel')}
              </Button>
              {step === 'match' && noWay ? null : step === 'match' && steps.includes('words') ? (
                <Button type="button" onClick={() => go('words')}>
                  {t('stepWords')}
                </Button>
              ) : step === 'match' || step === 'words' ? (
                <Button type="button" disabled={!wordsDone} onClick={() => go('choose')}>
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
