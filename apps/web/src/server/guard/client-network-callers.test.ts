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

/** Each `clientNetwork(…)` call outside tests and its own definition, with its file. */
function calls(): { file: string; call: string }[] {
  return ROOTS.flatMap(sourceFiles).flatMap((path) => {
    const text = readFileSync(path, 'utf8')
    const file = relative(WEB, path).replaceAll('\\', '/')
    return [...text.matchAll(/(?<!function )clientNetwork\(([^()]|\([^()]*\))*\)/g)].map(
      (match) => ({ file, call: match[0] }),
    )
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
})
