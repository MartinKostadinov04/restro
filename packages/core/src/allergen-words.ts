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
 * More words of absence, for a cell only: `NEGATIONS` decides what a POS item shows, and stays.
 * Every word that begins with "без" counts as well.
 */
const ABSENT: ReadonlySet<string> = new Set([
  ...NEGATIONS,
  'няма',
  'нямат',
  'липсва',
  'липсват',
  'none',
  'zero',
  'never',
  'excluding',
  'except',
  'освен',
  "doesn't",
  "don't",
  "isn't",
  'cannot',
  "can't",
])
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
  const parts = tokens.flatMap((token) => token.replaceAll('’', "'").split('-'))
  if (parts.some((part) => ABSENT.has(part) || part.startsWith('без'))) return 'absent'
  return parts.some((part) => TRACES.has(part)) ? 'traces' : undefined
}

/** The segments with a word in them, cut where `parseAllergenText` cuts. */
function segmentsOf(cell: string): Segment[] {
  const segments: Segment[] = []
  let before = ''
  const add = (from: number, to: number) => {
    const tokens = words(cell.slice(from, to).toLowerCase())
    if (tokens.length === 0) return
    segments.push({ from, to, before, tokens, sign: signOf(tokens) })
    before = ''
  }
  let from = 0
  for (const separator of cell.matchAll(SEPARATORS)) {
    add(from, separator.index)
    before += separator[0]
    from = separator.index + separator[0].length
  }
  add(from, cell.length)
  return segments
}

/** Nothing but signs and filler: it says something about the words next to it. */
const isBare = ({ tokens }: Segment): boolean =>
  tokens.every((token) => FILLERS.has(token) || ABSENT.has(token) || TRACES.has(token))

const LIST_ENDS = /[;|\n\r\t•·]/
/** "и", "or", a slash, a bracket: what stands on both sides is one statement. */
const joins = (separator: string): boolean => !/[,;:|\n\r\t•·.]/.test(separator)

/**
 * The statements of a cell: one segment each, except that "без" and "следи" reach over the words
 * they are said of. "Без глутен и лактоза", "не съдържа: мляко, соя", "следи от ядки, соя" and
 * "мляко (следи)" are one statement each; after "без глутен, мляко" the milk stands alone.
 */
function statementsOf(segments: readonly Segment[]): Segment[][] {
  const statements: Segment[][] = []
  /** How far the sign of the statement in hand reaches. */
  let reach: 'joined' | 'list' | 'all' = 'joined'
  for (const segment of segments) {
    const { before, tokens, sign } = segment
    const last = statements.at(-1)
    const signed = last?.some((one) => one.sign !== undefined) === true
    // "Мляко: не", "мляко (следи)", "gluten and lactose free": said of what stands before it.
    const back =
      last !== undefined &&
      !signed &&
      sign !== undefined &&
      (isBare(segment)
        ? joins(before) || before.trim() === ':'
        : tokens.includes('free') && joins(before))
    if (last !== undefined && back) {
      last.push(segment)
      reach = 'joined'
      continue
    }
    if (last !== undefined && signed && sign === undefined) {
      if (before.includes(':')) reach = 'all'
      const stops = tokens.some((token) => CONTAINS.has(token)) || /\./.test(before)
      const reached =
        reach === 'all' || joins(before) || (reach === 'list' && !LIST_ENDS.test(before))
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
  const line = text.replace(/\s+/gu, ' ').replace(EDGE_PUNCTUATION, '')
  return line.includes('(') && !line.includes(')') ? `${line})` : line
}

/** What tells one question from another: the words, whatever their capitals and spaces. */
export function allergenWordsKey(words: string): string {
  return words.normalize('NFC').toLowerCase().replace(/\s+/gu, ' ').trim()
}

/**
 * Reads a cell of allergens from a person's file. The table, and where the text is cut, are those of
 * `parseAllergenText`. What differs is that nothing uncertain is decided here: an unknown word, one
 * about traces and one that says something is absent are each a question. A cell whose words name no
 * allergen and ask nothing ("продукти") is a question as a whole.
 */
export function readAllergenCell(text: string): AllergenCell {
  const cell = text.normalize('NFC')
  const found: Allergen[] = []
  const questions = new Map<string, AllergenQuestion>()
  const ask = (from: string, suggested: readonly Allergen[]) => {
    const own = tidy(from)
    const key = allergenWordsKey(own)
    if (!questions.has(key)) questions.set(key, { words: own, suggested: inOrder(suggested) })
  }
  const segments = segmentsOf(cell)
  for (const statement of statementsOf(segments)) {
    const read = statement.map(({ tokens }) => readTokens(tokens))
    const named = read.flatMap((one) => one.found)
    const unknown = read.flatMap((one) => one.unknown)
    const signs = statement.map(({ sign }) => sign)
    if (signs.some(Boolean)) {
      const whole = cell.slice(statement[0]?.from, statement.at(-1)?.to)
      const traces = !signs.includes('absent')
      ask(whole, traces ? [...named, ...unknown.flatMap(closeTo)] : [])
      continue
    }
    found.push(...named)
    for (const { from, to } of statement) {
      // The same words with their capitals: cut at the same places as the tokens.
      const own = words(cell.slice(from, to))
      for (const word of own) {
        if (unknown.includes(word.toLowerCase())) ask(word, closeTo(word.toLowerCase()))
      }
    }
  }
  if (segments.length > 0 && found.length === 0 && questions.size === 0) ask(cell, [])
  return { allergens: inOrder(found), questions: [...questions.values()] }
}
