// A portion as the list writes and reads it (D208): a number and one of our units. Pure.
import type { FieldValueOf, MeasurementUnit } from '@restro/core'

type Portion = FieldValueOf<'measurement'>

/** Our units as a person may write them: the unit itself, its Bulgarian form (`fields.units`), „гр“. */
const UNITS: ReadonlyMap<string, MeasurementUnit> = new Map([
  ['g', 'g'],
  ['г', 'g'],
  ['gr', 'g'],
  ['гр', 'g'],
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

/** Units nobody writes with thousandths: there `1,000` means a thousand, not one. */
const WHOLE_UNITS: ReadonlySet<MeasurementUnit> = new Set(['g', 'ml', 'cl', 'pcs'])

/** The portion as the list prints it: `0.5 l`. */
export function portionText(portion: Portion): string {
  return `${portion.value} ${portion.unit}`
}

/** The portion a cell means, or null when it is not one. A comma works as the decimal point. */
export function parsePortion(text: string): Portion | null {
  const [, number, word] = /^(\d+(?:[.,]\d+)?)\s*(\p{L}+)\.?$/u.exec(text.trim()) ?? []
  const unit = UNITS.get(word?.toLowerCase() ?? '')
  if (number === undefined || unit === undefined) return null
  if (WHOLE_UNITS.has(unit) && /[.,]\d{3}$/.test(number)) return null
  const value = Number(number.replace(',', '.'))
  return value > 0 ? { value, unit } : null
}
