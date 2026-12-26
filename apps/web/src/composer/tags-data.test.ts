// What the Studio's Tags view draws (D217): places in reading order, each item once over all menus,
// and the change an action shows before the server answers.
import { describe, expect, it } from 'vitest'

import { buildTagsData, itemsOfTag, nextTag, tagCounts, tagsReducer } from './tags-data'
import { makeTagsData } from './tags-test-data'
import { makeTestView } from './test-view'

describe('buildTagsData', () => {
  it('lists every section with items in reading order, with its path, and Unsorted last', () => {
    const { data } = makeTagsData()
    expect(data.places.map((place) => place.section)).toEqual([
      'Section a0',
      'Section a0 › Section a0',
      'Section a1',
      'Unsorted',
    ])
  })

  it('counts an item that stands in two menus once, and lists it once', () => {
    const { data, ids } = makeTagsData(['Main', 'Terrace'])
    expect(data.places).toHaveLength(8)
    expect(tagCounts(data).get(ids.signature)).toBe(1)
    expect(itemsOfTag(data, ids.signature).map((item) => item.name)).toEqual(['Negroni'])
  })

  it('has the number beside a tag equal to the items listed under it', () => {
    const { data } = makeTagsData(['Main', 'Terrace'])
    const counts = tagCounts(data)
    for (const tag of data.tags) {
      expect(itemsOfTag(data, tag.id)).toHaveLength(counts.get(tag.id) ?? 0)
    }
  })

  it('leaves out an item the POS no longer lists', () => {
    const { view, ids } = makeTestView()
    const negroni = view.items[ids.negroni]
    if (!negroni) throw new Error('the test view has Negroni')
    const data = buildTagsData(
      [
        {
          name: 'Main',
          view: {
            ...view,
            items: {
              ...view.items,
              [ids.negroni]: { ...negroni, issues: [{ code: 'link_missing' } as never] },
            },
          },
        },
      ],
      [],
      { unnamedItem: 'Unnamed', untitledSection: 'Untitled', unsorted: 'Unsorted' },
    )
    expect(data.items[ids.negroni]).toBeUndefined()
    expect(data.places.flatMap((place) => place.itemIds)).not.toContain(ids.negroni)
  })
})

describe('tagsReducer', () => {
  it('gives a tag to some items and takes it from others in one step', () => {
    const { data, ids } = makeTagsData()
    const next = tagsReducer(data, {
      type: 'items',
      tagId: ids.signature,
      add: [ids.lager, ids.negroni],
      remove: [ids.spritz],
    })
    expect(next.items[ids.lager]?.tags).toEqual([ids.signature])
    expect(next.items[ids.negroni]?.tags.filter((tag) => tag === ids.signature)).toHaveLength(1)
    expect(data.items[ids.lager]?.tags).toEqual([])
  })

  it('adds a new tag at the end, changes one in place and moves one', () => {
    const { data, ids } = makeTagsData()
    const spicy = data.tags[1]
    if (!spicy) throw new Error('Spicy is second')
    const archived = tagsReducer(data, { type: 'upsert', tag: { ...spicy, archived: true } })
    expect(archived.tags.map((tag) => tag.id)).toEqual(data.tags.map((tag) => tag.id))
    const moved = tagsReducer(data, { type: 'move', tagId: ids.local, beforeId: ids.signature })
    expect(moved.tags.map((tag) => tag.id)).toEqual([ids.local, ids.signature, ids.spicy, ids.old])
    const end = tagsReducer(data, { type: 'move', tagId: ids.signature, beforeId: null })
    expect(end.tags.at(-1)?.id).toBe(ids.signature)
  })

  it('names the tag not archived that follows, or null', () => {
    const { data, ids } = makeTagsData()
    expect(nextTag(data, ids.signature)).toBe(ids.spicy)
    expect(nextTag(data, ids.local)).toBeNull()
    expect(nextTag(data, ids.old)).toBeNull()
  })
})
