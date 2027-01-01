// What takes a Studio change back (./undo.ts): the inverse of each change, built from the view
// before it, and the check that the thing still stands as the change left it. Pure.
import { type NodeId, newId } from '@restro/core'
import { describe, expect, it } from 'vitest'

import type { ComposerOp } from './reducer'
import { reduceView } from './reducer'
import { makeTestView } from './test-view'
import {
  deletedItemOf,
  deletedSectionOf,
  hiddenByUs,
  inverseItemMove,
  inverseItemsMove,
  inverseSectionMove,
  itemHiddenIs,
  itemMoveKind,
  itemMoveStands,
  itemsMoveStands,
  planItemsMove,
  restoredSections,
  sectionMoveStands,
} from './undo'
import type { ComposerSection } from './view-model'

describe('hide and show', () => {
  it('counts a hide of ours, never the till’s or another setting’s', () => {
    expect(hiddenByUs('builder')).toBe(true)
    expect(hiddenByUs('status')).toBe(true)
    expect(hiddenByUs('new_from_till')).toBe(true)
    expect(hiddenByUs('till')).toBe(false)
    expect(hiddenByUs('other')).toBe(false)
    expect(hiddenByUs(null)).toBe(false)
  })

  it('stands while the item is as the hide (or the show) left it', () => {
    const { view, ids } = makeTestView()
    expect(itemHiddenIs(view, ids.negroni, false)).toBe(true)
    expect(itemHiddenIs(view, ids.negroni, true)).toBe(false)
    const hidden = reduceView(view, { type: 'setItemHidden', itemId: ids.negroni, hidden: true })
    expect(itemHiddenIs(hidden, ids.negroni, true)).toBe(true)
    expect(itemHiddenIs(hidden, ids.negroni, false)).toBe(false)
  })

  it('does not stand for an item that is gone', () => {
    const { view, ids } = makeTestView()
    const gone = reduceView(view, { type: 'deleteItem', itemId: ids.negroni })
    expect(itemHiddenIs(gone, ids.negroni, false)).toBe(false)
  })
})

describe('moving an item', () => {
  it('puts a reordered item back with the keys it had', () => {
    const { view, ids } = makeTestView()
    const move = {
      itemId: ids.spritz,
      fromSectionId: ids.cocktails,
      toSectionId: ids.cocktails,
      keys: [{ id: ids.spritz, key: 'Zz' }],
    }
    expect(itemMoveKind(move)).toBe('reordered')
    expect(inverseItemMove(view, move)).toEqual({
      itemId: ids.spritz,
      fromSectionId: ids.cocktails,
      toSectionId: ids.cocktails,
      keys: [{ id: ids.spritz, key: 'a1' }],
    })
  })

  it('puts every key of a re-spaced list back, not only the item’s', () => {
    const { view, ids } = makeTestView()
    const move = {
      itemId: ids.spritz,
      fromSectionId: ids.cocktails,
      toSectionId: ids.cocktails,
      keys: [
        { id: ids.spritz, key: 'b0' },
        { id: ids.negroni, key: 'b1' },
      ],
    }
    expect(inverseItemMove(view, move)?.keys).toEqual([
      { id: ids.spritz, key: 'a1' },
      { id: ids.negroni, key: 'a0' },
    ])
  })

  it('takes an item moved to another section back to its place in the first', () => {
    const { view, ids } = makeTestView()
    const move = {
      itemId: ids.lager,
      fromSectionId: ids.beer,
      toSectionId: ids.cocktails,
      keys: [{ id: ids.lager, key: 'a2' }],
    }
    expect(itemMoveKind(move)).toBe('moved')
    expect(inverseItemMove(view, move)).toEqual({
      itemId: ids.lager,
      fromSectionId: ids.cocktails,
      toSectionId: ids.beer,
      keys: [{ id: ids.lager, key: 'a0' }],
    })
  })

  it('takes an item moved out of its section (to Unsorted) back in, at its old place', () => {
    const { view, ids } = makeTestView()
    const move = { itemId: ids.stout, fromSectionId: ids.beer, toSectionId: null, keys: [] }
    expect(itemMoveKind(move)).toBe('unsorted')
    expect(inverseItemMove(view, move)).toEqual({
      itemId: ids.stout,
      fromSectionId: null,
      toSectionId: ids.beer,
      keys: [{ id: ids.stout, key: 'a1' }],
    })
  })

  it('takes an item put in from Unsorted out of the section again', () => {
    const { view, ids } = makeTestView()
    const move = {
      itemId: ids.water,
      fromSectionId: null,
      toSectionId: ids.beer,
      keys: [{ id: ids.water, key: 'a2' }],
    }
    expect(inverseItemMove(view, move)).toEqual({
      itemId: ids.water,
      fromSectionId: ids.beer,
      toSectionId: null,
      keys: [],
    })
  })

  it('offers no Undo when the item was already in the section it goes to', () => {
    const { view, ids } = makeTestView()
    const both = reduceView(view, {
      type: 'placeItem',
      itemId: ids.lager,
      fromSectionId: null,
      toSectionId: ids.cocktails,
      keys: [{ id: ids.lager, key: 'a9' }],
    })
    expect(
      inverseItemMove(both, {
        itemId: ids.lager,
        fromSectionId: ids.beer,
        toSectionId: ids.cocktails,
        keys: [{ id: ids.lager, key: 'a8' }],
      }),
    ).toBeNull()
  })

  it('stands while the item has the place and the keys the move gave it', () => {
    const { view, ids } = makeTestView()
    const move = {
      itemId: ids.spritz,
      fromSectionId: ids.cocktails,
      toSectionId: ids.cocktails,
      keys: [{ id: ids.spritz, key: 'Zz' }],
    }
    const op: ComposerOp = { type: 'placeItem', ...move }
    const after = reduceView(view, op)
    expect(itemMoveStands(view, move)).toBe(false)
    expect(itemMoveStands(after, move)).toBe(true)
    // Moved again meanwhile: the Undo would write over that.
    const again = reduceView(after, {
      ...op,
      keys: [{ id: ids.spritz, key: 'Zy' }],
    })
    expect(itemMoveStands(again, move)).toBe(false)
  })

  it('stands for a move out of a section while the item is out of it', () => {
    const { view, ids } = makeTestView()
    const move = { itemId: ids.stout, fromSectionId: ids.beer, toSectionId: null, keys: [] }
    expect(itemMoveStands(view, move)).toBe(false)
    expect(itemMoveStands(reduceView(view, { type: 'placeItem', ...move }), move)).toBe(true)
  })
})

describe('moving a section', () => {
  it('puts a section moved under another back under its parent, at its old key', () => {
    const { view, ids } = makeTestView()
    const move = {
      sectionId: ids.stirred,
      parentId: ids.beer,
      keys: [{ id: ids.stirred, key: 'a5' }],
    }
    expect(inverseSectionMove(view, move)).toEqual({
      sectionId: ids.stirred,
      parentId: ids.classics,
      keys: [{ id: ids.stirred, key: 'a0' }],
    })
  })

  it('puts a section moved to the top level back under its parent', () => {
    const { view, ids } = makeTestView()
    const move = {
      sectionId: ids.classics,
      parentId: null,
      keys: [{ id: ids.classics, key: 'a9' }],
    }
    expect(inverseSectionMove(view, move)?.parentId).toBe(ids.cocktails)
  })

  it('puts the keys of a reordered list back', () => {
    const { view, ids } = makeTestView()
    const move = {
      sectionId: ids.beer,
      parentId: null,
      keys: [
        { id: ids.beer, key: 'b0' },
        { id: ids.cocktails, key: 'b1' },
      ],
    }
    expect(inverseSectionMove(view, move)).toEqual({
      sectionId: ids.beer,
      parentId: null,
      keys: [
        { id: ids.beer, key: 'a1' },
        { id: ids.cocktails, key: 'a0' },
      ],
    })
  })

  it('offers no Undo for a section the view does not have', () => {
    const { view, ids } = makeTestView()
    const gone = reduceView(view, { type: 'deleteSection', sectionId: ids.beer })
    expect(inverseSectionMove(gone, { sectionId: ids.beer, parentId: null, keys: [] })).toBeNull()
  })

  it('stands while the section has the parent and keys the move gave it', () => {
    const { view, ids } = makeTestView()
    const move = {
      sectionId: ids.beer,
      parentId: ids.cocktails,
      keys: [{ id: ids.beer, key: 'a5' }],
    }
    const after = reduceView(view, { type: 'moveSection', ...move })
    expect(sectionMoveStands(view, move)).toBe(false)
    expect(sectionMoveStands(after, move)).toBe(true)
    const again = reduceView(after, {
      type: 'moveSection',
      ...move,
      keys: [{ id: ids.beer, key: 'a6' }],
    })
    expect(sectionMoveStands(again, move)).toBe(false)
  })
})

describe('delete', () => {
  it('keeps a deleted item and every list it was in', () => {
    const { view, ids } = makeTestView()
    const deleted = deletedItemOf(view, ids.spritz)
    expect(deleted?.item.id).toBe(ids.spritz)
    expect(deleted?.placements).toEqual([{ sectionId: ids.cocktails, sortKey: 'a1' }])
    expect(deletedItemOf(view, ids.water)?.placements).toEqual([])
  })

  it('keeps a deleted section, the sections that went with it and all their placements', () => {
    const { view, ids } = makeTestView()
    const deleted = deletedSectionOf(view, ids.cocktails)
    expect(deleted?.sections.map((section) => section.id)).toEqual([
      ids.cocktails,
      ids.classics,
      ids.stirred,
    ])
    expect(deleted?.parentId).toBeNull()
    expect(deleted?.placements).toEqual([
      { itemId: ids.negroni, sectionId: ids.cocktails, sortKey: 'a0' },
      { itemId: ids.spritz, sectionId: ids.cocktails, sortKey: 'a1' },
      { itemId: ids.daiquiri, sectionId: ids.classics, sortKey: 'a0' },
    ])
    if (deleted === null) throw new Error('unreachable')
    expect(restoredSections(deleted)).toEqual([
      { id: ids.cocktails, hidden: false },
      { id: ids.classics, hidden: false },
      { id: ids.stirred, hidden: false },
    ])
  })

  it('remembers a section that was hidden before it was deleted', () => {
    const { view, ids } = makeTestView()
    const hidden = reduceView(view, { type: 'setSectionHidden', sectionId: ids.beer, hidden: true })
    expect(
      restoredSections(
        deletedSectionOf(hidden, ids.beer) ?? { sections: [], parentId: null, placements: [] },
      ),
    ).toEqual([{ id: ids.beer, hidden: true }])
  })

  it('has nothing to keep for a section or an item that is not there', () => {
    const { view, ids } = makeTestView()
    const gone = reduceView(view, { type: 'deleteSection', sectionId: ids.beer })
    expect(deletedSectionOf(gone, ids.beer)).toBeNull()
    expect(deletedItemOf(gone, ids.menu)).toBeNull()
  })

  it('shows the section and its items again when the delete is taken back', () => {
    const { view, ids } = makeTestView()
    const deleted = deletedSectionOf(view, ids.cocktails)
    if (deleted === null) throw new Error('unreachable')
    const gone = reduceView(view, { type: 'deleteSection', sectionId: ids.cocktails })
    expect(gone.rootIds).toEqual([ids.beer])
    expect(gone.unsortedIds).toContain(ids.negroni)
    const back = reduceView(gone, {
      type: 'restoreSection',
      sections: deleted.sections,
      placements: deleted.placements,
    })
    expect(back.rootIds).toEqual([ids.cocktails, ids.beer])
    expect(back.placements[ids.cocktails]?.map((placement) => placement.itemId)).toEqual([
      ids.negroni,
      ids.spritz,
    ])
    expect(back.placements[ids.classics]?.map((placement) => placement.itemId)).toEqual([
      ids.daiquiri,
    ])
    expect(back.unsortedIds).toEqual([ids.water])
    expect(back.sections[ids.cocktails]?.childIds).toEqual([ids.classics])
  })

  it('puts a section from the middle of the top level back in the middle', () => {
    const { view, ids } = makeTestView()
    const middle = newId('nd')
    const withMiddle = reduceView(view, {
      type: 'addSection',
      section: { ...(view.sections[ids.beer] as ComposerSection), id: middle, sortKey: 'a05' },
    })
    expect(withMiddle.rootIds).toEqual([ids.cocktails, middle, ids.beer])
    const deleted = deletedSectionOf(withMiddle, middle)
    if (deleted === null) throw new Error('unreachable')
    const gone = reduceView(withMiddle, { type: 'deleteSection', sectionId: middle })
    expect(gone.rootIds).toEqual([ids.cocktails, ids.beer])
    const back = reduceView(gone, {
      type: 'restoreSection',
      sections: deleted.sections,
      placements: deleted.placements,
    })
    expect(back.rootIds).toEqual([ids.cocktails, middle, ids.beer])
    expect(back.sections[middle]?.sortKey).toBe('a05')
  })

  it('puts a middle sub-section back among its siblings too', () => {
    const { view, ids } = makeTestView()
    const extra = [newId('nd'), newId('nd')]
    let withKids = view
    for (const [index, id] of extra.entries()) {
      withKids = reduceView(withKids, {
        type: 'addSection',
        section: {
          ...(view.sections[ids.stirred] as ComposerSection),
          id,
          parentId: ids.classics,
          sortKey: `a${index + 1}`,
        },
      })
    }
    // Stirred (a0), extra[0] (a1), extra[1] (a2): the middle one goes and comes back.
    expect(withKids.sections[ids.classics]?.childIds).toEqual([ids.stirred, ...extra])
    const [middle] = extra as [NodeId, NodeId]
    const deleted = deletedSectionOf(withKids, middle)
    if (deleted === null) throw new Error('unreachable')
    const back = reduceView(reduceView(withKids, { type: 'deleteSection', sectionId: middle }), {
      type: 'restoreSection',
      sections: deleted.sections,
      placements: deleted.placements,
    })
    expect(back.sections[ids.classics]?.childIds).toEqual([ids.stirred, ...extra])
  })

  it('shows an item again in the lists it was in when the delete is taken back', () => {
    const { view, ids } = makeTestView()
    const deleted = deletedItemOf(view, ids.spritz)
    if (deleted === null) throw new Error('unreachable')
    const gone = reduceView(view, { type: 'deleteItem', itemId: ids.spritz })
    const back = reduceView(gone, {
      type: 'restoreItem',
      item: deleted.item,
      placements: deleted.placements,
    })
    expect(back.placements[ids.cocktails]?.map((placement) => placement.itemId)).toEqual([
      ids.negroni,
      ids.spritz,
    ])
    expect(back.items[ids.spritz]).toBe(deleted.item)
    // An item that was in Unsorted comes back to Unsorted.
    const water = deletedItemOf(view, ids.water)
    if (water === null) throw new Error('unreachable')
    const waterBack = reduceView(reduceView(view, { type: 'deleteItem', itemId: ids.water }), {
      type: 'restoreItem',
      item: water.item,
      placements: water.placements,
    })
    expect(waterBack.unsortedIds).toEqual([ids.water])
  })
})

describe('moving several items at once (#1450)', () => {
  it('puts them after what is in the target, in their order, and back in their old places', () => {
    const { view, ids } = makeTestView()
    const listed = (view.placements[ids.cocktails] ?? []).map((placement) => placement.itemId)
    const move = planItemsMove(view, listed, ids.cocktails, ids.beer)
    const after = reduceView(view, { type: 'moveItems', ...move })
    const inBeer = (seen: typeof view) =>
      (seen.placements[ids.beer] ?? []).map((placement) => placement.itemId)

    expect(listed.length).toBeGreaterThan(1)
    expect(inBeer(after)).toEqual([...inBeer(view), ...listed])
    expect(after.placements[ids.cocktails]).toEqual([])
    expect(itemsMoveStands(after, move)).toBe(true)
    expect(itemsMoveStands(view, move)).toBe(false)

    const inverse = inverseItemsMove(view, move)
    if (inverse === null) throw new Error('no inverse')
    const back = reduceView(after, { type: 'moveItems', ...inverse })
    expect(back.placements).toEqual(view.placements)
  })
})
