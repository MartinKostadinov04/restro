// The Table manager's reads do not compile without what the permission check gave (D212). Each
// function below is never called: `tsc` is what tests it, because an `@ts-expect-error` above a line
// that compiles is itself an error. Core's own reads: `place-types.test.ts` there.

import type { DbPool } from '@restro/db'
import { expect, it } from 'vitest'

import { type RevealActor, type RevealConfig, revealFor } from '../reveal'
import type { TablesReads } from './access'
import { readManagerFacts } from './manager-read'
import { loadTablesView, type TablesReadScope } from './service'

declare const pool: DbPool
declare const reads: TablesReads
declare const scope: TablesReadScope
declare const noProof: Omit<TablesReadScope, 'see'>
declare const config: RevealConfig
declare const actor: RevealActor
const at = { tenantId: 'tn_x', venueId: 'vn_x' }

const neverCalled = [
  // @ts-expect-error the tab needs the proof
  () => loadTablesView(noProof, null),
  // @ts-expect-error the answer may be a no
  () => loadTablesView({ ...scope, see: reads.see }, null),
  // @ts-expect-error naming the venue is not a proof
  () => readManagerFacts(pool, at),
  // @ts-expect-error the answer may be a no
  () => readManagerFacts(pool, reads.see),
  // @ts-expect-error naming the venue is not a proof
  () => revealFor(config, { codes: at, actor }),
  // @ts-expect-error opening Tables is not opening its codes
  () => revealFor(config, { codes: reads.see, actor }),
]

it('a read of the Tables page without its proof does not compile', () => {
  expect(neverCalled).toHaveLength(6)
})
