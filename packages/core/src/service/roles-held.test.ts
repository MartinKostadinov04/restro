// Every reader of a role takes its permissions as they count (`ROLE_COLUMNS`), so that no two of them
// answer differently about one role. What that means for people is in second-look.test.ts.
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

import { describe, expect, it } from 'vitest'

const SOURCE = join(import.meta.dirname, '..')

/** Where a role's stored permissions may be read, each counting them itself. */
const COUNTED = ['service/access/facts.ts', 'service/roles-held.ts']

describe('what a stored role counts for', () => {
  it('is settled in one place for every reader', () => {
    const files = readdirSync(SOURCE, { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.ts') && !/\.test\.ts$|testing/.test(name))
      .map((name) => join(SOURCE, name))
    const reading = files.filter((file) => {
      const text = readFileSync(file, 'utf8')
      return /\broles\.permissions\b|\.select\(\)\s*\.from\(roles\)/.test(text)
    })
    expect(reading.map((file) => relative(SOURCE, file).replaceAll('\\', '/')).sort()).toEqual(
      COUNTED,
    )
  })
})
