// What a person has changed on the item panel and not saved yet (#1369), and the edits one Save
// sends for it. Pure: the screen holds a `Draft` over the loaded `ItemSheetData`, and only what
// differs from the data goes into the change set, so a field somebody else changed is never
// written over by a value this person did not touch.
import type { Currency, Locale, MeasurementUnit, Money } from '@restro/core'
import { LOCALES, MEASUREMENT_UNITS } from '@restro/core'

import { parseMoneyInput } from '@/fields/money-input'
import type {
  ItemEdit,
  ItemSheetData,
  SaveItemInput,
  SheetAttribute,
  SheetField,
  SheetLoadedValues,
  SheetPicture,
} from '@/server/item-sheet/types'

import { type FinishGap, languageOfKind } from './to-finish'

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

export interface Focal {
  readonly x: number
  readonly y: number
}

/** What is changed on the photo and not saved yet (#1371). */
export interface PhotoDraft {
  /** A file chosen and waiting in the browser for Save. */
  readonly file?: File
  /** The upload of `file`, once a Save has made it: it is not sent twice. */
  readonly assetId?: string
  /** Our stored photo is to come off. */
  readonly removed?: true
  /** Descriptions typed, per language. */
  readonly alt?: Readonly<Partial<Record<Locale, string>>>
  /** The focus set here; absent = the photo's own. */
  readonly focal?: Focal | null
  /** What was typed before `file` was chosen: letting the file go returns to it. */
  readonly before?: Pick<PhotoDraft, 'alt' | 'focal'>
}

export interface Draft {
  readonly photo?: PhotoDraft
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

// --- the photo --------------------------------------------------------------------------------

/**
 * The stored picture the draft stands over: ours or the POS's as it is; once ours is removed, the
 * POS's under it. A new file takes the description of the one it replaces.
 */
function photoBase(data: ItemSheetData, photo: PhotoDraft | undefined): SheetPicture | null {
  return photo?.removed && !photo.file ? (data.image?.under ?? null) : data.image
}

/** What the panel shows in the photo's place: a file waiting, a stored picture, or none. */
export function photoShown(
  data: ItemSheetData,
  draft: Draft,
): { readonly file: File | null; readonly picture: SheetPicture | null } {
  const file = draft.photo?.file ?? null
  return { file, picture: file ? null : photoBase(data, draft.photo) }
}

export function photoAlt(data: ItemSheetData, draft: Draft, locale: Locale): string {
  return draft.photo?.alt?.[locale] ?? photoBase(data, draft.photo)?.alt[locale] ?? ''
}

export function photoFocal(data: ItemSheetData, draft: Draft): Focal | null {
  if (draft.photo?.focal !== undefined) return draft.photo.focal
  return draft.photo?.file ? null : (photoBase(data, draft.photo)?.focal ?? null)
}

const withPhoto = (data: ItemSheetData, draft: Draft, photo: PhotoDraft): Draft => ({
  ...draft,
  photo,
  loaded: touched(data, draft, 'image'),
})

export function choosePhoto(data: ItemSheetData, draft: Draft, file: File): Draft {
  const { alt, focal, removed, file: waiting, before } = draft.photo ?? {}
  return withPhoto(data, draft, {
    file,
    ...(alt ? { alt } : {}),
    ...(removed ? { removed } : {}),
    // A second file over a waiting one keeps what was there before the first.
    before: waiting
      ? before
      : { ...(alt ? { alt } : {}), ...(focal !== undefined ? { focal } : {}) },
  })
}

export function removePhoto(data: ItemSheetData, draft: Draft): Draft {
  // A file waiting is let go by itself, with what was typed for it: what was stored, and what was
  // typed for that, stand as they did.
  if (draft.photo?.file) {
    const { before, removed } = draft.photo
    const rest: PhotoDraft = { ...before, ...(removed ? { removed } : {}) }
    if (rest.alt || rest.focal !== undefined || rest.removed) return withPhoto(data, draft, rest)
    const { photo: _, ...without } = draft
    return without
  }
  return withPhoto(data, draft, { removed: true })
}

export function setPhotoAlt(
  data: ItemSheetData,
  draft: Draft,
  locale: Locale,
  text: string,
): Draft {
  return withPhoto(data, draft, {
    ...draft.photo,
    alt: { ...draft.photo?.alt, [locale]: text },
  })
}

export function setPhotoFocal(data: ItemSheetData, draft: Draft, focal: Focal | null): Draft {
  return withPhoto(data, draft, { ...draft.photo, focal })
}

/** Remembers the upload of `file`, unless another file was chosen since. */
export function keepUpload(draft: Draft, file: File, assetId: string): Draft {
  return draft.photo?.file === file ? { ...draft, photo: { ...draft.photo, assetId } } : draft
}

/** The server no longer knows the uploaded file: the next Save sends it again. */
export function forgetUpload(draft: Draft): Draft {
  if (!draft.photo) return draft
  const { assetId: _, ...photo } = draft.photo
  return { ...draft, photo }
}

/** The photo's value as Save sends it; `undefined` = nothing of it changed. */
function photoEdit(data: ItemSheetData, draft: Draft): ItemEdit | undefined {
  const photo = draft.photo
  if (!photo) return undefined
  // Removing ours says nothing about the POS's photo that shows again.
  if (photo.removed && !photo.file) return { kind: 'value', fieldKey: 'image', value: null }
  const base = photoBase(data, photo)
  const focal = photoFocal(data, draft)
  const alt: Partial<Record<Locale, string>> = {}
  for (const locale of LOCALES) {
    const text = photoAlt(data, draft, locale).trim()
    if (text) alt[locale] = text
  }
  const retouched =
    base !== null &&
    (LOCALES.some((locale) => (alt[locale] ?? '') !== (base.alt[locale] ?? '')) ||
      focal?.x !== base.focal?.x ||
      focal?.y !== base.focal?.y)
  const value = (assetId: string) => ({ asset_id: assetId, alt, focal })
  const edit = (next: unknown): ItemEdit => ({ kind: 'value', fieldKey: 'image', value: next })
  // A file not uploaded yet has no id: the panel counts it, and Save fills the id in.
  if (photo.file) return edit(value(photo.assetId ?? ''))
  if (base && retouched) return edit(value(base.assetId))
  return undefined
}

// --- what is left to finish -----------------------------------------------------------------

/** True while what waits for Save deals with this line of "to finish" (#1371). */
export function gapSettled(
  data: ItemSheetData,
  draft: Draft,
  gap: FinishGap,
  languages: readonly Locale[],
): boolean {
  const { kind, field } = gap
  if (kind === 'allergens') return codesOf(data, draft, 'allergens') !== null
  const retyped = (locale: Locale) => {
    const text = draft.texts[field]?.[locale]
    return text !== undefined && text !== originalText(data, field, locale)
  }
  if (kind === 'ownname') {
    const without = (gap.locales ?? []).filter((locale) => languages.includes(locale))
    return (without.length > 0 ? without : [data.defaultLocale]).every(
      (locale) => retyped(locale) && draft.texts[field]?.[locale]?.trim(),
    )
  }
  const language = languageOfKind(kind)
  if (language) return shownText(data, draft, field, language).trim() !== ''
  // Changed in the POS: kept, taken or written anew, in every language that changed.
  const stale = fieldOf(data, field)?.overTill?.filter((text) => text.stale) ?? []
  if (stale.length > 0) {
    return stale.every(
      ({ locale }) => draft.choices[choiceKey(field, locale)] !== undefined || retyped(locale),
    )
  }
  return changesOf(data, draft).edits.some((edit) => edit.fieldKey === field)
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

  const picture = photoEdit(data, draft)
  if (picture) edits.push(picture)

  const loaded = Object.fromEntries(
    edits.map(({ fieldKey }) => [
      fieldKey,
      draft.loaded[fieldKey] ?? fieldOf(data, fieldKey)?.loaded,
    ]),
  )
  return { edits, invalid, input: { edits, loaded } }
}

/**
 * The languages guests don't see one of the venue's attributes in on this item, because its text
 * is written in another and not there (#1447). One the item says nothing under lacks nothing.
 */
export function unwrittenIn(
  data: ItemSheetData,
  draft: Draft,
  { key, guestsSee }: SheetAttribute,
): readonly Locale[] {
  const written = (locale: Locale) => shownText(data, draft, key, locale).trim() !== ''
  return guestsSee && LOCALES.some(written)
    ? data.shownLocales.filter((locale) => !written(locale))
    : []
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
