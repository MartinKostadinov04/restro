// The Studio's reads of the menu list and the lists to fill in from do not compile without what the
// permission check gave (D212). Each function below is never called: `tsc` is what tests it, because
// an `@ts-expect-error` above a line that compiles is itself an error. Core's own reads:
// `place-types.test.ts` there.

import type { Can } from '@restro/core'
import type { DbPool } from '@restro/db'
import { expect, it } from 'vitest'

import { type FillScope, readFillMenu } from '../fill/service'
import { loadItemSheet, type SheetScope, type SheetServices } from '../item-sheet/service'
import type { MenuReads } from './access'
import { composerMenusOf, liveMenuOf, menuInUse } from './menu'

declare const pool: DbPool
declare const reads: MenuReads
declare const filling: Can<'menu.fill_from_file'>
declare const services: SheetServices
declare const fill: FillScope
declare const fillWithout: Omit<FillScope, 'see'>
declare const sheet: SheetScope
declare const sheetWithout: Omit<SheetScope, 'see'>
const at = { tenantId: 'tn_x', venueId: 'vn_x' }

const neverCalled = [
  // @ts-expect-error naming the venue is not a proof
  () => composerMenusOf(at, undefined),
  // @ts-expect-error the answer may be a no
  () => composerMenusOf(reads.see, undefined),
  // @ts-expect-error naming the venue is not a proof
  () => menuInUse(at, 'nd_x', pool),
  // @ts-expect-error naming the venue is not a proof
  () => liveMenuOf(at, pool),
  // @ts-expect-error the list needs the proof
  () => readFillMenu(fillWithout),
  // @ts-expect-error the answer may be a no
  () => readFillMenu({ ...fill, see: reads.see }),
  // @ts-expect-error filling in from a file is not seeing the menu
  () => readFillMenu({ ...fill, see: filling }),
  // @ts-expect-error the item's sheet needs the proof
  () => loadItemSheet(sheetWithout, services),
  // @ts-expect-error the answer may be a no
  () => loadItemSheet({ ...sheet, see: reads.see }, services),
]

it('a read of the Studio without its proof does not compile', () => {
  expect(neverCalled).toHaveLength(9)
})
