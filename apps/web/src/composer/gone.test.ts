// Sections the POS dropped (#1365, D217): which fold, what stays, and how a move steps over them.
import type { NodeId } from '@restro/core'
import { describe, expect, it } from 'vitest'
import { makeTestView } from './test-view'
import { goneRows, isGone, shownChildIds, storedIndex } from './truth'
import type { ComposerView } from './view-model'

const GONE = [{ code: 'link_deleted' as const, severity: 'block_node' as const }]

function dropped(view: ComposerView, ...itemIds: NodeId[]): ComposerView {
  const items = { ...view.items }
  for (const id of itemIds) {
    const item = items[id]
    if (item) items[id] = { ...item, issues: GONE, ownShown: false }
  }
  return { ...view, items }
}

describe('isGone', () => {
  it('is a till section with items where the till lists none of them, inside ones too', () => {
    const { view: base, ids } = makeTestView()
    const view = dropped(base, ids.negroni, ids.spritz, ids.daiquiri)
    expect(isGone(view, ids.cocktails)).toBe(true)
    expect(isGone(view, ids.classics)).toBe(true)
  })

  it('never folds a section with one live item, its own or inside', () => {
    const { view: base, ids } = makeTestView()
    const view = dropped(base, ids.negroni, ids.spritz)
    expect(isGone(view, ids.cocktails)).toBe(false)
  })

  it('never folds an empty section, a hidden one or one of our own', () => {
    const { view: base, ids } = makeTestView()
    const view = base
    expect(isGone(view, ids.stirred)).toBe(false)
    expect(isGone(view, ids.beer)).toBe(false)
    const beer = view.sections[ids.beer]
    if (!beer) throw new Error('no section')
    const gone = dropped(view, ids.lager, ids.stout)
    expect(isGone(gone, ids.beer)).toBe(true)
    const own = {
      ...gone,
      sections: { ...gone.sections, [ids.beer]: { ...beer, origin: 'owned' as const } },
    }
    expect(isGone(own, ids.beer)).toBe(false)
    const hidden = {
      ...gone,
      sections: { ...gone.sections, [ids.beer]: { ...beer, hidden: true } },
    }
    expect(isGone(hidden, ids.beer)).toBe(false)
  })
})

describe('the fold', () => {
  it('lists each dropped section with the sections inside it, and leaves the list without them', () => {
    const { view: base, ids } = makeTestView()
    const view = dropped(base, ids.negroni, ids.spritz, ids.daiquiri)
    expect(goneRows(view).map((row) => [row.id, row.depth])).toEqual([
      [ids.cocktails, 0],
      [ids.classics, 1],
      [ids.stirred, 2],
    ])
    expect(shownChildIds(view, null)).toEqual([ids.beer])
  })
})

describe('storedIndex', () => {
  // Stored order: a, x, b, y, c. x and y are folded.
  const all = ['a', 'x', 'b', 'y', 'c']
  const shown = ['a', 'b', 'c']

  it('moves up past the previous one seen', () => {
    expect(storedIndex(all, shown, 'c', 1)).toBe(2)
  })

  it('moves down past the next one seen', () => {
    expect(storedIndex(all, shown, 'a', 1)).toBe(3)
  })

  it('goes first before the first seen, and last after the last seen', () => {
    expect(storedIndex(all, shown, 'c', 0)).toBe(0)
    expect(storedIndex(all, shown, 'a', 2)).toBe(4)
  })
})
