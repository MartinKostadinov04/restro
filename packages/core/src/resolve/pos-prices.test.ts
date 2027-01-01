import { describe, expect, it } from 'vitest'

import type { Scope } from '../change-set'
import type { MenuDocument } from '../document/types'
import type { NodeId } from '../ids'
import { newestPosPrices } from './pos-prices'

const item = 'nd_item' as NodeId
const option = 'nd_option' as NodeId
const venue: Scope = 'venue:vn_here'

type Row = MenuDocument['values'][number]
const row = (nodeId: NodeId, minor: number, over: Partial<Row> = {}): Row => ({
  nodeId,
  fieldKey: 'price',
  layer: 'till',
  scope: 'master',
  value: { amount_minor: minor, currency: 'EUR' },
  valueHash: 'h',
  source: 'till:in_1',
  observedAt: '2026-01-01T00:00:00.000Z',
  basis: null,
  valid: true,
  ...over,
})
const prices = (rows: Row[], linked = [item]) => [...newestPosPrices(rows, linked, venue)]

describe('newestPosPrices (D222)', () => {
  it('reads an item’s price and an option’s change of it', () => {
    expect(
      prices([row(item, 500), row(option, 80, { fieldKey: 'price_delta' })], [item, option]),
    ).toEqual([
      [item, 500],
      [option, 80],
    ])
  })

  it('takes the venue’s own price before the master one, and never another venue’s', () => {
    const rows = [
      row(item, 500),
      row(item, 550, { scope: venue }),
      row(item, 900, { scope: 'venue:vn_other' }),
    ]
    expect(prices(rows)).toEqual([[item, 550]])
  })

  it('has no price where the POS holds none it can use: never the master one for a broken own one', () => {
    expect(prices([])).toEqual([[item, null]])
    expect(prices([row(item, 500), row(item, 1, { scope: venue, valid: false })])).toEqual([
      [item, null],
    ])
  })

  it('leaves out every layer but the POS’s, and an item that is not the POS’s', () => {
    expect(prices([row(item, 500), row(item, 700, { layer: 'override' })])).toEqual([[item, 500]])
    expect(prices([row(item, 700)], [])).toEqual([])
  })
})
