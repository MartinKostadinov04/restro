// What takes a Studio change back (the Undo toast of docs/guides/operational-screens.md): for each
// change, the inverse built from the view as it was BEFORE the change, and a check that the thing
// still stands as the change left it. Pure.
//
// The inverse is never written around `apply()`: the composer sends it through the same server
// action as the change itself (or the restore action of a delete), so it is one more change set
// with its own job, actor and provenance (rule 1, rule 2). The check is what keeps an Undo from
// writing over a newer change: if the thing is not as the change left it, the Undo is refused.

import { type NodeId, sortKeysBetween } from '@restro/core'

import type { RestoredPlacement, RestoredSection } from './ops'
import type { ComposerOp } from './reducer'
import { descendantsOf } from './tree'
import type { ComposerItem, ComposerSection, ComposerView } from './view-model'

/** The sort key an item has in a section's list, or undefined. */
function keyIn(view: ComposerView, sectionId: NodeId, itemId: NodeId): string | undefined {
  return view.placements[sectionId]?.find((placement) => placement.itemId === itemId)?.sortKey
}

// --- hide and show ------------------------------------------------------------------------------

/** True when the item is hidden by us (the builder's switch, or its status), not by the till. */
export function hiddenByUs(hiddenBy: ComposerItem['hiddenBy']): boolean {
  return (
    hiddenBy === 'builder' ||
    hiddenBy === 'setting' ||
    hiddenBy === 'status' ||
    hiddenBy === 'new_from_till'
  )
}

/** True while the item stands as a hide or show left it. */
export function itemHiddenIs(view: ComposerView, itemId: NodeId, hidden: boolean): boolean {
  const item = view.items[itemId]
  if (!item) return false
  return hidden ? hiddenByUs(item.hiddenBy) : item.hiddenBy === null
}

// --- moving items -------------------------------------------------------------------------------

/** An item put in a section (or taken out, `toSectionId` null), as `placeItem` is called. */
export interface ItemMove {
  readonly itemId: NodeId
  readonly fromSectionId: NodeId | null
  readonly toSectionId: NodeId | null
  readonly keys: readonly { readonly id: NodeId; readonly key: string }[]
}

/** What an item move is, for the words of the toast. */
export type ItemMoveKind = 'reordered' | 'moved' | 'unsorted'

export function itemMoveKind(move: ItemMove): ItemMoveKind {
  if (move.toSectionId === null) return 'unsorted'
  return move.fromSectionId === move.toSectionId ? 'reordered' : 'moved'
}

/**
 * The move that puts the item back where `view` (before the move) has it, or null when it cannot
 * be told: the item was also in the section it goes to, or a key is missing.
 */
export function inverseItemMove(view: ComposerView, move: ItemMove): ItemMove | null {
  const { itemId, fromSectionId, toSectionId, keys } = move
  if (fromSectionId === toSectionId) {
    if (toSectionId === null) return null
    // A reorder: every key written goes back to what it was.
    const back = keys.flatMap(({ id }) => {
      const key = keyIn(view, toSectionId, id)
      return key === undefined ? [] : [{ id, key }]
    })
    if (!back.some((entry) => entry.id === itemId)) return null
    return { itemId, fromSectionId: toSectionId, toSectionId, keys: back }
  }
  if (toSectionId !== null && keyIn(view, toSectionId, itemId) !== undefined) return null
  if (fromSectionId === null) {
    // It came from Unsorted: taking it out of the section it went to puts it there again.
    return { itemId, fromSectionId: toSectionId, toSectionId: null, keys: [] }
  }
  const key = keyIn(view, fromSectionId, itemId)
  if (key === undefined || key === '') return null
  return {
    itemId,
    fromSectionId: toSectionId,
    toSectionId: fromSectionId,
    keys: [{ id: itemId, key }],
  }
}

/** True while the item stands as the move left it (its place, and the keys it wrote). */
export function itemMoveStands(view: ComposerView, move: ItemMove): boolean {
  if (!view.items[move.itemId]) return false
  if (move.toSectionId === null) {
    return move.fromSectionId === null || keyIn(view, move.fromSectionId, move.itemId) === undefined
  }
  const to = move.toSectionId
  return move.keys.every(({ id, key }) => keyIn(view, to, id) === key)
}

// --- moving several items at once (#1450) --------------------------------------------------------

/**
 * Several items from one section (`null` = Unsorted) to another, as `moveItemsAction` is called:
 * `place` are the keys written in the target, `remove` the items taken out of the source.
 */
export interface ItemsMove {
  readonly fromSectionId: NodeId | null
  readonly toSectionId: NodeId | null
  readonly place: readonly { readonly id: NodeId; readonly key: string }[]
  readonly remove: readonly NodeId[]
}

/**
 * The move of `itemIds`, given in the order their list has them: they go after what is in the
 * target, in that order. One already there is not written again, so it stays where it is.
 */
export function planItemsMove(
  view: ComposerView,
  itemIds: readonly NodeId[],
  fromSectionId: NodeId | null,
  toSectionId: NodeId | null,
): ItemsMove {
  const remove = fromSectionId === null ? [] : itemIds
  if (toSectionId === null) return { fromSectionId, toSectionId, place: [], remove }
  const there = view.placements[toSectionId] ?? []
  const coming = itemIds.filter((id) => keyIn(view, toSectionId, id) === undefined)
  let last: string | null = null
  for (const { sortKey } of there) if (last === null || sortKey > last) last = sortKey
  const keys = sortKeysBetween(last, null, coming.length)
  const place = coming.map((id, at) => ({ id, key: keys[at] ?? '' }))
  return { fromSectionId, toSectionId, place, remove }
}

/** The move that puts them all back where `view` (before the move) has them, or null. */
export function inverseItemsMove(view: ComposerView, move: ItemsMove): ItemsMove | null {
  const { fromSectionId, toSectionId } = move
  const place: { id: NodeId; key: string }[] = []
  if (fromSectionId !== null) {
    for (const id of move.remove) {
      const key = keyIn(view, fromSectionId, id)
      if (key === undefined || key === '') return null
      place.push({ id, key })
    }
  }
  // Only what the move put into the target leaves it again.
  const remove = move.place.map((entry) => entry.id)
  return { fromSectionId: toSectionId, toSectionId: fromSectionId, place, remove }
}

/** True while every item stands as the move left it. */
export function itemsMoveStands(view: ComposerView, move: ItemsMove): boolean {
  const { fromSectionId, toSectionId } = move
  return (
    move.place.every(
      ({ id, key }) => toSectionId !== null && keyIn(view, toSectionId, id) === key,
    ) &&
    move.remove.every(
      (id) =>
        view.items[id] !== undefined &&
        (fromSectionId === null || keyIn(view, fromSectionId, id) === undefined),
    )
  )
}

// --- moving sections ----------------------------------------------------------------------------

/** A section put under a parent (`null` = the menu), as `moveSection` is called. */
export interface SectionMove {
  readonly sectionId: NodeId
  readonly parentId: NodeId | null
  readonly keys: readonly { readonly id: NodeId; readonly key: string }[]
}

/** The move that puts the section back, from the view before the move; null when it cannot be told. */
export function inverseSectionMove(view: ComposerView, move: SectionMove): SectionMove | null {
  const section = view.sections[move.sectionId]
  if (!section || section.sortKey === '') return null
  if (section.parentId !== move.parentId) {
    return {
      sectionId: move.sectionId,
      parentId: section.parentId,
      keys: [{ id: move.sectionId, key: section.sortKey }],
    }
  }
  // A reorder: every key written goes back to what it was.
  const back = move.keys.flatMap(({ id }) => {
    const sibling = view.sections[id]
    return sibling && sibling.sortKey !== '' ? [{ id, key: sibling.sortKey }] : []
  })
  if (!back.some((entry) => entry.id === move.sectionId)) return null
  return { sectionId: move.sectionId, parentId: section.parentId, keys: back }
}

/** True while the section stands as the move left it. */
export function sectionMoveStands(view: ComposerView, move: SectionMove): boolean {
  const section = view.sections[move.sectionId]
  if (!section || section.parentId !== move.parentId) return false
  return move.keys.every(({ id, key }) => view.sections[id]?.sortKey === key)
}

// --- delete -------------------------------------------------------------------------------------

/** What a deleted section needs to come back, read from the view before the delete. */
export interface DeletedSection {
  /** The section deleted first, then the sections that went with it. */
  readonly sections: readonly ComposerSection[]
  readonly parentId: NodeId | null
  readonly placements: readonly RestoredPlacement[]
}

export function deletedSectionOf(view: ComposerView, sectionId: NodeId): DeletedSection | null {
  const top = view.sections[sectionId]
  if (!top) return null
  const ids = [sectionId, ...descendantsOf(view, sectionId)]
  const sections = ids.flatMap((id) => (view.sections[id] ? [view.sections[id]] : []))
  const placements = ids.flatMap((id) =>
    (view.placements[id] ?? []).map(({ itemId, sortKey }) => ({ itemId, sectionId: id, sortKey })),
  )
  return { sections, parentId: top.parentId, placements }
}

/** The sections of a deleted section, as the server action takes them. */
export function restoredSections(deleted: DeletedSection): RestoredSection[] {
  return deleted.sections.map(({ id, hidden }) => ({ id, hidden }))
}

/** What a deleted item needs to come back: the item and the lists it was in. */
export interface DeletedItem {
  readonly item: ComposerItem
  readonly placements: readonly { readonly sectionId: NodeId; readonly sortKey: string }[]
}

export function deletedItemOf(view: ComposerView, itemId: NodeId): DeletedItem | null {
  const item = view.items[itemId]
  if (!item) return null
  const placements = Object.entries(view.placements).flatMap(([sectionId, list]) =>
    list
      .filter((placement) => placement.itemId === itemId)
      .map((placement) => ({ sectionId: sectionId as NodeId, sortKey: placement.sortKey })),
  )
  return { item, placements }
}

// --- the toast ----------------------------------------------------------------------------------

/**
 * One Undo: the toast's id and words, the check that the thing still stands as the change left
 * it, the inverse as it shows on screen now, and the write that makes it stick.
 */
export interface UndoPlan<Result = { readonly ok: boolean }> {
  /** Stable per thing and kind of change (`hide:<id>`), so a second change updates the toast. */
  readonly id: string
  readonly text: string
  readonly stillCurrent: (view: ComposerView) => boolean
  /** Shown at once; `null` when the screen has nothing to show before the server answers. */
  readonly op: ComposerOp | null
  readonly write: () => Promise<Result>
}
