// A portion as the list writes and reads it (D208), a number and one of our units, and an alcohol %.
// Pure.
import { type FieldValueOf, type Locale, localeToBcp47, type MeasurementUnit } from '@restro/core'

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

/**
 * An alcohol % as the list prints it, with the decimal sign of the venue's main language, like its
 * prices: a Bulgarian Excel takes `4.8` for a date.
 */
export function percentText(value: number, language: Locale): string {
  return new Intl.NumberFormat(localeToBcp47(language), {
    maximumFractionDigits: 15,
    useGrouping: false,
  }).format(value)
}

/** The number from 0 to 100 a cell means, with or without its %, or null when it is not one. */
export function parsePercent(text: string): number | null {
  const [, number] = /^(\d+(?:[.,]\d+)?)\s*%?$/.exec(text.trim()) ?? []
  const value = Number(number?.replace(',', '.'))
  return value <= 100 ? value : null
}
