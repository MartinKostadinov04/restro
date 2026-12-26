// What a switch shows (#1365, D217): whether guests see the thing now, and when something other
// than the owner's own choice keeps it off, the one reason. And the sections the POS dropped,
// which fold away. Pure. Whether the thing's own data lets guests see it is the resolver's answer
// (`ownShown`), never worked out here; this only says why not.

import type { NodeId } from '@restro/core'

import { childIdsOf, descendantsOf, flattenSections } from './tree'
import type { ComposerIssue, ComposerItem, ComposerView } from './view-model'

/** The till no longer lists the node: its link is missing or deleted. */
const isLinkIssue = (issue: ComposerIssue) =>
  issue.code === 'link_missing' || issue.code === 'link_deleted'

export const isDropped = (issues: readonly ComposerIssue[]) => issues.some(isLinkIssue)

export type ItemReason =
  | {
      readonly kind:
        | 'gone'
        | 'tillHidden'
        | 'offSaleTill'
        | 'offSaleOther'
        | 'lockedOther'
        | 'noPrice'
        | 'soldOut'
        | 'newFromTill'
    }
  | { readonly kind: 'issue'; readonly issue: ComposerIssue }

export interface ItemSwitch {
  readonly on: boolean
  /** Something other than the owner's own choice keeps it off: it cannot be pressed. */
  readonly blocked: boolean
  readonly reason: ItemReason | null
}

/** Why the item is kept off, the first that applies (the ticket's table, in its order). */
function itemBlock(item: ComposerItem): ItemReason | null {
  if (isDropped(item.issues)) return { kind: 'gone' }
  if (item.hiddenBy === 'till') return { kind: 'tillHidden' }
  if (item.offSale === 'till') return { kind: 'offSaleTill' }
  if (item.offSale === 'other') return { kind: 'offSaleOther' }
  if (item.hiddenBy === 'other') return { kind: 'lockedOther' }
  const blocking = item.issues.filter((issue) => issue.severity === 'block_node')
  if (blocking.some((issue) => issue.code === 'V6')) return { kind: 'noPrice' }
  if (blocking[0]) return { kind: 'issue', issue: blocking[0] }
  if (item.soldOutTonight) return { kind: 'soldOut' }
  return null
}

export function itemSwitch(item: ComposerItem): ItemSwitch {
  const block = itemBlock(item)
  const on = item.ownShown && item.offSale === null && !item.soldOutTonight
  if (block) return { on, blocked: true, reason: block }
  if (item.hiddenBy === 'new_from_till') {
    return { on, blocked: false, reason: { kind: 'newFromTill' } }
  }
  // Off with nothing of the owner's to clear: the resolver knows a reason this screen does not.
  if (!item.ownShown && item.hiddenBy === null) {
    return { on, blocked: true, reason: { kind: 'lockedOther' } }
  }
  return { on, blocked: false, reason: null }
}

// --- sections the POS dropped -------------------------------------------------------------------

const subtreeOf = (view: ComposerView, sectionId: NodeId) => [
  sectionId,
  ...descendantsOf(view, sectionId),
]

/**
 * The section came from the POS, holds at least one item, and neither it nor any section inside
 * it has an item the POS still lists. An empty, new or hidden section is not one.
 */
export function isGone(view: ComposerView, sectionId: NodeId): boolean {
  const section = view.sections[sectionId]
  if (section?.origin !== 'till' || section.hidden) return false
  const itemIds = subtreeOf(view, sectionId).flatMap((id) =>
    (view.placements[id] ?? []).map((placement) => placement.itemId),
  )
  return (
    itemIds.length > 0 && itemIds.every((itemId) => isDropped(view.items[itemId]?.issues ?? []))
  )
}

/** The child sections of a parent (`null` = the menu) that are still in the list, in order. */
export function shownChildIds(view: ComposerView, parentId: NodeId | null): NodeId[] {
  return childIdsOf(view, parentId).filter((id) => !isGone(view, id))
}

export interface GoneRow {
  readonly id: NodeId
  /** 0 for a section the POS dropped, more for the sections inside it. */
  readonly depth: number
}

/** The rows of the fold: each dropped section, followed by the sections inside it. */
export function goneRows(view: ComposerView): GoneRow[] {
  const rows: GoneRow[] = []
  const walk = (ids: readonly NodeId[], inside: number | null) => {
    for (const id of ids) {
      const depth = inside ?? (isGone(view, id) ? 0 : null)
      if (depth !== null) rows.push({ id, depth })
      walk(view.sections[id]?.childIds ?? [], depth === null ? null : depth + 1)
    }
  }
  walk(view.rootIds, null)
  return rows
}

/** The sections in the fold, by id. */
export function foldedIds(view: ComposerView): ReadonlySet<NodeId> {
  return new Set(goneRows(view).map((row) => row.id))
}

/** The sections a person can still choose (move to, new inside), in the tree's order. */
export function listedSections(view: ComposerView) {
  const folded = foldedIds(view)
  return flattenSections(view).filter(({ id }) => !folded.has(id))
}

/**
 * Where a section goes in the stored order when the person puts it at `visibleIndex` among the
 * siblings they see: before the one now there, or after the last one seen. The folded ones keep
 * their places.
 */
export function storedIndex<T>(
  all: readonly T[],
  shown: readonly T[],
  moved: T,
  visibleIndex: number,
): number {
  const stored = all.filter((id) => id !== moved)
  const seen = shown.filter((id) => id !== moved)
  const next = seen[visibleIndex]
  if (next !== undefined) return stored.indexOf(next)
  const last = seen.at(-1)
  return last === undefined ? stored.length : stored.indexOf(last) + 1
}

// --- a section's head ---------------------------------------------------------------------------

export type SectionLine =
  /** `gone`: the section is in the fold. `noLonger`: the POS dropped it, its items not all. */
  | { readonly kind: 'gone' | 'noLonger' | 'hidden' | 'lockedOther' }
  | { readonly kind: 'parentHidden'; readonly sectionId: NodeId }
  | { readonly kind: 'issue'; readonly issue: ComposerIssue }

export interface SectionSwitch {
  readonly on: boolean
  readonly blocked: boolean
  readonly line: SectionLine | null
}

/** The sections above this one, the nearest first. */
function ancestorsOf(view: ComposerView, sectionId: NodeId): NodeId[] {
  const ids: NodeId[] = []
  for (
    let id = view.sections[sectionId]?.parentId ?? null;
    id !== null && !ids.includes(id);
    id = view.sections[id]?.parentId ?? null
  ) {
    ids.push(id)
  }
  return ids
}

export function sectionSwitch(view: ComposerView, sectionId: NodeId): SectionSwitch {
  const section = view.sections[sectionId]
  const off = (line: SectionLine) => ({ on: false, blocked: true, line })
  if (!section) return { on: false, blocked: true, line: null }
  const above = ancestorsOf(view, sectionId)
  if (foldedIds(view).has(sectionId)) return off({ kind: 'gone' })
  if (isDropped(section.issues)) return off({ kind: 'noLonger' })
  const parent = above.find((id) => view.sections[id]?.ownShown === false)
  // "Show that section first" only where it can be shown: the owner's own hide.
  if (parent !== undefined) {
    return off(
      view.sections[parent]?.hidden
        ? { kind: 'parentHidden', sectionId: parent }
        : { kind: 'lockedOther' },
    )
  }
  const issue = section.issues.find((candidate) => candidate.severity === 'block_node')
  if (issue) return off({ kind: 'issue', issue })
  if (section.hidden) return { on: false, blocked: false, line: { kind: 'hidden' } }
  if (!section.ownShown) return off({ kind: 'lockedOther' })
  return { on: true, blocked: false, line: null }
}
