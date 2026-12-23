// The header's kept comparisons (#1203): a result is served only under the stamp it was made
// under, never to another organisation, and the store stays bounded.
import { describe, expect, it } from 'vitest'

import { comparisonMemory } from './comparison-memory'

const menu = (menuId: string, tenantId = 'tn_a') => ({ tenantId, venueId: 'vn_a', menuId })

describe('comparisonMemory', () => {
  it('answers only under the same stamp', () => {
    const memory = comparisonMemory<string>()
    memory.keep(menu('nd_1'), 'one', 'first')
    expect(memory.kept(menu('nd_1'), 'one')).toBe('first')
    expect(memory.kept(menu('nd_1'), 'two')).toBeUndefined()
    memory.keep(menu('nd_1'), 'two', 'second')
    expect(memory.kept(menu('nd_1'), 'one')).toBeUndefined()
    expect(memory.kept(menu('nd_1'), 'two')).toBe('second')
  })

  it('never answers one organisation with another’s result', () => {
    const memory = comparisonMemory<string>()
    memory.keep(menu('nd_1'), 'one', 'of a')
    expect(memory.kept(menu('nd_1', 'tn_b'), 'one')).toBeUndefined()
    memory.keep(menu('nd_1', 'tn_b'), 'one', 'of b')
    expect(memory.kept(menu('nd_1'), 'one')).toBe('of a')
  })

  it('drops the oldest beyond its limit', () => {
    const memory = comparisonMemory<number>(2)
    memory.keep(menu('nd_1'), 's', 1)
    memory.keep(menu('nd_2'), 's', 2)
    // Kept again: it is the newest now.
    memory.keep(menu('nd_1'), 's', 1)
    memory.keep(menu('nd_3'), 's', 3)
    expect(memory.kept(menu('nd_2'), 's')).toBeUndefined()
    expect(memory.kept(menu('nd_1'), 's')).toBe(1)
    expect(memory.kept(menu('nd_3'), 's')).toBe(3)
  })
})
