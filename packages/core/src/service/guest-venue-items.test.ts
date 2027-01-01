// The order takes only the venue's items (#1341), on Postgres as restro_app: an add is refused when
// its item isn't one of the venue's, with one and the same answer whatever the id is, and nothing is
// written. The venue's own item is taken whether or not guests can see it on the menu: what may be
// sent is Send's to check. A line already on the order is still the table's to change. Skipped
// without a database.

import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { seedAuthority } from '../access/seed-authority'

import { apply } from '../apply/apply'
import { provisionMenu, provisionVenue } from '../apply/provision'
import { publishMenu } from '../apply/publish'
import { setSoldOutTonight } from '../apply/sold-out'
import { hasDatabase, testSlug } from '../apply/test-database'
import type { ChangeSet } from '../change-set'
import { type NodeId, newId, type VenueId } from '../ids'
import { LOCATION_CONSENT_VERSION } from '../location-check'
import { DEFAULT_ORDERING_SETTINGS, type OrderingSettings } from '../ordering-settings'
import { hashTableCode } from '../qr'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { forgetGuestCodes, type GuestActInput, guestAct } from './guest'
import { GUEST_LIMITS, GuestLimiter } from './guest-limits'
import { loadSendMenu } from './send-menu'

const PASS_KEY = 'guest-venue-items-key-'.padEnd(48, 'x')
const SPOT = { lat: 42.6977, lng: 23.3219 }
const MANAGER = 'user:us_manager'

describe.skipIf(!hasDatabase)('the order takes only the items of its venue (#1341)', () => {
  let world: ServiceWorld
  let elsewhere: ServiceWorld
  let tableId: string
  let code: string
  let menuId: NodeId
  /** A section of this venue's menu, and one of the organisation's other venue. */
  const section = newId('nd')
  const otherSection = newId('nd')
  /** This venue's: on the menu, with a group of options. */
  const beer = newId('nd')
  const group = newId('nd')
  const option = newId('nd')
  /** Placed at the organisation's other venue only. */
  const theirs = newId('nd')
  /** Another organisation's. */
  const foreign = newId('nd')

  // Every limit loose: a quick test would trip the code's 20 a second.
  const limiter = new GuestLimiter(
    Object.fromEntries(
      Object.entries(GUEST_LIMITS).map(([name, limit]) => [name, { ...limit, max: 10_000 }]),
    ) as unknown as typeof GUEST_LIMITS,
  )

  async function run(ops: unknown[]): Promise<void> {
    const changes = {
      id: newId('cs'),
      source: 'manual',
      jobId: newId('jb'),
      actor: MANAGER,
      observedAt: new Date().toISOString(),
      ops,
    } as unknown as ChangeSet
    expect(
      (await apply(world.app, world.tenantId, changes, seedAuthority(world.tenantId))).rejected,
    ).toEqual([])
  }

  const node = (id: string, nodeType: string, parent: string | null) => ({
    op: 'createNode',
    id,
    nodeType,
    parent: parent === null ? null : { id: parent },
    status: 'active',
    ...(parent === null ? {} : { sortKey: 'end' }),
  })
  const manual = (id: string, fieldKey: string, value: unknown) => ({
    op: 'setField',
    node: { id },
    fieldKey,
    layer: 'manual',
    scope: 'master',
    value,
  })
  const named = (id: string, name: string) => [
    node(id, 'item', null),
    manual(id, 'name', { bg_BG: name, en_US: name }),
    manual(id, 'price', { amount_minor: 500, currency: 'EUR' }),
  ]
  const place = (id: string, where: string) => ({
    op: 'setPlacement',
    item: { id },
    section: { id: where },
    sortKey: 'end',
  })

  async function setOrdering(over: Partial<OrderingSettings>): Promise<void> {
    await world.owner.query(
      `update restro.venues set settings = jsonb_set(settings, '{ordering}', $2::jsonb) where id = $1`,
      [
        world.venueId,
        JSON.stringify({ ...DEFAULT_ORDERING_SETTINGS, locationCheck: false, spot: SPOT, ...over }),
      ],
    )
  }

  async function act(
    command: Record<string, unknown>,
    more: Partial<Omit<GuestActInput, 'command'>> = {},
  ) {
    const answer = await guestAct(world.app, {
      code,
      command: { actionId: randomUUID(), ...command } as never,
      ageMs: 50,
      view: 'order',
      phone: 'phone-one-aaaaaaaaaaaaa',
      passKey: PASS_KEY,
      limiter,
      ...more,
    })
    if (!answer.ok) throw new Error(`refused before the table: ${answer.code}`)
    return answer
  }

  const add = (itemId: string, more: Partial<Omit<GuestActInput, 'command'>> = {}) =>
    act({ type: 'order.add', itemId, optionIds: [], qty: 1, note: '' }, more)

  /** All a table's edit could write: its order (lines, version, actions), the Log, the events. */
  async function written() {
    const orders = await world.owner.query(
      `select id, sitting_id, version, lines, recent_actions, updated_at
         from restro.table_orders where table_id = $1 order by id`,
      [tableId],
    )
    const counts = await world.owner.query(
      `select (select count(*)::int from restro.log_entries where venue_id = $1) as log,
              (select count(*)::int from restro.guest_events where venue_id = $1) as events`,
      [world.venueId],
    )
    return { orders: orders.rows, ...counts.rows[0] }
  }

  /** The items on the menu the table's guests see, or null when none is published. */
  async function onTheMenu(): Promise<readonly string[] | null> {
    const menu = await loadSendMenu(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      tableId,
    })
    return menu === null ? null : [...menu.items.keys()]
  }

  beforeAll(async () => {
    world = await openServiceWorld('guest-venue-items')
    elsewhere = await openServiceWorld('guest-venue-items-b')
    await elsewhere.addItem(foreign)
    tableId = world.tables[0] as string
    const other = await provisionVenue(world.app, world.tenantId, {
      name: 'Other club',
      slug: testSlug('guest-venue-items-2'),
    })
    menuId = (await provisionMenu(world.app, world.tenantId, world.venueId)).id
    const otherMenu = await provisionMenu(world.app, world.tenantId, other.id as VenueId)
    await run([
      node(section, 'section', menuId),
      manual(section, 'title', { bg_BG: 'Бар', en_US: 'Bar' }),
      node(otherSection, 'section', otherMenu.id),
      ...named(beer, 'Beer'),
      node(group, 'modifier_group', beer),
      node(option, 'option', group),
      place(beer, section),
      ...named(theirs, 'Theirs'),
      place(theirs, otherSection),
    ])
  })

  afterAll(async () => {
    await world?.close()
    await elsewhere?.close()
  })

  beforeEach(async () => {
    forgetGuestCodes()
    limiter.clear()
    await setOrdering({})
    await world.owner.query(
      'update restro.sittings set ended_at = now(), end_reason = $2 where table_id = $1 and ended_at is null',
      [tableId, 'staff_closed'],
    )
    await world.openSitting(tableId)
    code = `code${randomUUID().replaceAll('-', '')}`
    await world.owner.query(
      'update restro.tables set qr_token = $2, qr_code_hash = $3 where id = $1',
      [tableId, code, await hashTableCode(code)],
    )
  })

  // First in the file: the venue's menu is published by the test after it.
  it('takes the venue’s item while the venue has no published menu', async () => {
    expect(await onTheMenu()).toBeNull()
    expect((await add(beer)).result).toMatchObject({ status: 'accepted', code: null })
  })

  it('takes the venue’s item on the menu, off it, hidden and sold out: Send checks those', async () => {
    await publishMenu(world.app, seedAuthority(world.tenantId, 'publish'), {
      menuId,
      venueId: world.venueId,
      reason: 'manual',
      actor: MANAGER,
    })
    await world.owner.query('update restro.venues set live_menu_id = $2 where id = $1', [
      world.venueId,
      menuId,
    ])
    const later = newId('nd')
    const hidden = newId('nd')
    await run([
      ...named(later, 'Later'),
      place(later, section),
      ...named(hidden, 'Hidden'),
      place(hidden, section),
      { op: 'setNodeStatus', node: { id: hidden }, status: 'hidden' },
    ])
    expect(await onTheMenu()).toEqual([beer])
    for (const id of [beer, later, hidden]) {
      expect((await add(id)).result).toMatchObject({ status: 'accepted', code: null })
    }
    await setSoldOutTonight(
      world.app,
      world.tenantId,
      {
        venueId: world.venueId,
        itemIds: [beer],
        soldOut: true,
        actor: MANAGER,
      },
      seedAuthority(world.tenantId),
    )
    const answer = await add(beer)
    expect(answer.result).toMatchObject({ status: 'accepted', code: null })
    expect(answer.state?.order?.lines.map((line) => line.itemId)).toEqual(
      expect.arrayContaining([beer, later, hidden]),
    )
  })

  it('refuses any other id with one answer, and writes nothing', async () => {
    // The order exists and holds a line, so a write of any kind would show in it.
    expect((await add(beer)).result.status).toBe('accepted')
    const before = await written()
    expect(before.orders.length).toBeGreaterThan(0)

    const answers = []
    for (const id of [newId('nd'), theirs, foreign, section, option]) {
      const { result, ...rest } = await add(id)
      const { actionId, ...answer } = result
      expect(actionId).toMatch(/^[0-9a-f-]{36}$/)
      answers.push({ ...rest, result: answer })
    }
    expect(answers[0]?.result).toMatchObject({
      status: 'rejected',
      code: 'invalid_command',
      subjectId: null,
    })
    for (const answer of answers) expect(answer).toEqual(answers[0])
    expect(await written()).toEqual(before)
  })

  it('gives the pass the same request earned along with the refusal', async () => {
    await setOrdering({ locationCheck: true })
    const answer = await add(newId('nd'), {
      check: {
        location: { ...SPOT, accuracyM: 20 },
        consentVersion: LOCATION_CONSENT_VERSION,
      },
    })
    expect(answer.result).toMatchObject({ status: 'rejected', code: 'invalid_command' })
    expect(answer.pass).not.toBeNull()
    // The pass holds: the next add needs no position.
    const next = await add(beer, { pass: answer.pass as string })
    expect(next.result.status).toBe('accepted')
  })

  it('still changes a line whose item has since left the venue', async () => {
    const leaving = newId('nd')
    await run([...named(leaving, 'Leaving'), place(leaving, section)])
    const added = await add(leaving)
    expect(added.result.status).toBe('accepted')
    await run([
      place(leaving, otherSection),
      { op: 'removePlacement', item: { id: leaving }, section: { id: section } },
    ])
    expect((await add(leaving)).result.code).toBe('invalid_command')

    const lineId = added.result.subjectId as string
    const changed = await act({ type: 'order.change', lineId, delta: 2 })
    expect(changed.result).toMatchObject({ status: 'accepted', code: null })
    expect(changed.state?.order?.lines).toMatchObject([{ id: lineId, itemId: leaving, qty: 3 }])
  })
})
