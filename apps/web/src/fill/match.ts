// Which item a row of the list is about (D208; spec "Matching a row to an item"). Pure. The code
// decides, and the name beside it must agree: sorting one column alone in Excel moves every code
// onto a wrong row. Where two items share the name, the section and the price must leave only this one.
// Anything less is a suggestion a person ticks, or is left out: a similar name is only ever a
// suggestion, and there is never a new item.
import type { FillRow } from './rows'

/** What a row is compared with: one item of the open menu. */
export interface FillCandidate {
  readonly id: string
  /** Its names, in every language. */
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
      /** `namesake`: another item has its name, and the section and the price do not leave only this one. */
      readonly reason: 'no_known_code' | 'similar_name' | 'name_differs' | 'namesake'
    }
  | { readonly kind: 'left_out'; readonly reason: 'no_name' | 'no_match' | 'several_matches' }

/** A text as names are compared: spaces and case ignored, one Unicode form (a Mac's „й“ is two). */
function fold(text: string): string {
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

/** The items `name` is a name of, separators aside, and those with a name like it. */
export function itemsNamed(
  name: string,
  items: readonly FillCandidate[],
): { readonly exact: FillCandidate[]; readonly similar: FillCandidate[] } {
  const words = wordsOf(name)
  const whole = words.join('')
  const has = (test: (other: string[]) => boolean) =>
    items.filter((item) => item.names.some((other) => test(wordsOf(other))))
  return {
    exact: whole === '' ? [] : has((other) => other.join('') === whole),
    similar: has((other) => isSimilar(words, other)),
  }
}

/** The item `row` is about, among the items of the open menu. */
export function matchRow(row: FillRow, items: readonly FillCandidate[]): FillMatch {
  const name = fold(row.name ?? '')
  const namesakes = items.filter((item) => item.names.some((other) => fold(other) === name))
  const section = fold(row.section ?? '')
  const price = fold(row.price ?? '')
  const inSection = (item: FillCandidate) => item.sections.some((title) => fold(title) === section)
  // The list writes a word of the interface for "in no section", in the language it was made in:
  // a cell that names no section of this menu stands for that.
  const namesSection = items.some(inSection)
  const fits = (item: FillCandidate) =>
    (section === '' || inSection(item) || (!namesSection && item.sections.length === 0)) &&
    (price === '' || fold(item.price ?? '') === price)

  const code = row.code?.trim()
  const coded = items.find((item) => item.id === code)
  if (coded !== undefined) {
    const suggest = (reason: 'name_differs' | 'namesake'): FillMatch => ({
      kind: 'suggested',
      itemId: coded.id,
      reason,
    })
    if (name !== '' && !namesakes.includes(coded)) return suggest('name_differs')
    if (namesakes.length > 1) {
      const [only, ...others] = namesakes.filter(fits)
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
  const [only, ...others] = namesakes.length === 1 ? namesakes : namesakes.filter(fits)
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
