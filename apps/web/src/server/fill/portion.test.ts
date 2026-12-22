import { MEASUREMENT_UNITS } from '@restro/core'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import bg from '../../../messages/bg.json'
import en from '../../../messages/en.json'
import { parsePortion, portionText } from './portion'

describe('a portion in the list', () => {
  it('is read with a point or a comma, with or without a space', () => {
    expect(parsePortion('500 ml')).toEqual({ value: 500, unit: 'ml' })
    expect(parsePortion('0,5 л')).toEqual({ value: 0.5, unit: 'l' })
    expect(parsePortion(' 0.5L ')).toEqual({ value: 0.5, unit: 'l' })
    expect(parsePortion('330\u00a0МЛ.')).toEqual({ value: 330, unit: 'ml' })
    expect(parsePortion('2 бр')).toEqual({ value: 2, unit: 'pcs' })
    for (const text of ['250 гр', '250гр.', '250 gr', '250 GR.']) {
      expect(parsePortion(text), text).toEqual({ value: 250, unit: 'g' })
    }
  })

  it('is refused when a point or a comma may stand for thousands', () => {
    for (const unit of ['g', 'гр', 'ml', 'мл', 'cl', 'сл', 'pcs', 'бр']) {
      expect(parsePortion(`1,000 ${unit}`), unit).toBeNull()
      expect(parsePortion(`1.500 ${unit}`), unit).toBeNull()
      expect(parsePortion(`1,50 ${unit}`), unit).toMatchObject({ value: 1.5 })
    }
    expect(parsePortion('0,330 l')).toEqual({ value: 0.33, unit: 'l' })
    expect(parsePortion('0,250 kg')).toEqual({ value: 0.25, unit: 'kg' })
  })

  it('knows every unit as either interface language shows it', () => {
    for (const unit of MEASUREMENT_UNITS) {
      for (const shown of [unit, bg.fields.units[unit], en.fields.units[unit]]) {
        expect(parsePortion(`3 ${shown}`), shown).toEqual({ value: 3, unit })
      }
    }
  })

  it('is refused when it is anything else', () => {
    for (const text of [
      '',
      'ml',
      '330',
      '330 oz',
      '0 ml',
      '-5 ml',
      '1 000 ml',
      '2x330 ml',
      '1e3 g',
    ])
      expect(parsePortion(text), text).toBeNull()
  })

  it('reads back what it printed', () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0.001, max: 100_000, noNaN: true }),
        fc.constantFrom(...MEASUREMENT_UNITS),
        (value, unit) => {
          const text = portionText({ value, unit })
          // Refused on purpose: see the thousands above.
          fc.pre(!(/\.\d{3} /.test(text) && ['g', 'ml', 'cl', 'pcs'].includes(unit)))
          expect(parsePortion(text)).toEqual({ value, unit })
        },
      ),
    )
  })
})
