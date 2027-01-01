// The single options of an item, in the order the POS gives them: what a name for each of them in a
// file is matched with (D220). Pure. The same answer for a whole menu and for one item read alone, so
// what the preview showed and what Save finds can be compared.
import type { MenuDocument } from './document/types'
import type { NodeId } from './ids'
import { bySiblingOrder } from './resolve/resolve'

/** One option, with the group it is in. */
export interface ItemOption {
  readonly id: NodeId
  readonly groupId: NodeId
}

/**
 * The options of every item that has any: group by group, both in the order guests see them. An
 * option the venue hides is here, for it can be shown again; one that was deleted or that the POS no
 * longer sends is not, and neither are the options of such a group.
 */
export function itemOptions(
  doc: Pick<MenuDocument, 'nodes' | 'links'>,
): ReadonlyMap<NodeId, readonly ItemOption[]> {
  const gone = new Set(
    doc.links.filter(({ state }) => state !== 'active').map(({ nodeId }) => nodeId),
  )
  const parts = doc.nodes
    .filter(({ id, type, status, parentId }) => {
      const part = type === 'modifier_group' || type === 'option'
      return part && parentId !== null && status !== 'archived' && !gone.has(id)
    })
    .sort(bySiblingOrder)
  const inside = new Map<NodeId, NodeId[]>()
  for (const { id, type, parentId } of parts) {
    if (type === 'option' && parentId) inside.set(parentId, [...(inside.get(parentId) ?? []), id])
  }
  const all = new Map<NodeId, ItemOption[]>()
  for (const { id: groupId, type, parentId } of parts) {
    if (type !== 'modifier_group' || parentId === null) continue
    const own = (inside.get(groupId) ?? []).map((id) => ({ id, groupId }))
    if (own.length > 0) all.set(parentId, [...(all.get(parentId) ?? []), ...own])
  }
  return all
}
