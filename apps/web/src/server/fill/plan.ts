// What one row of a list may change on one item or section, and what the preview says about it (D208;
// spec "What a file can fill in", "The preview"). Pure: the preview and Apply both plan from here, so
// the server never takes a planned write from the browser.
//
// The item sheet's planner (`../item-sheet/plan`) decides which layer a value goes to; this file
// decides whether the file's value is used at all. "There now" is what the item shows, whichever
// layer holds it. Only the fields of core's one list of kinds can ever be written, each read as its
// kind says, and nothing of ours is taken away but a portion or a text in one language, when the file
// says what the POS says.
import {
  type AssetId,
  combineField,
  FIELD_TYPES,
  FILL_KINDS,
  type FieldDefinition,
  type FieldValueOf,
  type FillKind,
  type FillTextKind,
  filledFields,
  findField,
  isTillSource,
  LOCALES,
  type Locale,
  type LocalizedText,
  type MenuDocument,
  type NodeType,
  type ResolvedField,
  readsLayer,
  type Scope,
  VENUE_MENU_TEMPLATE,
} from '@restro/core'

import { FILL_LIMITS, type FillCell, type FillKey, type FillRow } from '@/fill/rows'
import { type LayerView, layerMap, layerView } from '../item-sheet/layers'
import { type Plan, type PlannedWrite, planFieldSave } from '../item-sheet/plan'
import { parsePercent, parsePortion, percentText, portionText } from './portion'

/** What a row can be about. */
export type FillNodeType = Extract<NodeType, 'item' | 'section'>

/** What the planner reads of an item or a section. */
export interface FillItem {
  readonly nodeType: FillNodeType
  /** It has a POS link, in any state. */
  readonly linkedToTill: boolean
  /** By the key of each field a file can fill in on it. */
  readonly layers: Readonly<Record<string, LayerView>>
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
  /** This person may not change it. */
  | 'not_allowed'
  /** Over its limit in `FILL_LIMITS`. */
  | 'too_long'
  | 'not_a_portion'
  | 'not_a_percent'
  /** Our portion lies over a POS portion that is gone: a new one would be saved where nobody sees it. */
  | 'till_portion_gone'
  /** The named file is not here, or did not go up. */
  | 'picture_missing'
  /** The alternative text describes a picture the item does not get. */
  | 'picture_not_used'
  /** The item shows no picture of ours: saving would freeze the POS's own photo. */
  | 'no_own_picture'

/** What becomes of one filled cell. Texts, portions and numbers as they print; a picture as its asset id. */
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
    readonly fieldKey: string
    readonly writes: readonly PlannedWrite[]
  }[]
}

type ImageValue = FieldValueOf<'image'>

function definitionOf(nodeType: FillNodeType, fieldKey: string): FieldDefinition {
  const definition = findField(VENUE_MENU_TEMPLATE, nodeType, fieldKey)
  if (definition === undefined) throw new Error(`the template has no ${nodeType} field ${fieldKey}`)
  return definition
}

/** What the planner reads of an item or section, from a loaded menu or it alone, for `venueScope`. */
export function fillItemOf(
  doc: Pick<MenuDocument, 'values' | 'links'>,
  nodeType: FillNodeType,
  itemId: string,
  venueScope: Scope,
): FillItem {
  return {
    nodeType,
    linkedToTill: doc.links.some((link) => link.nodeId === itemId && isTillSource(link.source)),
    layers: Object.fromEntries(
      filledFields(nodeType).map((fieldKey) => [
        fieldKey,
        layerView(doc, itemId, fieldKey, venueScope),
      ]),
    ),
  }
}

/** One field of the item, as the shared planner takes it. */
const contextOf = ({ nodeType, linkedToTill, layers }: FillItem, fieldKey: string) => ({
  definition: definitionOf(nodeType, fieldKey),
  linkedToTill,
  layers: layers[fieldKey] ?? {},
})

/** What the item shows in a field: the resolver's own answer from its layers. */
function shownIn(item: FillItem, fieldKey: string): ResolvedField {
  const { definition, linkedToTill, layers } = contextOf(item, fieldKey)
  const read = new Map(
    [...layerMap(layers)].filter(([layer]) => readsLayer(definition, linkedToTill, layer)),
  )
  return combineField({ definition, layers: read, linkedToTill, locales: [] }).field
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

/** The writes of a plan the shared rules made. They refuse no field a file can fill in. */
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
  { key, cell: read }: FillKind & { readonly key: FillTextKind },
  shown: LocalizedText,
  options: FillOptions,
  refusal?: FillRefusal,
): { answers: FillAnswer[]; used: [Locale, string][] } {
  const max =
    key === 'alt'
      ? FILL_LIMITS.altLength
      : read === 'line'
        ? FILL_LIMITS.nameLength
        : FILL_LIMITS.descriptionLength
  // A name is one line, as the field it is typed in.
  const own = (text: string | undefined) =>
    (read === 'line' ? text?.replace(/\s+/g, ' ') : text) || undefined
  const answers: FillAnswer[] = []
  const used: [Locale, string][] = []
  for (const locale of LOCALES) {
    const cell = `${key}.${locale}` as const
    const after = own(cellOf(row, cell))
    if (after === undefined) continue
    const now = own(tidy(shown[locale] ?? '')) ?? null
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

/** A field that is a text per language. */
function planText(
  item: FillItem,
  kind: FillKind & { readonly key: FillTextKind },
  fieldKey: string,
  row: FillRow,
  options: FillOptions,
): FieldPlan {
  const shown = (shownIn(item, fieldKey).value ?? {}) as LocalizedText
  const { answers, used } = planTexts(row, kind, shown, options)
  if (used.length === 0) return { answers, writes: [] }
  // The whole text as it will show: the planner writes only the languages that differ, each where
  // it belongs, over the POS's text or beside it (#1381).
  const next: LocalizedText = { ...shown, ...Object.fromEntries(used) }
  return { answers, writes: writesOf(planFieldSave(contextOf(item, fieldKey), next)) }
}

/** How a cell that is one value is read and printed, by its kind's `cell`. */
const VALUES = {
  portion: {
    parse: parsePortion,
    print: (value: unknown) => portionText(value as FieldValueOf<'measurement'>),
    wrong: 'not_a_portion',
  },
  number: {
    parse: parsePercent,
    print: (value: unknown, main: Locale) => percentText(value as number, main),
    wrong: 'not_a_percent',
  },
} as const satisfies Partial<
  Record<
    FillKind['cell'],
    {
      parse: (text: string) => unknown
      print: (value: unknown, main: Locale) => string
      wrong: FillRefusal
    }
  >
>

/** A field that is one value: a portion, or a number. */
function planValue(
  item: FillItem,
  cell: 'portion' | 'abv',
  { parse, print, wrong }: (typeof VALUES)[keyof typeof VALUES],
  fieldKey: string,
  row: FillRow,
  options: FillOptions,
): FieldPlan {
  const text = cellOf(row, cell)
  if (text === undefined) return { answers: [], writes: [] }
  const refuse = (reason: FillRefusal): FieldPlan => ({
    answers: [{ cell, answer: 'unusable', reason }],
    writes: [],
  })
  const context = contextOf(item, fieldKey)
  const { definition, layers } = context
  const [main = 'bg_BG'] = options.languages
  const shown = shownIn(item, fieldKey)
  const now = shown.value === null ? null : print(shown.value, main)
  // As the list printed it: nothing to read, so nothing to refuse.
  if (text === now) return { answers: [{ cell, answer: 'same', now, after: now }], writes: [] }
  const wanted = parse(text)
  if (wanted === null || !FIELD_TYPES[definition.type].validate(wanted, definition).ok) {
    return refuse(wrong)
  }
  const after = print(wanted, main)
  if (now === after) return { answers: [{ cell, answer: 'same', now, after }], writes: [] }
  if (shown.layer === 'override' && layers.till === undefined) return refuse('till_portion_gone')
  const answer = judged(cell, now, after, options.replace)
  return {
    answers: [answer],
    writes: isUsed(answer) ? writesOf(planFieldSave(context, wanted)) : [],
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

const ALT = FILL_KINDS.find((kind) => kind.key === 'alt') as Extract<
  (typeof FILL_KINDS)[number],
  { key: 'alt' }
>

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
  const texts = planTexts(row, ALT, shown?.alt ?? {}, options, refusal)
  answers.push(...texts.answers)
  if (value === null || (!brings && texts.used.length === 0)) return { answers, writes: [] }
  const next = { ...value, alt: { ...value.alt, ...Object.fromEntries(texts.used) } }
  return { answers, writes: writesOf(planFieldSave(contextOf(item, 'image'), next)) }
}

/** One field, from the cells of the kinds that fill it in. */
function planField(
  item: FillItem,
  fieldKey: string,
  row: FillRow,
  options: FillOptions,
): FieldPlan {
  const kind = FILL_KINDS.find(
    (one: FillKind) => one.of === item.nodeType && one.fields.includes(fieldKey),
  )
  if (kind === undefined) return { answers: [], writes: [] }
  if (kind.cell === 'picture') return planImage(item, row, options)
  if (kind.languages) return planText(item, kind, fieldKey, row, options)
  if (kind.cell === 'portion' || kind.cell === 'number') {
    return planValue(item, kind.key, VALUES[kind.cell], fieldKey, row, options)
  }
  throw new Error(`no way to read a cell of ${kind.key}`)
}

/**
 * The answer to every filled cell of `row` on `item`, and the writes that carry it out. A cell of
 * another kind of thing, a section's name on an item, is not read.
 */
export function planFill(item: FillItem, row: FillRow, options: FillOptions): FillPlan {
  const planned = filledFields(item.nodeType).map((fieldKey) => ({
    fieldKey,
    ...planField(item, fieldKey, row, options),
  }))
  return {
    cells: planned.flatMap(({ answers }) => answers),
    fields: planned.flatMap(({ fieldKey, writes }) =>
      writes.length > 0 ? [{ fieldKey, writes }] : [],
    ),
  }
}
