// The one reader of allergens in free text, in Bulgarian and English, to the 14 EU codes (D42): for a
// POS's own text (`parseAllergenText`) and for a cell of a file (`readAllergenCell`, D220). Pure, and
// safe in the browser.
//
// Never guessed: a word that is not in the table is reported back as unknown and contributes
// nothing. A segment with a negation ("без глутен", "gluten free") is reported as unknown as a
// whole, so "without gluten" can never become `gluten`. Numbers ("1, 7") are not read as Annex II
// numbers: they are unknown words too.
//
// Where the table is not obvious it errs on the side of the guest: `shellfish` stands for
// crustaceans and molluscs, a word that only hints at traces ("следи от мляко") still counts as
// the allergen it names. That is right for a text nobody is asked about. A file has a person at the
// page, so `readAllergenCell` asks them about such words, and about the ones that say "without".

import { ALLERGENS, type Allergen } from './allergens'

type Table = Readonly<Record<Allergen, readonly string[]>>

/** Lower-case words and phrases (Bulgarian and English) per allergen; a phrase is its words joined by one space. */
const SYNONYMS: Table = {
  gluten: [
    'глутен',
    'глутенови',
    'житни култури',
    'житни',
    'пшеница',
    'пшенични',
    'пшенично',
    'пшеничен',
    'ръж',
    'ръжен',
    'ржен',
    'ечемик',
    'овес',
    'овесени',
    'спелта',
    'камут',
    'gluten',
    'wheat',
    'rye',
    'barley',
    'oats',
    'spelt',
    'kamut',
    'cereals containing gluten',
  ],
  crustaceans: [
    'ракообразни',
    'ракообразните',
    'скариди',
    'раци',
    'рак',
    'омар',
    'омари',
    'crustaceans',
    'crustacean',
    'shrimp',
    'shrimps',
    'prawn',
    'prawns',
    'crab',
    'lobster',
    'crayfish',
  ],
  eggs: ['яйца', 'яйце', 'яйчен', 'яйчни', 'яйчено', 'egg', 'eggs'],
  fish: ['риба', 'риби', 'рибен', 'рибни', 'рибно', 'fish'],
  peanuts: [
    'фъстъци',
    'фъстък',
    'фъстъчен',
    'фъстъчени',
    'фъстъчено',
    'арахиди',
    'peanuts',
    'peanut',
    'groundnuts',
  ],
  soybeans: ['соя', 'соев', 'соеви', 'соево', 'соеви зърна', 'soy', 'soya', 'soybeans', 'soybean'],
  milk: ['мляко', 'млечни', 'млечен', 'млечно', 'лактоза', 'milk', 'dairy', 'lactose'],
  nuts: [
    'ядки',
    'черупкови плодове',
    'черупкови',
    'бадеми',
    'бадем',
    'лешници',
    'лешник',
    'орехи',
    'орех',
    'кашу',
    'шам фъстък',
    'шамфъстък',
    'пекан',
    'бразилски ядки',
    'макадамия',
    'nuts',
    'tree nuts',
    'almonds',
    'almond',
    'hazelnuts',
    'hazelnut',
    'walnuts',
    'walnut',
    'cashews',
    'cashew',
    'pecans',
    'pecan',
    'pistachios',
    'pistachio',
    'macadamia',
    'brazil nuts',
  ],
  celery: ['целина', 'celery', 'celeriac'],
  mustard: ['синап', 'горчица', 'mustard'],
  sesame: ['сусам', 'sesame'],
  sulphites: [
    'сулфити',
    'сулфит',
    'серен диоксид',
    'sulphites',
    'sulphite',
    'sulfites',
    'sulfite',
    'sulphur dioxide',
    'sulfur dioxide',
    'so2',
  ],
  lupin: ['лупина', 'лупин', 'lupin', 'lupine'],
  molluscs: [
    'мекотели',
    'мекотело',
    'миди',
    'мида',
    'калмари',
    'калмар',
    'октопод',
    'стриди',
    'molluscs',
    'mollusc',
    'mollusks',
    'mollusk',
    'mussels',
    'squid',
    'octopus',
    'oysters',
    'scallops',
  ],
}

/** Words that mean one word names two allergens. */
const MULTI: Readonly<Record<string, readonly Allergen[]>> = {
  shellfish: ['crustaceans', 'molluscs'],
}

/** Words that carry no allergen: labels, "contains", connectives, filler of the official wording. */
const FILLERS: ReadonlySet<string> = new Set([
  'алергени',
  'алерген',
  'алергия',
  'съдържа',
  'съдържат',
  'съдържащи',
  'съдържащ',
  'съдържащо',
  'включително',
  'вкл',
  'продукти',
  'продукт',
  'на',
  'от',
  'тях',
  'негова',
  'основа',
  'и',
  'или',
  'с',
  'със',
  'може',
  'да',
  'следи',
  'следа',
  'allergens',
  'allergen',
  'allergy',
  'contains',
  'contain',
  'including',
  'products',
  'product',
  'and',
  'or',
  'of',
  'from',
  'with',
  'may',
  'traces',
  'trace',
  'the',
  'a',
  'an',
])

/** A word that turns a segment into a statement about absence. */
const NEGATIONS: ReadonlySet<string> = new Set([
  'без',
  'не',
  'free',
  'without',
  'no',
  'not',
  'non',
  'безглутенов',
  'безглутенова',
  'безлактозен',
  'безлактозно',
])

const MAX_PHRASE_WORDS = 3
/** E220 to E228 are sulphur dioxide and the sulphites (EU Annex II, point 12). */
const SULPHITE_E_NUMBER = /^e22[0-8]$/

const PHRASES: ReadonlyMap<string, readonly Allergen[]> = (() => {
  const map = new Map<string, readonly Allergen[]>()
  for (const allergen of ALLERGENS) {
    for (const phrase of SYNONYMS[allergen]) map.set(phrase, [allergen])
  }
  for (const [word, allergens] of Object.entries(MULTI)) map.set(word, allergens)
  return map
})()

// Separators between statements: commas, semicolons, colons, slashes, bullets, brackets, a full
// stop that ends a word, and the connectives "и" / "and" / "or" / "или" between spaces.
const SEPARATORS = /[,;:/|\n\r\t•·+&()[\]{}]|\.(?=\s|$)|\s+(?:и|или|and|or)\s+/giu
const EDGE_PUNCTUATION = /^[\s"'«»„“”‹›*.!?\-–—]+|[\s"'«»„“”‹›*.!?\-–—]+$/gu

function words(segment: string): string[] {
  return segment
    .replace(EDGE_PUNCTUATION, '')
    .split(/\s+/u)
    .map((word) => word.replace(EDGE_PUNCTUATION, ''))
    .filter((word) => word !== '')
}

/** What the words of one segment name, and those the table does not know, in their order. */
function readTokens(tokens: readonly string[]): { found: Allergen[]; unknown: string[] } {
  const found: Allergen[] = []
  const unknown: string[] = []
  let index = 0
  while (index < tokens.length) {
    let matched = 0
    for (let size = Math.min(MAX_PHRASE_WORDS, tokens.length - index); size >= 1; size--) {
      const allergens = PHRASES.get(tokens.slice(index, index + size).join(' '))
      if (allergens !== undefined) {
        found.push(...allergens)
        matched = size
        break
      }
    }
    if (matched > 0) {
      index += matched
      continue
    }
    const token = tokens[index] ?? ''
    if (SULPHITE_E_NUMBER.test(token)) found.push('sulphites')
    else if (!FILLERS.has(token)) unknown.push(token)
    index += 1
  }
  return { found, unknown }
}

/** Deduplicated, in the order of `ALLERGENS`. */
const inOrder = (found: readonly Allergen[]): Allergen[] =>
  ALLERGENS.filter((allergen) => found.includes(allergen))

export interface ParsedAllergens {
  /** Recognised allergens, deduplicated, in the order of `ALLERGENS`. */
  readonly allergens: readonly Allergen[]
  /** Words (or negated statements) the table does not know, in order of appearance, without repeats. */
  readonly unknown: readonly string[]
}

/** Parses a free-text list of allergens into EU-14 codes and the words it could not read. */
export function parseAllergenText(text: string): ParsedAllergens {
  const found: Allergen[] = []
  const unknown = new Set<string>()
  for (const segment of text.toLowerCase().split(SEPARATORS)) {
    const tokens = words(segment)
    if (tokens.some((token) => NEGATIONS.has(token))) {
      unknown.add(tokens.join(' '))
      continue
    }
    const read = readTokens(tokens)
    found.push(...read.found)
    for (const word of read.unknown) unknown.add(word)
  }
  return { allergens: inOrder(found), unknown: [...unknown] }
}

// --- a cell of a file ---------------------------------------------------------------------------

/** Words of a cell that a person settles: which allergens they mean, or none. */
export interface AllergenQuestion {
  /** The person's own words. */
  readonly words: string
  /** What they most likely mean; empty = nothing close, or they say that something is absent. */
  readonly suggested: readonly Allergen[]
}

export interface AllergenCell {
  /** The allergens the cell names beyond doubt. */
  readonly allergens: readonly Allergen[]
  /** In their order, each once. */
  readonly questions: readonly AllergenQuestion[]
}

/**
 * Letters that look alike in Latin and Cyrillic, and the digits written for letters: a word of
 * absence typed on the wrong keyboard still counts. Accents and invisible marks are dropped.
 */
const LOOKS_LIKE: Readonly<Record<string, string>> = {
  ...{ a: 'а', b: 'в', c: 'с', e: 'е', h: 'н', i: 'і', k: 'к', m: 'м', n: 'п', o: 'о', p: 'р' },
  ...{ r: 'г', t: 'т', u: 'и', x: 'х', y: 'у', '3': 'з', '6': 'б' },
}
export const foldLookalikes = (word: string): string =>
  word
    .normalize('NFKD')
    .replace(/[\p{M}\p{Cf}]/gu, '')
    .toLowerCase()
    .replace(/[abcehikmnoprtuxy36]/g, (letter) => LOOKS_LIKE[letter] ?? letter)

/** More words of absence, for a cell only: `NEGATIONS` decides what a POS item shows, and stays. */
const ABSENT: ReadonlySet<string> = new Set(
  [
    ...NEGATIONS,
    ...['ни', 'нито', 'няма', 'нямат', 'никакъв', 'никаква', 'никакво', 'никакви', 'липсва'],
    ...['липсват', 'освен', 'изключва', 'минус', 'нула', 'нулев', 'нулева', 'нулево', 'нулеви'],
    ...['свободен', 'свободна', 'свободно', 'свободни', 'ne', 'nyama', 'niama', 'nqma'],
    ...['none', 'nor', 'neither', 'never', 'nothing', 'nil', 'zero', 'minus', 'excluding'],
    ...['excludes', 'excluded', 'except', 'absent', 'lacks', 'lacking', 'cannot', 'nope'],
    ...["doesn't", "don't", "isn't", "aren't", "can't", "won't", 'doesnt', 'dont', 'isnt'],
    ...['нет', 'кроме', 'sans', 'ohne', 'senza', 'sin', 'fara'],
  ].map(foldLookalikes),
)
/** What a word of absence begins with: "безглутеново", "отсъстват", "excluding". */
const ABSENT_BEGINS = [
  ...['без', 'bez', 'няма', 'лиш', 'отсъств', 'липс', 'изкл', 'искл', 'премахн', 'отстран'],
  ...['excl', 'except', 'missing', 'omit', 'absen', 'lack', 'remov', 'avoid', 'devoid'],
].map(foldLookalikes)
/** And ends with: "glutenfree", "eggless". */
const ABSENT_ENDS = ['free', 'less'].map(foldLookalikes)
function isAbsent(token: string): boolean {
  if (token === '∅') return true
  const word = foldLookalikes(token).replaceAll(/[’`´]/g, "'")
  return [word, ...word.split(/[-\u2010-\u2015\u2212'’]/u)].some(
    (part) =>
      ABSENT.has(part) ||
      ABSENT_BEGINS.some((begin) => part.startsWith(begin)) ||
      ABSENT_ENDS.some((end) => part.endsWith(end)),
  )
}

/** "w/o" and "n/a" in letters of either alphabet, "0%", and a cross. */
const SIGNS_OF_ABSENCE = new RegExp(
  [
    String.raw`(?<![\p{L}\p{N}])(?:[wш]\s*[/\\]\s*[oо0](?:ut)?|[nнп]\s*[/\\]\s*[aа])(?![\p{L}\p{N}])`,
    String.raw`(?<![\p{L}\p{N}]|\p{N}[.,])0+(?:[.,]0+)?\s*%?(?![\p{L}\p{N}])`,
    String.raw`(?<![\p{L}\p{N}])[oо]\s*%`,
    '[✗✘✕✖×❌❎☒🚫⛔∅]',
  ].join('|'),
  'giu',
)
const DASH = String.raw`[-\u2010-\u2015\u2212\u2796\uFE63\uFF0D]`
/** A dash with nothing of its own after it: "глутен -, мляко", "(-)", "мляко: -". */
const DASH_AT_END = new RegExp(
  String.raw`${DASH}+(?=\s*(?:[,;:/|•·+&()[\]{}]|\.(?:\s|$)|[\n\r]|$))`,
  'gu',
)
/** Any dash that is not inside a word: beside a plus it may be a minus. */
const DASH_APART = new RegExp(
  String.raw`(?<![\p{L}\p{N}-])${DASH}+|${DASH}+(?![\p{L}\p{N}-])`,
  'gu',
)
const PLUS = /[+\uFF0B\u2795✓✔✅☑]/u
/**
 * The cell with its signs of absence as "∅", each as long as it was, so that the places in the cell
 * stay the same. A cell of dashes alone is an empty one.
 */
function withSigns(cell: string): string {
  const mark = (sign: string) => '∅'.repeat(sign.length)
  const marked = cell.replace(SIGNS_OF_ABSENCE, mark)
  if (!/[\p{L}\p{N}]/u.test(cell)) return marked
  return marked.replace(PLUS.test(cell) ? DASH_APART : DASH_AT_END, mark).replace(DASH_AT_END, mark)
}

const TRACES: ReadonlySet<string> = new Set([
  'следи',
  'следите',
  'следа',
  'може',
  'могат',
  'възможно',
  'възможни',
  'евентуално',
  'trace',
  'traces',
  'may',
  'might',
  'possible',
  'possibly',
])
const CONTAINS: ReadonlySet<string> = new Set([
  'съдържа',
  'съдържат',
  'contains',
  'contain',
  'containing',
])
/**
 * Words that describe one allergen and can never say that it is absent ("краве мляко"). They ask
 * nothing where that allergen is named with them. Anywhere else ("краве и яйца") they are unknown
 * words, or what they stand for would be lost unseen.
 */
const DESCRIBES: ReadonlyMap<string, Allergen> = new Map(
  [
    ...['прясно', 'краве', 'козе', 'овче', 'биволско'],
    ...['fresh', 'cow', 'cows', "cow's", 'goat', 'goats', "goat's", 'sheep', "sheep's", 'buffalo'],
  ].map((word) => [word, 'milk'] as const),
)
/**
 * The words the reader does not know and that may say anything; `named` is what the words they
 * stand with name.
 */
const strangers = (tokens: readonly string[], named: readonly Allergen[] = []): string[] =>
  readTokens(tokens).unknown.filter((token) => {
    const describes = DESCRIBES.get(token.replace(/[’`´]/g, "'"))
    const settled = describes !== undefined && named.includes(describes)
    return !settled && !TRACES.has(token) && !CONTAINS.has(token)
  })
const namedIn = (statement: readonly Segment[]): Allergen[] =>
  statement.flatMap(({ tokens }) => readTokens(tokens).found)

/** "изкл. глутен", "w.o. nuts": the stop of a short word nobody knows ends no piece. */
function isAbbreviated(before: string): boolean {
  const token = words(before.toLowerCase()).at(-1) ?? ''
  const letters = token.replace(/[^\p{L}]/gu, '').length
  return letters > 0 && letters <= 5 && readTokens([token]).unknown.length > 0
}

interface Segment {
  /** Where it stands in the cell. */
  readonly from: number
  readonly to: number
  /** What stands between it and the one before. */
  readonly before: string
  readonly tokens: readonly string[]
  readonly sign: 'absent' | 'traces' | undefined
}

function signOf(tokens: readonly string[]): Segment['sign'] {
  if (tokens.some(isAbsent)) return 'absent'
  return tokens.some((token) => token.split('-').some((part) => TRACES.has(part)))
    ? 'traces'
    : undefined
}

/** "б.о.глутен", without a space: an unknown word beside an allergen too. */
function apart(token: string): readonly string[] {
  const parts = token.split('.').filter((part) => part !== '')
  const { found, unknown } = readTokens(parts)
  return found.length > 0 && unknown.length > 0 ? parts : [token]
}

/** The segments with a word in them, cut where `parseAllergenText` cuts, but for abbreviations. */
function segmentsOf(cell: string): Segment[] {
  const segments: Segment[] = []
  let before = ''
  const add = (from: number, to: number) => {
    const own = words(cell.slice(from, to).toLowerCase().replace(/∅+/g, ' ∅ '))
    const tokens = own.flatMap(apart)
    if (tokens.length === 0) return
    segments.push({ from, to, before, tokens, sign: signOf(tokens) })
    before = ''
  }
  let from = 0
  for (const separator of cell.matchAll(SEPARATORS)) {
    if (separator[0] === '.' && isAbbreviated(cell.slice(from, separator.index))) continue
    add(from, separator.index)
    before += separator[0]
    from = separator.index + separator[0].length
  }
  add(from, cell.length)
  return segments
}

/** Nothing but signs and filler: it says something about the words next to it. */
const isBare = ({ tokens }: Segment): boolean =>
  tokens.every((token) => FILLERS.has(token) || TRACES.has(token) || isAbsent(token))

const LIST_ENDS = /[;|\n\r\t•·]/
/** "и", "or", a slash, a bracket: what stands on both sides is one statement. */
const joins = (separator: string): boolean => !/[,;:|\n\r\t•·.]/.test(separator)

/**
 * The statements of a cell without a word of absence: one for each comma, except that "следи"
 * reaches over the words it is said of: "следи от ядки, соя", "мляко (следи)".
 */
function statementsOf(segments: readonly Segment[]): Segment[][] {
  const statements: Segment[][] = []
  /** How far the traces of the statement in hand reach. */
  let reach: 'joined' | 'list' | 'all' = 'joined'
  for (const segment of segments) {
    const { before, tokens, sign } = segment
    const last = statements.at(-1)
    const signed = last?.some((one) => one.sign !== undefined) === true
    // "Мляко: следи", "мляко (следи)": said of what stands before it.
    const back =
      !signed && sign !== undefined && isBare(segment) && /^[^,;|\n\r\t•·.]*$/.test(before)
    if (last !== undefined && back) {
      last.push(segment)
      reach = 'joined'
      continue
    }
    if (last !== undefined && sign === undefined) {
      if (signed && before.includes(':')) reach = 'all'
      const stops = signed && (tokens.some((token) => CONTAINS.has(token)) || /\./.test(before))
      const reached =
        joins(before) ||
        (signed
          ? reach === 'all' || (reach === 'list' && !LIST_ENDS.test(before))
          : before.trim() === ':')
      if (!stops && reached) {
        last.push(segment)
        continue
      }
    }
    statements.push([segment])
    const lists = tokens.some((token) => CONTAINS.has(token) || /^(следи|traces?)$/.test(token))
    reach = lists ? 'list' : 'joined'
  }
  return statements
}

/** A colon or a bracket: the words on one side are said of the whole list on the other. */
const saidOfList = (separator = ''): boolean =>
  /[:([{]/.test(separator) || /[)\]}]\s*$/.test(separator)

/**
 * Whether an unknown word is said of an allergen, or of the list: "лишен от глутен, мляко",
 * "отсъстват: глутен". Then it may be a "without" nobody listed here, and how far it reaches is not
 * known.
 */
function inDoubt(segments: readonly Segment[]): boolean {
  if (namedIn(segments).length === 0) return false
  const unknown = new Set(
    statementsOf(segments).flatMap((statement) => {
      const named = namedIn(statement)
      return statement.filter(({ tokens }) => strangers(tokens, named).length > 0)
    }),
  )
  return segments.some(
    (segment, at) =>
      unknown.has(segment) &&
      (namedIn([segment]).length > 0 ||
        saidOfList(segment.before) ||
        saidOfList(segments[at + 1]?.before)),
  )
}

/**
 * The statements of a cell that says somewhere that something is absent, or may. Each part of it, cut only
 * where a list ends, is one; before "без" with its own word after it, a new one begins. A word of
 * absence that names nothing itself ("Не съдържа:", "няма") is about the whole cell.
 */
function partsOf(segments: readonly Segment[]): Segment[][] {
  const parts: Segment[][] = []
  for (const segment of segments) {
    const last = parts.at(-1)
    if (last === undefined || LIST_ENDS.test(segment.before) || segment.before.includes('.')) {
      parts.push([segment])
    } else last.push(segment)
  }
  const ofAll = parts.some((part) => {
    const [first, second] = part
    if (first === undefined || readTokens(first.tokens).found.length > 0) return false
    if (first.sign !== 'absent' && strangers(first.tokens).length === 0) return false
    const next = second ?? segments[segments.indexOf(first) + 1]
    return (
      next?.before.includes(':') === true ||
      (first.sign === 'absent' && second === undefined && isBare(first))
    )
  })
  if (ofAll) return [[...segments]]
  return parts.flatMap((part) => {
    const at = part.findIndex(({ sign }) => sign === 'absent')
    const own = part[at]?.tokens.filter((token) => !FILLERS.has(token)) ?? []
    const last = own.at(-1) ?? ''
    // "Nut free", "мляко: не": said of what stands before it, so of the whole list.
    const back = isAbsent(last)
    return at <= 0 || back ? [part] : [part.slice(0, at), part.slice(at)]
  })
}

/** Single letters to add, drop, change or swap between two words; `most` + 1 when there are more. */
function lettersApart(a: string, b: string, most: number): number {
  if (Math.abs(a.length - b.length) > most) return most + 1
  let older: number[] = []
  let old = Array.from({ length: b.length + 1 }, (_, at) => at)
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    for (let j = 1; j <= b.length; j++) {
      const same = a[i - 1] === b[j - 1]
      let least = Math.min(
        (old[j] ?? 0) + 1,
        (row[j - 1] ?? 0) + 1,
        (old[j - 1] ?? 0) + (same ? 0 : 1),
      )
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        least = Math.min(least, (older[j - 2] ?? 0) + 1)
      }
      row.push(least)
    }
    older = old
    old = row
  }
  return old[b.length] ?? 0
}

/**
 * The allergen an unknown word is close to: a slip of a letter or two, or another ending of a word
 * in the table ("сусамово"). Empty when none is, or when two allergens are equally close.
 */
function closeTo(word: string): readonly Allergen[] {
  const parts = readTokens(word.split('-')).found
  if (parts.length > 0) return parts
  let best = Number.POSITIVE_INFINITY
  let close = new Map<string, readonly Allergen[]>()
  for (const [phrase, allergens] of PHRASES) {
    const shorter = Math.min(word.length, phrase.length)
    if (shorter < 4) continue
    const most = shorter < 6 ? 1 : 2
    const ending = word.startsWith(phrase) && word.length - phrase.length <= 3
    const apart = ending ? 1 : lettersApart(word, phrase, most)
    if (apart > most || apart > best) continue
    if (apart < best) close = new Map()
    best = apart
    close.set(allergens.join(), allergens)
  }
  const [only, ...others] = close.values()
  return only !== undefined && others.length === 0 ? only : []
}

/** The words as a person reads them: on one line, without the marks around them. */
function tidy(text: string): string {
  const line = text.replace(/\s+/gu, ' ')
  return line.includes('(') && !line.includes(')') ? `${line})` : line
}

/** What tells one question from another: the words, whatever their capitals and spaces. */
export function allergenWordsKey(words: string): string {
  return words.normalize('NFC').toLowerCase().replace(/\s+/gu, ' ').trim()
}

/**
 * Reads a cell of allergens from a person's file. The table, and where the text is cut, are those of
 * `parseAllergenText`. What differs is that nothing uncertain is decided here, and in doubt it asks:
 * - a cell with a word of absence anywhere gives no allergen by itself. What it says is absent is
 *   asked about without a suggestion, the rest of it with one;
 * - so does a cell with an unknown word beside an allergen, or joined to the list by a colon or a
 *   bracket: it may say "without". An unknown word between commas is asked about by itself;
 * - words about traces are asked about;
 * - a cell whose words name no allergen and ask nothing ("продукти") is a question as a whole.
 */
export function readAllergenCell(text: string): AllergenCell {
  const cell = text.normalize('NFC')
  const found: Allergen[] = []
  const questions = new Map<string, AllergenQuestion>()
  const marked = withSigns(cell)
  const segments = segmentsOf(marked)
  /** Asks about a stretch of the cell, without the marks around it; a sign of absence stays. */
  const ask = (from: number, to: number, suggested: readonly Allergen[]) => {
    const text = marked.slice(from, to)
    const inner = text.replace(EDGE_PUNCTUATION, '')
    const start = from + text.indexOf(inner)
    const own = tidy(cell.slice(start, start + inner.length))
    const key = allergenWordsKey(own)
    if (!questions.has(key)) questions.set(key, { words: own, suggested: inOrder(suggested) })
  }
  const says = segments.some(({ sign }) => sign === 'absent') || inDoubt(segments)
  for (const statement of says ? partsOf(segments) : statementsOf(segments)) {
    const from = statement[0]?.from ?? 0
    const to = statement.at(-1)?.to ?? cell.length
    const named = namedIn(statement)
    const unknown =
      named.length > 0
        ? statement.flatMap((one) => strangers(one.tokens, named))
        : statement.flatMap((one) => readTokens(one.tokens).unknown)
    const signs = statement.map(({ sign }) => sign)
    if (signs.includes('absent')) {
      // "Мляко (+)" keeps its plus.
      const plus = /^(?:\s*(?:\(\s*\+\s*\)|:\s*\+|[+)\]}]))*/.exec(cell.slice(to))?.[0] ?? ''
      ask(from, to + plus.length, [])
    } else if (says || signs.includes('traces') || unknown.length > 0) {
      // Nothing to ask of a word like "алергени" alone.
      if (named.length + unknown.length + signs.filter(Boolean).length === 0) continue
      ask(from, to, [...named, ...unknown.flatMap(closeTo)])
    } else found.push(...named)
  }
  if (segments.length > 0 && found.length === 0 && questions.size === 0) ask(0, cell.length, [])
  return { allergens: inOrder(found), questions: [...questions.values()] }
}
