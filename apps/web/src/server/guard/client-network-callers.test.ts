// #938: every limiter reads the client's address by the deployment's setting. Three limiters
// once read it the `cloudflare` way whatever the setting said, which trusts `CF-Connecting-IP` and
// `X-Real-IP`; where no Cloudflare stands in front (staging, `CLIENT_ADDRESS_FROM=proxy`), a
// visitor could send either header and get a fresh count on every request. `clientNetwork`'s
// source is now required (typecheck catches a call without one); this test also catches a call that
// hard-codes one: each call in the app passes `clientAddressFrom()`.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const WEB = fileURLToPath(new URL('../../../', import.meta.url))
const ROOTS = ['src', 'app'].map((folder) => join(WEB, folder))

function sourceFiles(folder: string): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name)
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : sourceFiles(path)
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : []
  })
}

/** The calls the guard can read: parentheses nested at most one level inside the call. */
function parsedCalls(text: string): string[] {
  return [...text.matchAll(/(?<!function )clientNetwork\(([^()]|\([^()]*\))*\)/g)].map(
    (match) => match[0],
  )
}

/** Every `clientNetwork(` in the text, however deeply its arguments nest. */
function rawCount(text: string): number {
  return [...text.matchAll(/(?<!function )clientNetwork\(/g)].length
}

/** Each source file outside tests, with its text. */
function files(): { file: string; text: string }[] {
  return ROOTS.flatMap(sourceFiles).map((path) => ({
    file: relative(WEB, path).replaceAll('\\', '/'),
    text: readFileSync(path, 'utf8'),
  }))
}

/** Each `clientNetwork(…)` call outside tests and its own definition, with its file. */
function calls(): { file: string; call: string }[] {
  return files().flatMap(({ file, text }) => parsedCalls(text).map((call) => ({ file, call })))
}

/** The files where the parser saw fewer calls than the text holds, with both counts. */
function unparsed(sources: { file: string; text: string }[]): string[] {
  return sources.flatMap(({ file, text }) => {
    const raw = rawCount(text)
    const parsed = parsedCalls(text).length
    return raw === parsed ? [] : [`${file}: ${raw} in the text, ${parsed} parsed`]
  })
}

describe('the limiters read the client address by the deployment setting (#938)', () => {
  it('finds the callers it guards', () => {
    expect(calls().length).toBeGreaterThanOrEqual(6)
  })

  it('passes clientAddressFrom() at every call', () => {
    const missing = calls().filter(({ call }) => !call.includes('clientAddressFrom()'))
    expect(missing).toEqual([])
  })

  // #940: the parser reads one level of nested parentheses; a call it cannot read is never
  // checked above, and the floor cannot notice. Count the calls in the text and compare.
  it('reads every clientNetwork call in the app (none hides in deeper nesting)', () => {
    expect(unparsed(files())).toEqual([])
  })

  it('notices a call whose arguments nest two levels deep', () => {
    const fixture = [
      "const a = clientNetwork(clientAddressFrom(), 'x')",
      "const b = clientNetwork(headersOf(req.get('x')), 'cloudflare')",
    ].join('\n')
    expect(rawCount(fixture)).toBe(2)
    expect(parsedCalls(fixture)).toHaveLength(1)
    expect(unparsed([{ file: 'fixture.ts', text: fixture }])).toEqual([
      'fixture.ts: 2 in the text, 1 parsed',
    ])
  })
})
