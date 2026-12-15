// Every code a sync run can write (#955) is one the run history words in both languages. The web
// app cannot be imported here, so the test reads its message files and its list of known codes.

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import { SYNC_NOTE, UPLOAD_NOTE } from './note-codes'

const web = resolve(__dirname, '../../../web')
const words = (locale: string) =>
  (
    JSON.parse(readFileSync(resolve(web, 'messages', `${locale}.json`), 'utf8')) as {
      integration: { history: { noteCodes: Record<string, string> } }
    }
  ).integration.history.noteCodes
const known = readFileSync(resolve(web, 'src/integration/format.ts'), 'utf8')

const CODES = [...Object.values(SYNC_NOTE), ...Object.values(UPLOAD_NOTE)]

describe('the codes a sync run writes', () => {
  it('are lower-case words joined by _, each once', () => {
    for (const code of CODES) expect(code).toMatch(/^[a-z][a-z0-9_]{0,63}$/)
    expect(new Set(CODES).size).toBe(CODES.length)
  })

  it.each(['en', 'bg'])('are worded in %s, each with words of its own', (locale) => {
    const texts = words(locale)
    for (const code of CODES) {
      expect(texts[code], code).toBeTruthy()
      // Never a code shown as it is.
      expect(texts[code], code).not.toMatch(/[a-z]_[a-z]/)
    }
  })

  it('are all in the history’s list of known codes', () => {
    for (const code of CODES) expect(known, code).toContain(`'${code}'`)
  })
})
