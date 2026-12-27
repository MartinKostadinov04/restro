// The switch tells the truth (#1365, D217): what a row's and a section head's switch shows, held
// against what guests get from the real resolver, snapshot builder and live overlay.
import {
  buildLiveOverlay,
  buildSnapshot,
  type Layer,
  liveEditions,
  type MenuDocument,
  type NodeId,
  newId,
  resolve,
  type Scope,
  serviceEditionLayer,
  snapshotEditions,
  VENUE_MENU_TEMPLATE,
} from '@restro/core'
import { describe, expect, it } from 'vitest'

import { itemSwitch, sectionSwitch } from './truth'
import { buildComposerView } from './view-model'

const venueId = newId('vn')
const integration = newId('in')
const DAY = '2026-10-09'

type Row = MenuDocument['values'][number]
type Status = MenuDocument['nodes'][number]['status']

const ids = {
  menu: newId('nd'),
  section: newId('nd'),
  hidden: newId('nd'),
  inside: newId('nd'),
  normal: newId('nd'),
  item: newId('nd'),
  buried: newId('nd'),
  loose: newId('nd'),
}

const row = (
  nodeId: NodeId,
  fieldKey: string,
  layer: Layer,
  value: unknown,
  scope: Scope = 'master',
): Row => ({
  nodeId,
  fieldKey,
  layer,
  scope,
  value,
  valueHash: 'a'.repeat(64),
  source: layer === 'till' ? `till:${integration}` : 'manual',
  observedAt: '2026-10-09T10:00:00.000Z',
  basis: null,
  valid: true,
})

const price = (id: NodeId) =>
  row(id, 'price', 'till', { amount_minor: 500, currency: 'EUR' }, `venue:${venueId}`)

/** An item as the till lists it: named, priced, on sale, shown. */
const listed = (id: NodeId, name: string): Row[] => [
  row(id, 'name', 'till', { bg_BG: name }),
  price(id),
  row(id, 'for_sale', 'till', true, `venue:${venueId}`),
  row(id, 'visible', 'till', true),
  row(id, 'allergens', 'till', []),
]

interface Case {
  /** Rows of the item under test, replacing the listed ones. */
  readonly values?: Row[]
  readonly status?: Status
  readonly linkState?: 'active' | 'missing' | 'deleted'
}

function viewOf({ values, status = 'active', linkState = 'active' }: Case = {}) {
  const node = (
    id: NodeId,
    type: MenuDocument['nodes'][number]['type'],
    parentId: NodeId | null,
    sortKey: string | null,
    state: Status = 'active',
  ) => ({ id, type, parentId, status: state, revision: 1, sortKey })
  const items = [ids.normal, ids.item, ids.buried, ids.loose]
  const doc: MenuDocument = {
    menu: {
      id: ids.menu,
      venueId,
      templateKey: 'venue-menu',
      templateVersion: 1,
      rootNodeId: ids.menu,
    },
    nodes: [
      node(ids.menu, 'menu', null, null),
      node(ids.section, 'section', ids.menu, 'a0'),
      node(ids.hidden, 'section', ids.menu, 'a1', 'hidden'),
      node(ids.inside, 'section', ids.hidden, 'a0'),
      node(ids.normal, 'item', null, null),
      node(ids.item, 'item', null, null, status),
      node(ids.buried, 'item', null, null),
      node(ids.loose, 'item', null, null),
    ],
    values: [
      row(ids.section, 'title', 'manual', { bg_BG: 'Бар' }),
      row(ids.hidden, 'title', 'manual', { bg_BG: 'Склад' }),
      row(ids.inside, 'title', 'manual', { bg_BG: 'Отзад' }),
      ...listed(ids.normal, 'Обикновен'),
      ...(values ?? listed(ids.item, 'Изпитван')),
      ...listed(ids.buried, 'Скрит със секцията'),
      ...listed(ids.loose, 'Неподреден'),
    ],
    links: items.map((nodeId) => ({
      nodeId,
      source: `till:${integration}` as const,
      externalType: 'item',
      externalId: nodeId,
      state: nodeId === ids.item ? linkState : ('active' as const),
    })),
    placements: [
      { itemId: ids.normal, sectionId: ids.section, sortKey: 'a0' },
      { itemId: ids.item, sectionId: ids.section, sortKey: 'a1' },
      { itemId: ids.buried, sectionId: ids.inside, sortKey: 'a0' },
    ],
  }
  const context = {
    venueScope: `venue:${venueId}` as const,
    locales: ['bg_BG' as const],
    now: '2026-10-09T21:00:00.000Z',
  }
  const live = resolve(VENUE_MENU_TEMPLATE, doc, {
    ...context,
    edition: liveEditions(venueId, DAY),
  })
  const published = resolve(VENUE_MENU_TEMPLATE, doc, {
    ...context,
    edition: snapshotEditions(venueId),
  })
  const snapshot = buildSnapshot(published, {
    template: VENUE_MENU_TEMPLATE,
    snapshotId: newId('sn'),
    version: 1,
    publishedAt: context.now,
    menuId: ids.menu,
    venueId,
    edition: ['master', ...snapshotEditions(venueId)],
    locales: { default: 'bg_BG', available: ['bg_BG'] },
    currency: 'EUR',
    assets: {},
    tagVocabulary: {},
  })
  const overlay = buildLiveOverlay(live, snapshot)
  const view = buildComposerView({ doc, resolved: live, displayLocale: 'bg_BG' })
  /** What a guest sees: in the published menu, and not sold out (which guests do not see). */
  const onGuestMenu = (id: NodeId) =>
    snapshot.items[id] !== undefined &&
    snapshot.items[id]?.availability.state !== 'sold_out' &&
    overlay.items[id] === undefined
  return { view, onGuestMenu }
}

const without = (key: string, extra: Row[] = []) => [
  ...listed(ids.item, 'Изпитван').filter((value) => value.fieldKey !== key),
  ...extra,
]
const venueScope = `venue:${venueId}` as const

const CASES: [string, Case, string | null, boolean][] = [
  ['nothing hides it', {}, null, false],
  ['the till no longer lists it', { linkState: 'deleted' }, 'gone', true],
  ['the till lost it in a complete read', { linkState: 'missing' }, 'gone', true],
  [
    'the till hides it',
    { values: without('visible', [row(ids.item, 'visible', 'till', false)]) },
    'tillHidden',
    true,
  ],
  [
    'the till took it off sale',
    { values: without('for_sale', [row(ids.item, 'for_sale', 'till', false, venueScope)]) },
    'offSaleTill',
    true,
  ],
  [
    'another setting takes it off sale',
    {
      values: without('for_sale', [
        row(ids.item, 'for_sale', 'till', true, venueScope),
        row(ids.item, 'for_sale', 'manual', false),
      ]),
    },
    'offSaleOther',
    true,
  ],
  [
    'its ordering setting hides it, which its own switch clears (#1370)',
    { values: without('nothing', [row(ids.item, 'order_mode', 'manual', 'hidden')]) },
    null,
    false,
  ],
  [
    'the owner hid it and its ordering setting does too',
    {
      values: without('nothing', [
        row(ids.item, 'visible', 'manual', false),
        row(ids.item, 'order_mode', 'manual', 'hidden'),
      ]),
    },
    null,
    false,
  ],
  [
    'the till’s ordering setting hides it',
    { values: without('nothing', [row(ids.item, 'order_mode', 'till', 'hidden', venueScope)]) },
    'lockedOther',
    true,
  ],
  ['it has no price', { values: without('price') }, 'noPrice', true],
  ['another finding keeps it off', { values: without('name') }, 'issue', true],
  [
    'it is sold out tonight',
    {
      values: without('nothing', [row(ids.item, 'for_sale', serviceEditionLayer(DAY), false)]),
    },
    'soldOut',
    true,
  ],
  [
    'the owner hid it',
    { values: without('nothing', [row(ids.item, 'visible', 'manual', false)]) },
    null,
    false,
  ],
  ['its stored status hides it', { status: 'hidden' }, null, false],
]

describe('an item’s switch', () => {
  it.each(CASES)('shows what guests see when %s', (_, input, reason, blocked) => {
    const { view, onGuestMenu } = viewOf(input)
    const item = view.items[ids.item]
    if (!item) throw new Error('no item')
    const truth = itemSwitch(item)
    expect(truth.on).toBe(onGuestMenu(ids.item))
    expect(truth.reason?.kind ?? null).toBe(reason)
    expect(truth.blocked).toBe(blocked)
  })

  it('shows its own state in a hidden section and in Unsorted', () => {
    const { view, onGuestMenu } = viewOf()
    for (const id of [ids.buried, ids.loose]) {
      const item = view.items[id]
      if (!item) throw new Error('no item')
      expect(onGuestMenu(id)).toBe(false)
      expect(itemSwitch(item)).toMatchObject({ on: true, blocked: false, reason: null })
    }
  })
})

describe('a section head’s switch', () => {
  it('is on for a shown section, off and pressable for one the owner hid', () => {
    const { view } = viewOf()
    expect(sectionSwitch(view, ids.section)).toEqual({ on: true, blocked: false, line: null })
    expect(sectionSwitch(view, ids.hidden)).toEqual({
      on: false,
      blocked: false,
      line: { kind: 'hidden' },
    })
  })

  it('is off and blocked under a hidden section, naming the one above', () => {
    const { view } = viewOf()
    expect(sectionSwitch(view, ids.inside)).toEqual({
      on: false,
      blocked: true,
      line: { kind: 'parentHidden', sectionId: ids.hidden },
    })
  })

  it('asks to show the one above only where it was the owner who hid it', () => {
    const { view } = viewOf()
    const above = view.sections[ids.hidden]
    if (!above) throw new Error('no section')
    const notOurs = {
      ...view,
      sections: { ...view.sections, [ids.hidden]: { ...above, hidden: false, ownShown: false } },
    }
    expect(sectionSwitch(notOurs, ids.inside).line).toEqual({ kind: 'lockedOther' })
  })
})
