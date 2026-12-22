// Every check constraint's pattern is one Postgres can read (#1232). A pattern counts no higher than
// 255 repetitions, and Postgres reads it only when a row meets it: a check asking for more is created
// without a word, and then every write it looks at fails with 2201B. `songs_urls` stood like that
// from 0068 to 0089, and refused every new song with a cover.
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase, openOwnerPool } from './database'

/** The highest count Postgres takes in `{n}`, `{n,}` or `{n,m}` (DUPMAX, "Regular Expressions"). */
const HIGHEST_COUNT = 255
const COUNTS = /\{(\d+)(?:,(\d*))?\}/g

const tooHigh = (definition: string) =>
  [...definition.matchAll(COUNTS)].some(
    ([, least, most]) => Number(least) > HIGHEST_COUNT || Number(most ?? 0) > HIGHEST_COUNT,
  )

describe('the count a pattern may ask for', () => {
  it.each([
    ["x ~ '^https://[^[:space:]]{3,2000}$'", true],
    ["x ~ '^a{256}$'", true],
    ["x ~ '^a{0,255}$'", false],
    ["x ~ '^a{3,}$' and length(x) <= 2008", false],
  ])('%s', (definition, expected) => {
    expect(tooHigh(definition)).toBe(expected)
  })
})

describe.skipIf(!hasDatabase)('the check constraints of the migrated database', () => {
  let owner: pg.Pool

  beforeAll(async () => {
    owner = await openOwnerPool()
  })
  afterAll(async () => {
    await owner?.end()
  })

  it('ask for no count Postgres cannot read', async () => {
    const { rows } = await owner.query<{ name: string; definition: string }>(
      `select conrelid::regclass::text || '.' || conname as name, pg_get_constraintdef(oid) as definition
       from pg_constraint
       where contype = 'c' and connamespace = 'restro'::regnamespace`,
    )
    expect(rows.length).toBeGreaterThan(100)
    expect(rows.filter((row) => tooHigh(row.definition)).map((row) => row.name)).toEqual([])
  })
})
