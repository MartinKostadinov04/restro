// What one row of the list may change on one item, and what the preview says about it (D208; spec
// "What a file can fill in", "The preview"). Pure: the preview and Apply both plan from here, so
// the server never takes a planned write from the browser.
//
// The item sheet's planner (`../item-sheet/plan`) decides which layer a value goes to; this file
// decides whether the file's value is used at all. "There now" is what the item shows, whichever
// layer holds it. Only `description`, `portion` and `image` can ever be written, and nothing is
// cleared but our portion over the POS's, when the file says what the POS says.
import {
  type AssetId,
  combineField,
  FIELD_TYPES,
  type FieldDefinition,
  type FieldValueOf,
  findField,
  isTillSource,
  LOCALES,
  type Locale,
  type LocalizedText,
  type MenuDocument,
  type ResolvedField,
  readsLayer,
  type Scope,
  VENUE_MENU_TEMPLATE,
} from '@restro/core'

import { FILL_LIMITS, type FillCell, type FillKey, type FillRow } from '@/fill/rows'
import { type LayerView, layerMap, layerView } from '../item-sheet/layers'
import { type Plan, type PlannedWrite, planFieldSave, planTranslation } from '../item-sheet/plan'
import { parsePortion, portionText } from './portion'

/** The fields a file can fill in. */
export const FILL_FIELDS = ['description', 'portion', 'image'] as const
export type FillField = (typeof FILL_FIELDS)[number]

/** What the planner reads of an item. */
export interface FillItem {
  /** The item has a POS link, in any state. */
  readonly linkedToTill: boolean
  readonly layers: Readonly<Record<FillField, LayerView>>
}

/**
 * The picture a row names: its asset, `pending` while its file is still going up (the answers say
 * what it will do, no write is planned yet), or null when there is no such file or it failed.
 */
export type FillAsset = AssetId | 'pending' | null

export interface FillOptions {
  /** The venue's languages, every one on its list (D218). */
  readonly languages: readonly Locale[]
  /** "Also replace what is already there" is ticked. */
  readonly replace: boolean
  readonly asset: FillAsset
}

/** Why a cell cannot be used. */
export type FillRefusal =
  | 'language_off'
  /** Over `FILL_LIMITS.descriptionLength` or `altLength`. */
  | 'too_long'
  | 'not_a_portion'
  /** Our portion lies over a POS portion that is gone: a new one would be saved where nobody sees it. */
  | 'till_portion_gone'
  /** The named file is not here, or did not go up. */
  | 'picture_missing'
  /** The alternative text describes a picture the item does not get. */
  | 'picture_not_used'
  /** The item shows no picture of ours: saving would freeze the POS's own photo. */
  | 'no_own_picture'

/** What becomes of one filled cell. Texts and portions as they print; a picture as its asset id. */
export type FillAnswer =
  | {
      readonly cell: FillCell
      readonly answer: 'new' | 'replaces' | 'kept' | 'same'
      /** What the item shows there; null = nothing. */
      readonly now: string | null
      /** What the file says; null = a picture that has no asset yet. */
      readonly after: string | null
    }
  | { readonly cell: FillCell; readonly answer: 'unusable'; readonly reason: FillRefusal }

export interface FillPlan {
  /** One answer per filled cell that could change the item. */
  readonly cells: readonly FillAnswer[]
  /** The fields to write, each with at least one write. */
  readonly fields: readonly {
    readonly fieldKey: FillField
    readonly writes: readonly PlannedWrite[]
  }[]
}

type ImageValue = FieldValueOf<'image'>

function definitionOf(fieldKey: FillField): FieldDefinition {
  const definition = findField(VENUE_MENU_TEMPLATE, 'item', fieldKey)
  if (definition === undefined) throw new Error(`the template has no item field ${fieldKey}`)
  return definition
}

const DEFINITIONS = {
  description: definitionOf('description'),
  portion: definitionOf('portion'),
  image: definitionOf('image'),
}

/** What the planner reads of an item, from a loaded menu or the item alone, for `venueScope`. */
export function fillItemOf(
  doc: Pick<MenuDocument, 'values' | 'links'>,
  itemId: string,
  venueScope: Scope,
): FillItem {
  const layersOf = (fieldKey: FillField) => layerView(doc, itemId, fieldKey, venueScope)
  return {
    linkedToTill: doc.links.some((link) => link.nodeId === itemId && isTillSource(link.source)),
    layers: {
      description: layersOf('description'),
      portion: layersOf('portion'),
      image: layersOf('image'),
    },
  }
}

/** What the item shows in a field: the resolver's own answer from its layers. */
function shownIn(item: FillItem, fieldKey: FillField): ResolvedField {
  const definition = DEFINITIONS[fieldKey]
  const { linkedToTill } = item
  const layers = new Map(
    [...layerMap(item.layers[fieldKey])].filter(([layer]) =>
      readsLayer(definition, linkedToTill, layer),
    ),
  )
  return combineField({ definition, layers, linkedToTill, locales: [] }).field
}

/** A text without the marks a spreadsheet adds on its way: outer spaces and Windows line ends. */
function tidy(text: string): string {
  return text.replace(/\r\n?/g, '\n').trim()
}

/** A row's cell, tidied; undefined when it is empty. */
function cellOf(row: FillRow, key: FillKey): string | undefined {
  return tidy(row[key] ?? '') || undefined
}

/** The answer for a value that can be used. */
function judged(
  cell: FillCell,
  now: string | null,
  after: string | null,
  replace: boolean,
): FillAnswer {
  const answer = now === null ? 'new' : replace ? 'replaces' : 'kept'
  return { cell, answer, now, after }
}

function isUsed(answer: FillAnswer): boolean {
  return answer.answer === 'new' || answer.answer === 'replaces'
}

/** The writes of a plan the shared rules made. They refuse none of the three fields. */
function writesOf(plan: Plan): readonly PlannedWrite[] {
  if (!plan.ok) throw new Error(`a field a file can fill in was refused: ${plan.refusal}`)
  return plan.writes
}

/**
 * The cells of a text per language, judged one language at a time, and the texts to use.
 * `refusal`: why no text that differs from what is there can be used.
 */
function planTexts(
  row: FillRow,
  prefix: 'description' | 'alt',
  shown: LocalizedText,
  options: FillOptions,
  refusal?: FillRefusal,
): { answers: FillAnswer[]; used: [Locale, string][] } {
  const max = prefix === 'alt' ? FILL_LIMITS.altLength : FILL_LIMITS.descriptionLength
  const answers: FillAnswer[] = []
  const used: [Locale, string][] = []
  for (const locale of LOCALES) {
    const cell = `${prefix}.${locale}` as const
    const after = cellOf(row, cell)
    if (after === undefined) continue
    const now = tidy(shown[locale] ?? '') || null
    const refuse = (reason: FillRefusal) => answers.push({ cell, answer: 'unusable', reason })
    if (!options.languages.includes(locale)) refuse('language_off')
    else if (after === now) answers.push({ cell, answer: 'same', now, after })
    else if (after.length > max) refuse('too_long')
    else if (refusal !== undefined) refuse(refusal)
    else {
      const answer = judged(cell, now, after, options.replace)
      answers.push(answer)
      if (isUsed(answer)) used.push([locale, after])
    }
  }
  return { answers, used }
}

interface FieldPlan {
  readonly answers: readonly FillAnswer[]
  readonly writes: readonly PlannedWrite[]
}

function planDescription(item: FillItem, row: FillRow, options: FillOptions): FieldPlan {
  const definition = DEFINITIONS.description
  const { linkedToTill } = item
  const shown = (shownIn(item, 'description').value ?? {}) as LocalizedText
  const { answers, used } = planTexts(row, 'description', shown, options)
  // Each language is planned over the one before it, so the last write holds them all.
  let layers = item.layers.description
  let writes: readonly PlannedWrite[] = []
  for (const [locale, text] of used) {
    writes = writesOf(planTranslation({ definition, linkedToTill, layers }, locale, text))
    for (const write of writes) {
      if (write.kind === 'clear') continue
      const manual = { basis: null, scope: 'master', observedAt: '', value: write.value } as const
      layers = { ...layers, manual }
    }
  }
  return { answers, writes }
}

function planPortion(item: FillItem, row: FillRow, options: FillOptions): FieldPlan {
  const text = cellOf(row, 'portion')
  if (text === undefined) return { answers: [], writes: [] }
  const cell = 'portion'
  const definition = DEFINITIONS.portion
  const refuse = (reason: FillRefusal): FieldPlan => ({
    answers: [{ cell, answer: 'unusable', reason }],
    writes: [],
  })
  const shown = shownIn(item, 'portion')
  const now = shown.value === null ? null : portionText(shown.value as FieldValueOf<'measurement'>)
  // As the list printed it: nothing to read, so nothing to refuse.
  if (text === now) return { answers: [{ cell, answer: 'same', now, after: now }], writes: [] }
  const wanted = parsePortion(text)
  if (wanted === null || !FIELD_TYPES.measurement.validate(wanted, definition).ok) {
    return refuse('not_a_portion')
  }
  const after = portionText(wanted)
  if (now === after) return { answers: [{ cell, answer: 'same', now, after }], writes: [] }
  const { linkedToTill, layers } = item
  if (shown.layer === 'override' && layers.portion.till === undefined) {
    return refuse('till_portion_gone')
  }
  const answer = judged(cell, now, after, options.replace)
  return {
    answers: [answer],
    writes: isUsed(answer)
      ? writesOf(planFieldSave({ definition, linkedToTill, layers: layers.portion }, wanted))
      : [],
  }
}

/** The answer for the picture a row names, over the one the item shows. */
function pictureAnswer(shown: ImageValue | null, options: FillOptions): FillAnswer {
  const cell = 'picture'
  const now = shown?.asset_id ?? null
  const after = options.asset === 'pending' ? null : options.asset
  if (after !== null && after === now) return { cell, answer: 'same', now, after }
  const answer = judged(cell, now, after, options.replace)
  // A picture that would be kept out anyway is not worth asking for.
  return options.asset === null && isUsed(answer)
    ? { cell, answer: 'unusable', reason: 'picture_missing' }
    : answer
}

/** The picture and its alternative text: one value, so one write. */
function planImage(item: FillItem, row: FillRow, options: FillOptions): FieldPlan {
  const field = shownIn(item, 'image')
  const shown = field.value as ImageValue | null
  const answers: FillAnswer[] = []
  // The value to save: the picture on the item, or the one the row brings (null until it is up).
  let value = shown
  let refusal: FillRefusal | undefined = field.layer === 'manual' ? undefined : 'no_own_picture'
  let brings = false
  if (cellOf(row, 'picture') !== undefined) {
    const { asset } = options
    const answer = pictureAnswer(shown, options)
    answers.push(answer)
    brings = isUsed(answer)
    if (brings) {
      // As the item sheet: a new picture keeps the alternative text and starts without a focal point.
      value =
        asset === null || asset === 'pending'
          ? null
          : { asset_id: asset, alt: shown?.alt ?? {}, focal: null }
      refusal = undefined
    } else if (answer.answer !== 'same') {
      refusal = 'picture_not_used'
    }
  }
  const texts = planTexts(row, 'alt', shown?.alt ?? {}, options, refusal)
  answers.push(...texts.answers)
  if (value === null || (!brings && texts.used.length === 0)) return { answers, writes: [] }
  const { linkedToTill, layers } = item
  const context = { definition: DEFINITIONS.image, linkedToTill, layers: layers.image }
  const next = { ...value, alt: { ...value.alt, ...Object.fromEntries(texts.used) } }
  return { answers, writes: writesOf(planFieldSave(context, next)) }
}

/** The answer to every filled cell of `row` on `item`, and the writes that carry it out. */
export function planFill(item: FillItem, row: FillRow, options: FillOptions): FillPlan {
  const planned = {
    description: planDescription(item, row, options),
    portion: planPortion(item, row, options),
    image: planImage(item, row, options),
  }
  return {
    cells: FILL_FIELDS.flatMap((fieldKey) => planned[fieldKey].answers),
    fields: FILL_FIELDS.map((fieldKey) => ({ fieldKey, writes: planned[fieldKey].writes })).filter(
      ({ writes }) => writes.length > 0,
    ),
  }
}
