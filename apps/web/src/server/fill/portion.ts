// A portion as the list writes and reads it (D208): a number and one of our units. Pure.
import type { FieldValueOf, MeasurementUnit } from '@restro/core'

type Portion = FieldValueOf<'measurement'>

/** Our units as a person may write them: the unit itself, or its Bulgarian form (`fields.units`). */
const UNITS: ReadonlyMap<string, MeasurementUnit> = new Map([
  ['g', 'g'],
  ['г', 'g'],
  ['kg', 'kg'],
  ['кг', 'kg'],
  ['ml', 'ml'],
  ['мл', 'ml'],
  ['l', 'l'],
  ['л', 'l'],
  ['cl', 'cl'],
  ['сл', 'cl'],
  ['pcs', 'pcs'],
  ['бр', 'pcs'],
])

/** The portion as the list prints it: `0.5 l`. */
export function portionText(portion: Portion): string {
  return `${portion.value} ${portion.unit}`
}

/** The portion a cell means, or null when it is not one. A comma works as the decimal point. */
export function parsePortion(text: string): Portion | null {
  const [, number, word] = /^(\d+(?:[.,]\d+)?)\s*(\p{L}+)\.?$/u.exec(text.trim()) ?? []
  const unit = UNITS.get(word?.toLowerCase() ?? '')
  const value = Number(number?.replace(',', '.'))
  return unit !== undefined && value > 0 ? { value, unit } : null
}
