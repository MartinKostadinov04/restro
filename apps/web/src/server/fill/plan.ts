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
  type Allergen,
  type AssetId,
  type AttributeKey,
  attributeField,
  attributeKind,
  combineField,
  type DietaryLabel,
  FIELD_TYPES,
  FILL_KINDS,
  type FieldDefinition,
  type FieldValueOf,
  type FillKind,
  type FillTextKind,
  filledFields,
  findField,
  type ItemOption,
  isAttributeKey,
  isBareAmount,
  isPriceText,
  isTillSource,
  LOCALES,
  type Locale,
  type LocalizedText,
  MAX_ATTRIBUTE_VALUE_LENGTH,
  type MenuDocument,
  type Money,
  type NodeType,
  namesPrice,
  type ResolvedField,
  readsLayer,
  type Scope,
  VENUE_MENU_TEMPLATE,
} from '@restro/core'

import { pickLocalized } from '@/fields/localized'
import {
  matchedNames,
  namesIn,
  optionsCell,
  optionsFit,
  tidyName,
  writeNames,
} from '@/fill/options'
import {
  attributesIn,
  FILL_LIMITS,
  type FillAttribute,
  type FillCell,
  type FillKey,
  type FillMatched,
  type FillRow,
  type FillSettled,
  type FillTag,
} from '@/fill/rows'
import {
  type LabelWords,
  type MayFill,
  readLabels,
  settledAllergens,
  tagTooLong,
  wordsFit,
} from '@/fill/words'
import { xmlText } from '@/fill/xml-text'
import { type LayerView, layerMap, layerView } from '../item-sheet/layers'
import { ourText, type Plan, type PlannedWrite, planFieldSave, shownText } from '../item-sheet/plan'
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
  /** What it costs: only to know a price that stands under an attribute. Null = no price. */
  readonly price: Money | null
  /** Its options, group by group in the POS's order; undefined = it has none. */
  readonly options?: readonly FillItemOption[]
}

/** What the planner reads of an option. */
export interface FillItemOption {
  readonly id: string
  readonly groupId: string
  readonly linkedToTill: boolean
  readonly name: LayerView
  /** The heading of its group. */
  readonly groupName: LayerView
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
  /** The venue's tags, the archived ones too. */
  readonly tags: readonly FillTag[]
  /** What the person said the row's unknown words of allergens mean. */
  readonly settled: readonly FillSettled[]
  /** What they said the names of its options are for, where their order doesn't say it. */
  readonly matched?: 'leave' | FillMatched | undefined
  /** The options the item had when the file was made, as the file says; undefined = it doesn't. */
  readonly optionsNow?: string | undefined
  /** The venue's own attributes, and those the upload would make. */
  readonly attributes: readonly FillAttribute[]
  /** Of "Labels and tags", which the person may fill in. */
  readonly may: MayFill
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
  /** Words of allergens nobody settled. The server refuses the rows before it comes to this. */
  | 'not_settled'
  /** More or fewer names than the item has options, and nobody has said which is which. */
  | 'options_differ'
  /**
   * The item has other options now than those somebody said which is which of, or than the file was
   * made with.
   */
  | 'options_changed'
  /** The item has more options than `FILL_LIMITS.options`. */
  | 'too_many_options'
  /** A price under an attribute, or a text under one that is called a price. */
  | 'is_a_price'

/** Why some words of a cell are left out, while the rest of it goes in. */
export type FillWordsRefusal = 'dietary_not_allowed' | 'tags_not_allowed' | 'new_tags_not_allowed'

/** A word of a list: a code of `allergens` or `dietary`, or a tag by its name. */
export interface FillListWord {
  readonly of: 'allergens' | 'dietary' | 'tags'
  readonly word: string
}

/** What a list holds, what it would hold, and what of it goes away. */
export interface FillListChange {
  readonly now: readonly FillListWord[]
  readonly after: readonly FillListWord[]
  readonly goes: readonly FillListWord[]
}

/** The name one option gets. */
export interface FillOptionChange {
  /** What the option is called, and its group where the item has several; undefined = nothing. */
  readonly option: string | undefined
  readonly group?: string
  readonly now: string | null
  /** What it is called once saved: with no name for it in the file what it has, null = none. */
  readonly after: string | null
}

/**
 * What becomes of one filled cell. Texts, portions and numbers as they print; a picture as its asset
 * id; a list in `list`, and in `names` the options that get a name or that the cell leaves as they are.
 */
export type FillAnswer =
  | {
      readonly cell: FillCell
      readonly answer: 'new' | 'replaces' | 'kept' | 'same'
      /** What the item shows there; null = nothing. */
      readonly now: string | null
      /** What the file says; null = a picture that has no asset yet. */
      readonly after: string | null
      readonly list?: FillListChange
      readonly names?: readonly FillOptionChange[]
    }
  | { readonly cell: FillCell; readonly answer: 'unusable'; readonly reason: FillRefusal }
  | {
      readonly cell: FillCell
      readonly answer: 'unusable'
      readonly reason: FillWordsRefusal
      readonly words: readonly FillListWord[]
    }

export interface FillPlan {
  /** One answer per filled cell that could change the item. */
  readonly cells: readonly FillAnswer[]
  /** The fields to write, each with at least one write. */
  readonly fields: readonly {
    readonly fieldKey: string
    /** The option it is a field of; undefined = the item's or the section's own. */
    readonly optionId?: string
    readonly writes: readonly PlannedWrite[]
  }[]
}

type ImageValue = FieldValueOf<'image'>

/** What a field is. Of an attribute: what each one is, whatever it is called and whoever sees it. */
export function definitionOf(nodeType: NodeType, fieldKey: string): FieldDefinition {
  const definition =
    nodeType === 'item' && isAttributeKey(fieldKey)
      ? attributeField({ key: fieldKey, label: {}, guestsSee: false })
      : findField(VENUE_MENU_TEMPLATE, nodeType, fieldKey)
  if (definition === undefined) throw new Error(`the template has no ${nodeType} field ${fieldKey}`)
  return definition
}

/**
 * What the planner reads of an item or section, from a loaded menu or it alone, for `venueScope`.
 * `options`: those the item has (`itemOptions`); `attributes`: those a row names.
 */
export function fillItemOf(
  doc: Pick<MenuDocument, 'values' | 'links'>,
  nodeType: FillNodeType,
  itemId: string,
  venueScope: Scope,
  options: readonly ItemOption[] = [],
  attributes: readonly AttributeKey[] = [],
): FillItem {
  const linked = (id: string) =>
    doc.links.some((link) => link.nodeId === id && isTillSource(link.source))
  const nameOf = (id: string) => layerView(doc, id, 'name', venueScope)
  const linkedToTill = linked(itemId)
  const price =
    nodeType === 'item'
      ? shownOf({
          definition: definitionOf('item', 'price'),
          linkedToTill,
          layers: layerView(doc, itemId, 'price', venueScope),
        }).value
      : null
  return {
    nodeType,
    linkedToTill,
    price: price as Money | null,
    ...(options.length === 0
      ? {}
      : {
          options: options.map(({ id, groupId }) => ({
            id,
            groupId,
            linkedToTill: linked(id),
            name: nameOf(id),
            groupName: nameOf(groupId),
          })),
        }),
    layers: Object.fromEntries(
      filledFields(nodeType, attributes).map((fieldKey) => [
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

/** What the item shows in a field. */
const shownIn = (item: FillItem, fieldKey: string): ResolvedField =>
  shownOf(contextOf(item, fieldKey))

/** What is shown of a field: the resolver's own answer from its layers. */
function shownOf({ definition, linkedToTill, layers }: ReturnType<typeof contextOf>) {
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

/** The texts of the item or the section itself. */
type FillItemTextKind = Exclude<FillTextKind, 'options'> | AttributeKey

/** The most characters of a text, by what it is. */
const textLimit = ({ key, cell }: FillKind): number =>
  cell === 'attribute'
    ? MAX_ATTRIBUTE_VALUE_LENGTH
    : key === 'alt'
      ? FILL_LIMITS.altLength
      : cell === 'line'
        ? FILL_LIMITS.nameLength
        : FILL_LIMITS.descriptionLength

/**
 * The cells of a text per language, judged one language at a time, and the texts to use.
 * `refusal`: why a text that differs from what is there can't be used.
 */
function planTexts(
  row: FillRow,
  kind: FillKind & { readonly key: FillItemTextKind },
  shown: LocalizedText,
  options: FillOptions,
  refusal: (text: string) => FillRefusal | undefined = () => undefined,
): { answers: FillAnswer[]; used: [Locale, string][] } {
  const { key, cell: read } = kind
  const max = textLimit(kind)
  // A name and an attribute's text are one line, as the field it is typed in.
  const oneLine = read === 'line' || read === 'attribute'
  const own = (text: string | undefined) =>
    (oneLine ? text?.replace(/\s+/g, ' ') : text) || undefined
  const asReturned = (text: string) => own(tidy(xmlText(text)))
  const answers: FillAnswer[] = []
  const used: [Locale, string][] = []
  for (const locale of LOCALES) {
    const cell = `${key}.${locale}` as const
    const after = own(cellOf(row, cell))
    if (after === undefined) continue
    const now = own(tidy(shown[locale] ?? '')) ?? null
    const refuse = (reason: FillRefusal) => answers.push({ cell, answer: 'unusable', reason })
    if (!options.languages.includes(locale)) refuse('language_off')
    // A character no workbook holds, lost on the way here, changes nothing.
    else if (after === now || (now !== null && asReturned(after) === asReturned(now)))
      answers.push({ cell, answer: 'same', now, after })
    else if (after.length > max) refuse('too_long')
    else {
      const reason = refusal(after)
      if (reason !== undefined) {
        refuse(reason)
        continue
      }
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

/**
 * Why a text can't stand under an attribute: guests would see a second price (D220). Whatever the
 * attribute is called, a price is none; and nothing goes under one that is called a price.
 */
function attributeRefusal(
  { price }: FillItem,
  key: AttributeKey,
  { attributes }: FillOptions,
): (text: string) => FillRefusal | undefined {
  const { label = {} } = attributes.find((one) => one.key === key) ?? {}
  const called = Object.values(label).some(namesPrice)
  return (text) =>
    called || isPriceText(text) || (price !== null && isBareAmount(text, price))
      ? 'is_a_price'
      : undefined
}

/** A field that is a text per language. */
function planText(
  item: FillItem,
  kind: FillKind & { readonly key: FillItemTextKind },
  fieldKey: string,
  row: FillRow,
  options: FillOptions,
): FieldPlan {
  const shown = (shownIn(item, fieldKey).value ?? {}) as LocalizedText
  const { answers, used } = planTexts(
    row,
    kind,
    shown,
    options,
    isAttributeKey(kind.key) ? attributeRefusal(item, kind.key, options) : undefined,
  )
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
  const texts = planTexts(row, ALT, shown?.alt ?? {}, options, () => refusal)
  answers.push(...texts.answers)
  if (value === null || (!brings && texts.used.length === 0)) return { answers, writes: [] }
  const next = { ...value, alt: { ...value.alt, ...Object.fromEntries(texts.used) } }
  return { answers, writes: writesOf(planFieldSave(contextOf(item, 'image'), next)) }
}

// --- lists: allergens, and labels with tags -------------------------------------------------------

/** What the item shows in a field that is a list. */
const listIn = (item: FillItem, fieldKey: string): readonly string[] =>
  (shownIn(item, fieldKey).value as readonly string[] | null) ?? []

/**
 * The answer for a list. `replaces` also when the value of the POS gives way, whatever it says: a
 * person sees that before it happens.
 */
function listAnswer(
  cell: 'allergens' | 'labels',
  now: readonly FillListWord[],
  after: readonly FillListWord[],
  options: FillOptions,
  overPos = false,
): FillAnswer {
  const not =
    (others: readonly FillListWord[]) =>
    ({ of, word }: FillListWord) =>
      !others.some((other) => other.of === of && other.word === word)
  const goes = now.filter(not(after))
  const list = { now, after, goes }
  const same = goes.length === 0 && !after.some(not(now))
  const loses = goes.length > 0 || (overPos && now.length > 0)
  const answer = same ? 'same' : !loses ? 'new' : options.replace ? 'replaces' : 'kept'
  return { cell, answer, now: null, after: null, list }
}

/** The allergens: the words of the cell, and what the person said the others mean. */
function planAllergens(item: FillItem, row: FillRow, options: FillOptions): FieldPlan {
  const cell = 'allergens'
  const text = row.allergens
  if (text === undefined) return { answers: [], writes: [] }
  const refuse = (reason: FillRefusal): FieldPlan => ({
    answers: [{ cell, answer: 'unusable', reason }],
    writes: [],
  })
  if (!wordsFit(text)) return refuse('too_long')
  const wanted = settledAllergens(text, options.settled)
  if (wanted === null) return refuse('not_settled')
  // Every word was left out: the cell says nothing, and "no allergens" is nothing a file can say.
  if (wanted.length === 0) return { answers: [], writes: [] }
  const shown = shownIn(item, 'allergens')
  const word = (code: string): FillListWord => ({ of: 'allergens', word: code })
  const now = listIn(item, 'allergens').map(word)
  const answer = listAnswer(cell, now, wanted.map(word), options, shown.layer === 'till')
  if (!isUsed(answer)) return { answers: [answer], writes: [] }
  const context = contextOf(item, 'allergens')
  const { override, till } = context.layers
  // A choice made over a value the POS no longer has would go on hiding the one saved now.
  const left: PlannedWrite[] =
    override !== undefined && till === undefined ? [{ kind: 'clear', layer: 'override' }] : []
  return {
    answers: [answer],
    writes: [...left, ...writesOf(planFieldSave(context, wanted satisfies readonly Allergen[]))],
  }
}

/** The words of a cell of labels and tags this person may not fill in, by why. */
export function wordsRefused(
  { dietary, tags, archived, made }: LabelWords,
  may: MayFill,
): { readonly reason: FillWordsRefusal; readonly words: readonly FillListWord[] }[] {
  const named = [...tags.map(({ name }) => name), ...archived, ...made]
  return [
    {
      reason: 'dietary_not_allowed' as const,
      words: may('dietary') ? [] : dietary.map((word) => ({ of: 'dietary' as const, word })),
    },
    {
      reason: 'tags_not_allowed' as const,
      words: may('tags') ? [] : named.map((word) => ({ of: 'tags' as const, word })),
    },
    {
      reason: 'new_tags_not_allowed' as const,
      words:
        may('tags') && !may('new_tags') ? made.map((word) => ({ of: 'tags' as const, word })) : [],
    },
  ].filter(({ words }) => words.length > 0)
}

/**
 * Labels and tags: one cell, two lists, each written only by whoever may. A tag still to be made is
 * shown, and not written: `save.ts` makes it first. What the item has that no cell can name (an
 * archived tag, a tag of another venue) stays.
 */
function planLabels(
  item: FillItem,
  row: FillRow,
  options: FillOptions,
): { readonly answers: readonly FillAnswer[]; readonly writes: Record<string, PlannedWrite[]> } {
  const cell = 'labels'
  const text = row.labels
  if (text === undefined) return { answers: [], writes: {} }
  const { may, tags: known } = options
  const held = { dietary: listIn(item, 'dietary'), tags: listIn(item, 'tags') }
  const read = readLabels(text, known, held)
  const made = may('new_tags') ? read.made : []
  if (!wordsFit(text) || tagTooLong({ made })) {
    return { answers: [{ cell, answer: 'unusable', reason: 'too_long' }], writes: {} }
  }
  const answers = wordsRefused(read, may).map(
    (refused): FillAnswer => ({ cell, answer: 'unusable', ...refused }),
  )
  const dietary = may('dietary') ? read.dietary : []
  const tags = may('tags') ? read.tags : []
  // Nothing of the cell goes in: it empties no list.
  if (dietary.length + tags.length + made.length === 0) return { answers, writes: {} }

  const nameable = new Map(known.flatMap((tag) => (tag.archived ? [] : [[tag.id, tag]])))
  const stays = held.tags.filter((id) => !nameable.has(id))
  const before = held.tags.flatMap((id) => nameable.get(id) ?? [])
  const label = (word: string): FillListWord => ({ of: 'dietary', word })
  const tag = (word: string): FillListWord => ({ of: 'tags', word })
  const answer = listAnswer(
    cell,
    [
      ...(may('dietary') ? held.dietary.map(label) : []),
      ...(may('tags') ? before.map(({ name }) => tag(name)) : []),
    ],
    [...dietary.map(label), ...tags.map(({ name }) => tag(name)), ...made.map(tag)],
    options,
  )
  if (!isUsed(answer)) return { answers: [answer, ...answers], writes: {} }
  const write = (fieldKey: 'dietary' | 'tags', wanted: readonly (DietaryLabel | string)[]) => {
    const now = held[fieldKey]
    const same = now.length === wanted.length && wanted.every((one) => now.includes(one))
    return same || !may(fieldKey)
      ? []
      : [...writesOf(planFieldSave(contextOf(item, fieldKey), wanted))]
  }
  return {
    answers: [answer, ...answers],
    writes: {
      dietary: write('dietary', dietary),
      tags: write('tags', [...stays, ...tags.map(({ id }) => id)]),
    },
  }
}

// --- the names of its options ---------------------------------------------------------------------

/** An option's name, as the shared planner takes it. */
const optionContext = ({ linkedToTill, name }: FillItemOption) => ({
  definition: definitionOf('option', 'name'),
  linkedToTill,
  layers: name,
})

/** What an option or its group is called: by the POS, else as it shows. */
function calledIn(layers: LayerView, main: Locale): string | undefined {
  const pick = (value: unknown) =>
    pickLocalized(
      Object.fromEntries(
        Object.entries((value ?? {}) as LocalizedText).filter(([, text]) => text?.trim()),
      ),
      main,
    )
  return pick(layers.till?.value) ?? pick(shownText(layers))
}

/** What the options of an item are called, each with the heading of its group. */
export const optionsCalled = (
  options: readonly FillItemOption[],
  main: Locale,
): { readonly name: string | undefined; readonly group: string | undefined }[] =>
  options.map(({ name, groupName }) => ({
    name: calledIn(name, main),
    group: calledIn(groupName, main),
  }))

/** Restro's own names of an item's options in a language, as the list prints them. */
export const ownNames = (options: readonly FillItemOption[], locale: Locale): string | undefined =>
  writeNames(options.map(({ name }) => ourText(name)[locale]))

/**
 * The names of its options, a cell for each language: each goes to the option at its place, or to the
 * one a person matched it with. A cell that fits neither way is answered as such and writes nothing,
 * and no place without a name changes an option.
 */
function planOptions(
  { options = [] }: FillItem,
  row: FillRow,
  { languages, replace, matched, optionsNow }: FillOptions,
): { readonly answers: readonly FillAnswer[]; readonly fields: FillPlan['fields'] } {
  const answers: FillAnswer[] = []
  const [main = 'bg_BG'] = languages
  const ids = options.map(({ id }) => id)
  const shown = options.map(
    (option) => (shownOf(optionContext(option)).value ?? {}) as LocalizedText,
  )
  const used = options.map((): LocalizedText => ({}))
  const called = optionsCalled(options, main)
  const several = new Set(options.map(({ groupId }) => groupId)).size > 1
  const asCalled = options.map(({ groupId }, at) => ({ groupId, name: called[at]?.name }))
  for (const locale of matched === 'leave' ? [] : LOCALES) {
    const cell = optionsCell(locale)
    const text = row[cell]
    if (text === undefined) continue
    const refuse = (reason: FillRefusal) => answers.push({ cell, answer: 'unusable', reason })
    if (!languages.includes(locale)) {
      refuse('language_off')
      continue
    }
    if (options.length > FILL_LIMITS.options) {
      refuse('too_many_options')
      continue
    }
    if (!optionsFit(text)) {
      refuse('too_long')
      continue
    }
    const said = namesIn(text, asCalled, ownNames(options, locale), optionsNow)
    // Nothing but separators: an empty cell.
    if (said.names.every((name) => name === '')) continue
    const answer =
      matched === 'leave' ? undefined : matched?.find(({ language }) => language === locale)
    // An answer is about a cell whose order said nothing: where it does now, the item's options
    // are others than the person saw, and the order alone would put a name on the wrong one.
    const names =
      answer !== undefined
        ? said.kind === 'differs'
          ? matchedNames(said.names, ids, answer)
          : null
        : said.kind === 'placed'
          ? said.names
          : undefined
    if (names === undefined || names === null) {
      const equal = said.kind === 'differs' && said.places === options.length
      refuse(names === null || equal ? 'options_changed' : 'options_differ')
      continue
    }
    // The person left every name of it out.
    if (names.every((name) => name === '')) continue
    if (names.some((name) => name.length > FILL_LIMITS.nameLength)) {
      refuse('too_long')
      continue
    }
    const nowOf = (at: number) => shown[at]?.[locale]?.trim() || null
    const changes = names.flatMap((after, at) => {
      const now = nowOf(at)
      return after === '' || after === tidyName(now ?? '') ? [] : [{ at, now, after }]
    })
    if (changes.length === 0) {
      answers.push({ cell, answer: 'same', now: null, after: null })
      continue
    }
    const some = changes.some(({ now }) => now !== null)
    answers.push({
      cell,
      answer: !some ? 'new' : replace ? 'replaces' : 'kept',
      now: null,
      after: null,
      names: names.flatMap((name, at): FillOptionChange[] => {
        const now = nowOf(at)
        // A name the file gives again needs no word. A place left empty does, with what stays there.
        if (name !== '' && !changes.some((change) => change.at === at)) return []
        const { name: option, group } = called[at] ?? {}
        return [{ option, ...(several && group ? { group } : {}), now, after: name || now }]
      }),
    })
    if (some && !replace) continue
    for (const { at, after } of changes) used[at] = { ...used[at], [locale]: after }
  }
  const fields = options.flatMap((option, at) => {
    const texts = used[at] ?? {}
    if (Object.keys(texts).length === 0) return []
    const writes = writesOf(planFieldSave(optionContext(option), { ...shown[at], ...texts }))
    return writes.length === 0 ? [] : [{ fieldKey: 'name', optionId: option.id, writes }]
  })
  return { answers, fields }
}

/** One field, from the cells of the kinds that fill it in. */
function planField(
  item: FillItem,
  fieldKey: string,
  row: FillRow,
  options: FillOptions,
): FieldPlan {
  if (isAttributeKey(fieldKey)) {
    return planText(item, attributeKind(fieldKey), fieldKey, row, options)
  }
  const kind = FILL_KINDS.find(
    (one: FillKind) => one.of === item.nodeType && one.fields.includes(fieldKey),
  )
  // The names of options are fields of the options: `planOptions`.
  if (kind === undefined || kind.cell === 'options') return { answers: [], writes: [] }
  if (kind.cell === 'picture') return planImage(item, row, options)
  if (kind.cell === 'allergens') return planAllergens(item, row, options)
  if (kind.cell === 'labels') {
    // One cell for two fields: it has its one answer with the first of them.
    const { answers, writes } = planLabels(item, row, options)
    return { answers: fieldKey === kind.fields[0] ? answers : [], writes: writes[fieldKey] ?? [] }
  }
  if (kind.languages) return planText(item, kind, fieldKey, row, options)
  if (kind.cell === 'portion' || kind.cell === 'number') {
    return planValue(item, kind.key, VALUES[kind.cell], fieldKey, row, options)
  }
  throw new Error(`no way to read a cell of ${kind.key}`)
}

/**
 * The answer to every filled cell of `row` on `item`, and the writes that carry it out. A cell of
 * another kind of thing, a section's name on an item, is not read; nor is one under an attribute
 * the venue doesn't have.
 */
export function planFill(item: FillItem, row: FillRow, options: FillOptions): FillPlan {
  const named = attributesIn(row).filter((key) => options.attributes.some((one) => one.key === key))
  const planned = filledFields(item.nodeType, named).map((fieldKey) => ({
    fieldKey,
    ...planField(item, fieldKey, row, options),
  }))
  const ofOptions =
    item.nodeType === 'item' ? planOptions(item, row, options) : { answers: [], fields: [] }
  return {
    cells: [...planned.flatMap(({ answers }) => answers), ...ofOptions.answers],
    fields: [
      ...planned.flatMap(({ fieldKey, writes }) =>
        writes.length > 0 ? [{ fieldKey, writes }] : [],
      ),
      ...ofOptions.fields,
    ],
  }
}
