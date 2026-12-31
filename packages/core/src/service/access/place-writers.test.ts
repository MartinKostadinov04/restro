// Every writer of tables, areas, codes, menu routes and the floor refuses a call without its
// permission, by itself and whoever calls it (the permissions plan, §4): against Postgres as
// restro_app, one generated case per writer. The list below must name each of them, so a new writer
// in these files fails here until it has a case.

import { generateKeyPairSync } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { type WriteTx, withTenantWrite } from '@restro/db/write'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  type Authority,
  type Can,
  PERMISSION_KEYS,
  PERMISSION_LIST,
  PERMISSION_LIST_VERSION,
  type VenueKey,
} from '../../access'
import { seedAuthority, seedCan } from '../../access/seed-authority'
import { mapBarsyVenue, upsertBarsyVenues } from '../../apply/barsy-venues'
import { applyFloor, setFloorSource } from '../../apply/floor'
import { setMenuRoute } from '../../apply/menu-routes'
import { archiveTablesIn, linkPosTableIn } from '../../apply/pos-tables'
import { provisionMenu, provisionVenue } from '../../apply/provision'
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
import { hasDatabase, testSlug } from '../../apply/test-database'
import { archiveEmptyZonesIn } from '../../apply/till-tables'
import { newId } from '../../ids'
import { roleRows } from '../../testing/role-rows'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { writersOf } from '../../testing/writers'
import type { ServiceActor } from '../context'
import { placeAuthority } from './authority'

const FILES = ['tables', 'till-tables', 'pos-tables', 'menu-routes', 'floor']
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

let world: ServiceWorld
const now = new Date()

/** A writer that opens its own transaction and asks the person's rights in it. */
type Asking = readonly [
  key: VenueKey,
  write: (authority: Authority<'edit'>, rows: Rows) => Promise<unknown>,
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
const JOBS: Readonly<Record<string, 'floor' | 'upkeep'>> = {
  applyFloor: 'floor',
  sealPlainTableCodes: 'upkeep',
  clearPlainTableCodes: 'upkeep',
}

it('has a case for every writer of these files that takes a proof', () => {
  const files = FILES.map((name) => `${SRC}apply/${name}.ts`)
  const writers = writersOf(SRC, 'apply/index.ts').filter(
    ({ file, proof }) => proof && files.includes(file),
  )
  expect(writers.map(({ name }) => name).sort()).toEqual(
    [...Object.keys(ASKING), ...Object.keys(GIVEN), ...Object.keys(JOBS)].sort(),
  )
})

describe.skipIf(!hasDatabase)('a writer called without its permission', () => {
  let here: string
  let there: string
  const menuOf: Record<string, string> = {}
  let next = 100
  let everything: string
  const refused = { name: 'ApplyError', code: 'not_allowed' }

  /** Somebody with a role at each venue that holds exactly these permissions, just signed in. */
  async function person(at: Readonly<Record<string, readonly string[]>>): Promise<ServiceActor> {
    const rows = roleRows(world.owner, world.tenantId)
    const userId = await world.addUser('member')
    const staffMemberId = await rows.personOf(userId)
    for (const [venueId, permissions] of Object.entries(at)) {
      const roleId = newId('rl')
      await world.owner.query(
        `insert into restro.roles
           (id, tenant_id, venue_id, name, permissions, kind, catalogue_seen, source, actor, job_id)
         values ($1, $2, $3, $4, $5, null, $6, 'restro', 'system', 'test-seed')`,
        [roleId, world.tenantId, venueId, roleId, [...permissions], PERMISSION_LIST_VERSION],
      )
      await rows.holdAtVenue(staffMemberId, venueId, roleId)
    }
    return { kind: 'user', userId, sessionId: `ses-${userId}` }
  }
  const as = (actor: ServiceActor, venueId: string, signedInAt: Date | undefined = new Date()) =>
    placeAuthority({ tenantId: world.tenantId, venueId, actor, signedInAt })
  const withNeeds = (key: VenueKey) => [key, ...(PERMISSION_LIST[key].needs ?? [])]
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

  /** Every row the organisation has, in every table that belongs to one, as one long digest. */
  const stored = async () => (await world.owner.query(everything, [world.tenantId])).rows
  async function refuses(attempt: () => Promise<unknown>) {
    const before = await stored()
    await expect(attempt()).rejects.toMatchObject(refused)
    expect(await stored()).toEqual(before)
  }

  beforeAll(async () => {
    world = await openServiceWorld('place-writers')
    here = world.venueId
    const other = { name: 'Bar', slug: testSlug('place-writers-bar') }
    there = (await provisionVenue(world.app, world.tenantId, other)).id
    for (const venueId of [here, there]) {
      menuOf[venueId] = (await provisionMenu(world.app, world.tenantId, venueId)).id
    }
    const { rows } = await world.owner.query<{ name: string }>(
      `select c.table_name as name from information_schema.columns c
         join information_schema.tables t using (table_schema, table_name)
        where c.table_schema = 'restro' and c.column_name = 'tenant_id'
          and t.table_type = 'BASE TABLE' order by 1`,
    )
    expect(rows.map(({ name }) => name)).toEqual(
      expect.arrayContaining(['areas', 'menu_routes', 'tables']),
    )
    everything = rows
      .map(
        ({ name }) =>
          `select '${name}' as name, md5(string_agg(t::text, '|' order by t::text)) as digest
             from restro."${name}" t where t.tenant_id = $1`,
      )
      .join(' union all ')
  }, 60_000)

  afterAll(async () => {
    await world?.close()
  })

  describe.each(Object.entries(ASKING))('%s', (_name, [key, write]) => {
    it('refuses somebody without it, whatever else they may do', async () => {
      const rows = await rowsAt(here)
      const nobody = await world.addUser('member')
      const actor: ServiceActor = { kind: 'user', userId: nobody, sessionId: `ses-${nobody}` }
      await refuses(() => write(as(actor, here), rows))
      const others = await person({ [here]: allBut(key) })
      await refuses(() => write(as(others, here), rows))
    })

    it('refuses somebody who has it at another venue', async () => {
      const rows = await rowsAt(here)
      const theirs = await person({ [there]: withNeeds(key) })
      await refuses(() => write(as(theirs, here), rows))
    })

    it('refuses the authority of one venue on a row of another', async () => {
      const both = await person({ [here]: withNeeds(key), [there]: withNeeds(key) })
      const rows = await rowsAt(there)
      await refuses(() => write(as(both, here), rows))
    })

    it('refuses one of Restro’s own jobs', async () => {
      const rows = await rowsAt(here)
      const job = seedAuthority(world.tenantId, 'floor') as never
      await refuses(() => write(job, rows))
    })

    it('writes for somebody who has it here', async () => {
      const rows = await rowsAt(here)
      const allowed = await person({ [here]: withNeeds(key) })
      const before = await stored()
      const answer = await write(as(allowed, here), rows)
      expect(answer).not.toMatchObject({ ok: false })
      expect(await stored()).not.toEqual(before)
    })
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

    beforeAll(async () => {
      const { app, tenantId } = world
      const host = `${tenantId.slice(3, 15).toLowerCase()}.place-writers.test`
      const { id } = await createIntegration(app, tenantId, { kind: 'sim', host })
      await upsertBarsyVenues(app, tenantId, id, [{ bid: 7, name: 'Bar' }])
      expect((await mapBarsyVenue(app, tenantId, id, 7, there)).ok).toBe(true)
      floor = { integrationId: id, bid: 7 }
    })

    const writeAs = (name: string, by: never): Promise<unknown> => {
      const { app } = world
      if (name === 'sealPlainTableCodes') return sealPlainTableCodes(app, by, publicKey)
      if (name === 'clearPlainTableCodes') {
        return clearPlainTableCodes(app, by, [plain] as never)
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
      const { tenantId } = world
      const other = purpose === 'floor' ? 'upkeep' : 'floor'
      const holder = await person({ [here]: allBut('codes.see'), [there]: allBut('codes.see') })
      for (const by of [seedAuthority(tenantId, other), seedAuthority(tenantId), as(holder, there)])
        await refuses(() => writeAs(name, by as never))
      await expect(writeAs(name, seedAuthority(tenantId, purpose) as never)).resolves.toBeDefined()
    })
  })
})
