// What the page "Fill in from a file" holds before Save, and its rules (D208; spec "Step 2", "Step
// 3"). Pure: no React, no I/O. The draft lives in the browser; nothing is written until Save.
//
// Only what a person chose is stored. What Restro suggests is worked out again from it after every
// choice (`rowViews`), so a choice never leaves a stale suggestion behind. One item takes one row
// and one field one column, over the whole list: choosing something taken swaps the two.
import {
  type Allergen,
  type AttributeKey,
  type FillListName,
  fillKindOf,
  fillsIn,
  isAttributeKey,
  type Locale,
  MAX_ATTRIBUTE_VALUE_LENGTH,
} from '@restro/core'

import type { FillAnswer } from '@/server/fill/plan'
import { parsePercent, parsePortion, percentText, portionText } from '@/server/fill/portion'

import {
  type FillColumnSuggestion,
  guessColumn,
  holdsPrices,
  isUnknown,
  rowsOfTable,
  suggestColumns,
} from './columns'
import type { FillTable } from './file'
import { type FillCandidate, matchRow, rowsOnOneItem } from './match'
import {
  type FillOptionsItem,
  type FillOptionsSaid,
  matchedFor,
  namesOptions,
  questionSettled,
} from './options'
import { sameFile, suggestPictures } from './pictures'
import type { FillRead } from './read'
import {
  FILL_LIMITS,
  type FillAttribute,
  type FillCell,
  type FillKey,
  type FillList,
  type FillListItem,
  type FillMatched,
  type FillRow,
  type FillSettled,
} from './rows'
import { answersFor, type FillWordsFound, type MayFill } from './words'

/** What the person said of the options of the items whose numbers differ. */
export interface FillOptionsAnswers {
  readonly said: FillOptionsSaid
  /** The items whose options stay as they are. */
  readonly left: ReadonlySet<string>
}

export interface FillColumnState {
  /** null = not used; `ask` = it waits for a choice. */
  readonly meaning: FillColumnSuggestion
  readonly chosen: boolean
}

/** The columns a person may not fill in. */
export type FillRefused = Pick<ReadonlySet<FillKey>, 'has'>

/** A person's word on a row: an item, `null` = not used, `ask` = its item went to another row. */
export type FillRowChoice = string | null

/** A tick the person set, and what the item would have got when they did. */
export interface FillTick {
  readonly on: boolean
  readonly about: string
}

/** One table of the file, with what it is compared with and what the person chose in it. */
export interface FillPart {
  readonly table: FillTable
  /** The same array for the life of the draft: the matching keeps its index with it. */
  readonly candidates: readonly FillCandidate[]
  readonly columns: readonly FillColumnState[]
  /** What the cells of each column look like, where its heading says nothing Restro knows. */
  readonly guesses: readonly (FillKey | undefined)[]
  /** Whether each column says it holds prices. */
  readonly prices: readonly boolean[]
  readonly choices: ReadonlyMap<number, FillRowChoice>
}

/** The draft itself holds the table of items, empty when the file has none. */
export interface FillDraft extends FillPart {
  /** The list's file; undefined = pictures alone. */
  readonly fileName: string | undefined
  /** The table of sections, when the file has one. */
  readonly sections: FillPart | undefined
  /** The menu as it was when the list was read. */
  readonly list: FillList
  /** What this person may fill in at the venue (D220). */
  readonly may: MayFill
  /** The columns they may not fill in: shown, never used. */
  readonly refused: FillRefused
  /** The attributes the upload would make that only staff see. */
  readonly staffOnly: ReadonlySet<AttributeKey>
  /** What the person calls them, by the place of the column; none = as its heading. */
  readonly attributeNames: ReadonlyMap<number, string>
  /**
   * What the person said the unknown words of allergens mean, by the words: an answer holds for
   * them in whichever column they stand. No allergens = the words are left out.
   */
  readonly answers: ReadonlyMap<string, readonly Allergen[]>
  /** Which option each name is for, where a cell has more or fewer of them than the item. */
  readonly options: FillOptionsAnswers
  /** The picture files, only ever added to: a picture is known by its place here. */
  readonly pictures: readonly File[]
  readonly pictureChoices: ReadonlyMap<number, FillRowChoice>
  readonly ticks: ReadonlyMap<string, FillTick>
  /** The item the example shows, when the person or their last choice named one. */
  readonly shown: string | undefined
  readonly menuLanguage: Locale
}

/** The language the example shows for a column: that of a text it can show. */
const textLanguage = (meaning: FillColumnSuggestion): Locale | undefined => {
  const { kind, locale } = fillKindOf(meaning ?? '') ?? {}
  return kind?.key === 'description' || kind?.key === 'menu_name' ? locale : undefined
}

/** The attribute a column is of. */
export function attributeOf(meaning: FillColumnSuggestion): AttributeKey | undefined {
  const key = fillKindOf(meaning ?? '')?.kind.key
  return isAttributeKey(key) ? key : undefined
}

const NO_TABLE: FillTable = { headings: [], rows: [] }

function partOf(
  list: FillListName,
  table: FillTable,
  candidates: readonly FillCandidate[],
  languages: readonly Locale[],
  attributes: readonly FillAttribute[] = [],
): FillPart {
  const { headings, rows } = table
  const cellsAt = (at: number) => rows.map((row) => row[at] ?? '')
  const guesses = headings.map((heading, at) =>
    isUnknown(heading) ? guessColumn(cellsAt(at), list, candidates) : undefined,
  )
  const prices = headings.map(
    (heading, at) => guesses[at] === 'price' || holdsPrices(heading, cellsAt(at)),
  )
  const meanings = suggestColumns(
    headings,
    languages,
    list,
    (at) => guesses[at],
    attributes,
    (at) => prices[at] === true,
  )
  return {
    table,
    candidates,
    columns: meanings.map((meaning) => ({ meaning, chosen: false })),
    guesses,
    prices,
    choices: new Map(),
  }
}

/** `read`: the tables of the file; none = pictures alone. */
export function draftOf(
  fileName: string | undefined,
  read: Pick<Extract<FillRead, { ok: true }>, 'items' | 'sections'>,
  list: FillList,
  may: MayFill = () => true,
): FillDraft {
  const { languages } = list
  const [main = 'bg_BG'] = languages
  const items = list.items.map(({ code, names, sections, price }) => ({
    id: code,
    names,
    sections,
    price,
  }))
  const sections = list.sections.map(({ code, names }) => ({
    id: code,
    names,
    sections: [],
    price: undefined,
  }))
  const part = partOf('items', read.items ?? NO_TABLE, items, languages, list.attributes)
  const described = part.columns
    .map((column) => textLanguage(column.meaning))
    .filter((language) => language !== undefined)
  return {
    ...part,
    fileName,
    sections: read.sections && partOf('sections', read.sections, sections, languages),
    list,
    may,
    refused: { has: (key) => !may(key) },
    staffOnly: new Set(),
    attributeNames: new Map(),
    answers: new Map(),
    options: { said: new Map(), left: new Set() },
    pictures: [],
    pictureChoices: new Map(),
    ticks: new Map(),
    shown: undefined,
    // The venue's main language, unless the list describes in others only.
    menuLanguage: described.includes(main) ? main : (described[0] ?? main),
  }
}

/**
 * Each row of the table with the columns as they stand; undefined = it fills in nothing. A column
 * the person may not fill in is not used.
 */
export function filledRows(
  { table, columns }: Pick<FillPart, 'table' | 'columns'>,
  refused: FillRefused = new Set(),
) {
  const meanings = columns.map(({ meaning }) =>
    meaning !== null && meaning !== 'ask' && refused.has(meaning) ? null : meaning,
  )
  return table.rows.map((row): FillRow | undefined => {
    const [filled] = rowsOfTable({ headings: table.headings, rows: [row] }, meanings)
    return filled
  })
}

export type FillRowTag = 'suggested' | 'chosen' | 'unsure' | 'unknown'

export interface FillRowView {
  /** Its place in the table. */
  readonly index: number
  readonly cells: FillRow
  /** The item it is about as things stand; null = none, and nothing of it is saved. */
  readonly itemId: string | null
  readonly tag: FillRowTag
  /** Suggested by a similar name only. */
  readonly similar: boolean
}

/** A row or a picture without an item that the person has not said "not used" about. */
export const rowWaits = (row: Pick<FillRowView, 'tag'>): boolean =>
  row.tag === 'unsure' || row.tag === 'unknown'

/**
 * The rows that fill something in, with the item of each: the person's choice, else what the
 * matching is sure enough of. Two rows that would take one item both wait.
 */
export function rowViews(
  rows: readonly (FillRow | undefined)[],
  candidates: readonly FillCandidate[],
  choices: ReadonlyMap<number, FillRowChoice>,
  list: FillListName = 'items',
): FillRowView[] {
  const onMenu = new Set(candidates.map((candidate) => candidate.id))
  const taken = new Set([...choices.values()].filter((choice) => choice !== null))
  const views = rows.flatMap((cells, index): FillRowView[] => {
    if (cells === undefined) return []
    const row = { index, cells, similar: false }
    const choice = choices.get(index)
    if (choice === 'ask') return [{ ...row, itemId: null, tag: 'unsure' }]
    if (choice !== undefined) return [{ ...row, itemId: choice, tag: 'chosen' }]
    const match = matchRow(cells, candidates, list)
    if (match.kind === 'left_out') {
      const tag = match.reason === 'several_matches' ? 'unsure' : 'unknown'
      return [{ ...row, itemId: null, tag }]
    }
    // The code and the name disagree, or two items share the name: the person decides.
    const open =
      match.kind === 'suggested' && (match.reason === 'name_differs' || match.reason === 'namesake')
    // An item a person gave to a row is that row's.
    if (open || taken.has(match.itemId) || !onMenu.has(match.itemId)) {
      return [{ ...row, itemId: null, tag: 'unsure' }]
    }
    const similar = match.kind === 'suggested' && match.reason === 'similar_name'
    return [{ ...row, itemId: match.itemId, tag: 'suggested', similar }]
  })
  const twice = new Set(rowsOnOneItem(views.map((view) => view.itemId)).flat())
  return views.map((view, place) =>
    twice.has(place) ? { ...view, itemId: null, tag: 'unsure', similar: false } : view,
  )
}

export interface FillPictureView {
  /** Its place among the draft's pictures. */
  readonly index: number
  readonly name: string
  /** The item it shows as things stand; null = none, and it is not used. */
  readonly itemId: string | null
  readonly tag: 'suggested' | 'chosen' | 'unsure'
  /** Suggested by a similar name only. */
  readonly similar: boolean
}

/**
 * Each picture with its item: the person's choice, else what a row that names it says, else what
 * its file's name fits. A picture a row names follows the row's item.
 */
export function pictureViews(
  pictures: readonly { readonly name: string }[],
  candidates: readonly FillCandidate[],
  rows: readonly FillRowView[],
  choices: ReadonlyMap<number, FillRowChoice>,
): FillPictureView[] {
  if (pictures.length === 0) return []
  const named = rows.flatMap(({ cells, itemId }) =>
    cells.picture === undefined ? [] : [{ picture: cells.picture, itemId }],
  )
  const matches = suggestPictures(
    pictures.map((picture) => picture.name),
    candidates,
    named,
  )
  const taken = new Set([...choices.values()].filter((choice) => choice !== null))
  return pictures.map(({ name }, index): FillPictureView => {
    const picture = { index, name, similar: false }
    const choice = choices.get(index)
    if (choice === 'ask') return { ...picture, itemId: null, tag: 'unsure' }
    if (choice !== undefined) return { ...picture, itemId: choice, tag: 'chosen' }
    const match = matches[index]
    // An item a person gave to a picture is that picture's.
    if (!match || taken.has(match.itemId)) return { ...picture, itemId: null, tag: 'unsure' }
    const similar = match.by === 'similar_name'
    return { ...picture, itemId: match.itemId, tag: 'suggested', similar }
  })
}

/** What waits for a choice first, then what a similar name suggested, then the file's order. */
export function orderedRows<T extends FillRowView | FillPictureView>(views: readonly T[]): T[] {
  const rank = (view: T) => (rowWaits(view) ? 0 : view.similar ? 1 : 2)
  return [...views].sort((a, b) => rank(a) - rank(b) || a.index - b.index)
}

/** The columns that wait for a choice first, then the rest in the file's order. */
export function orderedColumns(columns: readonly FillColumnState[]): number[] {
  const rank = (at: number) => (columns[at]?.meaning === 'ask' ? 0 : 1)
  return columns.map((_, at) => at).sort((a, b) => rank(a) - rank(b) || a - b)
}

export interface FillChosen {
  readonly draft: FillDraft
  /** Another row or column held it, and now holds what this one had. */
  readonly swapped: boolean
}

/** The draft with one of its tables changed. */
const withPart = (draft: FillDraft, list: FillListName, change: Partial<FillPart>): FillDraft =>
  list === 'items'
    ? { ...draft, ...change }
    : { ...draft, sections: draft.sections && { ...draft.sections, ...change } }

const partIn = (draft: FillDraft, list: FillListName): FillPart =>
  list === 'sections' && draft.sections !== undefined ? draft.sections : draft

/** Whether the file fills something in that this person may not change, and nothing that they may. */
export function nothingAllowed(draft: FillDraft): boolean {
  const meanings = [draft, draft.sections].flatMap(
    (part) => part?.columns.map((column) => column.meaning) ?? [],
  )
  const fills = meanings.filter(
    (meaning): meaning is FillKey => meaning !== null && meaning !== 'ask' && fillsIn(meaning),
  )
  const picture = draft.pictures.length > 0 ? (['picture'] as const) : []
  const all = [...fills, ...picture]
  return all.length > 0 && all.every((key) => draft.refused.has(key))
}

/** The person says what a column means; null = not used. */
export function chooseColumn(
  draft: FillDraft,
  at: number,
  meaning: FillKey | null,
  list: FillListName = 'items',
): FillChosen {
  const part = partIn(draft, list)
  const before = part.columns[at]?.meaning ?? null
  const other =
    meaning === null
      ? -1
      : part.columns.findIndex((column, one) => one !== at && column.meaning === meaning)
  // A column takes an attribute's place only from another of an attribute: it may be one of prices.
  const given =
    attributeOf(before) !== undefined && attributeOf(meaning) === undefined ? null : before
  const columns = part.columns.map((column, one): FillColumnState => {
    if (one === at) return { meaning, chosen: true }
    if (one !== other) return column
    return given === null || given === 'ask'
      ? { meaning: 'ask', chosen: false }
      : { meaning: given, chosen: true }
  })
  const menuLanguage = textLanguage(meaning) ?? draft.menuLanguage
  return {
    draft: { ...withPart(draft, list, { columns }), menuLanguage },
    swapped: other >= 0,
  }
}

/**
 * The person says which item, or which section, a row is about; null = not used. `views` are the
 * rows of that table as shown.
 */
export function chooseRow(
  draft: FillDraft,
  views: readonly FillRowView[],
  index: number,
  itemId: string | null,
  list: FillListName = 'items',
): FillChosen {
  const before = views.find((view) => view.index === index)?.itemId ?? null
  const other =
    itemId === null
      ? undefined
      : views.find((view) => view.index !== index && view.itemId === itemId)
  const choices = new Map(partIn(draft, list).choices)
  choices.set(index, itemId)
  if (other !== undefined) choices.set(other.index, before ?? 'ask')
  // A row that fills nothing as the columns stand, and was given the item earlier, lets it go.
  const shownRows = new Set(views.map((view) => view.index))
  for (const [row, choice] of choices) {
    if (row !== index && choice === itemId && itemId !== null && !shownRows.has(row)) {
      choices.delete(row)
    }
  }
  return {
    draft: {
      ...withPart(draft, list, { choices }),
      // The example shows an item, never a section.
      shown: (list === 'items' ? itemId : null) ?? draft.shown,
    },
    swapped: other !== undefined,
  }
}

/** The person says which item a picture shows; null = not used. One item takes one picture. */
export function choosePicture(
  draft: FillDraft,
  views: readonly FillPictureView[],
  index: number,
  itemId: string | null,
): FillChosen {
  const before = views.find((view) => view.index === index)?.itemId ?? null
  const other =
    itemId === null
      ? undefined
      : views.find((view) => view.index !== index && view.itemId === itemId)
  const pictureChoices = new Map(draft.pictureChoices)
  pictureChoices.set(index, itemId)
  if (other !== undefined) pictureChoices.set(other.index, before ?? 'ask')
  return {
    draft: { ...draft, pictureChoices, shown: itemId ?? draft.shown },
    swapped: other !== undefined,
  }
}

// --- the words -----------------------------------------------------------------------------------

/** The person says what unknown words of allergens mean; undefined = they take their answer back. */
export function settleWords(
  draft: FillDraft,
  key: string,
  allergens: readonly Allergen[] | undefined,
): FillDraft {
  const answers = new Map(draft.answers)
  if (allergens === undefined) answers.delete(key)
  else answers.set(key, allergens)
  return { ...draft, answers }
}

/** How many words still wait for the person: until none does, there is no way on. */
export const wordsLeft = ({ questions }: FillWordsFound, answers: FillDraft['answers']): number =>
  questions.filter(({ key }) => !answers.has(key)).length

/** The name of an option, by its place in the cell; null = no name. It leaves the option it had. */
export function nameOption(
  draft: FillDraft,
  itemId: string,
  key: string,
  optionId: string,
  name: number | null,
): FillDraft {
  const own = new Map(draft.options.said.get(key))
  for (const [option, had] of own) if (name !== null && had === name) own.delete(option)
  own.set(optionId, name)
  const left = new Set(draft.options.left)
  left.delete(itemId)
  return { ...draft, options: { said: new Map(draft.options.said).set(key, own), left } }
}

/** The options of the item stay as they are: what was said of them is taken back. */
export function leaveOptions(draft: FillDraft, { itemId, questions }: FillOptionsItem): FillDraft {
  const said = new Map(draft.options.said)
  for (const { key } of questions) said.delete(key)
  return { ...draft, options: { said, left: new Set(draft.options.left).add(itemId) } }
}

/** Whether nothing of the item's options waits for the person. */
export const optionsSettled = (
  item: FillOptionsItem,
  { said, left }: FillOptionsAnswers,
): boolean =>
  left.has(item.itemId) ||
  item.questions.every((question) => questionSettled(question, item.options, said))

/** How many items still wait for the person to say which name is which. */
export const optionsLeft = (items: readonly FillOptionsItem[], answers: FillOptionsAnswers) =>
  items.filter((item) => !optionsSettled(item, answers)).length

/** The rows with what the person said of the options of each. */
export function withOptions(
  rows: readonly FillSentRow[],
  items: readonly FillOptionsItem[],
  { said, left }: FillOptionsAnswers,
): FillSentRow[] {
  const asked = new Map(items.map((item) => [item.itemId, item]))
  return rows.map((row) => {
    const item = asked.get(row.itemId)
    if (item === undefined) return row
    return { ...row, matched: left.has(row.itemId) ? 'leave' : matchedFor(item, said) }
  })
}

/** The file would add more tags than one may: most likely another column is taken for the tags. */
export const tooManyTags = ({ made }: FillWordsFound, may: MayFill): boolean =>
  made.length > FILL_LIMITS.newTags && may('new_tags')

/** The rows with the person's answers to the words each of them has. */
export const withAnswers = (
  rows: readonly FillSentRow[],
  answers: FillDraft['answers'],
): FillSentRow[] =>
  rows.map((row) => {
    const settled = answersFor(row.cells, answers)
    return settled.length === 0 ? row : { ...row, settled }
  })

// --- the last step -------------------------------------------------------------------------------

/** What is sent about one item or section: its id and the cells that fill it in. */
export interface FillSentRow {
  readonly itemId: string
  readonly cells: FillRow
  /** "Also replace what is already there": the preview says what would be, the tick decides. */
  readonly replace: true
  /** The options its item had when the list was made, where its cells name them and the list says. */
  readonly optionsNow?: string
  /** What the person said its unknown words of allergens mean. */
  readonly settled?: readonly FillSettled[]
  /** What the person said the names of its options are for; 'leave' = the options stay as they are. */
  readonly matched?: 'leave' | FillMatched
}

/**
 * A cell over its limit is cut to one character over: its answer stays "cannot be used", and a
 * very long one does not make a batch too big to send.
 */
function cut(key: string, text: string): string {
  const { kind } = fillKindOf(key) ?? {}
  const max =
    kind?.cell === 'attribute'
      ? MAX_ATTRIBUTE_VALUE_LENGTH
      : kind?.key === 'alt'
        ? FILL_LIMITS.altLength
        : kind?.cell === 'line'
          ? FILL_LIMITS.nameLength
          : kind?.cell === 'portion' || kind?.cell === 'number'
            ? 100
            : kind?.cell === 'picture'
              ? 300
              : kind?.cell === 'allergens' || kind?.cell === 'labels'
                ? FILL_LIMITS.wordsLength
                : kind?.cell === 'options' || key === 'options_now'
                  ? FILL_LIMITS.optionsLength
                  : FILL_LIMITS.descriptionLength
  const tidy = text.trim()
  return tidy.length > max ? `${tidy.slice(0, max)}…` : text
}

/**
 * One row per item over the whole list, so an item is never sent twice in one run, whichever
 * batches its rows would fall in. Rows that share an item are all left out. `cells.picture` is the
 * file the item gets, else the one its row names; an item with a picture and no row has a row too.
 * `optionsNow`: of a row by its place, what the list says its options were.
 */
export function sentRows(
  views: readonly FillRowView[],
  pictures: readonly FillPictureView[] = [],
  optionsNow: (index: number) => string | undefined = () => undefined,
): FillSentRow[] {
  const twice = new Set(rowsOnOneItem(views.map((view) => view.itemId)).flat())
  const own = new Map(
    pictures.flatMap((picture) =>
      picture.itemId === null ? [] : [[picture.itemId, picture.name] as const],
    ),
  )
  const sent = (itemId: string, row: FillRow, index?: number): FillSentRow[] => {
    const file = own.get(itemId)
    own.delete(itemId)
    // An alternative text describes the picture its row names, not another file the item gets.
    const other =
      file !== undefined && row.picture !== undefined && sameFile(row.picture) !== sameFile(file)
    const cells: Record<string, string> = Object.fromEntries(
      Object.entries(row).flatMap(([key, text]) =>
        key !== 'picture' &&
        fillsIn(key) &&
        text !== undefined &&
        !(other && key.startsWith('alt.'))
          ? [[key, cut(key, text)]]
          : [],
      ),
    )
    const picture = file ?? row.picture
    if (picture !== undefined) cells.picture = cut('picture', picture)
    const options = index !== undefined && namesOptions(cells) ? optionsNow(index) : undefined
    const printed = options === undefined ? {} : { optionsNow: cut('options_now', options) }
    return Object.keys(cells).length === 0 ? [] : [{ itemId, cells, replace: true, ...printed }]
  }
  const rows = views.flatMap((view, place) =>
    view.itemId === null || twice.has(place) ? [] : sent(view.itemId, view.cells, view.index),
  )
  return [...rows, ...[...own.keys()].flatMap((itemId) => sent(itemId, {}))]
}

/** A cell that changes the item, and one that cannot be used. */
export type FillChange = Extract<FillAnswer, { answer: 'new' | 'replaces' | 'kept' | 'same' }>
export type FillUnusable = Extract<FillAnswer, { answer: 'unusable' }>

export const changesOf = (cells: readonly FillAnswer[]): FillChange[] =>
  cells.filter((cell) => cell.answer === 'new' || cell.answer === 'replaces') as FillChange[]

export const unusableOf = (cells: readonly FillAnswer[]): FillUnusable[] =>
  cells.filter((cell) => cell.answer === 'unusable') as FillUnusable[]

/** What an item would get, as one string: a tick holds while this stays the same. */
export const aboutOf = (cells: readonly FillAnswer[]): string => JSON.stringify(changesOf(cells))

/**
 * Whether the item is filled in: the person's tick while the item would still get the same, else
 * ticked when nothing of it would be replaced.
 */
export function isTicked(
  ticks: ReadonlyMap<string, FillTick>,
  itemId: string,
  cells: readonly FillAnswer[],
): boolean {
  const changes = changesOf(cells)
  if (changes.length === 0) return false
  const own = ticks.get(itemId)
  if (own !== undefined && own.about === aboutOf(cells)) return own.on
  return changes.every((change) => change.answer !== 'replaces')
}

export function withTicks(
  draft: FillDraft,
  items: readonly { readonly itemId: string; readonly cells: readonly FillAnswer[] }[],
  on: boolean,
): FillDraft {
  const ticks = new Map(draft.ticks)
  for (const { itemId, cells } of items) ticks.set(itemId, { on, about: aboutOf(cells) })
  return { ...draft, ticks }
}

// --- the example ---------------------------------------------------------------------------------

export interface FillExample {
  readonly name: { readonly text: string | undefined; readonly fromFile: boolean }
  /** The alcohol, as the guest reads it. */
  readonly abv: { readonly text: string | undefined; readonly fromFile: boolean }
  readonly price: string | undefined
  readonly picture: string | undefined
  readonly portion: { readonly text: string | undefined; readonly fromFile: boolean }
  readonly description: { readonly text: string | undefined; readonly fromFile: boolean }
}

const tidy = (text: string | undefined) => text?.replace(/\r\n?/g, '\n').trim() || undefined

/** An item's names by language, as the page reads them: the list has them without their language. */
export type FillNames = Readonly<Record<string, Partial<Record<Locale, string>>>>

/**
 * The item as a guest sees it, with what its row brings. `blocked`: cells the preview says cannot
 * be used; `main`: the venue's main language, which the list prints its numbers in.
 */
export function exampleOf(
  item: FillListItem,
  cells: FillRow | undefined,
  language: Locale,
  names: FillNames,
  blocked: ReadonlySet<FillCell> = new Set(),
  main: Locale = language,
): FillExample {
  const shown = (cell: FillCell, now: string | undefined, file: string | undefined) => {
    const used = file !== undefined && file !== now && !blocked.has(cell)
    return { text: used ? file : now, fromFile: used }
  }
  const description = `description.${language}` as const
  const written = tidy(cells?.[description])
  const portion = parsePortion(cells?.portion ?? '')
  const abv = parsePercent(cells?.abv ?? '')
  const name = `menu_name.${language}` as const
  const called = tidy(cells?.[name])?.replace(/\s+/g, ' ')
  return {
    name: shown(
      name,
      names[item.code]?.[language]?.trim() || item.name,
      called !== undefined && called.length > FILL_LIMITS.nameLength ? undefined : called,
    ),
    abv: shown('abv', item.abv, abv === null ? undefined : percentText(abv, main)),
    price: item.price,
    picture: item.picture_url,
    portion: shown('portion', item.portion, portion === null ? undefined : portionText(portion)),
    description: shown(
      description,
      tidy(item[description]),
      written !== undefined && written.length > FILL_LIMITS.descriptionLength ? undefined : written,
    ),
  }
}
