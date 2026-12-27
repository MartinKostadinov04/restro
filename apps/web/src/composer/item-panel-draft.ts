// What a person has changed on the item panel and not saved yet (#1369), and the edits one Save
// sends for it. Pure: the screen holds a `Draft` over the loaded `ItemSheetData`, and only what
// differs from the data goes into the change set, so a field somebody else changed is never
// written over by a value this person did not touch.
import type { Currency, Locale, MeasurementUnit, Money } from '@restro/core'
import { MEASUREMENT_UNITS } from '@restro/core'

import { parseMoneyInput } from '@/fields/money-input'
import type {
  ItemEdit,
  ItemSheetData,
  SaveItemInput,
  SheetField,
  SheetLoadedValues,
} from '@/server/item-sheet/types'

export interface PortionDraft {
  readonly n: string
  readonly unit: MeasurementUnit
}

/** The controls of the fields that are not texts per language, as they hold them. */
export interface DraftValues {
  readonly price?: string
  readonly abv?: string
  readonly portion?: PortionDraft
  readonly internal_note?: string
  readonly allergens?: readonly string[] | null
  readonly dietary?: readonly string[] | null
  readonly tags?: readonly string[] | null
  readonly order_mode?: string
  readonly payment_mode?: string | null
}

export type Choice = 'keep' | 'take'

export interface Draft {
  /** Typed text per field and language. */
  readonly texts: Readonly<Record<string, Readonly<Partial<Record<Locale, string>>>>>
  readonly values: DraftValues
  /** "Keep mine" or "take the POS's", by `choiceKey`. */
  readonly choices: Readonly<Record<string, Choice>>
  /** Translations confirmed as correct, by `choiceKey`. */
  readonly confirms: Readonly<Record<string, true>>
  /** Each touched field's layers as they stood when the person first touched it (#829). */
  readonly loaded: Readonly<Record<string, SheetLoadedValues>>
}

export const EMPTY_DRAFT: Draft = { texts: {}, values: {}, choices: {}, confirms: {}, loaded: {} }

export const choiceKey = (fieldKey: string, locale?: Locale): string =>
  locale === undefined ? fieldKey : `${fieldKey}:${locale}`

export const fieldOf = (data: ItemSheetData, fieldKey: string): SheetField | undefined =>
  data.fields.find((field) => field.key === fieldKey)

function touched(data: ItemSheetData, draft: Draft, fieldKey: string): Draft['loaded'] {
  const loaded = fieldOf(data, fieldKey)?.loaded
  return draft.loaded[fieldKey] !== undefined || loaded === undefined
    ? draft.loaded
    : { ...draft.loaded, [fieldKey]: loaded }
}

const without = <T>(record: Readonly<Record<string, T>>, key: string) => {
  const { [key]: _, ...rest } = record
  return rest
}

// --- texts ----------------------------------------------------------------------------------

/** What the box of one language holds before anybody types in it. */
export function originalText(data: ItemSheetData, fieldKey: string, locale: Locale): string {
  const cell = data.translations.find((row) => row.fieldKey === fieldKey)?.cells[locale]
  if (!cell) return ''
  // The box holds our own text alone: empty, it means the POS's, which shows behind it (#1370).
  return cell.ourText ?? ''
}

/** What the box shows now. */
export function shownText(
  data: ItemSheetData,
  draft: Draft,
  fieldKey: string,
  locale: Locale,
): string {
  if (draft.choices[choiceKey(fieldKey, locale)] === 'take') {
    // Taking the POS's name leaves ours empty; a longer text is read in its box.
    if (fieldKey === 'name') return ''
    const over = fieldOf(data, fieldKey)?.overTill?.find((text) => text.locale === locale)
    return over?.tillText ?? ''
  }
  return draft.texts[fieldKey]?.[locale] ?? originalText(data, fieldKey, locale)
}

export function setText(
  data: ItemSheetData,
  draft: Draft,
  fieldKey: string,
  locale: Locale,
  text: string,
): Draft {
  const key = choiceKey(fieldKey, locale)
  return {
    ...draft,
    texts: { ...draft.texts, [fieldKey]: { ...draft.texts[fieldKey], [locale]: text } },
    // Typing is the newer word: a choice or a confirmation of the old text goes.
    choices: without(draft.choices, key),
    confirms: without(draft.confirms, key),
    loaded: touched(data, draft, fieldKey),
  }
}

export function setValue<K extends keyof DraftValues>(
  data: ItemSheetData,
  draft: Draft,
  fieldKey: K,
  value: DraftValues[K],
): Draft {
  return {
    ...draft,
    values: { ...draft.values, [fieldKey]: value },
    choices: without(draft.choices, fieldKey),
    loaded: touched(data, draft, fieldKey),
  }
}

/** Presses "Keep mine" or "Take the POS's": pressing the same one again takes it back. */
export function choose(
  data: ItemSheetData,
  draft: Draft,
  choice: Choice,
  fieldKey: string,
  locale?: Locale,
): Draft {
  const key = choiceKey(fieldKey, locale)
  const off = draft.choices[key] === choice
  const texts =
    locale === undefined || !draft.texts[fieldKey]
      ? draft.texts
      : { ...draft.texts, [fieldKey]: without(draft.texts[fieldKey], locale) }
  return {
    ...draft,
    texts,
    values:
      locale === undefined
        ? (without(draft.values as Readonly<Record<string, unknown>>, fieldKey) as DraftValues)
        : draft.values,
    choices: off ? without(draft.choices, key) : { ...draft.choices, [key]: choice },
    confirms: without(draft.confirms, key),
    loaded: touched(data, draft, fieldKey),
  }
}

export function toggleConfirm(
  data: ItemSheetData,
  draft: Draft,
  fieldKey: string,
  locale: Locale,
): Draft {
  const key = choiceKey(fieldKey, locale)
  return {
    ...draft,
    confirms: draft.confirms[key]
      ? without(draft.confirms, key)
      : { ...draft.confirms, [key]: true },
    loaded: touched(data, draft, fieldKey),
  }
}

/** After a refusal because the field moved: the next Save is based on what the field holds now. */
export function forgetLoaded(draft: Draft, fieldKey: string): Draft {
  return { ...draft, loaded: without(draft.loaded, fieldKey) }
}

// --- the values of the other fields ---------------------------------------------------------

export function portionUnits(field: SheetField | undefined): readonly MeasurementUnit[] {
  const constraints = field?.definition.constraints as { units?: MeasurementUnit[] } | undefined
  return constraints?.units ?? MEASUREMENT_UNITS
}

const decimal = (value: number, comma: boolean) =>
  comma ? String(value).replace('.', ',') : String(value)

/** A number typed with a dot or a comma, or `NaN`. */
function typedNumber(text: string): number {
  const normalised = text.trim().replace(',', '.')
  return /^(\d+\.?\d*|\.\d+)$/.test(normalised) ? Number(normalised) : Number.NaN
}

export function portionOf(data: ItemSheetData, draft: Draft, comma: boolean): PortionDraft {
  if (draft.values.portion) return draft.values.portion
  const field = fieldOf(data, 'portion')
  const value = shownValue(data, draft, 'portion') as
    | { value: number; unit: MeasurementUnit }
    | null
    | undefined
  return value
    ? { n: decimal(value.value, comma), unit: value.unit }
    : { n: '', unit: portionUnits(field)[0] ?? 'ml' }
}

/** The stored value the field's control starts from: the POS's once "take" is pressed. */
export function shownValue(data: ItemSheetData, draft: Draft, fieldKey: string): unknown {
  const field = fieldOf(data, fieldKey)
  return draft.choices[fieldKey] === 'take' ? (field?.tillValue ?? null) : (field?.value ?? null)
}

export function abvOf(data: ItemSheetData, draft: Draft, comma: boolean): string {
  if (draft.values.abv !== undefined) return draft.values.abv
  const value = shownValue(data, draft, 'abv')
  return typeof value === 'number' ? decimal(value, comma) : ''
}

export function noteOf(data: ItemSheetData, draft: Draft): string {
  return draft.values.internal_note ?? ((shownValue(data, draft, 'internal_note') as string) || '')
}

/** The chosen codes of allergens, diet or tags; null while nothing has been said. */
export function codesOf(
  data: ItemSheetData,
  draft: Draft,
  fieldKey: 'allergens' | 'dietary' | 'tags',
): readonly string[] | null {
  const typed = draft.values[fieldKey]
  return typed !== undefined
    ? typed
    : (shownValue(data, draft, fieldKey) as readonly string[] | null)
}

export function orderModeOf(data: ItemSheetData, draft: Draft): string {
  return (
    draft.values.order_mode ??
    (shownValue(data, draft, 'order_mode') as string | null) ??
    'orderable'
  )
}

export function paymentModeOf(data: ItemSheetData, draft: Draft): string | null {
  return draft.values.payment_mode !== undefined
    ? draft.values.payment_mode
    : (shownValue(data, draft, 'payment_mode') as string | null)
}

// --- what Save sends ------------------------------------------------------------------------

/** A field whose typed text is no value: the sentence is the screen's. */
export type InvalidField = 'price' | 'portion' | 'abv'

export interface Changes {
  readonly edits: readonly ItemEdit[]
  readonly invalid: readonly InvalidField[]
  readonly input: SaveItemInput
}

const sameSet = (a: readonly string[] | null, b: readonly string[] | null) =>
  a === null || b === null ? a === b : [...a].sort().join() === [...b].sort().join()

export function changesOf(data: ItemSheetData, draft: Draft): Changes {
  const edits: ItemEdit[] = []
  const invalid: InvalidField[] = []
  const value = (fieldKey: string, next: unknown) =>
    edits.push({ kind: 'value', fieldKey, value: next })
  const current = <T>(fieldKey: string) => (fieldOf(data, fieldKey)?.value ?? null) as T | null

  for (const [fieldKey, locales] of Object.entries(draft.texts)) {
    for (const [locale, text] of Object.entries(locales) as [Locale, string][]) {
      if (text === originalText(data, fieldKey, locale)) continue
      edits.push({ kind: 'text', fieldKey, locale, text: text.trim() === '' ? null : text })
    }
  }

  const typed = draft.values
  if (typed.price !== undefined) {
    const parsed = parseMoneyInput(typed.price, data.currency as Currency)
    if (parsed === 'invalid') invalid.push('price')
    else {
      const before = current<Money>('price')
      if ((parsed?.amount_minor ?? null) !== (before?.amount_minor ?? null))
        value('price', parsed ?? null)
    }
  }
  if (typed.portion !== undefined) {
    const before = current<{ value: number; unit: string }>('portion')
    const n = typed.portion.n.trim() === '' ? null : typedNumber(typed.portion.n)
    if (n !== null && !(n > 0)) invalid.push('portion')
    else if (n === null) {
      if (before !== null) value('portion', null)
    } else if (before?.value !== n || before.unit !== typed.portion.unit) {
      value('portion', { value: n, unit: typed.portion.unit })
    }
  }
  if (typed.abv !== undefined) {
    const n = typed.abv.trim() === '' ? null : typedNumber(typed.abv)
    if (n !== null && !(n >= 0 && n <= 100)) invalid.push('abv')
    else if (n !== current('abv')) value('abv', n)
  }
  if (typed.internal_note !== undefined) {
    const note = typed.internal_note.trim() === '' ? null : typed.internal_note
    if (note !== current('internal_note')) value('internal_note', note)
  }
  for (const key of ['allergens', 'dietary', 'tags'] as const) {
    const next = typed[key]
    if (next !== undefined && !sameSet(next, current(key))) value(key, next)
  }
  if (typed.order_mode !== undefined && typed.order_mode !== (current('order_mode') ?? 'orderable'))
    value('order_mode', typed.order_mode)
  if (typed.payment_mode !== undefined && typed.payment_mode !== current('payment_mode'))
    value('payment_mode', typed.payment_mode)

  for (const [key, choice] of Object.entries(draft.choices)) {
    const [fieldKey = key, locale] = key.split(':')
    edits.push({ kind: choice, fieldKey, ...(locale ? { locale } : {}) })
  }
  for (const key of Object.keys(draft.confirms)) {
    const [fieldKey = key, locale = ''] = key.split(':')
    const cell = data.translations.find((row) => row.fieldKey === fieldKey)?.cells[locale as Locale]
    if (cell?.ourText != null && cell.review)
      edits.push({ kind: 'confirm', fieldKey, locale, text: cell.ourText })
  }

  const loaded = Object.fromEntries(
    edits.map(({ fieldKey }) => [
      fieldKey,
      draft.loaded[fieldKey] ?? fieldOf(data, fieldKey)?.loaded,
    ]),
  )
  return { edits, invalid, input: { edits, loaded } }
}

// --- the language switch's dot --------------------------------------------------------------

export type LanguageMark = 'missing' | 'review' | null

/** What one language still lacks: a text another language has, or a choice or a review to make. */
export function languageMark(data: ItemSheetData, draft: Draft, locale: Locale): LanguageMark {
  const lacks = data.translations.some((row) => {
    const cell = row.cells[locale]
    if (!cell?.missing || shownText(data, draft, row.fieldKey, locale).trim() !== '') return false
    // A text nobody has written in any language is not a gap, a name is.
    return row.fieldKey === 'name' || Object.values(row.cells).some((other) => !other?.missing)
  })
  if (lacks) return 'missing'
  const review = data.translations.some((row) => {
    const key = choiceKey(row.fieldKey, locale)
    if (draft.choices[key] || draft.confirms[key]) return false
    if (draft.texts[row.fieldKey]?.[locale] !== undefined) return false
    const over = fieldOf(data, row.fieldKey)?.overTill?.find((text) => text.locale === locale)
    return row.cells[locale]?.review === true || over?.stale === true
  })
  return review ? 'review' : null
}
