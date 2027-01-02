// Roles, attacked (the repair-review's A7), on a real Postgres as restro_app. A plain member of the
// organisation against owner and admin actions, and a person with a role at one venue against the
// other venue, and the bill of a table and the composer's items bound to the venue in the call
// (RR-71, RR-72), and the composer's writes refused to a plain member (RR-70), and the reads behind
// Tonight answering exactly whom the screen opens for (D157, D171; #1243).
import { randomUUID } from 'node:crypto'

import { newId, serviceDate, type VenueModules } from '@restro/core'
import { roleRows } from '@restro/core/role-rows-testing'
import {
  applyService,
  DEFAULT_ROLE_PERMISSIONS,
  PERMISSIONS,
  type Permission,
} from '@restro/core/service'
import type { DbPool } from '@restro/db'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { createItemAction, createSectionAction } from '@/composer/actions'
import { setItemPaymentModeAction } from '@/composer/payment-mode-actions'
import { setTagItemsAction } from '@/composer/tag-actions'
import { loadItemHistoryAction, loadItemSheetAction } from '@/server/item-sheet/actions'
import { tableBillAction } from '@/server/tonight/actions'
import { sentOrderDetailAction, sentOrdersAction } from '@/server/tonight/night-actions'

import { getPool } from '../db'
import { hasDatabase, openOwnerPool, useTestServerEnvironment } from '../test-database'
import { opensVenueScreen } from '../venue-screen-rules'
import { venueViewerFor } from '../venue-viewer'
import { getVenue } from '../venues'
import { type AskedPerson, asked, refusingFetch, seen } from './attack-session'
import { ATTACKS, type Attack, MIXED } from './attack-table'
import {
  changedTables,
  fingerprint,
  fingerprintMentioning,
  idsOfVenue,
  removeOrgs,
  type SeededOrg,
  type SeededVenue,
  seedOrg,
} from './tests/attack-world'

vi.mock('@/server/session', async () => (await import('./attack-session')).sessionModule)
vi.mock('next/cache', async () => (await import('./attack-session')).cacheModule)
vi.mock('next/headers', async () => (await import('./attack-session')).headersModule)
vi.mock('next-intl/server', async () => (await import('./attack-session')).intlModule)
vi.mock('@/server/jobs', async () => (await import('./attack-session')).jobsModule)
vi.mock('@/server/log', async () => (await import('./attack-session')).logModule)

const label = (entry: Attack) =>
  `${entry.action}${entry.how === undefined ? '' : ` (${entry.how})`}`

/**
 * Open to a plain member at the pin. The composer's writes are not (RR-70, Martin 11-06: owner and
 * admin edit the menu), so the member's sweep below covers them; menu-editors.test.ts has the role
 * matrix.
 */
export const MEMBER_MAY_AT_THE_PIN: ReadonlySet<string> = new Set([
  // The reads of the draft are the Studio's, and a plain member without a role at the venue does
  // not open it (D157, #463): the sweep below holds them refused; venue-screens.test.ts has the
  // role matrix. So are the reads behind Tonight (#1243), whose role matrix is at the end of this
  // file.
  // On one's own session.
  'setAdminLocale',
  'switchOrganization',
  'returnToOrganization',
])

/** These ask the worker, which checks the person itself; see apps/worker's attack test. */
const ASKS_THE_WORKER: ReadonlySet<string> = new Set([
  'linkGroupAction',
  'linkPersonAction',
  'testTelegramAction',
  'startConnectionAction',
  'finishConnectionAction',
  'finishSimPayFormAction',
  'revealPinAction',
])

/** The answers of a refusal on the item sheet (null; its history an empty page) and the night reads. */
function refused(answer: unknown): boolean {
  if (answer === null || answer === undefined) return true
  if (JSON.stringify(answer) === JSON.stringify({ entries: [], nextBefore: null })) return true
  return (answer as { ok?: unknown }).ok === false
}

/** What a person with a role only at venue 1 may do at venue 1 with venue 2's child ids. */
const CROSSES_VENUES: ReadonlySet<string> = new Set([
  // The organisation's people are the organisation's, at any of its venues (D122 §7).
  'giveRoleAction',
  'unlinkAccountAction',
  'addPhoneAction',
  'endPhoneAction',
  'setRecipientsAction',
  // Copying one venue's menu into another is what import is for (D88).
  'importMenuAction',
])

/** Item writes that took venue 2's item with venue 1 in the call, the row RR-72 is about. */
const ITEM_WRITES_ACROSS_VENUES = [
  'placeItemAction',
  'moveItemsAction',
  'moveSectionAction',
  'setItemHiddenAction',
  'saveItemAction',
  'undoItemSaveAction',
  'setItemsSoldOutAction',
  'setTagItemsAction',
  'startFillRunAction',
  'finishFillRunAction',
  'undoFillRunAction',
  'setItemPaymentModeAction',
] as const

describe.skipIf(!hasDatabase)('roles (as restro_app)', () => {
  let owner: pg.Pool
  let app: DbPool
  const orgs: SeededOrg[] = []

  async function freshOrg(): Promise<SeededOrg> {
    const org = await seedOrg(app, owner, 'ROLES')
    orgs.push(org)
    return org
  }

  /** The member's account gets a staff row with every permission at the first venue only. */
  async function staffAtFirstVenue(org: SeededOrg): Promise<void> {
    await owner.query('update restro.staff_members set user_id = $2 where id = $1', [
      org.venues[0].staff,
      org.memberId,
    ])
    await roleRows(owner, org.tenantId).setPermissions(org.venues[0].role, PERMISSIONS)
  }

  /** The member's account holds exactly `held` at `venue` and nothing elsewhere; null is no role. */
  async function memberHolds(
    org: SeededOrg,
    venue: SeededVenue,
    held: readonly Permission[] | null,
  ): Promise<void> {
    await owner.query(
      'update restro.staff_members set user_id = null where tenant_id = $1 and user_id = $2',
      [org.tenantId, org.memberId],
    )
    if (held === null) return
    await owner.query('update restro.staff_members set user_id = $2 where id = $1', [
      venue.staff,
      org.memberId,
    ])
    await roleRows(owner, org.tenantId).setPermissions(venue.role, held)
  }

  /** A reading on the venue's table, so that its bill is there to read. */
  async function recordBill(org: SeededOrg, venue: SeededVenue): Promise<void> {
    const { result } = await applyService(
      app,
      {
        type: 'reading.record',
        tableId: venue.table,
        reading: {
          complete: true,
          currency: 'EUR',
          bills: [
            {
              pos: 'B1',
              totalMinor: 4321,
              paidMinor: 0,
              openedAt: '2026-10-26T20:00:00.000Z',
              openedByRestro: false,
              paymentInFlight: false,
              lines: [
                {
                  pos: 'L1',
                  itemPos: null,
                  posName: 'till name',
                  quantity: '1',
                  amountMinor: 4321,
                  enteredBy: 'staff',
                  enteredAt: null,
                  restroRef: null,
                },
              ],
            },
          ],
        },
      } as never,
      {
        tenantId: org.tenantId,
        venueId: venue.id,
        origin: 'worker',
        actor: { kind: 'integration', integrationId: org.integration },
        jobId: `table-read-${randomUUID()}`,
      },
      { billIdKey: 'attack-test-key-'.padEnd(48, 'x') },
    )
    if (result.status !== 'accepted') throw new Error(`refused: ${JSON.stringify(result)}`)
  }

  /** The same organisation, seen with the second venue as the victim's first. */
  const secondAsVictim = (org: SeededOrg): SeededOrg => ({
    ...org,
    venues: [org.venues[1], org.venues[0]],
  })

  const asMember = (org: SeededOrg) => {
    asked.person = {
      userId: org.memberId,
      tenantId: org.tenantId,
      role: 'member',
      sessionId: `s-${org.memberId}`,
    }
  }

  beforeAll(async () => {
    useTestServerEnvironment()
    process.env.WORKER_REVEAL_URL = 'http://localhost:9/attack-no-worker'
    process.env.REVEAL_SERVICE_TOKEN = 'attack-test-token-attack-test-token-000'
    vi.stubGlobal('fetch', refusingFetch)
    owner = openOwnerPool()
    app = getPool()
  }, 60_000)

  afterAll(async () => {
    vi.unstubAllGlobals()
    await removeOrgs(owner, orgs)
    await owner?.end()
  }, 120_000)

  describe('a plain member, against everything an owner or admin does', () => {
    let org: SeededOrg
    beforeAll(async () => {
      org = await freshOrg()
    }, 60_000)
    for (const entry of ATTACKS.filter((attack) => !MEMBER_MAY_AT_THE_PIN.has(attack.action))) {
      it(`${label(entry)}: refused, nothing moved`, async () => {
        asMember(org)
        seen.reset()
        const before = await fingerprint(owner, org.tenantId)
        const answer = await entry.call(org, org)
        const moved = changedTables(before, await fingerprint(owner, org.tenantId))
        expect(moved, `moved, answering ${JSON.stringify(answer)}`).toEqual([])
        expect(refused(answer), `answered ${JSON.stringify(answer)}`).toBe(true)
        if (!ASKS_THE_WORKER.has(entry.action)) expect(seen.fetches).toEqual([])
        expect(seen.jobs).toEqual([])
      }, 30_000)
    }
  })

  describe("a role at venue 1 only, venue 1 in the call, venue 2's child ids", () => {
    let org: SeededOrg
    beforeAll(async () => {
      org = await freshOrg()
      await staffAtFirstVenue(org)
    }, 60_000)

    it('the positive control: the role does work at venue 1', async () => {
      asMember(org)
      const own = org.venues[0]
      const { handleWaiterCallAction } = await import('@/server/tonight/actions')
      const answer = await handleWaiterCallAction({ venueId: own.id, waiterCallId: own.waiterCall })
      expect(answer.ok, JSON.stringify(answer)).toBe(true)
    }, 30_000)

    for (const entry of MIXED.filter((attack) => !CROSSES_VENUES.has(attack.action))) {
      it(`${label(entry)}: venue 2 did not move`, async () => {
        asMember(org)
        seen.reset()
        const ids = idsOfVenue(org.venues[1])
        const before = await fingerprintMentioning(owner, org.tenantId, ids)
        const answer = await entry.call(secondAsVictim(org), org)
        const moved = changedTables(before, await fingerprintMentioning(owner, org.tenantId, ids))
        expect(moved, `moved, answering ${JSON.stringify(answer)}`).toEqual([])
      }, 30_000)
    }
  })

  describe("RR-72: the owner, venue 1 in the call, venue 2's item", () => {
    const asOwner = (org: SeededOrg) => {
      asked.person = {
        userId: org.ownerId,
        tenantId: org.tenantId,
        role: 'owner',
        sessionId: `s-${org.ownerId}`,
      }
    }

    // A fresh organisation each: an earlier write on the same item hid that the next action had no
    // check of its own.
    for (const entry of MIXED.filter((attack) =>
      (ITEM_WRITES_ACROSS_VENUES as readonly string[]).includes(attack.action),
    )) {
      it(`${label(entry)}: refused, venue 2 did not move`, async () => {
        const org = await freshOrg()
        asOwner(org)
        const ids = idsOfVenue(org.venues[1])
        const before = await fingerprintMentioning(owner, org.tenantId, ids)
        const answer = await entry.call(secondAsVictim(org), org)
        const moved = changedTables(before, await fingerprintMentioning(owner, org.tenantId, ids))
        expect(moved, `moved, answering ${JSON.stringify(answer)}`).toEqual([])
        expect(refused(answer), `answered ${JSON.stringify(answer)}`).toBe(true)
      }, 60_000)
    }

    it("loadItemSheetAction: venue 2's item is not read through venue 1", async () => {
      const org = await freshOrg()
      asOwner(org)
      const [mine, theirs] = org.venues
      const scope = { venueId: mine.id, menuId: mine.menu }
      expect(await loadItemSheetAction({ target: scope, itemId: theirs.item })).toBeNull()
      // The control: at its own venue it has a sheet.
      expect(
        await loadItemSheetAction({
          target: { venueId: theirs.id, menuId: theirs.menu },
          itemId: theirs.item,
        }),
      ).not.toBeNull()
    }, 60_000)

    it("loadItemHistoryAction: venue 2's item is not read through venue 1", async () => {
      const org = await freshOrg()
      asOwner(org)
      const [mine, theirs] = org.venues
      const scope = { venueId: mine.id, menuId: mine.menu }
      expect(
        (await loadItemHistoryAction({ target: scope, itemId: theirs.item }))?.entries,
      ).toEqual([])
      // The control: at its own venue it has a history.
      const own = await loadItemHistoryAction({
        target: { venueId: theirs.id, menuId: theirs.menu },
        itemId: theirs.item,
      })
      expect(own?.entries.length).toBeGreaterThan(0)
    }, 60_000)

    it('createSectionAction: an existing section id is refused, its own or the other venue’s (S28)', async () => {
      const org = await freshOrg()
      asOwner(org)
      const before = await fingerprint(owner, org.tenantId)
      for (const taken of [org.venues[0].section, org.venues[1].section]) {
        const answer = await createSectionAction({
          venueId: org.venues[0].id,
          menuId: org.venues[0].menu,
          id: taken,
          parentId: null,
          title: { bg_BG: 'Taken over' },
          sortKey: 'a5',
        })
        expect(refused(answer), `answered ${JSON.stringify(answer)}`).toBe(true)
      }
      expect(changedTables(before, await fingerprint(owner, org.tenantId))).toEqual([])
    }, 60_000)

    it('tags and payment mode: a hand-made item is not a POS venue’s (S24, S29, D87)', async () => {
      const org = await freshOrg()
      asOwner(org)
      const [pos, handMade] = org.venues
      // An unplaced hand-made item: the organisation's, so every hand-made venue's.
      const item = newId('nd')
      const made = await createItemAction({
        venueId: handMade.id,
        menuId: handMade.menu,
        id: item,
        sectionId: null,
        name: { bg_BG: 'Лимонада на къщата' },
        sortKey: 'a9',
      })
      expect(made, JSON.stringify(made)).toMatchObject({ ok: true })
      // Venue 1 becomes a POS venue: a till venue of the organisation's integration serves it.
      await owner.query(
        'insert into restro.barsy_venues (tenant_id, integration_id, bid, name, venue_id) values ($1, $2, 1, $3, $4)',
        [org.tenantId, org.integration, 'Till', pos.id],
      )
      const before = await fingerprint(owner, org.tenantId)
      const tagged = await setTagItemsAction({
        venueId: pos.id,
        tagId: pos.tag,
        add: [item],
        remove: [],
      })
      expect(tagged).toMatchObject({ ok: false, error: 'not_found' })
      const paid = await setItemPaymentModeAction({ venueId: pos.id, itemIds: [item], mode: null })
      expect(refused(paid), `answered ${JSON.stringify(paid)}`).toBe(true)
      expect(changedTables(before, await fingerprint(owner, org.tenantId))).toEqual([])
      // The control: at the hand-made venue the same item takes that venue's tag.
      const own = await setTagItemsAction({
        venueId: handMade.id,
        tagId: handMade.tag,
        add: [item],
        remove: [],
      })
      expect(own, JSON.stringify(own)).toMatchObject({ ok: true })
    }, 60_000)

    it('the control: the same owner, the same action, venue 1 and its own item', async () => {
      const org = await freshOrg()
      asOwner(org)
      const entry = ATTACKS.find((attack) => attack.action === 'setItemHiddenAction')
      if (entry === undefined) throw new Error('no attack')
      const before = await fingerprint(owner, org.tenantId)
      const answer = await entry.call(org, org)
      expect(answer).toMatchObject({ ok: true })
      expect(changedTables(before, await fingerprint(owner, org.tenantId))).toContain('nodes')
    }, 60_000)
  })

  describe('RR-71: the bill of a table', () => {
    let org: SeededOrg

    beforeAll(async () => {
      org = await freshOrg()
      await recordBill(org, org.venues[1])
    }, 60_000)

    it("venue 1 in the call doesn't read venue 2's table, whoever asks", async () => {
      await memberHolds(org, org.venues[0], DEFAULT_ROLE_PERMISSIONS.staff)
      for (const person of [org.ownerId, org.memberId]) {
        asked.person = {
          userId: person,
          tenantId: org.tenantId,
          role: person === org.ownerId ? 'owner' : 'member',
          sessionId: `s-${person}`,
        }
        const answer = await tableBillAction({
          venueId: org.venues[0].id,
          tableId: org.venues[1].table,
        })
        expect(answer).toEqual({ ok: true, bill: null })
      }
    }, 30_000)

    it("a member with a Staff role at the venue reads its table: Tonight's staff need the bill", async () => {
      const second = org.venues[1]
      await memberHolds(org, second, DEFAULT_ROLE_PERMISSIONS.staff)
      asMember(org)
      const answer = await tableBillAction({ venueId: second.id, tableId: second.table })
      expect(answer).toMatchObject({ ok: true, bill: { totalMinor: 4321 } })
    }, 30_000)

    it('a member with no role at the venue is refused it (#1243)', async () => {
      const second = org.venues[1]
      // A role at the other venue is no role at this one (D157, S4).
      for (const elsewhere of [null, DEFAULT_ROLE_PERMISSIONS.staff]) {
        await memberHolds(org, org.venues[0], elsewhere)
        asMember(org)
        const answer = await tableBillAction({ venueId: second.id, tableId: second.table })
        expect(answer).toEqual({ ok: false })
      }
    }, 30_000)
  })

  // The bill, the sent orders and one sent order answer whoever the Tonight screen opens for and
  // nobody else: each row is held against the screen's own rule, so the two cannot drift apart.
  describe('#1243: the reads behind Tonight, against the screen', () => {
    let org: SeededOrg
    let venue: SeededVenue

    beforeAll(async () => {
      org = await freshOrg()
      venue = org.venues[0]
      await recordBill(org, venue)
    }, 60_000)

    async function setModules(modules: Partial<VenueModules>): Promise<void> {
      await owner.query(
        `update restro.venues
            set settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{modules}', $2::jsonb)
          where id = $1`,
        [
          venue.id,
          JSON.stringify({ ordering: true, reservations: true, song_requests: false, ...modules }),
        ],
      )
    }

    /** The seeded sent order is tonight's by the venue's own clock, whatever the hour of the run. */
    async function orderIsTonights(): Promise<void> {
      const { rows } = await owner.query<{ timezone: string; ends: string }>(
        'select timezone, service_day_ends_at::text as ends from restro.venues where id = $1',
        [venue.id],
      )
      const [clock] = rows
      if (clock === undefined) throw new Error('no venue')
      await owner.query('update restro.sent_orders set service_date = $2 where id = $1', [
        venue.sentOrder,
        serviceDate(new Date(), clock.timezone, clock.ends),
      ])
    }

    /** Asks the screen and the three reads as `person`; `opens` is what all four must say. */
    async function expectAll(person: AskedPerson, opens: boolean): Promise<void> {
      asked.person = person
      await orderIsTonights()
      // The page guard's own path (`venuePageGuard`), not the shorter one the reads take.
      const loaded = await getVenue(person.tenantId, venue.id)
      if (loaded === null) throw new Error('no venue')
      const viewer = await venueViewerFor(person, loaded)
      expect(opensVenueScreen('tonight', viewer), 'the screen').toBe(opens)
      const bill = await tableBillAction({ venueId: venue.id, tableId: venue.table })
      const list = await sentOrdersAction({ venueId: venue.id })
      const detail = await sentOrderDetailAction({
        venueId: venue.id,
        sentOrderId: venue.sentOrder,
      })
      if (!opens) {
        expect({ bill, list, detail }).toEqual({
          bill: { ok: false },
          list: { ok: false },
          detail: { ok: false },
        })
        return
      }
      // Real data, so that a refusal above is a refusal and not an empty venue.
      expect(bill).toMatchObject({ ok: true, bill: { totalMinor: 4321 } })
      expect(list).toMatchObject({ ok: true, list: { rows: [{ id: venue.sentOrder }] } })
      expect(detail).toMatchObject({ ok: true, detail: { row: { id: venue.sentOrder } } })
    }

    const person = (userId: string, role: string, sessionId = `s-${userId}`): AskedPerson => ({
      userId,
      tenantId: org.tenantId,
      role,
      sessionId,
    })

    const SONGS_OFF = { song_requests: false }
    const SONGS_ON = { song_requests: true }
    const DJ = ['songs.queue'] as const
    const DJ_WITH_THE_PAUSE = ['songs.queue', 'ordering.pause'] as const
    const ROLES: readonly [string, readonly Permission[] | null, Partial<VenueModules>, boolean][] =
      [
        ['no role', null, SONGS_OFF, false],
        // "A DJ account sees the queue and never a bill" (#526), and with the module off no less.
        ['the song queue only, Song requests on', DJ, SONGS_ON, false],
        ['the song queue only, Song requests off', DJ, SONGS_OFF, false],
        ['the song queue and the pause, Song requests on', DJ_WITH_THE_PAUSE, SONGS_ON, false],
        ['the song queue and the pause, Song requests off', DJ_WITH_THE_PAUSE, SONGS_OFF, false],
        // D157: a door host opens Tonight, so the reads answer them as the screen does.
        ['reservations.tonight only', ['reservations.tonight'], SONGS_OFF, true],
        // Any other right opens the screen, and tonight's orders with it.
        ['alerts.answer only', ['alerts.answer'], SONGS_OFF, true],
        ['log.view only', ['log.view'], SONGS_OFF, true],
        ['Staff', DEFAULT_ROLE_PERMISSIONS.staff, SONGS_OFF, true],
        ['Staff and the song queue', [...DEFAULT_ROLE_PERMISSIONS.staff, ...DJ], SONGS_ON, true],
      ]
    for (const [who, held, modules, opens] of ROLES) {
      it(`a member with ${who}: ${opens ? 'reads' : 'is refused'}`, async () => {
        await setModules(modules)
        await memberHolds(org, venue, held)
        await expectAll(person(org.memberId, 'member'), opens)
      }, 30_000)
    }

    it('an owner and an admin read, Song requests on or off', async () => {
      for (const modules of [SONGS_OFF, SONGS_ON]) {
        await setModules(modules)
        await expectAll(person(org.ownerId, 'owner'), true)
        await expectAll(person(org.adminId, 'admin'), true)
      }
    }, 60_000)

    it("Restro's team reads, even with a DJ's role at the venue, Song requests on or off", async () => {
      await owner.query('insert into restro.operators (user_id, granted_by) values ($1, $2)', [
        org.memberId,
        'attack-test',
      ])
      try {
        await memberHolds(org, venue, DJ)
        for (const modules of [SONGS_OFF, SONGS_ON]) {
          await setModules(modules)
          await expectAll(person(org.memberId, 'member'), true)
        }
      } finally {
        await owner.query('delete from restro.operators where user_id = $1', [org.memberId])
      }
    }, 30_000)

    it("the venue's tablet reads, and the other venue's does not (RR-84)", async () => {
      await setModules(SONGS_OFF)
      await expectAll(person(org.ownerId, 'owner', venue.deviceSession), true)
      await expectAll(person(org.ownerId, 'owner', org.venues[1].deviceSession), false)
    }, 30_000)

    it("a tablet on a plain member's account reads: it holds Staff's rights (D122 §7)", async () => {
      await memberHolds(org, venue, null)
      for (const modules of [SONGS_OFF, SONGS_ON]) {
        await setModules(modules)
        await expectAll(person(org.memberId, 'member', venue.deviceSession), true)
      }
    }, 30_000)

    it('nobody reads with Ordering off (D155)', async () => {
      await setModules({ ordering: false })
      await expectAll(person(org.ownerId, 'owner'), false)
    }, 30_000)
  })
})
