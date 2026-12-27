// Where a person's save goes (brief S2-06b; doc "What a save writes"): which layer, with what
// basis, and when nothing is written at all. Pure functions from the field's definition, whether
// the item is linked to a till and the stored layers to a list of planned writes; the service
// turns them into one change set for `apply()`.
//
//   builder-owned field                       -> `manual`
//   hand-made item (no till link), any field  -> `manual` (a text override left from before the
//                                                link ended moves there too)
//   linked, till-owned, overridable, and
//     the till holds a value                  -> `override`, basis = the till's current value
//     the till holds none                     -> `manual`
//   linked, price (locked) or till-owned and
//     not overridable                         -> refused: "Change this in the till"
//   flags that only make the menu more cautious (visible, for_sale) -> not edited here
//   Revert / take the till's                  -> clear the override; for a text, ours leaves both
//                                                layers in the languages given back
//
// A `localized_text` value is planned one language at a time (D24, #1381): only a language the
// person changed is written. A language the till holds is overridden, a language it lacks is ours
// (`manual`), and nothing is copied from one layer into another by accident. A translation typed
// before the till had the language stays in `manual` and still shows; keeping it writes it over the
// till's text, and taking the till's removes it from every layer of ours. A save over an existing
// override also names the languages it changed (`basisLocales`, #1378): the others keep the till's
// value they were last checked against, so "changed in the POS" stays until someone looks at them.
import {
  type ChangeSetOp,
  canonicalJson,
  FIELD_TYPES,
  type FieldDefinition,
  LOCALES,
  type Locale,
  type LocalizedText,
  overrideBasis,
} from '@restro/core'
import { EDITORLESS_FIELD_TYPES } from '@/fields/editorless-types'
import type { LayerView } from './layers'
import type { FieldAccess } from './types'

/** What the plan needs to know about a field of an item. */
export interface PlanContext {
  readonly definition: FieldDefinition
  /** The item has a till link (source `till:<integration>`), in any state. */
  readonly linkedToTill: boolean
  readonly layers: LayerView
}

/** One planned write to one layer of the field. */
export type PlannedWrite =
  | {
      readonly kind: 'set'
      readonly layer: 'manual'
      readonly value: unknown
      /** Set when the write confirms our translation in this language (#828): the same text again. */
      readonly confirmLocale?: Locale
    }
  | {
      readonly kind: 'set'
      readonly layer: 'override'
      readonly value: unknown
      /** The till's whole value; `apply()` stores it for the languages of `basisLocales`. */
      readonly basis: unknown
      /** The languages this save changed (#1378); absent when it settles the whole field. */
      readonly basisLocales?: readonly Locale[]
    }
  | { readonly kind: 'clear'; readonly layer: 'manual' | 'override' }

/** Why nothing is written. */
export type PlanRefusal =
  /** The till owns this value and it cannot be changed here. */
  | 'locked'
  /** This field is not edited by a save (it only ever gets more cautious elsewhere). */
  | 'read_only'
  /** There is no override to revert or keep. */
  | 'nothing_to_revert'
  /** An override needs the till's current value as its basis, and the till holds none. */
  | 'no_basis'

export type Plan =
  | { readonly ok: true; readonly writes: readonly PlannedWrite[] }
  | { readonly ok: false; readonly refusal: PlanRefusal }

const refuse = (refusal: PlanRefusal): Plan => ({ ok: false, refusal })
const done = (writes: readonly PlannedWrite[]): Plan => ({ ok: true, writes })

/** True if two values are the same value of the field (by the type's hash when both are valid). */
export function sameFieldValue(definition: FieldDefinition, a: unknown, b: unknown): boolean {
  const spec = FIELD_TYPES[definition.type]
  const left = spec.validate(a, definition).ok
  const right = spec.validate(b, definition).ok
  if (left && right) return spec.hash(a as never) === spec.hash(b as never)
  try {
    return canonicalJson(a) === canonicalJson(b)
  } catch {
    return false
  }
}

function isBlank(text: string | undefined): boolean {
  return text === undefined || text.trim() === ''
}

function textOf(value: unknown): LocalizedText {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as LocalizedText)
    : {}
}

function holds(text: LocalizedText, locale: Locale): boolean {
  return !isBlank(text[locale])
}

/** Per language, the text of the first layer that holds one. */
function firstText(...layers: (LayerView[keyof LayerView] | undefined)[]): LocalizedText {
  const texts = layers.map((layer) => textOf(layer?.value))
  const first: LocalizedText = {}
  for (const locale of LOCALES) {
    const text = texts.find((candidate) => holds(candidate, locale))?.[locale]
    if (text !== undefined) first[locale] = text
  }
  return first
}

/** Our text in every language staff typed one, over the till's or beside it (#1381). */
export function ourText(layers: LayerView): LocalizedText {
  return firstText(layers.override, layers.manual)
}

/** What each language shows: the text staff typed, then the till's (`source_first`, #1381). */
export function shownText(layers: LayerView): LocalizedText {
  return firstText(layers.override, layers.manual, layers.till)
}

/** Languages in the canonical order, so a planned value is the same whatever order it was built in. */
function compact(text: LocalizedText): LocalizedText {
  const out: LocalizedText = {}
  for (const locale of LOCALES) {
    const value = text[locale]
    if (value !== undefined && !isBlank(value)) out[locale] = value
  }
  return out
}

/**
 * Whether a save on this field is refused outright, and why. Flags (`all_true`) are not edited
 * from the sheet; a locked or non-overridable till value on a linked item is changed in the till.
 */
export function refusalFor(context: PlanContext): PlanRefusal | null {
  const { definition, linkedToTill } = context
  if (definition.combinator === 'all_true') return 'read_only'
  if (!linkedToTill) return null
  if (definition.combinator === 'locked') return 'locked'
  // `never_when_orderable` is treated as `never`, like write validation does.
  if (definition.owner === 'till' && definition.overridable !== 'always') return 'locked'
  return null
}

/** True if a save on this field should become an override: the till's value is there to replace. */
function overridesTill(context: PlanContext): boolean {
  const { definition, linkedToTill, layers } = context
  return (
    linkedToTill &&
    definition.owner === 'till' &&
    definition.overridable === 'always' &&
    layers.till !== undefined
  )
}

/**
 * True if a save's plan on this field depends on the till's value: an override over it, or our
 * own value when the till holds none. A save from a sheet that showed another till value is then
 * refused before planning, so no edit is weighed against a till value the person never saw (#1165).
 */
export function planReadsTill(context: PlanContext): boolean {
  const { definition, linkedToTill } = context
  return (
    refusalFor(context) === null &&
    linkedToTill &&
    definition.owner === 'till' &&
    definition.overridable === 'always'
  )
}

/** The writes that set the manual layer of a localized field to `next`. */
function manualWrites(layers: LayerView, next: LocalizedText): PlannedWrite[] {
  const value = compact(next)
  const existing = layers.manual
  if (Object.keys(value).length === 0) {
    return existing ? [{ kind: 'clear', layer: 'manual' }] : []
  }
  if (existing && canonicalJson(compact(textOf(existing.value))) === canonicalJson(value)) return []
  return [{ kind: 'set', layer: 'manual', value }]
}

/**
 * The writes that set the override of a localized field to `next`, over the till's value of today
 * in the languages `changed`; one the override neither held nor holds is not its business. Nothing
 * when neither our text nor the reference would change. When the till has lost its value there is
 * nothing to compare with: the stored reference stays.
 */
function overrideWrites(
  layers: LayerView,
  next: LocalizedText,
  changed: readonly Locale[],
): PlannedWrite[] {
  const value = compact(next)
  const { override: existing, till } = layers
  if (Object.keys(value).length === 0) {
    return existing ? [{ kind: 'clear', layer: 'override' }] : []
  }
  if (!existing) return [{ kind: 'set', layer: 'override', value, basis: till?.value }]
  const before = textOf(existing.value)
  const concerned = changed.filter((locale) => holds(before, locale) || holds(value, locale))
  const basisLocales = till ? concerned : []
  const basis = till ? till.value : (existing.basis ?? {})
  const reference = overrideBasis({
    type: 'localized_text',
    stored: existing.basis,
    seen: basis,
    locales: basisLocales,
  })
  if (
    canonicalJson(compact(before)) === canonicalJson(value) &&
    canonicalJson(textOf(reference)) === canonicalJson(textOf(existing.basis))
  ) {
    return []
  }
  return [{ kind: 'set', layer: 'override', value, basis, basisLocales }]
}

/**
 * The writes that set both our layers of a localized field, after the languages `changed`. An item
 * without a till link takes no override (`not_linked`): what is left of one from before moves into
 * the manual layer, over the older text there, and shows as it did.
 */
function ourWrites(
  context: PlanContext,
  override: LocalizedText,
  manual: LocalizedText,
  changed: readonly Locale[],
): PlannedWrite[] {
  const { layers, linkedToTill } = context
  if (changed.length === 0) return []
  if (linkedToTill) {
    return [...overrideWrites(layers, override, changed), ...manualWrites(layers, manual)]
  }
  return [
    ...(layers.override ? [{ kind: 'clear', layer: 'override' } as const] : []),
    ...manualWrites(layers, { ...manual, ...compact(override) }),
  ]
}

/**
 * A localized value edited as a whole (the Details tab's editor, or one language of it from the
 * Translations grid). Only the languages whose text differs from what shows are written (#1381).
 */
function planLocalizedSave(context: PlanContext, edited: LocalizedText): Plan {
  const { layers } = context
  const shown = shownText(layers)
  const overTill = overridesTill(context)
  const tillText = textOf(layers.till?.value)
  const overrideNext: LocalizedText = { ...textOf(layers.override?.value) }
  const manualNext: LocalizedText = { ...textOf(layers.manual?.value) }
  const changed: Locale[] = []
  for (const locale of LOCALES) {
    const wanted = isBlank(edited[locale]) ? undefined : edited[locale]
    if (wanted === shown[locale]) continue
    changed.push(locale)
    if (
      overTill &&
      holds(tillText, locale) &&
      wanted !== undefined &&
      wanted !== tillText[locale]
    ) {
      // Ours goes over the till's text. An older translation of ours stays under it, unseen, and
      // leaves with it when the language is given back (`planRevert`).
      overrideNext[locale] = wanted
      continue
    }
    // Emptied, or the till's own words: the language is the till's again. Any other text is ours in
    // a language the till lacks: a translation, saved to the manual layer (D24).
    delete overrideNext[locale]
    if (wanted === undefined || (overTill && holds(tillText, locale))) delete manualNext[locale]
    else manualNext[locale] = wanted
  }
  // Also where the till lost its value since: a language changed there leaves the override, which
  // would otherwise go on hiding the text just typed.
  return done(ourWrites(context, overrideNext, manualNext, changed))
}

/** A value of any other type edited as a whole. */
function planPlainSave(context: PlanContext, edited: unknown | undefined): Plan {
  const { definition, layers } = context
  if (overridesTill(context)) {
    const basis = layers.till?.value
    if (edited === undefined) {
      return done(layers.override ? [{ kind: 'clear', layer: 'override' }] : [])
    }
    // Saying what the till says is no override (except a `must_agree` field, where choosing its
    // value is the way to settle a disagreement with our own).
    if (definition.combinator !== 'must_agree' && sameFieldValue(definition, edited, basis)) {
      return done(layers.override ? [{ kind: 'clear', layer: 'override' }] : [])
    }
    return done([{ kind: 'set', layer: 'override', value: edited, basis }])
  }
  if (edited === undefined) {
    return done(layers.manual ? [{ kind: 'clear', layer: 'manual' }] : [])
  }
  return done([{ kind: 'set', layer: 'manual', value: edited }])
}

/**
 * The writes for saving `edited` (the whole value of the field as the editor holds it;
 * `undefined` = the person cleared it).
 */
export function planFieldSave(context: PlanContext, edited: unknown | undefined): Plan {
  const refusal = refusalFor(context)
  if (refusal !== null) return refuse(refusal)
  if (context.definition.type === 'localized_text') {
    return planLocalizedSave(context, textOf(edited))
  }
  return planPlainSave(context, edited)
}

/**
 * Revert, or take the till's value instead of ours: remove the override so the till shows. For a
 * text, in the language `locale` or in every one when none is named, and an older translation of
 * ours goes with it, so it cannot come back in the till's place. A translation alone, in a language
 * the till lacks, is never removed here (#1381).
 */
export function planRevert(context: PlanContext, locale?: Locale): Plan {
  const { definition, layers, linkedToTill } = context
  if (definition.type !== 'localized_text') {
    if (!layers.override) return refuse('nothing_to_revert')
    return done([{ kind: 'clear', layer: 'override' }])
  }
  const tillText = textOf(layers.till?.value)
  const overrideNext: LocalizedText = { ...textOf(layers.override?.value) }
  const manualNext: LocalizedText = { ...textOf(layers.manual?.value) }
  const given: Locale[] = []
  for (const candidate of locale === undefined ? LOCALES : [locale]) {
    const overridden = holds(overrideNext, candidate)
    // Without a till link, what is under the override is the copy of the till's text: it stays.
    const translated =
      holds(manualNext, candidate) && (holds(tillText, candidate) || (overridden && linkedToTill))
    if (!overridden && !translated) continue
    given.push(candidate)
    delete overrideNext[candidate]
    if (translated) delete manualNext[candidate]
  }
  if (given.length === 0) return refuse('nothing_to_revert')
  return done(ourWrites(context, overrideNext, manualNext, given))
}

/**
 * Keep ours although the till changed: its current value is the new reference. For a text, in the
 * language `locale` or in every one when none is named; a translation of ours the till has a text
 * for since goes into the override, the one layer that stores what the till said (#1381).
 */
export function planKeepOverride(context: PlanContext, locale?: Locale): Plan {
  const { definition, layers } = context
  const { override, till } = layers
  if (definition.type !== 'localized_text') {
    if (!override) return refuse('nothing_to_revert')
    if (!till) return refuse('no_basis')
    return done([{ kind: 'set', layer: 'override', value: override.value, basis: till.value }])
  }
  const ours = ourText(layers)
  const value: LocalizedText = { ...textOf(override?.value) }
  const kept = (locale === undefined ? LOCALES : [locale]).filter(
    (candidate) =>
      holds(ours, candidate) && (holds(value, candidate) || holds(textOf(till?.value), candidate)),
  )
  if (kept.length === 0) return refuse('nothing_to_revert')
  if (!till) return refuse('no_basis')
  for (const candidate of kept) value[candidate] = ours[candidate]
  return done([
    {
      kind: 'set',
      layer: 'override',
      value: compact(value),
      basis: till.value,
      ...(locale === undefined ? {} : { basisLocales: [locale] }),
    },
  ])
}

/**
 * True if the name guests read in this language is the till's own, not one typed here: the item
 * panel says so beside it. Typing over it is a rename like any other (#1381).
 */
export function heldByTill(context: PlanContext, locale: Locale): boolean {
  const { definition, layers } = context
  return (
    definition.key === 'name' &&
    definition.owner === 'till' &&
    holds(textOf(layers.till?.value), locale) &&
    !holds(ourText(layers), locale)
  )
}

/**
 * Confirms our translation in one language, flagged for review because the till's text changed
 * after it was written (D24, #828): the manual layer again with `text`, the text the person saw,
 * in that language. `apply()` refuses it unless that is the stored value and the language is
 * flagged, so a translation someone changed in the meantime is never confirmed unseen.
 */
export function planConfirmTranslation(context: PlanContext, locale: Locale, text: string): Plan {
  const { definition, layers } = context
  if (definition.type !== 'localized_text') return refuse('read_only')
  return done([
    {
      kind: 'set',
      layer: 'manual',
      value: { ...textOf(layers.manual?.value), [locale]: text },
      confirmLocale: locale,
    },
  ])
}

/** How a field is edited from the sheet, from its definition and what the resolver found. */
export function fieldAccess(
  context: PlanContext,
  resolved: { readonly value: unknown; readonly layer: string | null } | undefined,
): FieldAccess {
  const { definition } = context
  if (definition.type === 'image') return { kind: 'media' }
  // No editor built for this type: its value shows, with no pencil and no note.
  if (EDITORLESS_FIELD_TYPES.has(definition.type)) return { kind: 'display' }
  if (definition.combinator === 'all_true') {
    // A flag the till says false for (hidden, off sale) is the till's call; ours only add to it.
    if (resolved?.value === false && resolved.layer === 'till') {
      return { kind: 'readonly', reason: 'till_decides' }
    }
    return {
      kind: 'readonly',
      reason: definition.key === 'for_sale' ? 'sold_out_control' : 'composer_toggle',
    }
  }
  if (refusalFor(context) === 'locked') return { kind: 'readonly', reason: 'locked_to_till' }
  return { kind: 'edit' }
}

/** The layers as they stand after a planned write: what the next edit of the field starts from. */
export function layersAfter(
  definition: FieldDefinition,
  layers: LayerView,
  write: PlannedWrite,
): LayerView {
  if (write.kind === 'clear') {
    const { [write.layer]: _cleared, ...rest } = layers
    return rest
  }
  const current = layers[write.layer]
  const basis =
    write.layer === 'manual'
      ? null
      : write.basisLocales === undefined
        ? write.basis
        : overrideBasis({
            type: definition.type,
            stored: current?.basis ?? null,
            seen: write.basis,
            locales: write.basisLocales,
          })
  return {
    ...layers,
    [write.layer]: {
      value: write.value,
      basis,
      scope: 'master',
      observedAt: current?.observedAt ?? new Date().toISOString(),
    },
  }
}

/** One layer of one field as it was before a save and as the save left it. */
export interface UndoStep {
  readonly fieldKey: string
  readonly layer: 'manual' | 'override'
  /** The value before the save; null = the layer held none. */
  readonly before: unknown | null
  /** An override's basis before the save. */
  readonly beforeBasis: unknown | null
  /** The value the save left; null = it cleared the layer. */
  readonly after: unknown | null
}

/**
 * The ops that put one layer of a node back as it was, an override with the reference to the till's
 * value it had; each expects what the save left. `till` is what the till holds now. Null where a
 * stored value is none of the field's type.
 */
export function undoOps(
  definition: FieldDefinition,
  nodeId: string,
  till: unknown | null,
  step: UndoStep,
): ChangeSetOp[] | null {
  const { fieldKey, layer } = step
  const target = {
    node: { id: nodeId as `nd_${string}` },
    fieldKey,
    layer,
    scope: 'master' as const,
  }
  const expected = { expected: step.after as never }
  if (step.before === null) return [{ op: 'clearField', ...target, ...expected }]
  const set = { op: 'setField' as const, ...target, value: step.before as never }
  const spec = FIELD_TYPES[definition.type]
  if (!spec.validate(step.before, definition).ok) return null
  if (layer === 'manual') return [{ ...set, ...expected }]
  const basis = step.beforeBasis ?? till
  if (!spec.validate(basis, definition).ok) return null
  if (till === null) {
    // apply() takes `expected` over a value the POS no longer holds only with no language named,
    // and then keeps the reference of a row that is there. So a row the save left is cleared
    // first, and the earlier reference goes in with the earlier value.
    return step.after === null
      ? [{ ...set, basis: basis as never, basisLocales: [], ...expected }]
      : [
          { op: 'clearField', ...target, ...expected },
          { ...set, basis: basis as never },
        ]
  }
  if (sameFieldValue(definition, basis, till)) {
    return [{ ...set, basis: basis as never, ...expected }]
  }
  return [
    { ...set, basis: till as never, ...expected },
    { ...set, basis: basis as never },
  ]
}
