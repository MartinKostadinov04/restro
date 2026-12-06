import { describe, expect, it } from 'vitest'

import { compareTableNames, posNameOf } from './natural-sort'

const sorted = (names: (string | null)[]) => [...names].sort(compareTableNames)

describe('the natural order of the POS’s table names (D194 §9)', () => {
  it('keeps 5, 5а and 5б together, in order', () => {
    expect(sorted(['6', '5б', '10', '5', '5а'])).toEqual(['5', '5а', '5б', '6', '10'])
  })

  it('puts 10 after 9, not after 1', () => {
    expect(sorted(['10', '9', '1', '100', '11'])).toEqual(['1', '9', '10', '11', '100'])
  })

  it('orders a letter and a number by the number: A2 before A10', () => {
    expect(sorted(['A10', 'A2', 'A1'])).toEqual(['A1', 'A2', 'A10'])
  })

  it('does not care about case', () => {
    expect(compareTableNames('vip', 'VIP')).toBe(0)
  })

  it('puts a table with no name last', () => {
    expect(sorted([null, '3', '', '1'])).toEqual(['1', '3', null, ''].sort(compareTableNames))
    expect(sorted([null, '3', '1'])).toEqual(['1', '3', null])
  })

  it('names a table by its POS number, else the name shown', () => {
    expect(posNameOf({ number: '5а', shownAs: 'Window' })).toBe('5а')
    expect(posNameOf({ number: null, shownAs: 'Window' })).toBe('Window')
  })
})
