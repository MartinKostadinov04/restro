// A read of a venue's tables, areas, codes, menu routes, menu list, tags, languages, fill runs,
// publishing, modules, pay-first choices, the organisation's address name or its chosen POS systems,
// and a writer of them or of a POS connection, do not compile without their proof (D212; the
// permissions plan, §4). Each function below is never called: `tsc` is what tests it, because an `@ts-expect-error` above a line that compiles is itself
// an error.

import type { DbPool } from '@restro/db'
import type { WriteTx } from '@restro/db/write'
import { expect, it } from 'vitest'

import type { Authority, Can } from '../../access'
import { setAssetVariants } from '../../apply/create-asset'
import { listEnrichmentRuns, startEnrichmentRun } from '../../apply/enrichment-runs'
import { failStuckJobRuns, startJobRun } from '../../apply/job-runs'
import { readLanguageList, readVenueLanguages } from '../../apply/languages'
import { areaNamesByMenu, listMenuRoutes, resolveRoutes } from '../../apply/menu-routes'
import { createMenu, listMenus, listMenusForPublishing } from '../../apply/menus'
import { readModulesView } from '../../apply/modules'
import {
  organizationAddress,
  organizationSlugIsFree,
  readOrganizationSystems,
} from '../../apply/organization'
import { archivedCodeFiles, archiveTablesIn } from '../../apply/pos-tables'
import { provisionMenu, provisionTenant, provisionVenue } from '../../apply/provision'
import {
  listSnapshots,
  loadCurrentSnapshot,
  loadDraft,
  loadSnapshot,
  publishMenu,
  requestPublish,
  rollbackTo,
} from '../../apply/publish'
import { requestVenueSync } from '../../apply/request-sync'
import { removeIntegration } from '../../apply/sources'
import { updateSyncState } from '../../apply/sync-config'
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
import { setVenueAutoPublishPaused, setVenuePublishRules } from '../../apply/venue-publish-rules'
import { readPayFirstOverview, readPayFirstTablesBoard } from '../pay-first-settings'
import { readTablesPaying } from '../payment-look'

declare const pool: DbPool
declare const tx: WriteTx
declare const see: Can<'tables.see'>
declare const codes: Can<'codes.see'>
declare const menu: Can<'menu.see'>
declare const edit: Authority<'edit'>
declare const publishJob: Authority<'publish'>
declare const bookings: Can<'bookings.see'>
declare const upkeep: Authority<'upkeep'>
declare const signUp: Authority<'sign_up'>
declare const owed: () => Promise<void>
const at = { tenantId: 'tn_x', venueId: 'vn_x' }
const files = { venueId: 'vn_x', tableIds: [] }
const sizes = { thumb: 320, card: 640, full: 800 }
const upload = { ...at, menuId: 'nd_x', itemIds: ['nd_y'], actor: 'user:us_x' } as const
const gone = {} as Parameters<typeof archiveTablesIn>[2]
declare const key: SealPublicKey
const publish = { menuId: 'nd_x', venueId: 'vn_x', reason: 'manual', actor: 'user:us_x' } as const
const back = { menuId: 'nd_x', venueId: 'vn_x', snapshotId: 'sn_x', actor: 'user:us_x' }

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
  // @ts-expect-error the proof is missing
  () => listMenusForPublishing(pool, at),
  // @ts-expect-error the proof is missing
  () => areaNamesByMenu(pool, at),
  // @ts-expect-error the proof is missing
  () => loadCurrentSnapshot(pool, at, 'nd_x'),
  // @ts-expect-error the proof is missing
  () => loadSnapshot(pool, at, 'sn_x'),
  // @ts-expect-error the proof is missing
  () => loadDraft(pool, at, 'nd_x'),
  // @ts-expect-error the proof is missing
  () => listSnapshots(pool, at, { menuId: 'nd_x' }),
  // @ts-expect-error the proof is missing
  () => readModulesView(pool, at),
  // @ts-expect-error the proof is missing
  () => readPayFirstOverview(pool, at, {}),
  // @ts-expect-error the proof is missing
  () => organizationSlugIsFree(pool, 'tn_x', 'night-group'),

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
  // @ts-expect-error seeing the menu is not seeing how its publish stands
  () => listMenusForPublishing(pool, menu),
  // @ts-expect-error seeing the menu is not seeing what was published
  () => loadCurrentSnapshot(pool, menu, 'nd_x'),
  // @ts-expect-error seeing tables is not seeing a draft
  () => loadDraft(pool, see, 'nd_x'),
  // @ts-expect-error seeing reservations is not seeing the versions
  () => listSnapshots(pool, bookings, { menuId: 'nd_x' }),
  // @ts-expect-error seeing reservations is not seeing the versions
  () => loadSnapshot(pool, bookings, 'sn_x'),
  // @ts-expect-error seeing tables is not seeing the venue's settings
  () => readModulesView(pool, see),
  // @ts-expect-error seeing tables is not seeing how the venue is paid
  () => readPayFirstOverview(pool, see, {}),
  // @ts-expect-error seeing tables is not renaming the organisation
  () => organizationSlugIsFree(pool, see, 'night-group'),
  // @ts-expect-error a person's edit is not the publish job
  () => publishMenu(pool, edit, publish),
  // @ts-expect-error the publish job is not a person's edit
  () => requestPublish(pool, publishJob, publish, async () => {}),
  // @ts-expect-error the publish job is not a person's edit
  () => rollbackTo(pool, publishJob, back),
  // @ts-expect-error the publish job is not a person's edit
  () => setVenuePublishRules(pool, publishJob, { venueId: 'vn_x', rules: { after_sync: 'auto' } }),
  // @ts-expect-error a job of ours does not resume publishing
  () => setVenueAutoPublishPaused(pool, upkeep, 'vn_x', false),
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

  // @ts-expect-error a person's edit is not a sign-up
  () => provisionTenant(pool, edit, 'Night group'),
  // @ts-expect-error a sign-up is not a person's edit
  () => provisionVenue(pool, signUp, { name: 'Bar', slug: 'bar' }),
  // @ts-expect-error a sign-up is not a person's edit
  () => provisionMenu(pool, signUp, 'vn_x'),

  // @ts-expect-error the organisation's address needs a proof
  () => organizationAddress(pool, at),
  // @ts-expect-error seeing the menu is not seeing where the organisation is published
  () => organizationAddress(pool, menu),
  // @ts-expect-error the chosen systems need a proof
  () => readOrganizationSystems(pool, at),
  // @ts-expect-error seeing the menu is not seeing the POS
  () => readOrganizationSystems(pool, menu),
  // @ts-expect-error naming the organisation is not a proof
  () => removeIntegration(pool, at, 'in_x'),
  // @ts-expect-error seeing the menu is not writing what the POS said
  () => updateSyncState(pool, menu, 'in_x', 1, {}),
  // @ts-expect-error the job that publishes does not ask for a sync
  () => requestVenueSync(pool, publishJob, { integrationId: 'in_x', venueId: 'vn_x' }, owed),
  // @ts-expect-error a sign-up opens no run
  () => startJobRun(pool, signUp, { kind: 'publish_menu' }),
  // @ts-expect-error a person's edit is not a job of ours
  () => failStuckJobRuns(pool, edit),

  // Nobody makes one by writing it down, or by an answer that may be a no.
  // @ts-expect-error an object of the same shape is no proof
  () => listVenueTables(pool, { ...see }),
  // @ts-expect-error a refused check is no proof
  () => listVenueTables(pool, null as Can<'tables.see'> | null),
]

it('a read or a writer of a venue without its proof does not compile', () => {
  expect(neverCalled).toHaveLength(63)
})
