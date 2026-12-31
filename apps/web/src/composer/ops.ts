// The change-set ops behind each thing a person does in the composer. Pure, so the shapes can be
// tested without a server; actions.ts wraps them in a manual change set and hands it to apply().
//
// An intent with more than one op ("move an item": place it there, take it out of here) is sent
// atomically (ApplyOptions.atomic): all of it happens, or none of it.

import {
  type ChangeSetOp,
  type LocalizedText,
  type Money,
  MoneySchema,
  type NodeId,
  type Scope,
} from '@restro/core'

import type { KeyedId } from './plan'

/** Items: put the item in `toSectionId` at these keys, then take it out of `fromSectionId`. */
export function placeItemOps(input: {
  itemId: NodeId
  fromSectionId: NodeId | null
  toSectionId: NodeId | null
  keys: readonly KeyedId<NodeId>[]
}): ChangeSetOp[] | null {
  const { itemId, fromSectionId, toSectionId, keys } = input
  const ops: ChangeSetOp[] = []
  if (toSectionId !== null) {
    if (!keys.some((entry) => entry.id === itemId)) return null
    for (const { id, key } of keys) {
      ops.push({
        op: 'setPlacement',
        item: { id },
        section: { id: toSectionId },
        sortKey: key,
      })
    }
  }
  if (fromSectionId !== null && fromSectionId !== toSectionId) {
    ops.push({ op: 'removePlacement', item: { id: itemId }, section: { id: fromSectionId } })
  }
  return ops.length > 0 ? ops : null
}

/**
 * Several items at once (#1450): each entry of `place` is put in `toSectionId` at its key, and each
 * item of `remove` leaves `fromSectionId`. An item that is in the target section already is only
 * removed, so it keeps its place there.
 */
export function moveItemsOps(input: {
  fromSectionId: NodeId | null
  toSectionId: NodeId | null
  place: readonly KeyedId<NodeId>[]
  remove: readonly NodeId[]
}): ChangeSetOp[] | null {
  const { fromSectionId, toSectionId, place, remove } = input
  if (fromSectionId === toSectionId) return null
  if (toSectionId === null && place.length > 0) return null
  if (fromSectionId === null && remove.length > 0) return null
  const ops: ChangeSetOp[] = []
  if (toSectionId !== null) {
    for (const { id, key } of place) {
      ops.push({ op: 'setPlacement', item: { id }, section: { id: toSectionId }, sortKey: key })
    }
  }
  if (fromSectionId !== null) {
    for (const id of remove) {
      ops.push({ op: 'removePlacement', item: { id }, section: { id: fromSectionId } })
    }
  }
  return ops.length > 0 ? ops : null
}

/** Sections: move `sectionId` (and re-space its new siblings, if `keys` says so) under a parent. */
export function moveSectionOps(input: {
  sectionId: NodeId
  parentId: NodeId | null
  menuId: NodeId
  keys: readonly KeyedId<NodeId>[]
}): ChangeSetOp[] | null {
  const { sectionId, parentId, menuId, keys } = input
  if (!keys.some((entry) => entry.id === sectionId)) return null
  return keys.map(({ id, key }) => ({
    op: 'moveNode' as const,
    node: { id },
    parent: { id: parentId ?? menuId },
    sortKey: key,
  }))
}

/** A new curated section: the node, then its title in the manual layer. */
export function createSectionOps(input: {
  id: NodeId
  parentId: NodeId | null
  menuId: NodeId
  title: LocalizedText
  sortKey: string
}): ChangeSetOp[] {
  const { id, parentId, menuId, title, sortKey } = input
  return [
    {
      op: 'createNode',
      id,
      nodeType: 'section',
      parent: { id: parentId ?? menuId },
      status: 'active',
      sortKey,
    },
    {
      op: 'setField',
      node: { id },
      fieldKey: 'title',
      layer: 'manual',
      scope: 'master',
      value: title,
    },
  ]
}

/**
 * A new item made by hand: the node, its name (and price, when one was given) in the manual
 * layer, and its place in a section (when it was made inside one; otherwise it starts in Unsorted).
 * An item has no parent: membership is a placement. It has no till link, so it is display-only
 * and cannot be ordered (rule 5). The price is checked as core's `Money` (integer minor units,
 * rule 8); the caller converts typed text with core's money module, never with `x * 100`.
 */
export function createItemOps(input: {
  id: NodeId
  sectionId: NodeId | null
  name: LocalizedText
  price: Money | null
  sortKey: string
}): ChangeSetOp[] {
  const { id, sectionId, name, price, sortKey } = input
  const ops: ChangeSetOp[] = [
    { op: 'createNode', id, nodeType: 'item', parent: null, status: 'active' },
    {
      op: 'setField',
      node: { id },
      fieldKey: 'name',
      layer: 'manual',
      scope: 'master',
      value: name,
    },
  ]
  if (price !== null) {
    ops.push({
      op: 'setField',
      node: { id },
      fieldKey: 'price',
      layer: 'manual',
      scope: 'master',
      value: MoneySchema.parse(price),
    })
  }
  if (sectionId !== null) {
    ops.push({ op: 'setPlacement', item: { id }, section: { id: sectionId }, sortKey })
  }
  return ops
}

/**
 * Hide or show an item. Hiding writes `visible = false` in the manual layer. Showing only
 * removes that value (and makes a held-back item active again): the till layer is never
 * written, so an item the till hides stays hidden (rule 5).
 *
 * An item can also be hidden by its ordering setting (#1370): showing clears that in the same
 * change, and the Undo of showing writes it back, alone or with our own hide.
 */
export function setItemHiddenOps(input: {
  itemId: NodeId
  hidden: boolean
  /** The item's status now: a `hidden` item is made `active` when shown. */
  status: string
  /** Showing: the scopes whose stored ordering setting is "hidden". */
  settingScopes?: readonly Scope[]
  /** Hiding, for Undo: the ordering setting "hidden" again, alone or beside our own hide. */
  setting?: 'alone' | 'also'
}): ChangeSetOp[] {
  const { itemId, hidden, status, settingScopes = [], setting } = input
  if (hidden) {
    const hide: ChangeSetOp = {
      op: 'setField',
      node: { id: itemId },
      fieldKey: 'visible',
      layer: 'manual',
      scope: 'master',
      value: false,
    }
    const set: ChangeSetOp = {
      op: 'setField',
      node: { id: itemId },
      fieldKey: 'order_mode',
      layer: 'manual',
      scope: 'master',
      value: 'hidden',
    }
    return [...(setting === 'alone' ? [] : [hide]), ...(setting === undefined ? [] : [set])]
  }
  const ops: ChangeSetOp[] = [
    {
      op: 'clearField',
      node: { id: itemId },
      fieldKey: 'visible',
      layer: 'manual',
      scope: 'master',
    },
    ...settingScopes.map(
      (scope): ChangeSetOp => ({
        op: 'clearField',
        node: { id: itemId },
        fieldKey: 'order_mode',
        layer: 'manual',
        scope,
      }),
    ),
  ]
  if (status === 'hidden') ops.push({ op: 'setNodeStatus', node: { id: itemId }, status: 'active' })
  return ops
}

/** Hide or show a section: its status (sections have no `visible` field). */
export function setSectionHiddenOps(input: { sectionId: NodeId; hidden: boolean }): ChangeSetOp[] {
  return [
    {
      op: 'setNodeStatus',
      node: { id: input.sectionId },
      status: input.hidden ? 'hidden' : 'active',
    },
  ]
}

/**
 * Takes a deleted item back (the Undo of a delete): its status goes from `archived` to what it was
 * (`hidden` when the item had been hidden by status, else `active`). Its placements were never
 * removed, so it reappears where it was.
 */
export function restoreItemOps(input: { itemId: NodeId; hidden: boolean }): ChangeSetOp[] {
  return [
    {
      op: 'setNodeStatus',
      node: { id: input.itemId },
      status: input.hidden ? 'hidden' : 'active',
    },
  ]
}

/** One section a delete took out, and whether it had been hidden before. */
export interface RestoredSection {
  readonly id: NodeId
  readonly hidden: boolean
}

/** One place an item had in a deleted section. */
export interface RestoredPlacement {
  readonly itemId: NodeId
  readonly sectionId: NodeId
  readonly sortKey: string
}

/**
 * Takes a deleted section and the sections under it back: every status first, then the placements
 * the delete removed, with the sort keys they had.
 */
export function restoreSectionOps(input: {
  sections: readonly RestoredSection[]
  placements: readonly RestoredPlacement[]
}): ChangeSetOp[] {
  return [
    ...input.sections.map(
      ({ id, hidden }): ChangeSetOp => ({
        op: 'setNodeStatus',
        node: { id },
        status: hidden ? 'hidden' : 'active',
      }),
    ),
    ...input.placements.map(
      ({ itemId, sectionId, sortKey }): ChangeSetOp => ({
        op: 'setPlacement',
        item: { id: itemId },
        section: { id: sectionId },
        sortKey,
      }),
    ),
  ]
}
