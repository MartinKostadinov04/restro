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
  ...[
    'себестойност',
    'пцд',
    'евроцена',
    'ценалв',
    'cena',
    'ceni',
    'cenata',
    'tsena',
    'tseni',
    'cijena',
    'cene',
  ],
  ...['price', 'prices', 'priced', 'pricing', 'pricelist', 'cost', 'costs', 'rrp', 'msrp'],
  ...['preis', 'preise', 'precio', 'precios', 'prix', 'prezzo', 'prezzi', 'preț', 'prețul'],
  ...['prețuri', 'цены', 'τιμή', 'τιμές', 'fiyat', 'fiyatı', 'fiyatlar'],
)
/** A currency, which does the same. */
const CURRENCIES = wordSet('лв', 'lv', 'bgn', 'eur', 'usd', 'gbp', 'chf', 'rsd', 'mkd')
/** A word that says a price only when the whole name is made of such words: "лева страна" is none. */
const ALONE = wordSet(
  ...[
    'лев',
    'лева',
    'левове',
    'евро',
    'lev',
    'leva',
    'euro',
    'euros',
    'стойност',
    'stoinost',
    'сума',
    'продажна',
  ],
  // "Ron" is a rum too.
  ...['доставна', 'единична', 'крайна', 'покупна', 'value', 'ron'],
)
/** What may stand between them. */
const BETWEEN = wordSet('в', 'на', 'за', 'с', 'без', 'ддс', 'vat', 'in', 'per', 'бр', 'брой', 'ед')

const SIGN = /\p{Sc}/u

/** Whether a name says that what stands under it is a price: "ед. цена", "Price EUR", "лв.", "€". */
export function namesPrice(name: string): boolean {
  if (SIGN.test(name.normalize('NFKC'))) return true
  // With and without the break at a capital: "unitPrice" is two words, "ЦеНа" is one.
  return [name, name.toLowerCase()].some((text) => {
    const words = plain(text).match(/\p{L}+/gu) ?? []
    if (words.some((word) => PRICE_WORDS.has(word) || CURRENCIES.has(word))) return true
    return (
      words.some((word) => ALONE.has(word)) &&
      words.every((word) => ALONE.has(word) || BETWEEN.has(word))
    )
  })
}

/** A currency as a word of its own, not the start of another one. */
const asWord = (words: Iterable<string>) => String.raw`(?:${[...words].join('|')})(?!\p{L})\.?`
const CODES = [
  ...CURRENCIES,
  ...wordSet('лев', 'лева', 'левове', 'lev', 'leva', 'стотинки', 'cent', 'cents'),
  ...wordSet('dollar', 'dollars'),
]
/** Also a championship and the like: "Euro 2024". */
const EUROS = wordSet('евро', 'euro', 'euros')
/** Also a rum: "Ron 12". */
const RON = wordSet('ron')
/** What may stand between a currency and its number. */
const GAP = String.raw`[\s:=()\[\]~+\-–—]*`
/** A number beside a currency, in either order, whatever else the text says. */
const MONEY = new RegExp(
  [
    // The amount first: "12.50 lv", "5,- €", "12.50 (EUR)".
    String.raw`\d(?:\s*[.,]?\s*[-–—]+)?[\s(\[]*(?:\p{Sc}|${asWord([...CODES, ...EUROS, ...RON])})`,
    String.raw`(?:\p{Sc}|(?<!\p{L})${asWord(CODES)})${GAP}\d`,
    // A year after "euro" is none.
    String.raw`(?<!\p{L})${asWord(EUROS)}${GAP}(?!(?:19|20)\d\d(?!\d|[.,]\d))\d`,
    // Before a number, "ron" is money only with a fraction.
    String.raw`(?<!\p{L})${asWord(RON)}${GAP}\d+[.,]\d`,
  ].join('|'),
  'u',
)

/** Whether a text holds an amount of money: "12,50 лв.", "€ 5", "чаша 12.50 €/порция". */
export function isPriceText(text: string): boolean {
  // A longer one is no value of an attribute at all.
  return text.length <= MAX_ATTRIBUTE_VALUE_LENGTH && MONEY.test(plain(text))
}

const BARE = /^(\d{1,3}(?:[ .,'\u00A0]\d{3})+|\d+)[.,](\d{1,2})$/

/**
 * Whether a text is the number of this price and nothing else: "12,50" beside an item of 12.50 €. One
 * without a fraction never is: six bottles in a case of an item for 6 € say nothing of its price.
 */
export function isBareAmount(text: string, price: Money): boolean {
  const [, whole = '', fraction] =
    BARE.exec(
      text
        .normalize('NFKC')
        .replace(/\p{Cf}/gu, '')
        .trim(),
    ) ?? []
  if (fraction === undefined || whole.length > 15) return false
  const decimal = `${whole.replace(/\D/g, '')}.${fraction}`
  return decimalToMinor(decimal, CURRENCY_SCALE[price.currency]) === price.amount_minor
}
