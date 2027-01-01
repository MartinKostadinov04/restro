// Every writer of tables, areas, codes, menu routes, the floor, the menu list, tags, attributes,
// languages, stored pictures, fill runs and publishing refuses a call without its permission, by itself and whoever calls it
// (the permissions plan, §4): against Postgres as restro_app, generated cases for each writer. The
// lists below must name each of them, so a new writer in these files fails here until it has a case.

import { generateKeyPairSync } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { type WriteTx, withTenantWrite } from '@restro/db/write'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  type Authority,
  type Can,
  PERMISSION_KEYS,
  PERMISSION_LIST,
  type VenueKey,
} from '../../access'
import { seedAuthority, seedCan } from '../../access/seed-authority'
import { type JobReason, systemAuthority } from '../../access/system-authority'
import { apply } from '../../apply/apply'
import { findOrCreateAttribute, moveAttribute, updateAttribute } from '../../apply/attributes'
import { mapBarsyVenue, upsertBarsyVenues } from '../../apply/barsy-venues'
import {
  askToStorePicture,
  claimStoredAssets,
  createAsset,
  setAssetVariants,
} from '../../apply/create-asset'
import {
  finishEnrichmentRun,
  startEnrichmentRun,
  undoEnrichmentRun,
} from '../../apply/enrichment-runs'
import { applyFloor, setFloorSource } from '../../apply/floor'
import { changeVenueLanguages, recordLanguageReport } from '../../apply/languages'
import { setMenuRoute } from '../../apply/menu-routes'
import {
  createMenu,
  deleteMenu,
  moveMenu,
  renameMenu,
  restoreMenu,
  setLiveMenu,
} from '../../apply/menus'
import { translateHeading } from '../../apply/option-headings'
import { archiveTablesIn, linkPosTableIn } from '../../apply/pos-tables'
import { publishMenu, rejectHeld, requestPublish, rollbackTo } from '../../apply/publish'
import type { QueueExecutor } from '../../apply/queue-executor'
import { createIntegration } from '../../apply/sources'
import {
  clearPlainTableCodes,
  createArea,
  createTable,
  deleteArea,
  deleteTable,
  issueAllTableTokens,
  issueTableToken,
  moveArea,
  moveTable,
  reissueTableCodeIn,
  renameArea,
  retireTableToken,
  sealPlainTableCodes,
  setAreaHidden,
  setPaymentTableIn,
  setTableHidden,
  setTableName,
  setTableNumber,
  setTableTagIn,
} from '../../apply/tables'
import {
  archiveTag,
  createTag,
  findOrCreateTags,
  moveTag,
  restoreTag,
  setItemTags,
  setTagItems,
  updateTag,
} from '../../apply/tags'
import { hasDatabase, testSlug } from '../../apply/test-database'
import { archiveEmptyZonesIn } from '../../apply/till-tables'
import type { PersonActor } from '../../change-set'
import { type AssetId, type NodeId, newId, type TagId } from '../../ids'
import { prepareMenu, preparePosHeading, prepareVenue } from '../../testing/prepare-venue'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { personWith, storedOf } from '../../testing/writer-cases'
import { writersOf } from '../../testing/writers'
import { actorText, type ServiceActor } from '../context'
import {
  fillAuthority,
  fillUndoAuthority,
  menuAuthority,
  pictureAuthority,
  placeAuthority,
} from './authority'

const FILES = [
  ...['tables', 'till-tables', 'pos-tables', 'menu-routes', 'floor', 'menus', 'menu-rows'],
  ...[
    'tags',
    'attributes',
    'option-headings',
    'languages',
    'create-asset',
    'enrichment-runs',
    'publish',
  ],
]
/** These have their own cases in `authority.test.ts`. */
const ELSEWHERE = ['importMenu', 'writeEnrichment']
const SRC = fileURLToPath(new URL('../../', import.meta.url)).replaceAll('\\', '/')
const { publicKey } = generateKeyPairSync('x25519')

/** One venue's rows for one case: made anew each time, so no case meets another's writes. */
interface Rows {
  readonly venueId: string
  readonly menuId: string
  readonly areaId: string
  readonly emptyAreaId: string
  /** Without a code, and with one. */
  readonly tableId: string
  readonly codedId: string
}

/** The same for the menu list and what hangs on it. */
interface MenuRows {
  readonly venueId: string
  /** The venue's first menu, one made after it, and one in the bin. */
  readonly firstMenuId: NodeId
  readonly menuId: NodeId
  readonly binnedId: NodeId
  /** A tag with another after it, and an archived one. */
  readonly tagId: TagId
  readonly archivedTagId: TagId
  /** An attribute with another after it. */
  readonly attributeKey: string
  /** On `menuId`. */
  readonly itemId: NodeId
  /** An upload of that item, still open. */
  readonly runId: string
}

/** The same for publishing: a menu published twice, with a publish of it held since. */
interface PublishRows {
  readonly venueId: string
  readonly menuId: NodeId
  readonly firstId: string
  readonly heldId: string
}

let world: ServiceWorld
const now = new Date()

/** A writer that opens its own transaction and asks the person's rights in it. */
type Asking<A = Authority<'edit'>, R = Rows> = readonly [
  /** Several when it needs each of them. */
  key: VenueKey | readonly VenueKey[],
  write: (authority: A, rows: R, author: PersonActor) => Promise<unknown>,
]
const ASKING: Readonly<Record<string, Asking>> = {
  createArea: ['tables.area_edit', (by, at) => createArea(world.app, by, at.venueId, 'Terrace')],
  renameArea: ['tables.area_edit', (by, at) => renameArea(world.app, by, at.areaId, 'Garden')],
  setAreaHidden: ['tables.area_edit', (by, at) => setAreaHidden(world.app, by, at.areaId, true)],
  moveArea: ['tables.area_edit', (by, at) => moveArea(world.app, by, at.emptyAreaId, null)],
  deleteArea: ['tables.area_delete', (by, at) => deleteArea(world.app, by, at.emptyAreaId)],
  createTable: [
    'tables.table_edit',
    (by, at) => createTable(world.app, by, { areaId: at.areaId, name: null, number: '90' }),
  ],
  setTableName: ['tables.table_edit', (by, at) => setTableName(world.app, by, at.tableId, 'Sofa')],
  setTableNumber: [
    'tables.table_edit',
    (by, at) => setTableNumber(world.app, by, at.tableId, '91'),
  ],
  setTableHidden: [
    'tables.table_edit',
    (by, at) => setTableHidden(world.app, by, at.tableId, true),
  ],
  moveTable: [
    'tables.table_edit',
    (by, { tableId, emptyAreaId: areaId }) =>
      moveTable(world.app, by, { tableId, areaId, after: null }),
  ],
  deleteTable: ['tables.table_delete', (by, at) => deleteTable(world.app, by, at.tableId)],
  issueTableToken: [
    'codes.create',
    (by, at) => issueTableToken(world.app, by, at.tableId, publicKey),
  ],
  issueAllTableTokens: [
    'codes.create',
    (by, at) => issueAllTableTokens(world.app, by, at.venueId, publicKey),
  ],
  retireTableToken: ['codes.replace', (by, at) => retireTableToken(world.app, by, at.codedId)],
  setMenuRoute: [
    'menu.menu_route',
    (by, { venueId, menuId, areaId }) =>
      setMenuRoute(world.app, by, { venueId, menuId, target: { areaId } }),
  ],
  setFloorSource: [
    'tables.pos_tables',
    (by, { venueId }) =>
      setFloorSource(world.app, by, {
        venueId,
        source: { halls: ['Hall'], bars: null, paymentTables: [] },
      }),
  ],
}

const MENU_LIST: Readonly<Record<string, Asking<Authority<'edit'>, MenuRows>>> = {
  createMenu: [
    'menu.menu_edit',
    (by, { venueId }) => createMenu(world.app, by, { venueId, name: 'Lunch' }),
  ],
  renameMenu: [
    'menu.menu_edit',
    (by, { venueId, menuId }) => renameMenu(world.app, by, { venueId, menuId, name: 'Dinner' }),
  ],
  moveMenu: [
    'menu.menu_edit',
    (by, { venueId, menuId, firstMenuId: before }) =>
      moveMenu(world.app, by, { venueId, menuId, position: { before } }),
  ],
  deleteMenu: [
    'menu.menu_delete',
    (by, { venueId, menuId }) => deleteMenu(world.app, by, { venueId, menuId }),
  ],
  restoreMenu: [
    'menu.menu_delete',
    (by, { venueId, binnedId: menuId }) => restoreMenu(world.app, by, { venueId, menuId }),
  ],
  setLiveMenu: [
    ['menu.menu_live', 'publish.now'],
    (by, { venueId, menuId }) => setLiveMenu(world.app, by, { venueId, menuId }),
  ],
  createTag: [
    'menu.tags_edit',
    (by, { venueId }) => createTag(world.app, by, { venueId, label: { bg_BG: 'Ново' } }),
  ],
  findOrCreateTags: [
    'menu.tags_edit',
    (by, { venueId }) => findOrCreateTags(world.app, by, { venueId, names: ['От файл'] }),
  ],
  updateTag: [
    'menu.tags_edit',
    (by, { venueId, tagId: id }) =>
      updateTag(world.app, by, { venueId, id, label: { bg_BG: 'Люто' } }),
  ],
  moveTag: [
    'menu.tags_edit',
    (by, { venueId, tagId: id }) => moveTag(world.app, by, { venueId, id, position: 'end' }),
  ],
  archiveTag: [
    'menu.tags_edit',
    (by, { venueId, tagId: id }) => archiveTag(world.app, by, { venueId, id }),
  ],
  restoreTag: [
    'menu.tags_edit',
    (by, { venueId, archivedTagId: id }) => restoreTag(world.app, by, { venueId, id }),
  ],
  findOrCreateAttribute: [
    'menu.attributes_edit',
    (by, { venueId }) =>
      findOrCreateAttribute(world.app, by, { venueId, label: { bg_BG: 'Ново' }, guestsSee: true }),
  ],
  updateAttribute: [
    'menu.attributes_edit',
    (by, { venueId, attributeKey: key }) =>
      updateAttribute(world.app, by, { venueId, key, guestsSee: false }),
  ],
  moveAttribute: [
    'menu.attributes_edit',
    (by, { venueId, attributeKey: key }) =>
      moveAttribute(world.app, by, { venueId, key, position: 'end' }),
  ],
  changeVenueLanguages: [
    'venue.features',
    (by, { venueId }) =>
      changeVenueLanguages(world.app, by, { venueId, change: { kind: 'add', language: 'ro_RO' } }),
  ],
}

/** These write through `apply()`, so their author has to be the person asked. */
const ITEM_TAGS: Readonly<Record<string, Asking<Authority<'edit'>, MenuRows>>> = {
  setItemTags: [
    'menu.item_tags',
    (by, { venueId, itemId, tagId }, actor) =>
      setItemTags(
        world.app,
        world.tenantId,
        { venueId, itemIds: [itemId], add: [tagId], remove: [], actor },
        by,
      ),
  ],
  setTagItems: [
    'menu.item_tags',
    (by, { venueId, itemId, tagId }, actor) =>
      setTagItems(
        world.app,
        world.tenantId,
        { venueId, tagId, add: [itemId], remove: [], actor },
        by,
      ),
  ],
}
const FILL_RUNS: Readonly<Record<string, Asking<Authority<'fill'>, MenuRows>>> = {
  startEnrichmentRun: [
    'menu.fill_from_file',
    (by, { venueId, menuId, itemId }, actor) =>
      startEnrichmentRun(
        world.app,
        world.tenantId,
        { venueId, menuId, itemIds: [itemId], actor },
        by,
      ),
  ],
  finishEnrichmentRun: [
    'menu.fill_from_file',
    (by, { venueId, menuId, runId }, actor) =>
      finishEnrichmentRun(world.app, world.tenantId, { venueId, menuId, runId, actor }, by),
  ],
}
const FILL_UNDO: Readonly<Record<string, Asking<Authority<'fill_undo'>, MenuRows>>> = {
  undoEnrichmentRun: [
    'menu.fill_from_file',
    (by, { venueId, menuId, runId }, actor) =>
      undoEnrichmentRun(world.app, world.tenantId, { venueId, menuId, runId, actor }, by),
  ],
}

/** Stands for the job a tap queues: a row of the organisation, written on the asker's transaction. */
const queues = (menuId: string) => async (queue: QueueExecutor) => {
  await queue.executeSql('update restro.menus set name = $1 where id = $2', ['Queued', menuId])
}
const PUBLISHING: Readonly<Record<string, Asking<Authority<'edit'>, PublishRows>>> = {
  requestPublish: [
    'publish.now',
    (by, { venueId, menuId }) => requestPublish(world.app, by, { venueId, menuId }, queues(menuId)),
  ],
  'requestPublish of a held one': [
    'publish.held',
    (by, { venueId, menuId, heldId: approveHold }) =>
      requestPublish(world.app, by, { venueId, menuId, approveHold }, queues(menuId)),
  ],
  rejectHeld: [
    'publish.held',
    (by, { venueId, menuId, heldId: snapshotId }, actor) =>
      rejectHeld(world.app, by, { venueId, menuId, snapshotId, actor }),
  ],
  rollbackTo: [
    'publish.back',
    (by, { venueId, menuId, firstId: snapshotId }, actor) =>
      rollbackTo(world.app, by, { venueId, menuId, snapshotId, actor }),
  ],
}

/** A heading of options from the POS, which only this venue has. */
interface HeadingRows {
  readonly venueId: string
  readonly words: string
}

/** Each language by itself asks its own permission, and both ask both. */
const HEADINGS: Readonly<Record<string, Asking<Authority<'edit'>, HeadingRows>>> = {
  translateHeading: [
    ['menu.item_options', 'menu.item_translate'],
    (by, at) =>
      translateHeading(world.app, by, { ...at, texts: { bg_BG: 'Хляб', en_US: 'Bread' } }),
  ],
  'translateHeading into the main language': [
    'menu.item_options',
    (by, at) => translateHeading(world.app, by, { ...at, texts: { bg_BG: 'Хляб' } }),
  ],
  'translateHeading into another language': [
    'menu.item_translate',
    (by, at) => translateHeading(world.app, by, { ...at, texts: { en_US: 'Bread' } }),
  ],
}

/** They make something new at the venue they name, or change the venue itself. */
const NAMES_NO_ROW = [
  ...['createArea', 'issueAllTableTokens', 'setFloorSource'],
  ...['createMenu', 'createTag', 'findOrCreateTags', 'findOrCreateAttribute'],
  'changeVenueLanguages',
]

/** A picture belongs to no venue: any one of these, at any venue, is enough. */
const PICTURE_KEYS: readonly VenueKey[] = [
  'menu.item_photo',
  'menu.section_layout',
  'design.edit',
  'menu.fill_from_file',
]
const pictureOf = (id: AssetId, checksum: string, actor: PersonActor | 'system') =>
  ({
    id,
    checksum,
    actor,
    origin: 'upload',
    contentType: 'image/png',
    width: 8,
    height: 8,
    storageKey: `pictures/${id}.png`,
  }) as const
const PICTURES: Readonly<
  Record<
    string,
    (
      authority: Authority<'edit'>,
      stored: { readonly id: AssetId; readonly checksum: string },
      actor: PersonActor | 'system',
    ) => Promise<unknown>
  >
> = {
  createAsset: (by, _stored, actor) =>
    createAsset(world.app, by, pictureOf(newId('as'), 'b'.repeat(64), actor)),
  claimStoredAssets: (by, { id }, actor) => claimStoredAssets(world.app, by, { ids: [id], actor }),
  // It writes nothing itself: the picture after it shows that it let somebody through.
  askToStorePicture: async (by, _stored, actor) => {
    await askToStorePicture(world.app, by, actor)
    const seeded = pictureOf(newId('as'), 'c'.repeat(64), 'system')
    await createAsset(world.app, seedAuthority(world.tenantId), seeded)
  },
}

/** A writer only the sync may use, for something that is no menu change. */
const SYNC = ['recordLanguageReport']

/** A writer a command of `applyService` calls inside its transaction, with the proof it has. */
type Given = readonly [
  key: VenueKey,
  write: (tx: WriteTx, can: never, rows: Rows) => Promise<unknown>,
]
const GIVEN: Readonly<Record<string, Given>> = {
  reissueTableCodeIn: [
    'codes.replace',
    (tx, can, at) => reissueTableCodeIn(tx, can, at.codedId, publicKey),
  ],
  setTableTagIn: [
    'tables.payment_table',
    (tx, can, at) => setTableTagIn(tx, can, at.tableId, 'payment', publicKey),
  ],
  setPaymentTableIn: [
    'tables.payment_table',
    (tx, can, at) => setPaymentTableIn(tx, can, at.tableId, true),
  ],
  archiveTablesIn: [
    'tables.pos_tables',
    (tx, can, { venueId, tableId }) =>
      archiveTablesIn(tx, can, { venueId, tableIds: [tableId], now }),
  ],
  linkPosTableIn: [
    'tables.pos_tables',
    (tx, can, { venueId, tableId, codedId }) =>
      linkPosTableIn(tx, can, { venueId, tableId, toTableId: codedId, now }),
  ],
  archiveEmptyZonesIn: [
    'tables.pos_tables',
    (tx, can, { venueId }) => archiveEmptyZonesIn(tx, can, { venueId, now }),
  ],
}

/** A writer only one of Restro's own jobs may use. */
const JOBS: Readonly<Record<string, 'floor' | 'upkeep' | 'publish'>> = {
  applyFloor: 'floor',
  sealPlainTableCodes: 'upkeep',
  clearPlainTableCodes: 'upkeep',
  setAssetVariants: 'upkeep',
  publishMenu: 'publish',
}
const REASONS: readonly JobReason[] = [
  'sync',
  'catalogue_upload',
  'stock',
  'floor',
  'upkeep',
  'publish',
  'telegram',
  'purge',
]

// It reads the types of the whole package: slow beside other test files.
it('has a case for every writer of these files that takes a proof', { timeout: 30_000 }, () => {
  const files = FILES.map((name) => `${SRC}apply/${name}.ts`)
  const writers = writersOf(SRC, 'apply/index.ts').filter(
    ({ file, proof }) => proof && files.includes(file),
  )
  expect(writers.map(({ name }) => name).sort()).toEqual(
    [
      ...[ASKING, MENU_LIST, ITEM_TAGS, FILL_RUNS, FILL_UNDO, PICTURES, GIVEN, JOBS].flatMap(
        (group) => Object.keys(group),
      ),
      ...Object.keys({ ...PUBLISHING, ...HEADINGS }).filter((name) => !name.includes(' ')),
      ...SYNC,
      ...ELSEWHERE,
    ].sort(),
  )
})

describe.skipIf(!hasDatabase)('a writer called without its permission', () => {
  let here: string
  let there: string
  const menuOf: Record<string, string> = {}
  let next = 100
  const refused = { name: 'ApplyError', code: 'not_allowed' }

  /** Somebody with a role at each venue that holds exactly these permissions, just signed in. */
  const person = (at: Readonly<Record<string, readonly string[]>>) => personWith(world, at)
  const as = (actor: ServiceActor, venueId: string, signedInAt: Date | undefined = new Date()) =>
    placeAuthority({ tenantId: world.tenantId, venueId, actor, signedInAt })
  /** The same for a writer that signs what it writes, or that belongs to no venue. */
  const at = (actor: ServiceActor, venueId: string) => ({
    tenantId: world.tenantId,
    venueId,
    actor,
  })
  const authorOf = (actor: ServiceActor) => actorText(actor) as PersonActor
  const needsOf = (key: VenueKey) => [key, ...(PERMISSION_LIST[key].needs ?? [])]
  const withNeeds = (key: Asking[0]) => [...new Set([key].flat().flatMap(needsOf))]
  const allBut = (key: VenueKey) =>
    PERMISSION_KEYS.filter((other) => other !== key && PERMISSION_LIST[other].place === 'venue')

  async function rowsAt(venueId: string): Promise<Rows> {
    const by = seedAuthority(world.tenantId)
    const area = async (name: string) => {
      const made = await createArea(world.app, by, venueId, name)
      if (!made.ok) throw new Error(made.error)
      return made.area.id
    }
    const n = next++
    const areaId = await area(`Hall ${n}`)
    const table = async (number: string) => {
      const made = await createTable(world.app, by, { areaId, name: null, number })
      if (!made.ok) throw new Error(made.error)
      return made.table.id
    }
    const tableId = await table(`${n}a`)
    const codedId = await table(`${n}b`)
    const issued = await issueTableToken(world.app, by, codedId, publicKey)
    if (!issued.ok) throw new Error(issued.error)
    const emptyAreaId = await area(`Garden ${n}`)
    return { venueId, menuId: menuOf[venueId] ?? '', areaId, emptyAreaId, tableId, codedId }
  }

  async function menuRowsAt(venueId: string): Promise<MenuRows> {
    const { app, tenantId } = world
    const by = seedAuthority(tenantId)
    const n = next++
    const menu = async (name: string) => {
      const made = await createMenu(app, by, { venueId, name })
      if (!made.ok) throw new Error(made.reason)
      return made.menu.id
    }
    const tag = async (label: string) => {
      const made = await createTag(app, by, { venueId, label: { bg_BG: label } })
      if (!made.ok) throw new Error(made.reason)
      return made.tag.id
    }
    const attribute = async (label: string) => {
      const input = { venueId, label: { bg_BG: label }, guestsSee: true }
      const made = await findOrCreateAttribute(app, by, input)
      if (!made.ok) throw new Error(made.reason)
      return made.attribute.key
    }
    const menuId = await menu(`Menu ${n}`)
    const binnedId = await menu(`Bin ${n}`)
    expect(await deleteMenu(app, by, { venueId, menuId: binnedId })).toMatchObject({ ok: true })
    const tagId = await tag(`Tag ${n}`)
    const archivedTagId = await tag(`Old ${n}`)
    await tag(`Last ${n}`)
    const attributeKey = await attribute(`Attribute ${n}`)
    await attribute(`Last attribute ${n}`)
    expect(await archiveTag(app, by, { venueId, id: archivedTagId })).toMatchObject({ ok: true })

    const [sectionId, itemId] = [newId('nd'), newId('nd')]
    const node = { op: 'createNode', status: 'active' } as const
    const made = await apply(
      app,
      tenantId,
      {
        ...{ id: newId('cs'), source: 'manual', jobId: newId('jb'), actor: 'user:us_seed' },
        observedAt: now.toISOString(),
        ops: [
          { ...node, id: sectionId, nodeType: 'section', parent: { id: menuId } },
          { ...node, id: itemId, nodeType: 'item', parent: null },
          {
            ...{ op: 'setField', node: { id: sectionId }, layer: 'manual', scope: 'master' },
            ...{ fieldKey: 'title', value: { bg_BG: 'Коктейли' } },
          },
          {
            op: 'setPlacement',
            section: { id: sectionId },
            item: { id: itemId },
            sortKey: 'a0',
          },
        ],
      },
      by,
    )
    expect(made.rejected).toEqual([])
    const run = await startEnrichmentRun(
      app,
      tenantId,
      { venueId, menuId, itemIds: [itemId], actor: 'user:us_seed' },
      seedAuthority(tenantId, 'fill', { venueId }),
    )
    if (!run.ok) throw new Error(run.reason)
    const firstMenuId = menuOf[venueId] as NodeId
    return {
      venueId,
      firstMenuId,
      menuId,
      binnedId,
      tagId,
      archivedTagId,
      attributeKey,
      itemId,
      runId: run.runId,
    }
  }

  async function headingRowsAt(venueId: string): Promise<HeadingRows> {
    const words = `Добавки ${next++}`
    await preparePosHeading(world.app, world.tenantId, { menuId: menuOf[venueId] ?? '', words })
    return { venueId, words }
  }

  /** Something guests can see in a menu, so that it can be published. */
  async function priceItem(itemId: NodeId, minor: number) {
    const manual = {
      op: 'setField',
      node: { id: itemId },
      layer: 'manual',
      scope: 'master',
    } as const
    const priced = await apply(
      world.app,
      world.tenantId,
      {
        ...{ id: newId('cs'), source: 'manual', jobId: newId('jb'), actor: 'user:us_seed' },
        observedAt: now.toISOString(),
        ops: [
          { ...manual, fieldKey: 'name', value: { bg_BG: 'Негрони' } },
          { ...manual, fieldKey: 'allergens', value: [] },
          { ...manual, fieldKey: 'price', value: { amount_minor: minor, currency: 'EUR' } },
        ],
      },
      seedAuthority(world.tenantId),
    )
    expect(priced.rejected).toEqual([])
  }

  async function publishRowsAt(venueId: string): Promise<PublishRows> {
    const { app, owner, tenantId } = world
    const { menuId, itemId } = await menuRowsAt(venueId)
    const publish = async (minor: number) => {
      await priceItem(itemId, minor)
      const { snapshot } = await publishMenu(app, seedAuthority(tenantId, 'publish'), {
        ...{ menuId, venueId, reason: 'manual', actor: 'user:us_seed' },
      })
      return snapshot.id
    }
    const firstId = await publish(500)
    const secondId = await publish(600)
    // No publish holds any more (D191), so the held one is stored as the old publisher wrote it.
    const heldId = newId('sn')
    await owner.query(
      `insert into restro.snapshots
         (id, tenant_id, menu_id, venue_id, version, hash, body, status, reason, actor, held_reason)
       select $1, tenant_id, menu_id, venue_id, version + 1, hash, body, 'held', 'auto_sync',
              'system', $3
         from restro.snapshots where id = $2`,
      [
        ...[heldId, secondId],
        JSON.stringify({
          code: 'V11',
          hidden: 1,
          previously_visible: 1,
          hidden_item_ids: [itemId],
        }),
      ],
    )
    return { venueId, menuId, firstId, heldId }
  }

  /** Every row the organisation has, in every table that belongs to one. */
  let stored: () => Promise<unknown>
  async function refuses(attempt: () => Promise<unknown>) {
    const before = await stored()
    await expect(attempt()).rejects.toMatchObject(refused)
    expect(await stored()).toEqual(before)
  }

  beforeAll(async () => {
    world = await openServiceWorld('place-writers')
    here = world.venueId
    const other = { name: 'Bar', slug: testSlug('place-writers-bar') }
    there = (await prepareVenue(world.app, world.tenantId, other)).id
    for (const venueId of [here, there]) {
      menuOf[venueId] = (await prepareMenu(world.app, world.tenantId, venueId)).id
    }
    stored = await storedOf(world)
  }, 60_000)

  afterAll(async () => {
    await world?.close()
  })

  /** The cases of every writer that asks for itself, with the authority the app makes for it. */
  function asksForItself<A, R extends { readonly venueId: string }>(
    writers: Readonly<Record<string, Asking<A, R>>>,
    rowsOf: (venueId: string) => Promise<R>,
    authorityOf: (actor: ServiceActor, venueId: string) => A,
  ) {
    describe.each(Object.entries(writers))('%s', (name, [key, write]) => {
      const run = (actor: ServiceActor, venueId: string, rows: R) =>
        write(authorityOf(actor, venueId), rows, authorOf(actor))

      it('refuses somebody without it, whatever else they may do', async () => {
        const rows = await rowsOf(here)
        const nobody = await world.addUser('member')
        const actor: ServiceActor = { kind: 'user', userId: nobody, sessionId: `ses-${nobody}` }
        await refuses(() => run(actor, here, rows))
        for (const missing of [key].flat()) {
          const others = await person({ [here]: allBut(missing) })
          await refuses(() => run(others, here, rows))
        }
      })

      it('refuses somebody who has it at another venue', async () => {
        const rows = await rowsOf(here)
        const theirs = await person({ [there]: withNeeds(key) })
        await refuses(() => run(theirs, here, rows))
      })

      it('refuses the authority of one venue on a row of another', async () => {
        const both = await person({ [here]: withNeeds(key), [there]: withNeeds(key) })
        const rows = await rowsOf(there)
        await refuses(() => run(both, here, rows))
      })

      if (!NAMES_NO_ROW.includes(name)) {
        it('writes nothing on a row of another venue named beside its own', async () => {
          const both = await person({ [here]: withNeeds(key), [there]: withNeeds(key) })
          const theirs = await rowsOf(there)
          const before = await stored()
          // Refused, or answered with nothing done: either way every row stays as it is.
          await run(both, here, { ...theirs, venueId: here }).then(
            (answer) => expect(answer).toMatchObject({ ok: false }),
            (error) =>
              expect(error).toMatchObject({
                name: expect.stringMatching(/^(Apply|Publish)Error$/),
              }),
          )
          expect(await stored()).toEqual(before)
        })
      }

      it('refuses each of Restro’s own jobs', async () => {
        const rows = await rowsOf(here)
        const { tenantId } = world
        for (const reason of REASONS) {
          const job = systemAuthority({ tenantId, reason }) as A
          await refuses(() => write(job, rows, 'user:us_seed'))
        }
      })

      it('writes for somebody who has it here', async () => {
        const rows = await rowsOf(here)
        const allowed = await person({ [here]: withNeeds(key) })
        const before = await stored()
        expect(await run(allowed, here, rows)).not.toMatchObject({ ok: false })
        expect(await stored()).not.toEqual(before)
      })
    })
  }

  asksForItself(ASKING, rowsAt, as)
  asksForItself(MENU_LIST, menuRowsAt, as)
  asksForItself(PUBLISHING, publishRowsAt, as)
  asksForItself(HEADINGS, headingRowsAt, as)
  asksForItself(ITEM_TAGS, menuRowsAt, (actor, venueId) => menuAuthority(at(actor, venueId)))
  asksForItself(FILL_RUNS, menuRowsAt, (actor, venueId) => fillAuthority(at(actor, venueId)))
  asksForItself(FILL_UNDO, menuRowsAt, (actor, venueId) => fillUndoAuthority(at(actor, venueId)))

  describe.each(Object.entries(PICTURES))('%s', (_name, write) => {
    /** A picture that is stored already, new for each case. */
    const picture = async () => {
      const id = newId('as')
      const checksum = id
        .slice(3)
        .toLowerCase()
        .replaceAll(/[^0-9a-f]/g, '0')
        .padEnd(64, '0')
      await createAsset(world.app, seedAuthority(world.tenantId), pictureOf(id, checksum, 'system'))
      return { id, checksum }
    }
    const by = (actor: ServiceActor) => pictureAuthority({ tenantId: world.tenantId, actor })

    it('refuses somebody with none of the permissions that use pictures', async () => {
      const one = await picture()
      const rest = allBut('menu.item_photo').filter(
        (key) => !PICTURE_KEYS.some((one) => one === key),
      )
      const others = await person({ [here]: rest, [there]: rest })
      await refuses(() => write(by(others), one, authorOf(others)))
    })

    it('refuses to sign it as somebody else, or as Restro', async () => {
      const one = await picture()
      const holder = await person({ [here]: withNeeds(PICTURE_KEYS) })
      await refuses(() => write(by(holder), one, 'user:us_other'))
      await refuses(() => write(by(holder), one, 'system'))
    })

    it('refuses every job of Restro but the sync', async () => {
      const one = await picture()
      const { tenantId } = world
      for (const reason of REASONS.filter((other) => other !== 'sync')) {
        const job = systemAuthority({ tenantId, reason }) as Authority<'edit'>
        await refuses(() => write(job, one, 'system'))
      }
      const before = await stored()
      await write(systemAuthority({ tenantId, reason: 'sync' }), one, 'system')
      expect(await stored()).not.toEqual(before)
    })

    it.each(PICTURE_KEYS)('writes for somebody with %s at any venue', async (key) => {
      const one = await picture()
      const allowed = await person({ [there]: withNeeds(key) })
      const before = await stored()
      await write(by(allowed), one, authorOf(allowed))
      expect(await stored()).not.toEqual(before)
    })
  })

  describe('claimStoredAssets, for filling in from a file', () => {
    const claim = async (actor: ServiceActor) => {
      const authority = fillAuthority(at(actor, here))
      const ids = [newId('as')]
      return () => claimStoredAssets(world.app, authority, { ids, actor: authorOf(actor) })
    }

    it('asks for that permission, at the venue being filled in', async () => {
      const without = allBut('menu.fill_from_file')
      await refuses(await claim(await person({ [here]: without })))
      await refuses(await claim(await person({ [there]: withNeeds('menu.fill_from_file') })))
      const allowed = await claim(await person({ [here]: withNeeds('menu.fill_from_file') }))
      await expect(allowed()).resolves.toEqual([])
    })
  })

  it('recordLanguageReport is for the sync alone', async () => {
    const { app, tenantId } = world
    const report = { reported_at: now.toISOString(), offered: ['bg_BG'], filled: {}, total: 1 }
    const write = (by: Authority<'edit'>) => recordLanguageReport(app, by, here, report as never)
    const everythingHere = await person({ [here]: allBut('codes.see') })
    await refuses(() => write(as(everythingHere, here)))
    await refuses(() => write(menuAuthority(at(everythingHere, here))))
    for (const reason of REASONS.filter((other) => other !== 'sync')) {
      await refuses(() => write(systemAuthority({ tenantId, reason }) as Authority<'edit'>))
    }
    const before = await stored()
    await write(systemAuthority({ tenantId, reason: 'sync' }))
    expect(await stored()).not.toEqual(before)
  })

  describe.each(Object.entries(GIVEN))('%s', (_name, [key, write]) => {
    const run = (can: Can<VenueKey> | null, rows: Rows) =>
      withTenantWrite(world.app, world.tenantId, (tx) => write(tx, can as never, rows))

    it('refuses the proof of another permission', async () => {
      const rows = await rowsAt(here)
      await refuses(() => run(seedCan('tables.see', world.tenantId, here), rows))
    })

    it('refuses a proof for another venue, or another organisation', async () => {
      const rows = await rowsAt(there)
      await refuses(() => run(seedCan(key, world.tenantId, here), rows))
      await refuses(() => run(seedCan(key, newId('tn'), there), rows))
    })

    it('refuses something that only looks like a proof', async () => {
      const rows = await rowsAt(here)
      const real = seedCan(key, world.tenantId, here)
      await refuses(() => run({ ...real } as never, rows))
    })

    it('writes nothing on a row of another venue named beside its own', async () => {
      const theirs = await rowsAt(there)
      const before = await stored()
      // Refused, or answered with nothing done: either way their rows stay as they are.
      await run(seedCan(key, world.tenantId, here), { ...theirs, venueId: here }).catch((error) =>
        expect(error).toMatchObject(refused),
      )
      expect(await stored()).toEqual(before)
    })

    it('writes with the proof of this venue', async () => {
      const rows = await rowsAt(here)
      await expect(run(seedCan(key, world.tenantId, here), rows)).resolves.toBeDefined()
    })
  })

  describe('the writers of Restro’s own jobs', () => {
    /** A venue served by a POS with nothing read yet, and a table whose code is still in plain. */
    let floor: { readonly integrationId: string; readonly bid: number }
    let plain: { readonly tableId: string; readonly code: string }
    let assetId: AssetId
    /** A menu nobody has published yet. */
    let unpublished: { readonly venueId: string; readonly menuId: NodeId }

    beforeAll(async () => {
      const { app, tenantId } = world
      const { menuId, itemId } = await menuRowsAt(there)
      await priceItem(itemId, 500)
      unpublished = { venueId: there, menuId }
      const host = `${tenantId.slice(3, 15).toLowerCase()}.place-writers.test`
      const { id } = await createIntegration(app, seedAuthority(tenantId), { kind: 'sim', host })
      await upsertBarsyVenues(app, seedAuthority(tenantId), id, [{ bid: 7, name: 'Bar' }])
      expect((await mapBarsyVenue(app, seedAuthority(tenantId), id, 7, there)).ok).toBe(true)
      floor = { integrationId: id, bid: 7 }
    })

    const writeAs = (name: string, by: never): Promise<unknown> => {
      const { app } = world
      if (name === 'setAssetVariants') {
        return setAssetVariants(app, by, assetId, { thumb: 320, card: 640, full: 800 })
      }
      if (name === 'sealPlainTableCodes') return sealPlainTableCodes(app, by, publicKey)
      if (name === 'clearPlainTableCodes') {
        return clearPlainTableCodes(app, by, [plain] as never)
      }
      if (name === 'publishMenu') {
        return publishMenu(app, by, { ...unpublished, reason: 'manual', actor: 'user:us_seed' })
      }
      const table = {
        ref: { pos: 't1' },
        name: '1',
        area: 'Hall',
        bar: null,
        paymentTable: null,
      }
      const reading = { complete: true, value: { tables: [table], bars: [] } } as never
      return applyFloor(app, by, { ...floor, jobId: newId('jb'), reading })
    }

    it.each(Object.entries(JOBS))('%s is for the %s job alone', async (name, purpose) => {
      const rows = await rowsAt(here)
      plain = { tableId: rows.tableId, code: 'plain-code' }
      const { app, tenantId } = world
      assetId = newId('as')
      const checksum = 'a'.repeat(64)
      await createAsset(app, seedAuthority(tenantId), pictureOf(assetId, checksum, 'system'))
      const other = purpose === 'floor' ? 'upkeep' : 'floor'
      const holder = await person({ [here]: allBut('codes.see'), [there]: allBut('codes.see') })
      for (const by of [seedAuthority(tenantId, other), seedAuthority(tenantId), as(holder, there)])
        await refuses(() => writeAs(name, by as never))
      await expect(writeAs(name, seedAuthority(tenantId, purpose) as never)).resolves.toBeDefined()
    })
  })
})
