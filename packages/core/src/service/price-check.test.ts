// The price the phone showed against the newest one (D222, #1478): integer minor units (rule 8),
// options included, and an order passes only when every shown unit price is the server's own.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { newId } from '../ids'
import { changedPrices, type SeenPriceLine } from './price-check'
import type { SendMenu, SendMenuItem } from './send-menu'

const beer = newId('nd')
const gin = newId('nd')
const lime = newId('nd')
const large = newId('nd')

const item = (priceMinor: number, options: [string, number][] = []): SendMenuItem => ({
  priceMinor,
  orderable: true,
  soldOut: false,
  name: 'Item',
  options: new Map(options.map(([id, deltaMinor]) => [id, { deltaMinor, name: 'Option' }])),
})

const menu: SendMenu = {
  currency: 'EUR',
  items: new Map([
    [beer, item(450)],
    [
      gin,
      item(700, [
        [lime, 50],
        [large, 300],
      ]),
    ],
  ]),
}

const line = (itemId: string, seenUnitMinor: number, optionIds: string[] = []): SeenPriceLine => ({
  itemId,
  optionIds,
  seenUnitMinor,
})

describe('changedPrices (D222)', () => {
  it('finds nothing when every shown price is the newest one, options included', () => {
    expect(changedPrices(menu, [line(beer, 450), line(gin, 1050, [lime, large])])).toEqual([])
  })

  it('lists every changed line, up or down, with its old and new unit price', () => {
    expect(changedPrices(menu, [line(beer, 500), line(gin, 700), line(gin, 740, [lime])])).toEqual([
      { itemId: beer, optionIds: [], oldMinor: 500, newMinor: 450 },
      { itemId: gin, optionIds: [lime], oldMinor: 740, newMinor: 750 },
    ])
  })

  it('names an item once when two lines of it differ only in their note', () => {
    expect(changedPrices(menu, [line(beer, 400), line(beer, 400)])).toHaveLength(1)
    expect(
      changedPrices(menu, [line(gin, 1, [lime, large]), line(gin, 1, [large, lime])]),
    ).toHaveLength(1)
  })

  it('leaves a line the menu cannot price to the refusal that says so', () => {
    expect(changedPrices(menu, [line(newId('nd'), 100), line(beer, 450, [lime])])).toEqual([])
  })

  it('passes an order only when every shown unit price equals the server’s (rule 8)', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            price: fc.integer({ min: 0, max: 1_000_000 }),
            deltas: fc.array(fc.integer({ min: 0, max: 100_000 }), { maxLength: 4 }),
            // Mostly the right price, else off by any amount, one minor unit included.
            off: fc.oneof(
              { weight: 3, arbitrary: fc.constant(0) },
              fc.integer({ min: -3, max: 3 }),
              fc.integer(),
            ),
          }),
          { minLength: 1, maxLength: 8 },
        ),
        (rows) => {
          const items = new Map<string, SendMenuItem>()
          const lines: SeenPriceLine[] = []
          const expected: number[] = []
          for (const row of rows) {
            const itemId = newId('nd')
            const options = row.deltas.map((delta): [string, number] => [newId('nd'), delta])
            items.set(itemId, item(row.price, options))
            const unit = row.price + row.deltas.reduce((sum, delta) => sum + delta, 0)
            expected.push(unit)
            lines.push(
              line(
                itemId,
                unit + row.off,
                options.map(([id]) => id),
              ),
            )
          }
          const changes = changedPrices({ currency: 'EUR', items }, lines)
          const same = lines.every((entry, index) => entry.seenUnitMinor === expected[index])
          expect(changes.length === 0).toBe(same)
          expect(changes).toEqual(
            lines.flatMap((entry, index) =>
              entry.seenUnitMinor === expected[index]
                ? []
                : [
                    {
                      itemId: entry.itemId,
                      optionIds: entry.optionIds,
                      oldMinor: entry.seenUnitMinor,
                      newMinor: expected[index],
                    },
                  ],
            ),
          )
        },
      ),
    )
  })
})
