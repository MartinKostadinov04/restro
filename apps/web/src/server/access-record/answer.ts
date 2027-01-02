// How an answer reads in the record of access: one short phrase for what somebody got. Nothing of
// the made-up world is in it (no id, name, amount or time), so the same answer is always the same
// text.
//
// A refusal is its own code. A read that says yes is held against the organisation owner's answer
// to the same question: what is missing from it, or differs, is named (`ok, but no tips`), since
// a screen that opens for two people doesn't always show them the same.
import { type Person, WAYS, type Way } from './world'

/** What one call came to: the phrase, and the data behind a yes. */
export interface Outcome {
  readonly said: string
  readonly data?: unknown
}

const REDIRECT = 'NEXT_REDIRECT'
const NOT_FOUND = 'NEXT_HTTP_ERROR_FALLBACK;404'
/** One of our own ids (`vn_…`) or a day, as a key of an object: never the same twice. */
const CHANGING_KEY = /^([a-z]{2}_[\w-]{8,}|\d{4}-\d{2}-\d{2}.*|\d+)$/

/** An address without the world's ids and without its query's values. */
function address(url: string): string {
  return url.replace(/[a-z]{2}_[\w-]{8,}/g, '…').replace(/=[^&]*/g, '')
}

/** What a thrown error says: where Next sends the browser, a page not found, or that it broke. */
export function outcomeOfError(error: unknown): Outcome {
  const digest = (error as { digest?: unknown }).digest
  if (typeof digest === 'string') {
    if (digest.startsWith(REDIRECT)) {
      return { said: `sent to ${address(digest.split(';')[2] ?? '')}` }
    }
    if (digest.startsWith(NOT_FOUND)) return { said: 'not found' }
  }
  const message = error instanceof Error ? error.message : String(error)
  return { said: `broke: ${message.split('\n')[0]?.replace(/[a-z]{2}_[\w-]{8,}/g, '…')}` }
}

/** What a returned value says. */
export async function outcomeOf(value: unknown): Promise<Outcome> {
  if (value instanceof Response) {
    const text = value.headers.get('content-type')?.includes('json') ? await value.text() : ''
    const body: unknown = text === '' ? undefined : JSON.parse(text)
    const error = (body as { error?: unknown } | undefined)?.error
    if (value.status >= 300) {
      return { said: typeof error === 'string' ? `${value.status} ${error}` : `${value.status}` }
    }
    // A route may say no with a 200 and `{ ok: false }`, as an action does.
    return body === undefined ? { said: 'ok' } : outcomeOf(body)
  }
  if (value === null || value === undefined) return { said: 'nothing' }
  if (typeof value === 'object' && (value as { ok?: unknown }).ok === false) {
    const { error, code, reason } = value as Record<string, unknown>
    const why = [error, code, reason].find((part) => typeof part === 'string')
    return { said: why === undefined ? 'refused' : String(why) }
  }
  return { said: 'ok', data: value }
}

/** What stands at each path of an answer, small enough to compare: never a name or an amount. */
function shape(value: unknown, path = '', into = new Map<string, string>()): Map<string, string> {
  if (value === null || value === undefined || value === '') {
    into.set(path, 'none')
  } else if (typeof value === 'boolean') {
    into.set(path, String(value))
  } else if (value instanceof Map || value instanceof Set) {
    shape([...value], path, into)
  } else if (Array.isArray(value)) {
    into.set(path, value.length === 0 ? 'none' : 'some')
    value.forEach((entry) => {
      shape(entry, `${path}[]`, into)
    })
  } else if (value instanceof Date || typeof value !== 'object') {
    into.set(path, 'some')
  } else {
    const entries = Object.entries(value)
    into.set(path, entries.length === 0 ? 'none' : 'some')
    for (const [key, entry] of entries) {
      const step = CHANGING_KEY.test(key) ? '*' : key
      shape(entry, path === '' ? step : `${path}.${step}`, into)
    }
  }
  return into
}

const under = (path: string, above: string) =>
  path !== above && (path.startsWith(`${above}.`) || path.startsWith(`${above}[]`))

/** Paths side by side under one parent are written once: `can.{edit, publish}`. */
function together(paths: readonly string[]): string {
  const byParent = new Map<string, string[]>()
  for (const path of paths) {
    const cut = path.lastIndexOf('.')
    const parent = path.slice(0, cut + 1)
    byParent.set(parent, [...(byParent.get(parent) ?? []), path.slice(cut + 1)])
  }
  return [...byParent]
    .map(([parent, names]) =>
      parent === '' || names.length === 1
        ? names.map((name) => parent + name).join(', ')
        : `${parent}{${names.join(', ')}}`,
    )
    .join(', ')
}

/** Paths that say who is asking, not what they may do. */
const ABOUT_THEM = /(^|\.)(who|you|emailVerified)(\.|$)/

/** How `data` differs from what the owner got, as the highest paths that do; empty when it doesn't. */
export function differences(data: unknown, owners: unknown): string[] {
  const mine = shape(data)
  const theirs = shape(owners)
  const paths = [...new Set([...mine.keys(), ...theirs.keys()])].sort()
  const top: string[] = []
  const found = new Map<string, string[]>()
  for (const path of paths) {
    const [a, b] = [mine.get(path) ?? 'none', theirs.get(path) ?? 'none']
    if (a === b || ABOUT_THEM.test(path) || top.some((above) => under(path, above))) continue
    top.push(path)
    const kind = a === 'none' ? 'no' : b === 'none' ? 'also' : a
    found.set(kind, [...(found.get(kind) ?? []), path])
  }
  return [...found].map(([kind, those]) =>
    kind === 'no' || kind === 'also' ? `${kind} ${together(those)}` : `${together(those)} ${kind}`,
  )
}

/** One question's part of the record: a heading, and a line for each way in and each answer. */
export function sectionOf(
  question: string,
  answers: readonly { readonly person: Person; readonly outcome: Outcome }[],
): string {
  const owners = answers.find((a) => a.person.name === 'owner' && a.person.way === 'own sign-in')
  const phrase = ({ said, data }: Outcome) => {
    if (said !== 'ok' || owners?.outcome.said !== 'ok') return said
    const differs = differences(data, owners.outcome.data)
    return differs.length === 0 ? 'ok' : `ok, but ${differs.join('; ')}`
  }
  const said = answers.map(({ person, outcome }) => ({ person, text: phrase(outcome) }))
  const [first] = said
  if (first !== undefined && said.every(({ text }) => text === first.text)) {
    return `## ${question}\neverybody | ${first.text}`
  }
  const told = (name: string, way: Way) =>
    said.find((a) => a.person.name === name && a.person.way === way)?.text
  const lines = [`## ${question}`]
  for (const way of WAYS) {
    const groups = new Map<string, string[]>()
    for (const { person, text } of said) {
      if (person.way !== way) continue
      // Only what differs from the plain sign-in or the marked tablet, and only what one
      // permission adds to a role.
      if (way === 'signed in earlier' && text === told(person.name, 'own sign-in')) continue
      if (way === 'paired tablet with a PIN' && text === told(person.name, 'tablet with a PIN')) {
        continue
      }
      if (way === 'one old permission' && text === told('empty role', 'own sign-in')) continue
      groups.set(text, [...(groups.get(text) ?? []), person.name])
    }
    for (const [text, names] of groups) lines.push(`${way} | ${names.join(', ')} | ${text}`)
  }
  return lines.join('\n')
}
