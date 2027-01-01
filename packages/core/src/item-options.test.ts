import { describe, expect, it } from 'vitest'

import type { MenuDocument } from './document/types'
import { type NodeId, newId } from './ids'
import { itemOptions } from './item-options'

type Node = MenuDocument['nodes'][number]

const node = (type: Node['type'], parentId: NodeId | null, more: Partial<Node> = {}): Node => ({
  id: newId('nd'),
  type,
  parentId,
  status: 'active',
  revision: 1,
  sortKey: 'a0',
  ...more,
})
const link = (nodeId: NodeId, state: MenuDocument['links'][number]['state']) => ({
  nodeId,
  source: 'till:in_x' as const,
  externalType: 'article',
  state,
})

describe('the options of an item', () => {
  const item = node('item', null)
  const second = node('modifier_group', item.id, { sortKey: 'a1' })
  const first = node('modifier_group', item.id)
  const ice = node('option', second.id)
  const large = node('option', first.id, { sortKey: 'a2' })
  const small = node('option', first.id, { sortKey: 'a1' })
  const nodes = [item, second, first, ice, large, small]
  const ids = (doc: Parameters<typeof itemOptions>[0]) =>
    (itemOptions(doc).get(item.id) ?? []).map(({ id }) => id)

  it('stand group by group, in the order of the POS', () => {
    expect(itemOptions({ nodes, links: [] }).get(item.id)).toEqual([
      { id: small.id, groupId: first.id },
      { id: large.id, groupId: first.id },
      { id: ice.id, groupId: second.id },
    ])
  })

  it('hold one the venue hides, and none that was deleted or that the POS no longer has', () => {
    const hidden = nodes.map((one) => (one === small ? { ...one, status: 'hidden' as const } : one))
    expect(ids({ nodes: hidden, links: [] })).toEqual([small.id, large.id, ice.id])
    const deleted = nodes.map((one) =>
      one === small ? { ...one, status: 'archived' as const } : one,
    )
    expect(ids({ nodes: deleted, links: [] })).toEqual([large.id, ice.id])
    const links = [link(large.id, 'active'), link(small.id, 'missing'), link(second.id, 'deleted')]
    expect(ids({ nodes, links })).toEqual([large.id])
  })

  it('are none for an item without any', () => {
    expect(itemOptions({ nodes: [item, first], links: [] }).size).toBe(0)
  })
})
