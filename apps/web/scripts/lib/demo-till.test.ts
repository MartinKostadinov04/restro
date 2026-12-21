import { newId, parseChangeSet } from '@restro/core'
import { describe, expect, it } from 'vitest'

import { DEMO_CATALOGUE, demoPullChangeSet, demoSourceRecords } from './demo-menu'
import {
  DEMO_TILL_BID,
  DEMO_TILL_CATALOGUE,
  DEMO_TILL_OVERRIDES,
  DEMO_TILL_VENUES,
  demoTillOverrideChangeSet,
} from './demo-till'

const integrationId = newId('in')

function pull() {
  const records = demoSourceRecords(DEMO_TILL_CATALOGUE)
  const byType = (type: string) =>
    new Map(
      records
        .filter((record) => record.externalType === type)
        .map((record) => [record.externalId, newId('sr')]),
    )
  return demoPullChangeSet({
    integrationId,
    venueId: newId('vn'),
    menuId: newId('nd'),
    categoryRecords: byType('category'),
    articleRecords: byType('article'),
    catalogue: DEMO_TILL_CATALOGUE,
  })
}

describe('Demo Lounge, the till venue on the made-up barsy instance', () => {
  it('has ids of its own, so it never shares an item with Demo Club Sofia', () => {
    const ids = (catalogue: typeof DEMO_CATALOGUE) => [
      ...catalogue.sections.map((section) => `category:${section.externalId}`),
      ...catalogue.items.map((item) => `article:${item.externalId}`),
    ]
    const club = new Set(ids(DEMO_CATALOGUE))
    expect(ids(DEMO_TILL_CATALOGUE).filter((id) => club.has(id))).toEqual([])
  })

  it('leaves one till venue of the instance free to make a venue from', () => {
    expect(DEMO_TILL_VENUES.map((venue) => venue.bid)).toContain(DEMO_TILL_BID)
    expect(DEMO_TILL_VENUES.filter((venue) => venue.bid !== DEMO_TILL_BID)).toHaveLength(1)
  })

  it('pulls its catalogue as a valid till change set, citing a record for every value', () => {
    const set = pull()
    expect(parseChangeSet(set).ok).toBe(true)
    expect(set.source).toBe(`till:${integrationId}`)
    expect(set.actor).toBe(`integration:${integrationId}`)
    const writes = set.ops.filter((op) => op.op === 'setField')
    expect(writes.every((op) => op.layer === 'till' && op.sourceRecordId !== '')).toBe(true)
    // Every article of this catalogue is created, and none of Demo Club Sofia's.
    const created = set.ops
      .filter((op) => op.op === 'linkSource')
      .map((op) => `${op.link.externalType}:${op.link.externalId}`)
    expect(created).toHaveLength(
      DEMO_TILL_CATALOGUE.sections.length + DEMO_TILL_CATALOGUE.items.length,
    )
    expect(created).toContain('article:56008')
    expect(created).not.toContain('article:55001')
  })

  it('writes the name overrides as the owner, each naming the till text it was written over', () => {
    const nodeIdByArticle = new Map(
      DEMO_TILL_CATALOGUE.items.map((item) => [item.externalId, newId('nd')]),
    )
    const set = demoTillOverrideChangeSet({ nodeIdByArticle, userId: 'usr_demo' })
    expect(parseChangeSet(set).ok).toBe(true)
    expect(set.source).toBe('manual')
    expect(set.actor).toBe('user:usr_demo')
    expect(set.ops).toHaveLength(DEMO_TILL_OVERRIDES.length)
    for (const op of set.ops) {
      expect(op).toMatchObject({ op: 'setField', fieldKey: 'name', layer: 'override' })
    }
    // An item the pull did not make gets no override.
    const none = demoTillOverrideChangeSet({ nodeIdByArticle: new Map(), userId: 'usr_demo' })
    expect(none.ops).toEqual([])
  })

  it('has one override the till still matches and one the till has moved on from', () => {
    const tillName = (externalId: string) => {
      const item = DEMO_TILL_CATALOGUE.items.find(
        (candidate) => candidate.externalId === externalId,
      )
      return item?.en ? { bg_BG: item.bg, en_US: item.en } : { bg_BG: item?.bg }
    }
    const [current, stale] = DEMO_TILL_OVERRIDES
    expect(current && tillName(current.externalId)).toEqual(current?.basis)
    expect(stale && tillName(stale.externalId)).not.toEqual(stale?.basis)
  })
})
