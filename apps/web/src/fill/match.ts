// Which item a row of the list is about (D208; spec "Matching a row to an item"). Pure. The code
// decides, and the name beside it must agree: sorting one column alone in Excel moves every code
// onto a wrong row. Where two items share the name, the section and the price must leave only this one;
// of two sections nothing else in the list tells which, so there the code is enough.
// Anything less is a suggestion a person ticks, or is left out: a similar name is only ever a
// suggestion, and there is never a new item.
import { type FillListName, LOCALES } from '@restro/core'

import type { FillRow } from './rows'

/** What a row is compared with: one item of the open menu, or one section of it. */
export interface FillCandidate {
  readonly id: string
  /** Its names, in every language, the POS's included. */
  readonly names: readonly string[]
  /** The titles of the sections it is in, in every language; empty = in no section. */
  readonly sections: readonly string[]
  /** Its price as the list prints it. */
  readonly price: string | undefined
}

export type FillMatch =
  | { readonly kind: 'matched'; readonly itemId: string }
  /** Counts only when a person ticks it. */
  | {
      readonly kind: 'suggested'
      readonly itemId: string
      /** `namesake`: another item (never a section) has its name, and the section and the price do not leave only this one. */
      readonly reason: 'no_known_code' | 'similar_name' | 'name_differs' | 'namesake'
    }
  | { readonly kind: 'left_out'; readonly reason: 'no_name' | 'no_match' | 'several_matches' }

/** A text as names are compared: spaces and case ignored, one Unicode form (a Mac's „й“ is two). */
export function fold(text: string): string {
  return text.normalize('NFC').replace(/\s+/g, '').toLowerCase()
}

function wordsOf(name: string): string[] {
  return (
    name
      .normalize('NFC')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  )
}

/** Every word of one name is in the other. */
function isSimilar(one: readonly string[], other: readonly string[]): boolean {
  const [short, long] = one.length <= other.length ? [one, other] : [other, one]
  return short.length > 0 && short.every((word) => long.includes(word))
}

/** One name of one item, by the item's place among the items. */
interface Name {
  readonly at: number
  readonly words: readonly string[]
}

/** The items prepared once: a list of 2,000 rows looks each of them up after every choice. */
interface Index {
  readonly byId: ReadonlyMap<string, FillCandidate>
  readonly byName: ReadonlyMap<string, readonly FillCandidate[]>
  readonly byWhole: ReadonlyMap<string, readonly FillCandidate[]>
  readonly byWord: ReadonlyMap<string, readonly Name[]>
  /** Each name once, under its rarest word. */
  readonly byRarest: ReadonlyMap<string, readonly Name[]>
  /** Each item's section titles and price, folded. */
  readonly facts: ReadonlyMap<FillCandidate, { sections: ReadonlySet<string>; price: string }>
  /** Every section title of the menu, folded. */
  readonly sections: ReadonlySet<string>
}

function add<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key)
  if (list === undefined) map.set(key, [value])
  else if (list.at(-1) !== value) list.push(value)
}

/** The rarest of `words` among all names; '' when there is none. */
function rarest(words: readonly string[], byWord: Index['byWord']): string {
  const count = (word: string) => byWord.get(word)?.length ?? 0
  return words.reduce((best, word) => (count(word) < count(best) ? word : best), words[0] ?? '')
}

const indexes = new WeakMap<readonly FillCandidate[], Index>()

/** Built at the first look into an array of items, and kept with that array. */
function indexOf(items: readonly FillCandidate[]): Index {
  const kept = indexes.get(items)
  if (kept !== undefined) return kept
  const byId = new Map<string, FillCandidate>()
  const byName = new Map<string, FillCandidate[]>()
  const byWhole = new Map<string, FillCandidate[]>()
  const byWord = new Map<string, Name[]>()
  const byRarest = new Map<string, Name[]>()
  const facts = new Map<FillCandidate, { sections: ReadonlySet<string>; price: string }>()
  const names: Name[] = []
  items.forEach((item, at) => {
    if (!byId.has(item.id)) byId.set(item.id, item)
    facts.set(item, { sections: new Set(item.sections.map(fold)), price: fold(item.price ?? '') })
    for (const text of item.names) {
      const name = { at, words: wordsOf(text) }
      names.push(name)
      add(byName, fold(text), item)
      add(byWhole, name.words.join(''), item)
      for (const word of name.words) add(byWord, word, name)
    }
  })
  for (const name of names) add(byRarest, rarest(name.words, byWord), name)
  const sections = new Set([...facts.values()].flatMap((one) => [...one.sections]))
  const index = { byId, byName, byWhole, byWord, byRarest, facts, sections }
  indexes.set(items, index)
  return index
}

/** The items `name` is a name of, separators aside, and those with a name like it. */
export function itemsNamed(
  name: string,
  items: readonly FillCandidate[],
): { readonly exact: readonly FillCandidate[]; readonly similar: readonly FillCandidate[] } {
  const { byWhole, byWord, byRarest } = indexOf(items)
  const words = wordsOf(name)
  const found = new Set<number>()
  const check = (candidate: Name) => {
    if (!found.has(candidate.at) && isSimilar(words, candidate.words)) found.add(candidate.at)
  }
  // A name inside this one has its rarest word here; a name around it has this one's rarest.
  for (const word of new Set(words)) byRarest.get(word)?.forEach(check)
  byWord.get(rarest(words, byWord))?.forEach(check)
  return {
    exact: words.length === 0 ? [] : (byWhole.get(words.join('')) ?? []),
    similar: [...found].sort((a, b) => a - b).flatMap((at) => items[at] ?? []),
  }
}

/**
 * The item `row` is about, among the items of the open menu, or the section among its sections. A
 * row that only brings new names is found by them: the name in one language is often as it was.
 */
export function matchRow(
  row: FillRow,
  candidates: readonly FillCandidate[],
  list: FillListName = 'items',
): FillMatch {
  const about: FillRow =
    list === 'items'
      ? row
      : {
          ...(row.code === undefined ? {} : { code: row.code }),
          ...(row.section === undefined ? {} : { name: row.section }),
        }
  const first = matchNamed(about, candidates, list)
  if (first.kind !== 'left_out' || first.reason !== 'no_name') return first
  const kind = list === 'items' ? 'menu_name' : 'section_name'
  const matches = LOCALES.flatMap((locale) => {
    const name = row[`${kind}.${locale}`]
    return name === undefined ? [] : [matchNamed({ ...about, name }, candidates, list)]
  })
  for (const reason of ['no_known_code', 'similar_name'] as const) {
    const found = matches.filter((match) => match.kind === 'suggested' && match.reason === reason)
    const ids = new Set(found.map((match) => match.kind === 'suggested' && match.itemId))
    if (ids.size > 1) return { kind: 'left_out', reason: 'several_matches' }
    if (found[0] !== undefined) return found[0]
  }
  return (
    matches.find((match) => match.kind === 'left_out' && match.reason === 'several_matches') ??
    matches[0] ??
    first
  )
}

function matchNamed(row: FillRow, items: readonly FillCandidate[], list: FillListName): FillMatch {
  const { byId, byName, facts, sections } = indexOf(items)
  const name = fold(row.name ?? '')
  const namesakes = byName.get(name) ?? []
  const section = fold(row.section ?? '')
  const price = fold(row.price ?? '')
  // The list writes a word of the interface for "in no section", in the language it was made in:
  // a cell that names no section of this menu stands for that.
  const namesSection = sections.has(section)
  const fits = (item: FillCandidate, price: string) => {
    const one = facts.get(item)
    return (
      one !== undefined &&
      (section === '' || one.sections.has(section) || (!namesSection && one.sections.size === 0)) &&
      (price === '' || one.price === price)
    )
  }

  const code = row.code?.trim()
  const coded = byId.get(code ?? '')
  if (coded !== undefined) {
    const suggest = (reason: 'name_differs' | 'namesake'): FillMatch => ({
      kind: 'suggested',
      itemId: coded.id,
      reason,
    })
    if (name !== '' && !namesakes.includes(coded)) return suggest('name_differs')
    if (namesakes.length > 1 && list === 'items') {
      const [only, ...others] = namesakes.filter((item) => fits(item, price))
      if (only !== coded || others.length > 0) return suggest('namesake')
    }
    return { kind: 'matched', itemId: coded.id }
  }

  if (name === '') return { kind: 'left_out', reason: 'no_name' }
  if (namesakes.length === 0) {
    const [similar, ...more] = itemsNamed(row.name ?? '', items).similar
    if (similar === undefined) return { kind: 'left_out', reason: 'no_match' }
    return more.length === 0
      ? { kind: 'suggested', itemId: similar.id, reason: 'similar_name' }
      : { kind: 'left_out', reason: 'several_matches' }
  }
  // One item with the name is the one, even when its section or price changed since the list.
  // A price none of them has is not compared: a person may write it in another form.
  const priced = namesakes.some((item) => facts.get(item)?.price === price)
  const [only, ...others] =
    namesakes.length === 1 ? namesakes : namesakes.filter((item) => fits(item, priced ? price : ''))
  return only !== undefined && others.length === 0
    ? { kind: 'suggested', itemId: only.id, reason: 'no_known_code' }
    : { kind: 'left_out', reason: 'several_matches' }
}

/**
 * The rows that landed on one item, as groups of places in `itemIds` (the item each row of the
 * whole list counts for; null = it counts for none): every row of a group is left out. The
 * browser asks this, because the server sees one batch at a time.
 */
export function rowsOnOneItem(itemIds: readonly (string | null)[]): number[][] {
  const places = new Map<string, number[]>()
  itemIds.forEach((id, place) => {
    if (id !== null) places.set(id, [...(places.get(id) ?? []), place])
  })
  return [...places.values()].filter((group) => group.length > 1)
}
