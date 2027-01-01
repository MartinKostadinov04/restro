// The preview, Save and Undo of "Fill in from a file" (D208), from the browser: the rows go in
// batches an action's body can take, and what the page shows is what the answers say. Pure: the
// server actions are passed in.
//
// Save goes on with the same run after a lost answer: it sends from the first row not answered, and
// the server answers "saved" for what that run already wrote. An Undo that stopped goes on from the
// last batch answered.
import { type AttributeKey, tagNameKey } from '@restro/core'

import type { FillUndoBatch } from '@/server/fill/actions'
import type { FillRowResult } from '@/server/fill/save'

import { attributesIn, FILL_LIMITS, type FillRow } from './rows'
import type { FillWord } from './words'

/** An action's body is 1 MB at most; a batch stays well under it. */
export const BATCH_BYTES = 500_000

const bytesOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length

/** The rows of the batch that starts at `from`: one at least, so an Undo or a Save always moves on. */
export function nextBatch<T>(rows: readonly T[], from: number, maxRows: number): T[] {
  const batch: T[] = []
  let bytes = 0
  for (let at = from; at < rows.length && batch.length < maxRows; at += 1) {
    const row = rows[at] as T
    bytes += bytesOf(row)
    if (batch.length > 0 && bytes > BATCH_BYTES) break
    batch.push(row)
  }
  return batch
}

/** An action that did not answer counts as refused. */
async function answered<T extends { readonly ok: boolean }>(
  call: () => Promise<T>,
): Promise<Extract<T, { ok: true }> | null> {
  try {
    const answer = await call()
    return answer.ok ? (answer as Extract<T, { ok: true }>) : null
  } catch {
    return null
  }
}

/** The preview of every row, in their order; null when a batch did not come back. */
export async function previewAll<T, A>(
  rows: readonly T[],
  send: (batch: T[]) => Promise<{ ok: true; rows: readonly A[] } | { ok: false }>,
): Promise<A[] | null> {
  const answers: A[] = []
  while (answers.length < rows.length) {
    const batch = nextBatch(rows, answers.length, FILL_LIMITS.previewRows)
    const answer = await answered(() => send(batch))
    if (answer === null) return null
    answers.push(...answer.rows)
  }
  return answers
}

export interface SaveRun<T extends { readonly itemId: string }> {
  /** One row per item. */
  readonly rows: readonly T[]
  /** null until the run is open. */
  readonly runId: string | null
  /** What became of the first rows, in their order. */
  readonly answers: readonly FillRowResult[]
  /** The attributes that were made for it, with their names. */
  readonly made?: readonly FillMade[]
}

export interface FillMade {
  readonly key: AttributeKey
  readonly name: string
}

export interface SaveActions<T> {
  /** Opens the run; the rows come back with the keys of the attributes that were made for them. */
  readonly start: (
    rows: readonly T[],
  ) => Promise<
    { ok: true; runId: string; rows: readonly T[]; made: readonly FillMade[] } | { ok: false }
  >
  readonly save: (
    runId: string,
    rows: T[],
  ) => Promise<{ ok: true; rows: readonly FillRowResult[] } | { ok: false }>
  readonly finish: (runId: string) => Promise<{ ok: boolean }>
}

const isClosed = (answer: FillRowResult) =>
  answer.kind === 'left_out' && answer.reason === 'run_closed'

/**
 * Sends what is left of a Save. `stopped`: an answer did not come, and calling it again with the
 * run it gave goes on. `finished`: every row has its answer, or the run is closed.
 */
export async function saveRun<T extends { readonly itemId: string }>(
  from: SaveRun<T>,
  actions: SaveActions<T>,
  report: (run: SaveRun<T>) => void,
): Promise<{ readonly end: 'finished' | 'stopped'; readonly run: SaveRun<T> }> {
  let run = from
  let { runId } = run
  if (runId === null) {
    const started = await answered(() => actions.start(run.rows))
    if (started === null) return { end: 'stopped', run }
    runId = started.runId
    run = { ...run, runId, rows: started.rows, made: started.made }
    report(run)
  }
  const id = runId
  while (run.answers.length < run.rows.length && !run.answers.some(isClosed)) {
    const batch = nextBatch(run.rows, run.answers.length, FILL_LIMITS.saveRows)
    const answer = await answered(() => actions.save(id, batch))
    if (answer === null) return { end: 'stopped', run }
    run = { ...run, answers: [...run.answers, ...answer.rows] }
    report(run)
  }
  // A run left open is closed by Undo, or by the sweep after two hours: nothing to show here.
  await answered(async () => ({ ...(await actions.finish(id)), ok: true as const }))
  return { end: 'finished', run }
}

export interface SaveSummary {
  /** How many items were written, and how many sections. */
  readonly saved: number
  readonly savedSections: number
  /** Those with something left out, because the person may not change it. */
  readonly notAllowed: readonly string[]
  /** Words that name a tag archived after the preview, each once: the preview didn't show them. */
  readonly archivedTags: readonly string[]
  /** The names of the attributes made for the upload under which nothing was written. */
  readonly emptied: readonly string[]
  /** Our ids of the items left out, by why. */
  readonly changed: readonly string[]
  readonly gone: readonly string[]
  readonly notReady: readonly string[]
  readonly refused: readonly string[]
  /** The run was closed before the Save was done. */
  readonly closed: boolean
}

/** `isSection`: which of the rows are about a section; `shown`: the archived tags the person saw. */
export function summaryOf<T extends { readonly itemId: string; readonly cells?: FillRow }>(
  run: SaveRun<T>,
  isSection: (itemId: string) => boolean = () => false,
  shown: readonly FillWord[] = [],
): SaveSummary {
  const changed: string[] = []
  const gone: string[] = []
  const notReady: string[] = []
  const refused: string[] = []
  const notAllowed: string[] = []
  const archivedTags = new Map<string, string>()
  const seen = new Set(shown.map(({ key }) => key))
  const used = new Set<AttributeKey>()
  let saved = 0
  let savedSections = 0
  run.answers.forEach((answer, at) => {
    const itemId = run.rows[at]?.itemId
    if (itemId === undefined) return
    if (answer.kind !== 'left_out' && answer.notAllowed) notAllowed.push(itemId)
    for (const word of (answer.kind !== 'left_out' && answer.archivedTags) || []) {
      const key = tagNameKey(word)
      if (!seen.has(key) && !archivedTags.has(key)) archivedTags.set(key, word)
    }
    if (answer.kind === 'saved') {
      // By what was written, not what was sent: a row may have had part of it left out.
      const written = Object.fromEntries(answer.written.map((cell) => [cell, '']))
      for (const key of attributesIn(written)) used.add(key)
      if (isSection(itemId)) savedSections += 1
      else saved += 1
    }
    if (answer.kind !== 'left_out' || answer.reason === 'run_closed') return
    if (answer.reason === 'changed_since') changed.push(itemId)
    else if (answer.reason === 'item_gone' || answer.reason === 'not_on_menu') gone.push(itemId)
    else if (answer.reason === 'picture_not_ready') notReady.push(itemId)
    else refused.push(itemId)
  })
  const closed = run.answers.some(isClosed)
  const emptied = (run.made ?? []).flatMap(({ key, name }) => (used.has(key) ? [] : [name]))
  const left = { notAllowed, archivedTags: [...archivedTags.values()], emptied }
  return { saved, savedSections, ...left, changed, gone, notReady, refused, closed }
}

export interface UndoState {
  readonly status: 'running' | 'done' | 'failed' | 'already'
  /** How many items and sections of the run have been handled. */
  readonly handled: number
  readonly restored: number
  readonly restoredSections: number
  /** The names of what is left as it is, by our id; no name = no longer on the menu. */
  readonly left: ReadonlyMap<string, string | undefined>
  /** Those of which something stays because this person may not change it. */
  readonly notAllowed: ReadonlyMap<string, string | undefined>
  /** The names of the attributes that hold nothing now that it is done. */
  readonly emptied: readonly string[]
}

type UndoAnswer = FillUndoBatch | { readonly ok: false; readonly error: string }

/** Takes a run back batch by batch, from where `before` stopped. */
export async function undoRun(
  before: UndoState | undefined,
  send: (from: number) => Promise<UndoAnswer>,
  report: (state: UndoState) => void,
): Promise<UndoState> {
  let state: UndoState = {
    handled: before?.handled ?? 0,
    restored: before?.restored ?? 0,
    restoredSections: before?.restoredSections ?? 0,
    left: before?.left ?? new Map(),
    notAllowed: before?.notAllowed ?? new Map(),
    emptied: before?.emptied ?? [],
    status: 'running',
  }
  report(state)
  const end = (status: UndoState['status']) => {
    state = { ...state, status }
    report(state)
    return state
  }
  for (;;) {
    let answer: UndoAnswer
    try {
      answer = await send(state.handled)
    } catch {
      return end('failed')
    }
    if (!answer.ok) return end(answer.error === 'already_undone' ? 'already' : 'failed')
    const left = new Map(state.left)
    const notAllowed = new Map(state.notAllowed)
    for (const one of answer.left) {
      const names = one.reason === 'not_allowed' ? notAllowed : left
      names.set(one.itemId, one.name)
    }
    const handled = answer.next ?? state.handled
    state = {
      ...state,
      handled,
      restored: state.restored + answer.restored,
      restoredSections: state.restoredSections + answer.restoredSections,
      left,
      notAllowed,
      emptied: [...state.emptied, ...answer.emptied],
    }
    if (answer.next === null) return end('done')
    report(state)
  }
}
