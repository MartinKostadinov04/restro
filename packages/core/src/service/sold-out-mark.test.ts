// The Log line of a "sold out tonight" mark made during service (D147, #437), on a real Postgres
// as the restro_app role: whoever holds the Staff role may mark, a shared device's own account may
// NOT without a PIN (RR-83: the mark writes the menu), somebody who holds only the Log may not,
// taking a mark off is its own line, and one tap is one line however many items it names (#516),
// as is a mark an owner makes in the Studio, which the line says. The mark itself is a menu change
// and is tested in apply/sold-out.test.ts. The details' shape is tested without a database.

import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { DEFAULT_ROLE_PERMISSIONS } from '../testing/old-permissions/list'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { type ServiceActor, type ServiceContext, ServiceContextSchema } from './context'
import { applyService, type ServiceCommand } from './index'
import { itemIdsOfLogEntry, soldOutEntryDetails } from './sold-out-mark'

describe("a sold-out entry's items", () => {
  const a = newId('nd')
  const b = newId('nd')
  const c = newId('nd')

  it('names one item as Tonight always has, and several by count and place', () => {
    expect(soldOutEntryDetails([a])).toEqual({ itemId: a })
    expect(soldOutEntryDetails([a, b, c])).toEqual({ items: 3, item1: a, item2: b, item3: c })
  })

  it('reads both back in order, and an alert that names its item', () => {
    expect(itemIdsOfLogEntry(soldOutEntryDetails([a]))).toEqual([a])
    expect(itemIdsOfLogEntry(soldOutEntryDetails([c, a, b]))).toEqual([c, a, b])
    expect(itemIdsOfLogEntry({ alertId: newId('al'), itemId: b })).toEqual([b])
  })

  it('reads nothing from an entry that names no item, or a count it does not hold', () => {
    expect(itemIdsOfLogEntry({})).toEqual([])
    expect(itemIdsOfLogEntry({ items: 'two' })).toEqual([])
    expect(itemIdsOfLogEntry({ items: 0 })).toEqual([])
    expect(itemIdsOfLogEntry({ items: 2, item1: a })).toEqual([a])
  })
})

describe.skipIf(!hasDatabase)('a sold-out mark in the Log (as the restro_app role)', () => {
  let world: ServiceWorld
  let staffUserId: string
  let staffMemberId: string
  let mayNotId: string
  let ownerUserId: string
  const deviceSession = `device-${randomUUID()}`
  const ITEM = newId('nd')
  const OTHER = newId('nd')

  beforeAll(async () => {
    world = await openServiceWorld('sold-out-mark')
    staffUserId = await world.addUser('member')
    staffMemberId = await world.addStaff(DEFAULT_ROLE_PERMISSIONS.staff, staffUserId)
    // Holds the Log and nothing else: may read the night, may not change the menu.
    mayNotId = await world.addUser('member')
    await world.addStaff(['log.view'], mayNotId)
    await world.addSharedDevice(deviceSession)
    // An organisation's owner holds every permission at every venue: the Studio's marker.
    ownerUserId = await world.addUser('owner')
  })

  afterAll(async () => {
    await world?.close()
  })

  const context = (actor: ServiceActor, via: 'tonight' | 'studio' = 'tonight'): ServiceContext =>
    ({
      tenantId: world.tenantId,
      venueId: world.venueId,
      origin: 'staff',
      actor,
      via,
      jobId: `sold-out-${randomUUID()}`,
    }) as ServiceContext
  const user = (userId: string, sessionId = 'session-1'): ServiceActor => ({
    kind: 'user',
    userId,
    sessionId,
  })
  const mark = (
    actor: ServiceActor,
    itemIds: readonly string[],
    soldOut = true,
    via: 'tonight' | 'studio' = 'tonight',
  ) =>
    applyService(
      world.app,
      { type: 'sold_out.mark', itemIds: [...itemIds], soldOut } as ServiceCommand,
      context(actor, via),
    ).then((answer) => answer.result)

  const lines = async () => {
    const { rows } = await world.owner.query<{
      kind: string
      actor: string
      via: string | null
      details: Record<string, unknown>
    }>(
      `select kind, actor, via, details from restro.log_entries
       where venue_id = $1 and kind like 'sold_out.%' order by seq`,
      [world.venueId],
    )
    return rows
  }

  it('is written for whoever holds the Staff role, and names the item and the person', async () => {
    expect(await mark(user(staffUserId), [ITEM])).toMatchObject({ status: 'accepted' })
    expect(await lines()).toMatchObject([
      { kind: 'sold_out.marked', actor: `user:${staffUserId}`, details: { itemId: ITEM } },
    ])
  })

  it('keeps taking the mark off as its own line', async () => {
    expect(await mark(user(staffUserId), [ITEM], false)).toMatchObject({ status: 'accepted' })
    const written = await lines()
    expect(written[written.length - 1]).toMatchObject({
      kind: 'sold_out.cleared',
      details: { itemId: ITEM },
    })
  })

  it('writes one line for one tap, naming every item of it', async () => {
    const before = (await lines()).length
    expect(await mark(user(staffUserId), [ITEM, OTHER, ITEM])).toMatchObject({
      status: 'accepted',
      details: { items: 2 },
    })
    const written = (await lines()).slice(before)
    expect(written).toHaveLength(1)
    expect(written[0]).toMatchObject({ kind: 'sold_out.marked', via: 'tonight' })
    expect(written[0]?.details).toEqual(soldOutEntryDetails([ITEM, OTHER]))
  })

  it("takes an owner's mark made in the Studio, and says it came from there", async () => {
    const before = (await lines()).length
    expect(await mark(user(ownerUserId), [OTHER, ITEM], true, 'studio')).toMatchObject({
      status: 'accepted',
    })
    expect((await lines()).slice(before)).toEqual([
      {
        kind: 'sold_out.marked',
        actor: `user:${ownerUserId}`,
        via: 'studio',
        details: soldOutEntryDetails([OTHER, ITEM]),
      },
    ])
  })

  it('keeps the Studio a staff place: a guest or the worker never comes via it', () => {
    for (const origin of ['guest', 'worker'] as const) {
      const parsed = ServiceContextSchema.safeParse({
        tenantId: world.tenantId,
        venueId: world.venueId,
        origin,
        actor: origin === 'guest' ? { kind: 'guest' } : { kind: 'system' },
        via: 'studio',
        jobId: 'job-1',
      })
      expect(parsed.success).toBe(false)
    }
  })

  it('is refused for somebody who does not hold it, and writes nothing', async () => {
    const before = (await lines()).length
    expect(await mark(user(mayNotId), [ITEM])).toMatchObject({
      status: 'refused',
      code: 'permission_denied',
    })
    expect((await lines()).length).toBe(before)
  })

  it("refuses the shared device's own account, which has typed no PIN", async () => {
    // Unlike the answers to an Unconfirmed order, this tap writes the menu and takes the item
    // off every guest’s phone: RR-83 keeps the tablet out until somebody is named by a PIN.
    const before = (await lines()).length
    expect(await mark(user(staffUserId, deviceSession), [OTHER], false)).toMatchObject({
      status: 'refused',
      // The service layer names the way out, so the screen can open the PIN sheet.
      code: 'pin_required',
    })
    expect((await lines()).length).toBe(before)
  })

  it('takes the person a PIN named at that same device, and names them', async () => {
    const before = (await lines()).length
    expect(
      await mark({ kind: 'staff', staffMemberId, sessionId: deviceSession }, [OTHER], false),
    ).toMatchObject({ status: 'accepted' })
    expect((await lines()).slice(before)).toMatchObject([
      { kind: 'sold_out.cleared', actor: `staff:${staffMemberId}`, details: { itemId: OTHER } },
    ])
  })
})
