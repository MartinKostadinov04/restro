// "Fill in from a file" (D208), Save and Undo: what the rows of a batch write, and what became of
// each. The browser sends the rows, never a write: each is planned again here (`./plan`), over what
// its item holds under core's document lock (`writeEnrichment` calls back). Plain functions of a
// database pool; `actions.ts` wraps them. An answer names our ids and the list's own keys only.

import {
  type Actor,
  findField,
  LOCALES,
  type LocalizedText,
  type NodeId,
  VENUE_MENU_TEMPLATE,
} from '@restro/core'
import type { Authority } from '@restro/core/apply'
import {
  type EnrichmentChange,
  type EnrichmentError,
  type EnrichmentHeld,
  type EnrichmentLeftOut,
  startEnrichmentRun,
  writeEnrichment,
} from '@restro/core/apply'

import { rowsOnOneItem } from '@/fill/match'
import type { FillCell } from '@/fill/rows'
import { loadedValues } from '../item-sheet/layers'
import { sameFieldValue } from '../item-sheet/plan'
import { opsFor } from '../item-sheet/service'
import type { SheetLoadedValues } from '../item-sheet/types'
import { FILL_FIELDS, type FillField, fillItemOf, planFill } from './plan'
import { type FillMenu, type FillRowInput, type FillScope, itemOfRow } from './service'

/** A row as Save takes it: with what the preview showed of its item, and a picture that is up. */
export interface FillSaveRow extends Omit<FillRowInput, 'asset'> {
  readonly asset?: Exclude<FillRowInput['asset'], 'pending'>
  /** What each field held in the preview: a row that no longer finds it writes nothing. */
  readonly loaded: Readonly<Record<FillField, SheetLoadedValues>>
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
  | { readonly kind: 'saved'; readonly itemId: string; readonly written: readonly FillCell[] }
  /** The item holds all of it already, or none of it can be used. */
  | { readonly kind: 'unchanged'; readonly itemId: string }
  | { readonly kind: 'left_out'; readonly itemId: string | null; readonly reason: FillLeftOut }

type Refused = { readonly ok: false; readonly error: EnrichmentError }

/** Opens the run of an upload, over those of `itemIds` that are on the menu. */
export async function startFillRun(
  { pool, tenantId, venueId, menuId }: FillScope,
  menu: FillMenu,
  { itemIds, actor }: { readonly itemIds: readonly string[]; readonly actor: Actor },
  authority: Authority<'fill'>,
): Promise<{ readonly ok: true; readonly runId: string } | Refused> {
  const onMenu = new Set<string>(menu.items.map((item) => item.id))
  const ours = itemIds.filter((id) => onMenu.has(id))
  return startEnrichmentRun(pool, tenantId, { venueId, menuId, itemIds: ours, actor }, authority)
}

/** Saves a batch of rows, item by item in their order: one left out does not stop the others. */
export async function saveFillRows(
  { pool, tenantId, venueId, menuId }: FillScope,
  menu: FillMenu,
  { runId, actor, rows }: { runId: string; actor: Actor; rows: readonly FillSaveRow[] },
  authority: Authority<'fill'>,
): Promise<{ readonly ok: true; readonly rows: readonly FillRowResult[] } | Refused> {
  const choices = rows.map((row) => itemOfRow(menu, row))
  // A suggestion counts only when the person chose it, and then the row carries the item's id.
  const itemIds = choices.map((choice) =>
    choice.kind === 'chosen' || choice.kind === 'matched' ? choice.itemId : null,
  )
  const twice = new Set(rowsOnOneItem(itemIds).flat())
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
    const answer = await writeEnrichment(
      pool,
      tenantId,
      { venueId, menuId, runId, itemId: itemId as NodeId, actor },
      authority,
      (held) => planRow(menu, itemId, row, held),
    )
    if (!answer.ok) return { ok: false, error: answer.error }
    const { outcome } = answer
    if (outcome.kind === 'left_out') leftOut(outcome.reason)
    else if (outcome.kind === 'unchanged') results.push({ kind: 'unchanged', itemId })
    else {
      // One text may have left two layers of ours at once: its cell is named once.
      const written = [...new Set(outcome.changes.flatMap(cellsOf))]
      results.push({ kind: 'saved', itemId, written })
    }
  }
  return { ok: true, rows: results }
}

/** The field a cell of a row fills in; null for the cells that only find the item. */
function fieldOf(cell: string): FillField | null {
  if (cell.startsWith('description.')) return 'description'
  if (cell === 'portion') return 'portion'
  return cell === 'picture' || cell.startsWith('alt.') ? 'image' : null
}

/**
 * The writes of a row on its item, over what the item holds now. Null when a field the row has a
 * cell for holds something else than the preview showed, in any layer: the POS's value counts, for
 * a text it sent since is one the person never saw.
 */
function planRow(menu: FillMenu, itemId: string, row: FillSaveRow, held: EnrichmentHeld) {
  const { cells, loaded, replace, asset = null } = row
  const { venueScope, languages } = menu
  const filled = new Set(Object.keys(cells).map(fieldOf))
  for (const fieldKey of FILL_FIELDS) {
    if (filled.has(fieldKey) && !sameLoaded(held, itemId, fieldKey, loaded[fieldKey])) return null
  }
  const { fields } = planFill(fillItemOf(held, itemId, venueScope), cells, {
    languages,
    replace,
    asset,
  })
  return fields.flatMap(({ fieldKey, writes }) =>
    opsFor(itemId, fieldKey, writes, loaded[fieldKey]),
  )
}

function sameLoaded(
  held: EnrichmentHeld,
  itemId: string,
  fieldKey: FillField,
  loaded: SheetLoadedValues,
): boolean {
  const definition = findField(VENUE_MENU_TEMPLATE, 'item', fieldKey)
  if (definition === undefined) return false
  const now = loadedValues(held, itemId, fieldKey)
  return (['manual', 'override', 'till'] as const).every((layer) =>
    sameFieldValue(definition, loaded[layer], now[layer]),
  )
}

/** The cells one change of the changelog stands for. */
function cellsOf({ fieldKey, oldValue, newValue }: EnrichmentChange): FillCell[] {
  const changed = (prefix: 'description' | 'alt', before: unknown, after: unknown): FillCell[] => {
    const [was, is] = [(before ?? {}) as LocalizedText, (after ?? {}) as LocalizedText]
    return LOCALES.filter((locale) => was[locale] !== is[locale]).map(
      (locale) => `${prefix}.${locale}` as const,
    )
  }
  if (fieldKey === 'description') return changed('description', oldValue, newValue)
  if (fieldKey === 'portion') return ['portion']
  const [was, is] = [oldValue, newValue] as ({ asset_id: string; alt: LocalizedText } | null)[]
  return [
    ...(was?.asset_id === is?.asset_id ? [] : (['picture'] as const)),
    ...changed('alt', was?.alt, is?.alt),
  ]
}
