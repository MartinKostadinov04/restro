// "Fill in from a file" (D208), Save and Undo: what the rows of a batch write, and what became of
// each. The browser sends the rows, never a write: each is planned again here (`./plan`), over what
// its item holds under core's document lock (`writeEnrichment` calls back). Plain functions of a
// database pool; `actions.ts` wraps them. An answer names our ids and the list's own keys only.

import {
  type Actor,
  type AttributeKey,
  attributeKind,
  FILL_KINDS,
  type FieldDefinition,
  type FillKind,
  fillKindOf,
  findAttributeByName,
  isAttributeKey,
  itemOptions,
  LOCALES,
  type LocalizedText,
  type NodeId,
} from '@restro/core'
import type { AttributeMadeResult, Authority, TagsMadeResult } from '@restro/core/apply'
import {
  type EnrichmentChange,
  type EnrichmentError,
  type EnrichmentHeld,
  type EnrichmentLeftOut,
  MAX_ENRICHMENT_ITEMS,
  startEnrichmentRun,
  writeEnrichment,
} from '@restro/core/apply'

import { rowsOnOneItem } from '@/fill/match'
import { namesOptions } from '@/fill/options'
import {
  attributesIn,
  FILL_LIMITS,
  type FillAttribute,
  type FillCell,
  type FillTag,
} from '@/fill/rows'
import { readLabels, unsettled } from '@/fill/words'
import { loadedValues } from '../item-sheet/layers'
import { sameFieldValue } from '../item-sheet/plan'
import { opsFor } from '../item-sheet/service'
import type { SheetLoadedValues } from '../item-sheet/types'
import { definitionOf, type FillNodeType, fillItemOf, planFill, wordsRefused } from './plan'
import {
  allowedCells,
  type FillAttributesRefusal,
  type FillLoadedOption,
  type FillMenu,
  type FillRowInput,
  type FillScope,
  itemOfRow,
  loadedOptions,
  type MayFill,
  previewRows,
  typeOnMenu,
  withNewAttributes,
} from './service'

/** A row as Save takes it: with what the preview showed of its item, and a picture that is up. */
export interface FillSaveRow extends Omit<FillRowInput, 'asset'> {
  readonly asset?: Exclude<FillRowInput['asset'], 'pending'>
  /**
   * What each field held in the preview, by its key: a row that no longer finds it, or doesn't say,
   * writes nothing.
   */
  readonly loaded: Readonly<Partial<Record<string, SheetLoadedValues>>>
  /** The options it showed, when the row names them: with others, or changed, it writes nothing. */
  readonly options?: readonly FillLoadedOption[] | undefined
}

/** Why a row wrote nothing. */
export type FillLeftOut =
  | EnrichmentLeftOut
  /** The item the person chose is not on this menu. */
  | 'not_on_menu'
  /** No item was chosen for the row, and its cells do not name one for certain. */
  | 'not_chosen'
  /** Another row of the batch is about the same item: neither is written. */
  | 'two_rows'

/** What was really written for a row. */
export type FillRowResult =
  /** `written`: the cells that changed the item, now or by an earlier send of the same batch. */
  | {
      readonly kind: 'saved'
      readonly itemId: string
      readonly written: readonly FillCell[]
      /** Something of the row was left out, because the person may not change it. */
      readonly notAllowed?: true
      /** Words of the row that name an archived tag: left out, as it was archived by now. */
      readonly archivedTags?: readonly string[]
    }
  /** The item holds all of it already, or none of it can be used. */
  | {
      readonly kind: 'unchanged'
      readonly itemId: string
      readonly notAllowed?: true
      readonly archivedTags?: readonly string[]
    }
  | { readonly kind: 'left_out'; readonly itemId: string | null; readonly reason: FillLeftOut }

type Refused = { readonly ok: false; readonly error: EnrichmentError }

/** An attribute an upload asked for, as the venue has it now. */
export interface FillAttributeMade {
  /** The key the browser made up for it. */
  readonly asked: AttributeKey
  /** Its own, which the cells of the rows name from now on. */
  readonly key: AttributeKey
  /** This upload made it; false = it was there: the same upload sent again, or somebody else's. */
  readonly made: boolean
}

/**
 * Opens the run of an upload, over those of `itemIds` that are on the menu, and makes the attributes
 * the upload asks for: they are there before any item is written. One that is there by now under the
 * same name is used when the same people see it, and `name_taken` otherwise: a text meant for staff
 * never goes under an attribute guests see. So is a name that by now belongs to one attribute with
 * another name of the same upload.
 */
export async function startFillRun(
  { pool, tenantId, venueId, menuId }: FillScope,
  menu: FillMenu,
  {
    itemIds,
    actor,
    attributes,
    may,
    makeAttribute,
  }: {
    readonly itemIds: readonly string[]
    readonly actor: Actor
    readonly attributes: readonly FillAttribute[]
    readonly may: MayFill
    /** Finds or makes one of the venue's attributes by its name, as somebody who may. */
    readonly makeAttribute: (
      attribute: Pick<FillAttribute, 'label' | 'guestsSee'>,
    ) => Promise<AttributeMadeResult>
  },
  authority: Authority<'fill'>,
): Promise<
  | {
      readonly ok: true
      readonly runId: string
      readonly attributes: readonly FillAttributeMade[]
    }
  | { readonly ok: false; readonly error: EnrichmentError | FillAttributesRefusal }
> {
  // As if the venue had none: a name that is taken by now is looked at below.
  const checked = withNewAttributes({ ...menu, attributes: [] }, attributes, may)
  if (!checked.ok) return checked
  const asked = checked.menu.attributes
  const there = asked.map(({ label }) => findAttributeByName(menu.attributes, label))
  const usable = (found: FillAttribute | undefined, at: number) =>
    found === undefined || found.guestsSee === asked[at]?.guestsSee
  const found = there.flatMap((one) => (one === undefined ? [] : [one.key]))
  if (!there.every(usable) || new Set(found).size < found.length) {
    return { ok: false, error: 'name_taken' }
  }
  const onMenu = new Set<string>([...menu.items, ...menu.menuSections].map(({ id }) => id))
  const ours = itemIds.filter((id) => onMenu.has(id))
  const sections = new Set<string>(menu.menuSections.map(({ id }) => id))
  const ofSections = ours.filter((id) => sections.has(id)).length
  if (ofSections > MAX_ENRICHMENT_ITEMS || ours.length - ofSections > MAX_ENRICHMENT_ITEMS) {
    return { ok: false, error: 'invalid_input' }
  }
  const run = await startEnrichmentRun(
    pool,
    tenantId,
    { venueId, menuId, itemIds: ours, actor },
    authority,
  )
  if (!run.ok) return run
  const answers: FillAttributeMade[] = []
  for (const [at, { key, label, guestsSee }] of asked.entries()) {
    const answer = await makeAttribute({ label, guestsSee })
    if (!answer.ok) return { ok: false, error: 'invalid_input' }
    // Somebody may have made one since the menu was read.
    const { attribute, made } = answer
    if (!usable(attribute, at) || answers.some((one) => one.key === attribute.key)) {
      return { ok: false, error: 'name_taken' }
    }
    answers.push({ asked: key, key: attribute.key, made })
  }
  return { ok: true, runId: run.runId, attributes: answers }
}

/** The names of the tags to be made for the rows that would put them on an item, each once. */
function newTags(menu: FillMenu, rows: readonly FillSaveRow[], may: MayFill): string[] {
  if (!may('new_tags')) return []
  const used = previewRows(menu, rows, may).flatMap((row) =>
    row.kind === 'left_out' ? [] : row.cells.filter(({ cell }) => cell === 'labels'),
  )
  const known = new Set(menu.tags.map(({ name }) => name))
  return [
    ...new Set(
      used.flatMap((cell) =>
        cell.answer === 'new' || cell.answer === 'replaces'
          ? (cell.list?.after ?? []).flatMap(({ of, word }) =>
              of === 'tags' && !known.has(word) ? [word] : [],
            )
          : [],
      ),
    ),
  ]
}

/**
 * Saves a batch of rows, item by item in their order: one left out does not stop the others. What the
 * person may not fill in is taken out here, before core is asked, so the rest of its row goes in.
 * Rows with words of allergens nobody settled are refused, and their whole batch with them, and so is
 * a batch with too many new tags. The venue's new tags are made first, or nothing is written.
 */
export async function saveFillRows(
  { pool, tenantId, venueId, menuId }: FillScope,
  menu: FillMenu,
  {
    runId,
    actor,
    rows,
    may,
    makeTags,
  }: {
    runId: string
    actor: Actor
    rows: readonly FillSaveRow[]
    may: MayFill
    /** Finds or makes the venue's tags by their names, as somebody who may add to them. */
    makeTags: (names: readonly string[]) => Promise<TagsMadeResult>
  },
  authority: Authority<'fill'>,
): Promise<{ readonly ok: true; readonly rows: readonly FillRowResult[] } | Refused> {
  if (rows.some((row) => unsettled(row, may))) return { ok: false, error: 'invalid_input' }
  const choices = rows.map((row) => itemOfRow(menu, row))
  // A suggestion counts only when the person chose it, and then the row carries the item's id.
  const itemIds = choices.map((choice) =>
    choice.kind === 'chosen' || choice.kind === 'matched' ? choice.itemId : null,
  )
  const twice = new Set(rowsOnOneItem(itemIds).flat())
  const wanted = newTags(
    menu,
    rows.filter((_, place) => itemIds[place] !== null && !twice.has(place)),
    may,
  )
  if (wanted.length > FILL_LIMITS.newTags) return { ok: false, error: 'invalid_input' }
  let { tags } = menu
  if (wanted.length > 0) {
    const made = await makeTags(wanted)
    if (!made.ok) return { ok: false, error: 'invalid_input' }
    tags = withMade(tags, wanted, made.tags)
  }
  const results: FillRowResult[] = []
  for (const [place, row] of rows.entries()) {
    const itemId = itemIds[place] ?? null
    const leftOut = (reason: FillLeftOut) => results.push({ kind: 'left_out', itemId, reason })
    if (itemId === null) {
      const choice = choices[place]
      const gone = choice?.kind === 'left_out' && choice.reason === 'not_on_menu'
      leftOut(gone ? 'not_on_menu' : 'not_chosen')
      continue
    }
    if (twice.has(place)) {
      leftOut('two_rows')
      continue
    }
    const { cells, refused } = allowedCells(row.cells, may, menu)
    const nodeType = typeOnMenu(menu, itemId) ?? 'item'
    const answer = await writeEnrichment(
      pool,
      tenantId,
      { venueId, menuId, runId, itemId: itemId as NodeId, actor },
      authority,
      (held) => planRow({ ...menu, tags }, { itemId, nodeType }, { ...row, cells }, held, may),
    )
    if (!answer.ok) return { ok: false, error: answer.error }
    const { outcome } = answer
    if (outcome.kind === 'left_out') {
      leftOut(outcome.reason)
      continue
    }
    // Core takes out what it refuses too: an item can be on the menus of two venues.
    const read = readLabels(cells.labels ?? '', tags, { dietary: [], tags: [] })
    const notAllowed =
      refused.length + wordsRefused(read, may).length > 0 ||
      ('notAllowed' in outcome && outcome.notAllowed)
        ? ({ notAllowed: true } as const)
        : {}
    const { archived } = read
    const note = {
      ...notAllowed,
      ...(archived.length > 0 && may('tags') ? { archivedTags: archived } : {}),
    }
    if (outcome.kind === 'unchanged') {
      results.push({ kind: 'unchanged', itemId, ...note })
      continue
    }
    // One text may have left two layers of ours at once: its cell is named once.
    const written = [
      ...new Set(
        outcome.changes.flatMap((one) => cellsOf(one.nodeId === itemId ? nodeType : 'option', one)),
      ),
    ]
    results.push({ kind: 'saved', itemId, written, ...note })
  }
  return { ok: true, rows: results }
}

/** The venue's tags with those just made, or found since the menu was read, by the names asked for. */
function withMade(
  tags: readonly FillTag[],
  wanted: readonly string[],
  made: Extract<TagsMadeResult, { ok: true }>['tags'],
): FillTag[] {
  const all = new Map(tags.map((tag) => [tag.id, tag]))
  for (const [at, { id, archived }] of made.entries()) {
    const name = wanted[at] ?? ''
    const { names = [] } = all.get(id) ?? {}
    all.set(id, { id, name, names: [...names, name], archived })
  }
  return [...all.values()]
}

/**
 * The writes of a row on its item, over what the item holds now. Null when a field the row has a
 * cell for holds something else than the preview showed, in any layer: the POS's value counts, for
 * a text it sent since is one the person never saw.
 */
function planRow(
  menu: FillMenu,
  { itemId, nodeType }: { readonly itemId: string; readonly nodeType: FillNodeType },
  row: FillSaveRow,
  held: EnrichmentHeld,
  may: MayFill,
) {
  const { cells, loaded, replace, asset = null, settled = [], matched, optionsNow } = row
  const { venueScope, languages, tags, attributes } = menu
  const filled = new Set(
    Object.keys(cells).flatMap((cell) => {
      const kind = fillKindOf(cell)?.kind
      return kind?.of === nodeType ? kind.fields : []
    }),
  )
  for (const fieldKey of filled) {
    const seen = loaded[fieldKey]
    if (seen === undefined || !sameLoaded(held, { itemId, nodeType }, fieldKey, seen)) return null
  }
  const options = itemOptions(held).get(itemId as NodeId) ?? []
  // By their place a name goes to an option, so these are still the same ones, in the same order.
  // Of an item with too many the preview sent none, and the plan writes none of their names.
  const tooMany = row.options === undefined && options.length > FILL_LIMITS.options
  const named = matched !== 'leave' && namesOptions(cells) && !tooMany
  if (named && !sameLoadedOptions(row.options, loadedOptions(held, options))) return null
  const item = fillItemOf(held, nodeType, itemId, venueScope, options, attributesIn(cells))
  const { fields } = planFill(item, cells, {
    languages,
    replace,
    asset,
    settled,
    matched,
    optionsNow,
    tags,
    attributes,
    may,
  })
  return fields.flatMap(({ fieldKey, optionId, writes }) =>
    optionId === undefined
      ? opsFor(itemId, fieldKey, writes, loaded[fieldKey])
      : opsFor(optionId, fieldKey, writes, row.options?.find(({ id }) => id === optionId)?.name),
  )
}

/** Whether an item has the options the preview showed, each in its place and called as it was. */
function sameLoadedOptions(
  seen: readonly FillLoadedOption[] | undefined,
  now: readonly FillLoadedOption[],
): boolean {
  const definition = definitionOf('option', 'name')
  return (
    seen !== undefined &&
    seen.length === now.length &&
    now.every(({ id, groupId, name }, at) => {
      const before = seen[at]
      return (
        before?.id === id && before.groupId === groupId && sameValues(definition, before.name, name)
      )
    })
  )
}

function sameLoaded(
  held: EnrichmentHeld,
  { itemId, nodeType }: { readonly itemId: string; readonly nodeType: FillNodeType },
  fieldKey: string,
  loaded: SheetLoadedValues,
): boolean {
  return sameValues(definitionOf(nodeType, fieldKey), loaded, loadedValues(held, itemId, fieldKey))
}

const sameValues = (
  definition: FieldDefinition,
  seen: SheetLoadedValues,
  now: SheetLoadedValues,
): boolean =>
  (['manual', 'override', 'till'] as const).every((layer) =>
    sameFieldValue(definition, seen[layer], now[layer]),
  )

type FillCellKind = (typeof FILL_KINDS)[number]['key'] | AttributeKey

/** The cells one change of the changelog stands for. */
function cellsOf(
  nodeType: FillNodeType | 'option',
  { fieldKey, oldValue, newValue }: EnrichmentChange,
): FillCell[] {
  const kinds: readonly (FillKind & { readonly key: FillCellKind })[] = isAttributeKey(fieldKey)
    ? [attributeKind(fieldKey)]
    : FILL_KINDS.filter((kind: FillKind) => kind.of === nodeType && kind.fields.includes(fieldKey))
  const [was, is] = [oldValue, newValue] as ({ asset_id: string; alt: LocalizedText } | null)[]
  return kinds.flatMap((kind): FillCell[] => {
    if (!kind.languages) {
      const samePicture = kind.key === 'picture' && was?.asset_id === is?.asset_id
      return samePicture ? [] : [kind.key as FillCell]
    }
    const [before, after] = (
      kind.key === 'alt' ? [was?.alt ?? {}, is?.alt ?? {}] : [oldValue ?? {}, newValue ?? {}]
    ) as [LocalizedText, LocalizedText]
    return LOCALES.filter((locale) => before[locale] !== after[locale]).map(
      (locale) => `${kind.key}.${locale}` as FillCell,
    )
  })
}
