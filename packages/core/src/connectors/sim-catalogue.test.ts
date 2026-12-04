// The simulated POS's catalogue as records and a change set (#71, #895). A made-up catalogue: "Test
// Bar", invented items and prices.
import { describe, expect, it } from 'vitest'

import { newId } from '../ids'
import {
  type SimCatalogue,
  simCataloguePullChangeSet,
  simCatalogueSourceRecords,
  simRecordKey,
} from './sim-catalogue'

const CATALOGUE: SimCatalogue = {
  sections: [
    {
      id: 'test-drinks',
      title: { bg_BG: 'Тестови напитки', en_US: 'Test drinks' },
      items: [
        {
          article: 'test-lemonade',
          articleName: 'Test Lemonade',
          name: { bg_BG: 'Тестова лимонада' },
          priceMinor: 450,
          optionGroups: [
            {
              id: 'size',
              name: { bg_BG: 'Размер' },
              min: 1,
              max: 1,
              options: [{ id: 'large', name: { bg_BG: 'Голяма' }, priceDeltaMinor: 100 }],
            },
          ],
        },
        {
          article: 'test-cola',
          articleName: 'Test Cola',
          name: { bg_BG: 'Тестова кола' },
          priceMinor: 380,
          soldOut: true,
        },
      ],
    },
  ],
}

describe('the simulated POS catalogue', () => {
  it('cites one record per category, article, option group and option', () => {
    const records = simCatalogueSourceRecords(CATALOGUE)
    expect(records.map((record) => simRecordKey(record.externalType, record.externalId))).toEqual([
      'category:test-drinks',
      'article:test-lemonade',
      'option_group:test-lemonade:size',
      'option:test-lemonade:size:large',
      'article:test-cola',
    ])
    expect(records[1]?.payload).toEqual({
      simulated: true,
      id: 'test-lemonade',
      name: 'Test Lemonade',
      price_minor: 450,
    })
  })

  it('writes only till values, each citing its record, with the POS as the source', () => {
    const records = new Map(
      simCatalogueSourceRecords(CATALOGUE).map((record) => [
        simRecordKey(record.externalType, record.externalId),
        newId('sr'),
      ]),
    )
    const integrationId = newId('in')
    const venueId = newId('vn')
    const jobId = newId('jb')
    const change = simCataloguePullChangeSet({
      catalogue: CATALOGUE,
      integrationId,
      venueId,
      menuId: newId('nd'),
      records,
      observedAt: '2026-12-04T20:00:00.000Z',
      jobId,
    })
    expect(change).toMatchObject({
      source: `till:${integrationId}`,
      actor: `integration:${integrationId}`,
      jobId,
      observedAt: '2026-12-04T20:00:00.000Z',
    })
    const fields = change.ops.filter((op) => op.op === 'setField')
    expect(fields.length).toBeGreaterThan(0)
    for (const op of fields) {
      expect(op.layer).toBe('till')
      expect(op.sourceRecordId).not.toBe('')
      expect(['image', 'description']).not.toContain(op.fieldKey)
    }
    const fieldOf = (externalId: string, fieldKey: string) =>
      fields.find(
        (op) =>
          'link' in op.node && op.node.link.externalId === externalId && op.fieldKey === fieldKey,
      )?.value
    expect(fieldOf('test-lemonade', 'price')).toEqual({ amount_minor: 450, currency: 'EUR' })
    // The POS's own sold-out mark: not for sale at this venue.
    expect(fieldOf('test-cola', 'for_sale')).toBe(false)
    expect(fieldOf('test-lemonade', 'for_sale')).toBe(true)
    expect(fieldOf('test-lemonade:size:large', 'price_delta')).toEqual({
      amount_minor: 100,
      currency: 'EUR',
    })
  })
})
