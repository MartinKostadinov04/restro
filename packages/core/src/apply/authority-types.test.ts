// A menu writer that skips the permission check does not compile (D212; the permissions plan, §4).
// Each function below is never called: `tsc` is what tests it, because an `@ts-expect-error` above
// a line that compiles is itself an error.

import type { DbPool } from '@restro/db'
import type { WriteTx } from '@restro/db/write'
import { expect, it } from 'vitest'

import type { Authority, Signed } from '../access'
import type { NodeId } from '../ids'
import { apply, applyInTransaction } from './apply'
import { undoEnrichmentRun, writeEnrichment } from './enrichment-runs'
import { importMenu } from './menus'
import { setItemPaymentMode } from './payment-mode'
import { setSoldOutTonight } from './sold-out'
import { setItemTags, setTagItems } from './tags'

declare const pool: DbPool
declare const tx: WriteTx
declare const edit: Authority<'edit'>
declare const fill: Authority<'fill'>
declare const undo: Authority<'fill_undo'>
declare const copy: Authority<'copy'>
declare const signed: Signed
const tenantId = 'tn_x'
const set = {} as Parameters<typeof apply>[2]
const itemId = 'nd_x' as NodeId
const run = { venueId: 'vn_x', menuId: 'nd_x', runId: 'jb_x', actor: 'user:us_x' }
const plan = () => []
const copied = {} as Parameters<typeof importMenu>[2]
const sold = {} as Parameters<typeof setSoldOutTonight>[2]
const mode = {} as Parameters<typeof setItemPaymentMode>[2]
const tags = {} as Parameters<typeof setItemTags>[2]
const tagged = {} as Parameters<typeof setTagItems>[2]

const neverCalled = [
  // @ts-expect-error the authority is missing
  () => apply(pool, tenantId, set),
  // @ts-expect-error the authority is missing
  () => applyInTransaction(tx, tenantId, set),
  // @ts-expect-error the authority is missing
  () => setSoldOutTonight(pool, tenantId, sold),
  // @ts-expect-error the authority is missing
  () => setItemPaymentMode(pool, tenantId, mode),
  // @ts-expect-error the authority is missing
  () => setItemTags(pool, tenantId, tags),
  // @ts-expect-error the authority is missing
  () => setTagItems(pool, tenantId, tagged),
  // @ts-expect-error the authority is missing
  () => importMenu(pool, tenantId, copied),
  // @ts-expect-error the authority is missing
  () => writeEnrichment(pool, tenantId, { ...run, itemId }, plan),
  // @ts-expect-error the authority is missing
  () => undoEnrichmentRun(pool, tenantId, run),

  // A bulk writer's authority is for that writer alone, and an editor's opens none of them.
  // @ts-expect-error filling in is not editing
  () => apply(pool, tenantId, set, fill),
  // @ts-expect-error copying is not editing
  () => apply(pool, tenantId, set, copy),
  // @ts-expect-error editing is not copying
  () => importMenu(pool, tenantId, copied, edit),
  // @ts-expect-error editing is not filling in
  () => writeEnrichment(pool, tenantId, { ...run, itemId }, edit, plan),
  // @ts-expect-error filling in is not undoing it
  () => undoEnrichmentRun(pool, tenantId, run, fill),
  // @ts-expect-error undoing is not filling in
  () => writeEnrichment(pool, tenantId, { ...run, itemId }, undo, plan),

  // Nobody makes one by writing it down.
  // @ts-expect-error an object of the same shape is no authority
  () => apply(pool, tenantId, set, { ...edit }),
  // @ts-expect-error an object of the same shape is no answer to a check
  (): Signed => ({ ...signed }),
]

it('a writer without the check does not compile', () => {
  expect(neverCalled).toHaveLength(17)
})
