// The music service's key is one platform secret, read in this folder and in the worker and
// nowhere else (#522; D182 point 5). The same shape as the sealing private key's check (D55,
// `src/server/env.test.ts`): the name is built from halves here, so this file does not match its
// own search.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

import { MUSIC_KEY_VAR, musicKey } from './env'

const KEY_VARIABLE = ['MUSIC', 'SEARCH', 'API', 'KEY'].join('_')
const WEB_ROOT = fileURLToPath(new URL('../../', import.meta.url))
const SKIPPED = new Set(['node_modules', '.next', 'test-results', 'playwright-report'])
/** The one file of the web app that may name it, relative to the app's root. */
const ALLOWED = join('src', 'music', 'env.ts')

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (SKIPPED.has(name)) return []
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sourceFiles(path)
    return /\.(ts|tsx|js|mjs|cjs|json)$/.test(name) ? [path] : []
  })
}

describe('the music key in the web app (#522, D182)', () => {
  const before = process.env[KEY_VARIABLE]
  afterEach(() => {
    if (before === undefined) delete process.env[KEY_VARIABLE]
    else process.env[KEY_VARIABLE] = before
  })

  it('names the variable without `NEXT_PUBLIC_`, so no browser bundle can carry it', () => {
    expect(MUSIC_KEY_VAR).toBe(KEY_VARIABLE)
    expect(MUSIC_KEY_VAR).not.toContain('NEXT_PUBLIC')
  })

  it('reads it trimmed; unset or blank is no key at all, and nothing throws', () => {
    delete process.env[KEY_VARIABLE]
    expect(musicKey()).toBeNull()
    process.env[KEY_VARIABLE] = '   '
    expect(musicKey()).toBeNull()
    process.env[KEY_VARIABLE] = ' abc123 \n'
    expect(musicKey()).toBe('abc123')
  })

  it('is named in one file of the web app and in no other', () => {
    const named = sourceFiles(WEB_ROOT)
      .filter((path) => readFileSync(path, 'utf8').includes(KEY_VARIABLE))
      .map((path) => path.slice(WEB_ROOT.length))
      .filter((path) => path !== ALLOWED)
    expect(named).toEqual([])
  })
})
