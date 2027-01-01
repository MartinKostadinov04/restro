// The cells that hold words of a list: allergens, and dietary labels with tags (D220). Pure, and
// shared: the page asks about the words it finds here (`./words-step`), and the server reads them
// again, so a word nobody settled is never written, however the upload was sent.
import {
  ALLERGENS,
  type Allergen,
  type AllergenCell,
  allergenWordsKey,
  DIETARY_LABELS,
  type DietaryLabel,
  fillColumnNeeds,
  type Locale,
  MAX_TAG_NAME_LENGTH,
  readAllergenCell,
  tagNameKey,
  tagsNamed,
  type VenueKey,
} from '@restro/core'

import { FILL_LIMITS, type FillKey, type FillRow, type FillSettled, type FillTag } from './rows'
import { xmlText } from './xml-text'

/** The allergens as a downloaded list names them: the words the page shows, which the reader knows. */
export const ALLERGEN_NAMES: Readonly<Record<'bg' | 'en', Readonly<Record<Allergen, string>>>> = {
  bg: {
    gluten: 'Глутен',
    crustaceans: 'Ракообразни',
    eggs: 'Яйца',
    fish: 'Риба',
    peanuts: 'Фъстъци',
    soybeans: 'Соя',
    milk: 'Мляко',
    nuts: 'Ядки',
    celery: 'Целина',
    mustard: 'Синап',
    sesame: 'Сусам',
    sulphites: 'Сулфити',
    lupin: 'Лупина',
    molluscs: 'Мекотели',
  },
  en: {
    gluten: 'Gluten',
    crustaceans: 'Crustaceans',
    eggs: 'Eggs',
    fish: 'Fish',
    peanuts: 'Peanuts',
    soybeans: 'Soybeans',
    milk: 'Milk',
    nuts: 'Nuts',
    celery: 'Celery',
    mustard: 'Mustard',
    sesame: 'Sesame',
    sulphites: 'Sulphites',
    lupin: 'Lupin',
    molluscs: 'Molluscs',
  },
}

/** The six dietary labels, the same way. */
export const DIETARY_NAMES: Readonly<Record<'bg' | 'en', Readonly<Record<DietaryLabel, string>>>> =
  {
    bg: {
      vegan: 'Веган',
      vegetarian: 'Вегетарианско',
      gluten_free: 'Без глутен',
      lactose_free: 'Без лактоза',
      halal: 'Халал',
      kosher: 'Кашер',
    },
    en: {
      vegan: 'Vegan',
      vegetarian: 'Vegetarian',
      gluten_free: 'Gluten-free',
      lactose_free: 'Lactose-free',
      halal: 'Halal',
      kosher: 'Kosher',
    },
  }

/** What stands between the words of a list Restro writes. */
export const BETWEEN_WORDS = '; '

// --- what a person may fill in -------------------------------------------------------------------

/**
 * A column of a file, one of the kinds in "Labels and tags" (a label, a tag, a tag to be made), or an
 * attribute to be made.
 */
export type FillAsked = FillKey | FillWordKind | 'new_attributes'
export type FillWordKind = 'dietary' | 'tags' | 'new_tags'
/** Whether the person may fill it in at the venue (D220). */
export type MayFill = (asked: FillAsked) => boolean

/**
 * As core asks it of the write itself: filling in, and what the same change asks by hand. A column
 * with two fields may be used by whoever may fill in one of them.
 */
export function mayFill(holds: (key: VenueKey) => boolean, main: Locale): MayFill {
  const fields = (column: FillKey) =>
    fillColumnNeeds(column, main).map(({ field, needs }) => ({ field, held: needs.every(holds) }))
  const may = (asked: FillAsked): boolean => {
    if (asked === 'new_attributes') return holds('menu.attributes_edit')
    if (asked === 'new_tags') return may('tags') && holds('menu.tags_edit')
    if (asked === 'dietary' || asked === 'tags') {
      return fields('labels').some(({ field, held }) => field === asked && held)
    }
    const found = fields(asked)
    return found.length === 0 || found.some(({ held }) => held)
  }
  return may
}

// --- allergens -----------------------------------------------------------------------------------

/** A cell that is longer is not used at all. */
export const wordsFit = (cell: string): boolean => cell.trim().length <= FILL_LIMITS.wordsLength

/** A cell of allergens; one that is too long is not used, so nothing is asked about it. */
const readAllergens = (cell: string | undefined): AllergenCell =>
  cell === undefined || !wordsFit(cell) ? { allergens: [], questions: [] } : readAllergenCell(cell)

/**
 * The allergens of a cell with the person's answers in it, in the order of `ALLERGENS`; null while
 * words of it are unsettled. Only an answer to a question the cell asks counts.
 */
export function settledAllergens(
  cell: string,
  settled: readonly FillSettled[],
): readonly Allergen[] | null {
  const { allergens, questions } = readAllergens(cell)
  const answers = new Map(settled.map((one) => [allergenWordsKey(one.words), one.allergens]))
  const all = [...allergens]
  for (const { words } of questions) {
    const answer = answers.get(allergenWordsKey(words))
    if (answer === undefined) return null
    all.push(...answer)
  }
  return ALLERGENS.filter((allergen) => all.includes(allergen))
}

/** Whether a row still has words of allergens that nobody settled: then it is not for the server. */
export const unsettled = (
  { cells, settled = [] }: { readonly cells: FillRow; readonly settled?: readonly FillSettled[] },
  may: MayFill,
): boolean =>
  cells.allergens !== undefined &&
  may('allergens') &&
  settledAllergens(cells.allergens, settled) === null

// --- dietary labels and tags ---------------------------------------------------------------------

export interface LabelWords {
  readonly dietary: readonly DietaryLabel[]
  /** Tags of the venue. */
  readonly tags: readonly FillTag[]
  /** Words that name a tag the venue has archived: left out, and never made a second time. */
  readonly archived: readonly string[]
  /** The names of tags to be made. */
  readonly made: readonly string[]
}

/** "-", "няма", "n/a": somebody's way to leave a cell empty, and no name for a new tag. */
const SAYS_NOTHING =
  /^(?:[\p{P}\p{Sm}\p{Sk}\s]*|0|(?:няма|нищо|не|без)(?: (?:тагове|етикети|диети))?|н ?[/.] ?[ап]\.?|none|no(?: (?:tags|labels))?|nothing|nil|null|empty|n ?[/.]? ?a\.?)$/u
const saysNothing = (word: string) => SAYS_NOTHING.test(tagNameKey(word))

/** A word too long to be the name of a tag: then its cell is not used. */
export const tagTooLong = ({ made }: Pick<LabelWords, 'made'>): boolean =>
  made.some((name) => name.length > MAX_TAG_NAME_LENGTH)

const labelKey = (word: string) => tagNameKey(word).replace(/[-_]/g, ' ')
const LABELS: ReadonlyMap<string, DietaryLabel> = new Map(
  DIETARY_LABELS.flatMap((label) =>
    [label, DIETARY_NAMES.bg[label], DIETARY_NAMES.en[label]].map(
      (name) => [labelKey(name), label] as const,
    ),
  ),
)

/** The words of a cell, cut at semicolons and commas except inside the name of a tag. */
function cutWords(cell: string, tags: readonly FillTag[]): string[] {
  const names = new Set(
    tags.flatMap((tag) => tag.names.filter((name) => /[;,]/.test(name)).map(tagNameKey)),
  )
  // The words, and what stands between them in the odd places.
  const parts = cell.split(/([;,])/)
  const words: string[] = []
  for (let at = 0; at < parts.length; at += 2) {
    let to = at
    for (let end = at + 2; names.size > 0 && end < parts.length; end += 2) {
      const joined = parts.slice(at, end + 1).join('')
      if (tagNameKey(joined).length > MAX_TAG_NAME_LENGTH) break
      if (names.has(tagNameKey(joined))) to = end
    }
    words.push(parts.slice(at, to + 1).join(''))
    at = to
  }
  return words.map((word) => word.normalize('NFC').replace(/\s+/gu, ' ').trim()).filter(Boolean)
}

/**
 * What the words of a "Labels and tags" cell are. One that is a dietary label and a tag's name too is
 * the label, unless the item has that tag: then a downloaded list reads back as what it was.
 */
export function readLabels(
  cell: string,
  tags: readonly FillTag[],
  held: { readonly dietary: readonly string[]; readonly tags: readonly string[] },
): LabelWords {
  const dietary = new Set<DietaryLabel>()
  const found = new Set<FillTag>()
  const archived: string[] = []
  const made: string[] = []
  // A name is matched as a workbook gives it back.
  const known = tags.map((tag) => ({ ...tag, names: tag.names.map(xmlText) }))
  const words = wordsFit(cell) ? cutWords(cell, known) : []
  const first = (word: string, at: number) =>
    words.findIndex((one) => tagNameKey(one) === tagNameKey(word)) === at
  for (const word of words.filter(first)) {
    const label = LABELS.get(labelKey(word))
    const named = tagsNamed(known, word)
    const own = named.filter((tag) => !tag.archived && held.tags.includes(tag.id))
    for (const tag of own) found.add(tag)
    if (label !== undefined) {
      if (own.length === 0 || held.dietary.includes(label)) dietary.add(label)
      continue
    }
    if (own.length > 0) continue
    const [tag] = named
    if (tag === undefined) {
      if (!saysNothing(word)) made.push(word)
    } else if (tag.archived) archived.push(word)
    else found.add(tag)
  }
  return {
    dietary: DIETARY_LABELS.filter((label) => dietary.has(label)),
    tags: [...found],
    archived,
    made,
  }
}

// --- the step "Words" ----------------------------------------------------------------------------

/** Words of the file, and how many of its items have them. */
export interface FillWord {
  /** One for the same words, however they are written. */
  readonly key: string
  readonly words: string
  readonly items: number
}
export interface FillQuestion extends FillWord {
  readonly suggested: readonly Allergen[]
}

/** What the step "Words" shows; with nothing in it there is no step. */
export interface FillWordsFound {
  readonly questions: readonly FillQuestion[]
  /** Tags the upload would make. */
  readonly made: readonly FillWord[]
  readonly archived: readonly FillWord[]
}

/** The words of the rows that are used, each once, in the order of the file. */
export function wordsIn(
  rows: readonly { readonly cells: FillRow }[],
  tags: readonly FillTag[],
  may: MayFill,
): FillWordsFound {
  const questions = new Map<string, FillQuestion>()
  const made = new Map<string, FillWord>()
  const archived = new Map<string, FillWord>()
  const count = <W extends FillWord>(all: Map<string, W>, word: Omit<W, 'items'>) => {
    const before = all.get(word.key)
    all.set(word.key, { ...(before ?? word), items: (before?.items ?? 0) + 1 } as W)
  }
  for (const { cells } of rows) {
    if (may('allergens')) {
      for (const question of readAllergens(cells.allergens).questions) {
        count(questions, { ...question, key: allergenWordsKey(question.words) })
      }
    }
    if (cells.labels !== undefined && may('tags')) {
      // What an item has now makes no difference to a word that is no tag of the venue.
      const read = readLabels(cells.labels, tags, { dietary: [], tags: [] })
      const named = (words: string) => ({ key: tagNameKey(words), words })
      if (!tagTooLong(read)) for (const word of read.made) count(made, named(word))
      for (const word of read.archived) count(archived, named(word))
    }
  }
  return {
    questions: [...questions.values()],
    made: [...made.values()],
    archived: [...archived.values()],
  }
}

/** The person's answers that a row's own words ask for, as it is sent. */
export function answersFor(
  cells: FillRow,
  answers: ReadonlyMap<string, readonly Allergen[]>,
): readonly FillSettled[] {
  return readAllergens(cells.allergens).questions.flatMap(({ words }) => {
    const allergens = answers.get(allergenWordsKey(words))
    return allergens === undefined ? [] : [{ words, allergens }]
  })
}
