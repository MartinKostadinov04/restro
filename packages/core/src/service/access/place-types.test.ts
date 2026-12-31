// A read of a venue's tables, areas, codes, menu routes, menu list, tags, languages or fill runs, and
// a writer of them, do not compile without their proof (D212; the permissions plan, §4). Each function
// below is never called: `tsc` is what tests it, because an `@ts-expect-error` above a line that
// compiles is itself an error.

import type { DbPool } from '@restro/db'
import type { WriteTx } from '@restro/db/write'
import { expect, it } from 'vitest'

import type { Authority, Can } from '../../access'
import { setAssetVariants } from '../../apply/create-asset'
import { listEnrichmentRuns, startEnrichmentRun } from '../../apply/enrichment-runs'
import { readLanguageList, readVenueLanguages } from '../../apply/languages'
import { listMenuRoutes, resolveRoutes } from '../../apply/menu-routes'
import { createMenu, listMenus } from '../../apply/menus'
import { archivedCodeFiles, archiveTablesIn } from '../../apply/pos-tables'
import {
  createArea,
  findVenueTable,
  listVenueAreas,
  listVenueTables,
  reissueTableCodeIn,
  type SealPublicKey,
  sealPlainTableCodes,
} from '../../apply/tables'
import { listTags } from '../../apply/tags'
import { readPayFirstTablesBoard } from '../pay-first-settings'
import { readTablesPaying } from '../payment-look'

declare const pool: DbPool
declare const tx: WriteTx
declare const see: Can<'tables.see'>
declare const codes: Can<'codes.see'>
declare const menu: Can<'menu.see'>
declare const edit: Authority<'edit'>
declare const upkeep: Authority<'upkeep'>
const at = { tenantId: 'tn_x', venueId: 'vn_x' }
const files = { venueId: 'vn_x', tableIds: [] }
const sizes = { thumb: 320, card: 640, full: 800 }
const upload = { ...at, menuId: 'nd_x', itemIds: ['nd_y'], actor: 'user:us_x' } as const
const gone = {} as Parameters<typeof archiveTablesIn>[2]
declare const key: SealPublicKey

const neverCalled = [
  // Naming the venue is not a proof of anything.
  // @ts-expect-error the proof is missing
  () => listVenueAreas(pool, at),
  // @ts-expect-error the proof is missing
  () => listVenueTables(pool, at),
  // @ts-expect-error the proof is missing
  () => findVenueTable(pool, at, 'tb_x'),
  // @ts-expect-error the proof is missing
  () => listMenuRoutes(pool, at),
  // @ts-expect-error the proof is missing
  () => resolveRoutes(pool, at),
  // @ts-expect-error the proof is missing
  () => readPayFirstTablesBoard(pool, at, {}),
  // @ts-expect-error the proof is missing
  () => readTablesPaying(pool, at),
  // @ts-expect-error the proof is missing
  () => archivedCodeFiles(pool, at, files),
  // @ts-expect-error the proof is missing
  () => listMenus(pool, at),
  // @ts-expect-error the proof is missing
  () => listTags(pool, at),
  // @ts-expect-error the proof is missing
  () => readLanguageList(pool, at),
  // @ts-expect-error the proof is missing
  () => readVenueLanguages(pool, at),
  // @ts-expect-error the proof is missing
  () => listEnrichmentRuns(pool, at, 'nd_x'),

  // A proof is of its own permission only.
  // @ts-expect-error seeing codes is not seeing tables
  () => listVenueTables(pool, codes),
  // @ts-expect-error seeing codes is not seeing tables
  () => readTablesPaying(pool, codes),
  // @ts-expect-error seeing a table is not replacing its code
  () => reissueTableCodeIn(tx, see, 'tb_x', key),
  // @ts-expect-error seeing a table is not archiving it
  () => archiveTablesIn(tx, see, gone),
  // @ts-expect-error seeing codes is not seeing menus
  () => listMenus(pool, codes),
  // @ts-expect-error seeing tables is not seeing the menu's tags
  () => listTags(pool, see),
  // @ts-expect-error seeing the menu is not choosing the venue's languages
  () => readLanguageList(pool, menu),
  // @ts-expect-error seeing the menu is not choosing the venue's languages
  () => readVenueLanguages(pool, menu),
  // @ts-expect-error seeing the menu is not filling it in
  () => listEnrichmentRuns(pool, menu, 'nd_x'),
  // @ts-expect-error a job of ours is not a person's edit
  () => createArea(pool, upkeep, 'vn_x', 'Hall'),
  // @ts-expect-error a job of ours is not a person's edit
  () => createMenu(pool, upkeep, { venueId: 'vn_x', name: 'Lunch' }),
  // @ts-expect-error a person's edit is not a fill from a file
  () => startEnrichmentRun(pool, 'tn_x', upload, edit),
  // @ts-expect-error a person's edit is not a job of ours
  () => setAssetVariants(pool, edit, 'as_x', sizes),
  // @ts-expect-error a person's edit is not a job of ours
  () => sealPlainTableCodes(pool, edit, key),

  // Nobody makes one by writing it down, or by an answer that may be a no.
  // @ts-expect-error an object of the same shape is no proof
  () => listVenueTables(pool, { ...see }),
  // @ts-expect-error a refused check is no proof
  () => listVenueTables(pool, null as Can<'tables.see'> | null),
]

it('a read or a writer of a venue without its proof does not compile', () => {
  expect(neverCalled).toHaveLength(29)
})
