// The names of an item's single options in a cell of a file, one cell for each language (D220).
// Pure, and shared: the page asks about the cells it finds here (`./options-question`), and the server
// reads them again, so a name is never on an option nobody matched it with, however the upload was
// sent. Which options there are is the POS's; a file only names them.
import { fillKindOf, LOCALES, type Locale } from '@restro/core'

import {
  FILL_LIMITS,
  type FillKey,
  type FillList,
  type FillListOption,
  type FillMatched,
  type FillRow,
} from './rows'
import { xmlText } from './xml-text'

/** The cell of a row that names the options in a language. */
export const optionsCell = (language: Locale) => `options.${language}` as const

/** Whether a row names the options of its item. */
export const namesOptions = (cells: FillRow): boolean =>
  Object.keys(cells).some((key) => fillKindOf(key)?.kind.of === 'option')

/** What stands between the names in a list Restro writes, and what alone is read: "0,5 L" is a name. */
const BETWEEN = ';'

/** A name on one line, without what nobody sees; '' when there is nothing else in it. */
export function tidyName(name: string): string {
  const shown = xmlText(name)
    .normalize('NFC')
    .replace(/[\u200B\u2060\uFEFF\u00AD]/gu, '')
  return /^[\s\p{C}]*$/u.test(shown) ? '' : shown.replace(/\s+/gu, ' ').trim()
}

/** What stands in each place of a cell. First as a computer writes it: the Greek ";" is one then. */
const placesOf = (cell: string): string[] => cell.normalize('NFC').split(BETWEEN).map(tidyName)

/**
 * The names of a cell in their places; '' = a place left empty on purpose, as Restro's own list
 * prints an option without a name. What is empty at the end is nobody's place.
 */
export function readNames(cell: string | undefined): string[] {
  const names = placesOf(cell ?? '')
  return names.slice(0, names.findLastIndex((name) => name !== '') + 1)
}

/**
 * The names of an item's options as a cell, in the order of the POS; undefined = none has one, or a
 * name has a semicolon in it and can't be read back.
 */
export function writeNames(names: readonly (string | undefined)[]): string | undefined {
  const all = names.map((name) => tidyName(name ?? ''))
  if (all.every((name) => name === '') || all.some((name) => name.includes(BETWEEN)))
    return undefined
  return all.join(`${BETWEEN} `).trim()
}

/**
 * What the options are called, as a list prints them in `options_now`. For reading only, so a
 * semicolon inside a name gives way to those between the names.
 */
export const printOptions = (names: readonly (string | undefined)[]): string =>
  names
    .map((name) => (name ?? '').normalize('NFC').replaceAll(BETWEEN, ','))
    .join(`${BETWEEN} `)
    .trim()

/**
 * Whether a list was made when the item had these options, each in its place and called as it is
 * now. Spaces, capitals and hidden characters, which a spreadsheet may change, say nothing.
 */
export function sameOptions(printed: string, names: readonly (string | undefined)[]): boolean {
  const places = (cell: string) => placesOf(cell).map((name) => name.toLowerCase())
  const then = places(printed)
  const now = places(printOptions(names))
  return then.length === now.length && then.every((name, at) => name === now[at])
}

/** A cell that is longer is not used at all. */
export const optionsFit = (cell: string): boolean => cell.trim().length <= FILL_LIMITS.optionsLength

/** What a cell says of an item's options. */
export type FillCellNames =
  /** One place for each option, in the POS's order; '' = no name for it. */
  | { readonly kind: 'placed'; readonly names: readonly string[] }
  /**
   * More or fewer names than there are options, or the file was made with others: a person says
   * which is which.
   */
  | {
      readonly kind: 'differs'
      readonly names: readonly string[]
      /** Its places, one left empty between two names counted too. */
      readonly places: number
    }

/** An option as the reader of a cell needs it: its group, and what it is called. */
type CalledOption = Pick<FillListOption, 'groupId' | 'name'>

/**
 * Whether two groups have the same options and the cell names them differently. Should the POS have
 * put one before the other since the file was made, nothing of the file would show it.
 */
function groupsAlike(options: readonly CalledOption[], names: readonly string[]): boolean {
  const groups = new Map<string, { name: string | undefined; given: string | undefined }[]>()
  for (const [at, { groupId, name }] of options.entries()) {
    const group = groups.get(groupId) ?? []
    group.push({ name, given: names[at] })
    groups.set(groupId, group)
  }
  const given = new Map<string, string>()
  return [...groups.values()].some((group) => {
    const same = String(placesOf(printOptions(group.map(({ name }) => name)))).toLowerCase()
    const own = JSON.stringify(group.map((one) => one.given))
    const before = given.get(same) ?? own
    given.set(same, before)
    return before !== own
  })
}

/**
 * The names go by their places only when there are as many as options, and the options are surely
 * those the file was made with. `held`: the cell as Restro would print it today, which given back
 * untouched asks nothing. `optionsNow`: the options the file says it was made with, if it does.
 */
export function namesIn(
  cell: string,
  options: readonly CalledOption[],
  held: string | undefined,
  optionsNow?: string,
): FillCellNames {
  const names = readNames(cell)
  const now = readNames(held)
  const untouched = names.length === now.length && names.every((name, at) => name === now[at])
  const called = options.map(({ name }) => name)
  const sure =
    names.length === options.length &&
    (optionsNow === undefined || sameOptions(optionsNow, called)) &&
    !groupsAlike(options, names)
  return sure || (untouched && names.length <= options.length)
    ? { kind: 'placed', names: [...names, ...Array(options.length - names.length).fill('')] }
    : { kind: 'differs', names: names.filter((name) => name !== ''), places: names.length }
}

/**
 * The name of each option by a person's answer, in the order of `options`; null when the answer is
 * not about exactly these options and these names, each name at most once.
 */
export function matchedNames(
  names: readonly string[],
  options: readonly string[],
  matched: FillMatched[number] | undefined,
): readonly string[] | null {
  if (matched === undefined || matched.options.length !== options.length) return null
  const nameOf = new Map(matched.options.map(({ id, name }) => [id, name]))
  const given = matched.options.flatMap(({ name }) => (name === null ? [] : [name]))
  if (new Set(given).size !== given.length || given.some((at) => names[at] === undefined))
    return null
  if (!options.every((id) => nameOf.has(id))) return null
  return options.map((id) => names[nameOf.get(id) ?? -1] ?? '')
}

// --- the step "Words" ----------------------------------------------------------------------------

/** A cell of an item whose names don't go to its options by their order. */
export interface FillOptionsQuestion {
  /** One for the same cell of the same item: another file, or another column, asks again. */
  readonly key: string
  readonly language: Locale
  readonly names: readonly string[]
  /** How many the file has: more than `names` where a place between two is empty. */
  readonly places: number
}

/** An item whose options a person matches, or leaves as they are. */
export interface FillOptionsItem {
  readonly itemId: string
  readonly name: string
  readonly options: readonly FillListOption[]
  readonly questions: readonly FillOptionsQuestion[]
}

/** What a person said so far: of a question, the name of each option by its place, null = no name. */
export type FillOptionsSaid = ReadonlyMap<string, ReadonlyMap<string, number | null>>

/**
 * The items of the rows that are used whose numbers differ, or whose options are others than the
 * file was made with. One without options has none to match.
 */
export function optionsIn(
  rows: readonly {
    readonly itemId: string
    readonly cells: FillRow
    readonly optionsNow?: string | undefined
  }[],
  { items, languages }: Pick<FillList, 'items' | 'languages'>,
  may: (column: FillKey) => boolean,
): FillOptionsItem[] {
  const itemOf = new Map(items.map((item) => [item.code, item]))
  return rows.flatMap(({ itemId, cells, optionsNow }): FillOptionsItem[] => {
    const item = itemOf.get(itemId)
    const options = item?.option_list ?? []
    // With more than an answer can be about, the preview says that they are left out.
    if (item === undefined || options.length === 0 || options.length > FILL_LIMITS.options)
      return []
    const questions = LOCALES.flatMap((language): FillOptionsQuestion[] => {
      const column = optionsCell(language)
      const cell = cells[column]
      if (cell === undefined || !languages.includes(language) || !may(column)) return []
      if (!optionsFit(cell)) return []
      const said = namesIn(cell, options, item[column], optionsNow)
      if (said.kind === 'placed' || said.names.length === 0) return []
      const { names, places } = said
      return [{ key: JSON.stringify([itemId, language, names]), language, names, places }]
    })
    return questions.length === 0 ? [] : [{ itemId, name: item.name ?? '', options, questions }]
  })
}

/** Every name has its option, or every option its answer. */
export function questionSettled(
  { key, names }: FillOptionsQuestion,
  options: readonly FillListOption[],
  said: FillOptionsSaid,
): boolean {
  const own = said.get(key)
  const given = [...(own?.values() ?? [])].filter((name) => name !== null).length
  return given === names.length || options.every(({ id }) => own?.has(id))
}

/** What goes with a row: 'leave' = its options stay as they are, whatever its cells say. */
export function matchedFor(
  { options, questions }: FillOptionsItem,
  said: FillOptionsSaid,
): FillMatched {
  return questions.flatMap((question) =>
    questionSettled(question, options, said)
      ? [
          {
            language: question.language,
            options: options.map(({ id }) => ({
              id,
              name: said.get(question.key)?.get(id) ?? null,
            })),
          },
        ]
      : [],
  )
}
