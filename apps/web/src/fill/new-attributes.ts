// The attributes an upload would make of columns Restro doesn't know (D220, #1448), and what is wrong
// with them before they can be made. Pure: nothing is made before Save, and the server checks all of
// it again. A new attribute is known by a key made up here, and by the columns that are of it: one for
// each language, each with its name in that language.
import {
  type AttributeKey,
  attributeColumn,
  type FillListName,
  findAttributeByName,
  isAttributeKey,
  type Locale,
  MAX_ATTRIBUTE_NAME_LENGTH,
  namesPrice,
} from '@restro/core'

import {
  type FillColumnOffer,
  headingAt,
  holdsOwnPrices,
  languageIn,
  nameInHeading,
  offerOf,
} from './columns'
import {
  attributeOf,
  chooseColumn,
  type FillChosen,
  type FillDraft,
  type FillPart,
  type FillRowView,
} from './draft'
import { type FillAttribute, type FillKey, type FillList, type FillRow, isFillKey } from './rows'

/** An attribute the upload would make, with the places of its columns in the file's order. */
export interface NewAttribute extends FillAttribute {
  readonly columns: readonly number[]
}

/** A name as it fits an attribute: a heading may be longer, and ends at a word then. */
function fitting(name: string): string {
  if (name.length <= MAX_ATTRIBUTE_NAME_LENGTH) return name
  const cut = name.slice(0, MAX_ATTRIBUTE_NAME_LENGTH + 1)
  const words = cut.slice(0, Math.max(cut.lastIndexOf(' '), 0)).replace(/[\s\p{P}]+$/u, '')
  return words || name.slice(0, MAX_ATTRIBUTE_NAME_LENGTH)
}

/** What a column's new attribute is called in its language: what the person wrote, else its heading. */
export const nameAt = (
  { table, attributeNames }: Pick<FillDraft, 'table' | 'attributeNames'>,
  at: number,
): string => attributeNames.get(at) ?? fitting(nameInHeading(headingAt(table, at)))

const languageOf = (meaning: string): Locale => meaning.split('.')[1] as Locale

/** The attributes the columns name that the venue doesn't have, by their first column. */
export function newAttributes(draft: FillDraft): NewAttribute[] {
  const known = new Set(draft.list.attributes.map(({ key }) => key))
  const made = new Map<AttributeKey, { label: FillAttribute['label']; columns: number[] }>()
  draft.columns.forEach(({ meaning }, at) => {
    const key = attributeOf(meaning)
    if (key === undefined || known.has(key)) return
    const one = made.get(key) ?? { label: {}, columns: [] }
    const name = nameAt(draft, at).trim()
    made.set(key, {
      label: name === '' ? one.label : { ...one.label, [languageOf(meaning as string)]: name },
      columns: [...one.columns, at],
    })
  })
  const [main = 'bg_BG'] = draft.list.languages
  return [...made].map(([key, { label, columns }]) => {
    // Every attribute has a name in the venue's main language: without a column in it, the first one's.
    const first = Object.values(label)[0]
    const named =
      label[main] === undefined && first !== undefined ? { [main]: first, ...label } : label
    return { key, label: named, guestsSee: !draft.staffOnly.has(key), columns }
  })
}

/** What each column offers, with the rows of its table as they stand. */
export function offersIn(
  list: FillListName,
  { table, guesses, prices }: Pick<FillPart, 'table' | 'guesses' | 'prices'>,
  { attributes, items }: Pick<FillList, 'attributes' | 'items'>,
  views: readonly FillRowView[],
): FillColumnOffer[] {
  if (list === 'sections') return table.headings.map(() => 'none')
  const priceBy = new Map(items.map(({ code, price }) => [code, price]))
  const itemOf = new Map(views.map(({ index, itemId }) => [index, itemId]))
  const priceOf = (row: number) => priceBy.get(itemOf.get(row) ?? '')
  return table.headings.map((heading, at) => {
    const cells = table.rows.map((row) => row[at] ?? '')
    const holds = prices[at] === true || holdsOwnPrices(cells, priceOf)
    return offerOf(heading, guesses[at], holds, attributes)
  })
}

/** Why a column of an attribute is not used yet. */
export type AttributeProblem = 'no_name' | 'price_name' | 'name_taken' | 'prices'

export interface AttributeProblems {
  /** By the place of the column. */
  readonly of: ReadonlyMap<number, AttributeProblem>
  /** The columns that wait for it: every one of the same new attribute. */
  readonly blocked: ReadonlySet<FillKey>
}

export function attributeProblems(
  draft: FillDraft,
  offers: readonly FillColumnOffer[],
): AttributeProblems {
  const made = newAttributes(draft)
  const problems = new Map<number, AttributeProblem>()
  const blocked = new Set<FillKey>()
  const block = (at: number) => {
    const meaning = draft.columns[at]?.meaning
    if (meaning && meaning !== 'ask') blocked.add(meaning)
  }
  draft.columns.forEach(({ meaning }, at) => {
    if (attributeOf(meaning) === undefined || offers[at] !== 'price') return
    problems.set(at, 'prices')
    block(at)
  })
  for (const one of made) {
    const others = [...draft.list.attributes, ...made.filter(({ key }) => key !== one.key)]
    for (const at of one.columns) {
      const name = nameAt(draft, at).trim()
      const problem =
        name === ''
          ? 'no_name'
          : namesPrice(name)
            ? 'price_name'
            : findAttributeByName(others, name) === undefined
              ? undefined
              : 'name_taken'
      if (problem !== undefined && !problems.has(at)) problems.set(at, problem)
    }
    if (one.columns.some((at) => problems.has(at))) one.columns.forEach(block)
  }
  return { of: problems, blocked }
}

/** The rows without the cells of columns that still wait. */
export const withoutBlocked = (
  views: readonly FillRowView[],
  blocked: AttributeProblems['blocked'],
): readonly FillRowView[] =>
  blocked.size === 0
    ? views
    : views.map((view) => ({
        ...view,
        cells: Object.fromEntries(
          Object.entries(view.cells).filter(([key]) => !(isFillKey(key) && blocked.has(key))),
        ),
      }))

/**
 * The person makes a new attribute of a column, known by `key` until it is made. A column that says
 * it is another language of one they made already joins that one.
 */
export function chooseNew(draft: FillDraft, at: number, key: AttributeKey): FillChosen {
  const { languages } = draft.list
  const heading = draft.table.headings[at] ?? ''
  const said = languageIn(heading)
  const own = said !== undefined && languages.includes(said) ? said : undefined
  const made = newAttributes(draft)
  // A column that is of one they made leaves it.
  const leaves = made.some(({ columns }) => columns.includes(at))
  const twin = leaves ? undefined : findAttributeByName(made, nameAt(draft, at))
  const free =
    own !== undefined &&
    twin?.columns.every((one) => languageOf(draft.columns[one]?.meaning as string) !== own)
  const language = own ?? languages[0] ?? 'bg_BG'
  return chooseColumn(draft, at, attributeColumn(twin && free ? twin.key : key, language))
}

/** The person says what the new attribute is called in the column's language. */
export const nameColumn = (draft: FillDraft, at: number, name: string): FillDraft => ({
  ...draft,
  attributeNames: new Map(draft.attributeNames).set(at, name),
})

/** What `keyed` changes: a row with its cells, and the values its fields had. */
interface KeyedRow {
  readonly cells: FillRow
  readonly loaded: Readonly<Record<string, unknown>>
}

/** A row with the keys its attributes really have; `keyOf`: null = the row goes without that one. */
export function keyed<T extends KeyedRow>(
  row: T,
  keyOf: (key: AttributeKey) => AttributeKey | null,
): T {
  const cells = Object.entries(row.cells).flatMap(([column, text]) => {
    const key = attributeOf(column as FillKey)
    if (key === undefined) return [[column, text]]
    const own = keyOf(key)
    return own === null ? [] : [[attributeColumn(own, languageOf(column)), text]]
  })
  const loaded = Object.entries(row.loaded).flatMap(([field, values]) => {
    const own = isAttributeKey(field) ? keyOf(field) : field
    return own === null ? [] : [[own, values]]
  })
  return { ...row, cells: Object.fromEntries(cells), loaded: Object.fromEntries(loaded) }
}

/** The person says who sees a new attribute. */
export function showTo(draft: FillDraft, key: AttributeKey, guestsSee: boolean): FillDraft {
  const staffOnly = new Set(draft.staffOnly)
  if (guestsSee) staffOnly.delete(key)
  else staffOnly.add(key)
  return { ...draft, staffOnly }
}
