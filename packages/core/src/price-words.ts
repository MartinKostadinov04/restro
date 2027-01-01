// What reads as a price (D220, #1448): a column of prices never becomes an attribute, because guests
// would see a second price beside the real one. Pure, and shared: the page does not offer it, and the
// server refuses the name and the value whoever sends them.
//
// It reads names and texts that say they are a price. A bare number ("12.50") under a name that says
// nothing of the kind is one only beside the item's own price (`isBareAmount`).

import { MAX_ATTRIBUTE_VALUE_LENGTH } from './attributes'
import { CURRENCY_SCALE, decimalToMinor, type Money } from './money'

/** Cyrillic and Greek letters that look like a Latin one, in small letters. */
const LOOK_ALIKE: Readonly<Record<string, string>> = {
  а: 'a', в: 'b', с: 'c', е: 'e', н: 'h', і: 'i', ј: 'j', к: 'k', м: 'm', о: 'o', р: 'p',
  ѕ: 's', т: 't', у: 'y', х: 'x', ԁ: 'd', ԛ: 'q', ԝ: 'w', α: 'a', β: 'b', ε: 'e', η: 'h',
  ι: 'i', κ: 'k', μ: 'm', ο: 'o', ρ: 'p', τ: 't', υ: 'y', χ: 'x', ѵ: 'v', ν: 'v', ı: 'i',
} // biome-ignore format: a table of letters

/** A text as it is compared: small letters, no accents, no hidden characters, look-alikes as one. */
const plain = (text: string): string =>
  [
    ...text
      .normalize('NFKC')
      .replace(/\p{Cf}/gu, '')
      // "ЦенаЕвро", "unitPrice": two words.
      .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
      .toLowerCase()
      .normalize('NFD')
      .replace(/\p{M}/gu, ''),
  ]
    .map((letter) => LOOK_ALIKE[letter] ?? letter)
    .join('')

const wordSet = (...words: readonly string[]) => new Set(words.map(plain))

/** A word that makes a name one of a price wherever it stands, in the languages a menu may have. */
const PRICE_WORDS = wordSet(
  ...['цена', 'цената', 'цени', 'цените', 'ценова', 'ценово', 'ценови', 'ценоразпис', 'цн', 'ц'],
  ...['себестойност', 'пцд', 'cena', 'ceni', 'cenata', 'tsena', 'tseni', 'cijena', 'cene'],
  ...['price', 'prices', 'priced', 'pricing', 'pricelist', 'cost', 'costs', 'rrp', 'msrp'],
  ...['preis', 'preise', 'precio', 'precios', 'prix', 'prezzo', 'prezzi', 'preț', 'prețul'],
  ...['prețuri', 'цены', 'τιμή', 'τιμές', 'fiyat', 'fiyatı', 'fiyatlar'],
)
/** A currency, which does the same. */
const CURRENCIES = wordSet('лв', 'bgn', 'eur', 'usd', 'gbp', 'chf', 'rsd', 'mkd')
/** A word that says a price only when the whole name is made of such words: "лева страна" is none. */
const ALONE = wordSet(
  ...['лев', 'лева', 'евро', 'lev', 'leva', 'euro', 'euros', 'стойност', 'сума', 'продажна'],
  // "Ron" is a rum too.
  ...['доставна', 'единична', 'крайна', 'покупна', 'value', 'ron'],
)
/** What may stand between them. */
const BETWEEN = wordSet('в', 'на', 'за', 'с', 'без', 'ддс', 'vat', 'in', 'per', 'бр', 'брой', 'ед')

const SIGN = /\p{Sc}/u

/** Whether a name says that what stands under it is a price: "ед. цена", "Price EUR", "лв.", "€". */
export function namesPrice(name: string): boolean {
  if (SIGN.test(name.normalize('NFKC'))) return true
  const words = plain(name).match(/\p{L}+/gu) ?? []
  if (words.some((word) => PRICE_WORDS.has(word) || CURRENCIES.has(word))) return true
  return (
    words.some((word) => ALONE.has(word)) &&
    words.every((word) => ALONE.has(word) || BETWEEN.has(word))
  )
}

const NUMBER = String.raw`\d+(?:[ .,'’]\d+)*(?:\s*[,.]?\s*-+)?`
const CURRENCY = String.raw`(?:\p{Sc}|(?:${[
  ...CURRENCIES,
  ...wordSet('лев', 'лева', 'евро', 'lev', 'leva', 'euro', 'euros', 'ron', 'стотинки', 'cent'),
  ...wordSet('cents', 'dollar', 'dollars'),
].join('|')})(?!\p{L})\.?)`
/** An amount of money, with its currency before it or after it. */
const MONEY = new RegExp(
  `(?<!\\p{L})${CURRENCY}\\s*[-+]?\\s*${NUMBER}|${NUMBER}\\s*${CURRENCY}`,
  'gu',
)
/** What may stand beside the amount and leaves the text a price: another number, a measure. */
const BESIDE = new RegExp(
  `${NUMBER}|(?<!\\p{L})(?:${[
    ...wordSet('мл', 'л', 'cl', 'сл', 'ml', 'l', 'гр', 'г', 'g', 'kg', 'кг', 'бр', 'pcs'),
    ...wordSet('за', 'per', 'от', 'from', 'до', 'to', 'или', 'or', 'и', 'and', 'с', 'ддс', 'vat'),
    ...PRICE_WORDS,
  ].join('|')})(?!\\p{L})|[\\p{P}\\p{S}\\s]`,
  'gu',
)

/** Whether a text is an amount of money and nothing else: "12,50 лв.", "€ 5", "5 € / 9.78 лв". */
export function isPriceText(text: string): boolean {
  // A longer one is no value of an attribute at all.
  if (text.length > MAX_ATTRIBUTE_VALUE_LENGTH) return false
  const read = plain(text)
  const rest = read.replace(MONEY, ' ')
  return rest !== read && rest.replace(BESIDE, '') === ''
}

const BARE = /^(\d{1,3}(?:[ .,'\u00A0]\d{3})+|\d+)[.,](\d{1,2})$/

/**
 * Whether a text is the number of this price and nothing else: "12,50" beside an item of 12.50 €. One
 * without a fraction never is: six bottles in a case of an item for 6 € say nothing of its price.
 */
export function isBareAmount(text: string, price: Money): boolean {
  const [, whole = '', fraction] = BARE.exec(text.trim()) ?? []
  if (fraction === undefined || whole.length > 15) return false
  const decimal = `${whole.replace(/\D/g, '')}.${fraction}`
  return decimalToMinor(decimal, CURRENCY_SCALE[price.currency]) === price.amount_minor
}
