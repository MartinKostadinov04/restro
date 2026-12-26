// What the Studio's Tags view draws (D217): the venue's tags, and every item of its menus with the
// section it stands in. Built from the same view Structure draws, one per menu; an item in two
// menus is one item. Pure, with the change each action shows before the server answers.

import type { LocalizedText, NodeId, TagColor, TagId } from '@restro/core'

import { isDropped } from './truth'
import type { ComposerView } from './view-model'

export interface TagRow {
  readonly id: TagId
  readonly label: LocalizedText
  readonly color: TagColor
  readonly archived: boolean
}

/** One section of one menu (or the menu's items in no section) with the items in it. */
export interface TagPlace {
  readonly key: string
  /** "Drinks › Cocktails", or the word for Unsorted. */
  readonly section: string
  readonly menu: string
  readonly itemIds: readonly NodeId[]
}

export interface TaggedItem {
  readonly name: string
  readonly tags: readonly TagId[]
}

export interface TagsData {
  /** In the venue's order, the archived ones too. */
  readonly tags: readonly TagRow[]
  readonly places: readonly TagPlace[]
  readonly items: Readonly<Record<NodeId, TaggedItem>>
}

/** Words for what has none of its own. */
export interface PlaceWords {
  readonly unnamedItem: string
  readonly untitledSection: string
  readonly unsorted: string
}

/**
 * The places of every menu in reading order and the items in them. An item the POS no longer
 * lists is left out, as Structure folds it away.
 */
export function buildTagsData(
  menus: readonly { readonly name: string; readonly view: ComposerView }[],
  tags: readonly TagRow[],
  words: PlaceWords,
): TagsData {
  const places: TagPlace[] = []
  const items: Record<NodeId, TaggedItem> = {}
  for (const { name: menu, view } of menus) {
    const add = (key: string, section: string, ids: readonly NodeId[]) => {
      const itemIds = ids.filter((id) => {
        const item = view.items[id]
        if (!item || isDropped(item.issues)) return false
        items[id] = { name: item.name || words.unnamedItem, tags: item.tags }
        return true
      })
      if (itemIds.length > 0) places.push({ key, section, menu, itemIds })
    }
    const walk = (sectionIds: readonly NodeId[], above: readonly string[]) => {
      for (const id of sectionIds) {
        const section = view.sections[id]
        if (!section) continue
        const path = [...above, section.title || words.untitledSection]
        add(
          `${view.menuId}:${id}`,
          path.join(' › '),
          (view.placements[id] ?? []).map((placement) => placement.itemId),
        )
        walk(section.childIds, path)
      }
    }
    walk(view.rootIds, [])
    add(`${view.menuId}:unsorted`, words.unsorted, view.unsortedIds)
  }
  return { tags, places, items }
}

/** An item as listed under a tag: once, in the first place it stands. */
export interface ListedItem {
  readonly id: NodeId
  readonly name: string
  readonly place: TagPlace
}

export function itemsOfTag(data: TagsData, tagId: TagId): ListedItem[] {
  const seen = new Set<NodeId>()
  return data.places.flatMap((place) =>
    place.itemIds.flatMap((id) => {
      const item = data.items[id]
      if (!item?.tags.includes(tagId) || seen.has(id)) return []
      seen.add(id)
      return [{ id, name: item.name, place }]
    }),
  )
}

/** How many items hold each tag, over all menus. */
export function tagCounts(data: TagsData): ReadonlyMap<TagId, number> {
  const counts = new Map<TagId, number>()
  for (const item of Object.values(data.items)) {
    for (const tag of item.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1)
  }
  return counts
}

export type TagsOp =
  | { readonly type: 'upsert'; readonly tag: TagRow }
  | { readonly type: 'move'; readonly tagId: TagId; readonly beforeId: TagId | null }
  | {
      readonly type: 'items'
      readonly tagId: TagId
      readonly add: readonly NodeId[]
      readonly remove: readonly NodeId[]
    }

export function tagsReducer(data: TagsData, op: TagsOp): TagsData {
  if (op.type === 'upsert') {
    const known = data.tags.some((tag) => tag.id === op.tag.id)
    return {
      ...data,
      tags: known
        ? data.tags.map((tag) => (tag.id === op.tag.id ? op.tag : tag))
        : [...data.tags, op.tag],
    }
  }
  if (op.type === 'move') {
    const moved = data.tags.find((tag) => tag.id === op.tagId)
    if (!moved) return data
    const rest = data.tags.filter((tag) => tag.id !== op.tagId)
    const at = rest.findIndex((tag) => tag.id === op.beforeId)
    rest.splice(at < 0 ? rest.length : at, 0, moved)
    return { ...data, tags: rest }
  }
  const items: Record<NodeId, TaggedItem> = { ...data.items }
  for (const id of op.add) {
    const item = items[id]
    if (item && !item.tags.includes(op.tagId)) {
      items[id] = { ...item, tags: [...item.tags, op.tagId] }
    }
  }
  for (const id of op.remove) {
    const item = items[id]
    if (item) items[id] = { ...item, tags: item.tags.filter((tag) => tag !== op.tagId) }
  }
  return { ...data, items }
}

/** The tag not archived that follows this one, or null: where an Undo of a move puts it back. */
export function nextTag(data: TagsData, tagId: TagId): TagId | null {
  const listed = data.tags.filter((tag) => !tag.archived)
  const at = listed.findIndex((tag) => tag.id === tagId)
  return at < 0 ? null : (listed[at + 1]?.id ?? null)
}
