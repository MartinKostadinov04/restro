// The price a guest agrees to (D222, #1478), on Postgres as restro_app and through the guest API: a
// venue that publishes by hand still shows the old price after the POS changed it, and the Send is
// checked against the newest price Restro has read. On a hand-made item that is the published one:
// a draft never reaches a guest. What the order stores is always Restro's own price.

import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { seedAuthority } from '../access/seed-authority'

import { apply } from '../apply/apply'
import { publishMenu } from '../apply/publish'
import { hasDatabase } from '../apply/test-database'
import type { ChangeSet } from '../change-set'
import { sha256Hex } from '../hash'
import { newId } from '../ids'
import { DEFAULT_ORDERING_SETTINGS } from '../ordering-settings'
import { hashTableCode } from '../qr'
import { prepareMenu } from '../testing/prepare-venue'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { applyService } from './apply-service'
import { forgetGuestCodes, guestAct, projectGuestState } from './guest'
import { GUEST_LIMITS, GuestLimiter } from './guest-limits'
import { readTableState } from './read'
import { loadSendMenu, type SendMenu, unitPriceMinor } from './send-menu'

const PASS_KEY = 'guest-price-changed-key-'.padEnd(48, 'x')
const MANAGER = 'user:us_manager'
const EUR = (amount: number) => ({ amount_minor: amount, currency: 'EUR' })

describe.skipIf(!hasDatabase)('the price the guest agreed to (D222)', () => {
  let world: ServiceWorld
  let tableId: string
  let code: string
  const integration = newId('in')
  const section = newId('nd')
  const beer = newId('nd')
  const gin = newId('nd')
  const mixers = newId('nd')
  const tonic = newId('nd')
  /** Made by hand: no POS prices it. */
  const snack = newId('nd')
  const records = new Map<string, string>()

  // Every limit loose: a quick test would trip the phone's 15 seconds between two Sends.
  const limiter = new GuestLimiter(
    Object.fromEntries(
      Object.entries(GUEST_LIMITS).map(([name, limit]) => [name, { ...limit, max: 10_000 }]),
    ) as unknown as typeof GUEST_LIMITS,
  )

  async function run(source: string, actor: string, ops: unknown[]): Promise<void> {
    const changes = {
      id: newId('cs'),
      source,
      jobId: newId('jb'),
      actor,
      observedAt: new Date().toISOString(),
      ops,
    } as unknown as ChangeSet
    expect(
      (await apply(world.app, world.tenantId, changes, seedAuthority(world.tenantId))).rejected,
    ).toEqual([])
  }
  const byHand = (ops: unknown[]) => run('manual', MANAGER, ops)
  /** What a read of the POS writes: it publishes nothing by itself. */
  const read = (ops: unknown[]) => run(`till:${integration}`, `integration:${integration}`, ops)

  const link = (id: string, externalType: string) => ({
    integration,
    externalType,
    externalId: `ext-${id}`,
  })
  const till = (id: string, kind: string, fieldKey: string, value: unknown, scope = 'master') => ({
    op: 'setField',
    node: { link: link(id, kind) },
    fieldKey,
    layer: 'till',
    scope,
    value,
    sourceRecordId: records.get(id),
    mappingVersion: 1,
  })
  const here = () => `venue:${world.venueId}`
  const price = (id: string, amount: number) => till(id, 'article', 'price', EUR(amount), here())
  const delta = (id: string, amount: number) =>
    till(id, 'option', 'price_delta', EUR(amount), here())
  const manual = (id: string, fieldKey: string, value: unknown) => ({
    op: 'setField',
    node: { id },
    fieldKey,
    layer: 'manual',
    scope: 'master',
    value,
  })

  async function fromPos(id: string, kind: string, nodeType: string, parent: string | null) {
    const record = newId('sr')
    records.set(id, record)
    await world.owner.query(
      `insert into restro.source_records
         (id, tenant_id, integration_id, external_type, external_id, scope, content_hash, raw, payload)
       values ($1, $2, $3, $4, $5, 'master', $6, '{}', '{}'::jsonb)`,
      [record, world.tenantId, integration, kind, `ext-${id}`, sha256Hex(record)],
    )
    return [
      {
        op: 'createNode',
        id,
        nodeType,
        parent: parent === null ? null : { id: parent },
        status: 'active',
        ...(parent === null ? {} : { sortKey: 'end' }),
      },
      { op: 'linkSource', node: { id }, link: link(id, kind) },
      till(id, kind, 'name', { bg_BG: `Име ${nodeType}`, en_US: `Name ${nodeType}` }),
    ]
  }

  async function act(command: Record<string, unknown>) {
    const answer = await guestAct(world.app, {
      code,
      command: { actionId: randomUUID(), ...command } as never,
      ageMs: 50,
      view: 'order',
      phone: 'phone-one-aaaaaaaaaaaaa',
      passKey: PASS_KEY,
      limiter,
      check: { humanToken: 'token' },
      humanCheck: async () => 'passed',
    })
    if (!answer.ok) throw new Error(`refused before the table: ${answer.code}`)
    return answer.result
  }
  const line = (itemId: string, optionIds: string[] = []) => ({
    itemId,
    optionIds,
    qty: 1,
    note: '',
  })
  const sendAt = (...lines: (readonly [ReturnType<typeof line>, number | undefined])[]) =>
    act({
      type: 'order.send',
      lines: lines.map(([one, seenUnitMinor]) => ({
        ...one,
        ...(seenUnitMinor === undefined ? {} : { seenUnitMinor }),
      })),
    })

  const sendMenu = async (): Promise<SendMenu> => {
    const menu = await loadSendMenu(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      tableId,
    })
    if (menu === null) throw new Error('no menu')
    return menu
  }

  /** The table as a phone is told it. */
  async function guestState() {
    const read = await readTableState(world.app, {
      tenantId: world.tenantId,
      tableId,
    })
    if (read === null || read.unchanged) throw new Error('no table')
    return projectGuestState(read, 'order')
  }

  async function sentOrders() {
    const { rows } = await world.owner.query(
      `select total_minor::int as "totalMinor" from restro.sent_orders where table_id = $1`,
      [tableId],
    )
    return rows
  }

  /** The worker's step on the table: what the POS answered right before the order was to go in. */
  async function posSays(
    changes: readonly {
      itemId: string
      optionIds: string[]
      oldMinor: number
      newMinor: number
    }[],
  ): Promise<void> {
    const step = async (command: Record<string, unknown>) => {
      const { result } = await applyService(world.app, command, {
        tenantId: world.tenantId,
        venueId: world.venueId,
        origin: 'worker',
        actor: { kind: 'system' },
        jobId: newId('jb'),
      })
      expect(result).toMatchObject({ status: 'accepted' })
      return result.details as { sentOrderId: string; fence: number }
    }
    const { sentOrderId, fence } = await step({ type: 'sent_order.start', tableId })
    await step({
      type: 'sent_order.transition',
      sentOrderId,
      fence,
      to: 'not_sent',
      reason: 'price_changed',
      priceChanges: changes,
    })
  }

  beforeAll(async () => {
    world = await openServiceWorld('guest-price-changed')
    tableId = world.tables[0] as string
    const menu = await prepareMenu(world.app, world.tenantId, world.venueId)
    await world.owner.query(
      `insert into restro.integrations (id, tenant_id, kind, host) values ($1, $2, 'sim', $3)`,
      [integration, world.tenantId, `${integration.slice(3, 15).toLowerCase()}.prices.test`],
    )
    await byHand([
      {
        op: 'createNode',
        id: section,
        nodeType: 'section',
        parent: { id: menu.id },
        status: 'active',
        sortKey: 'end',
      },
      manual(section, 'title', { bg_BG: 'Бар', en_US: 'Bar' }),
      { op: 'createNode', id: snack, nodeType: 'item', parent: null, status: 'active' },
      manual(snack, 'name', { bg_BG: 'Ядки', en_US: 'Nuts' }),
      manual(snack, 'price', EUR(300)),
    ])
    const sellable = (id: string) => [
      till(id, 'article', 'for_sale', true, here()),
      till(id, 'article', 'visible', true),
      till(id, 'article', 'allergens', []),
    ]
    await read([
      ...(await fromPos(beer, 'article', 'item', null)),
      price(beer, 500),
      ...sellable(beer),
      ...(await fromPos(gin, 'article', 'item', null)),
      price(gin, 900),
      ...sellable(gin),
    ])
    await read([
      ...(await fromPos(mixers, 'option_group', 'modifier_group', gin)),
      till(mixers, 'option_group', 'min', 0),
      till(mixers, 'option_group', 'max', 1),
      ...(await fromPos(tonic, 'option', 'option', mixers)),
      delta(tonic, 200),
    ])
    await byHand(
      [beer, gin, snack].map((id) => ({
        op: 'setPlacement',
        item: { id },
        section: { id: section },
        sortKey: 'end',
      })),
    )
    await publishMenu(world.app, seedAuthority(world.tenantId, 'publish'), {
      menuId: menu.id,
      venueId: world.venueId,
      reason: 'manual',
      actor: MANAGER,
    })
    await world.owner.query(
      `update restro.venues set live_menu_id = $2,
              settings = jsonb_set(settings, '{ordering}', $3::jsonb) where id = $1`,
      [
        world.venueId,
        menu.id,
        JSON.stringify({ ...DEFAULT_ORDERING_SETTINGS, locationCheck: false }),
      ],
    )
    await world.openAroundTheClock()
    await world.declareCapabilities({ notesReachTicket: true, firstItemsOpenBill: true })
  })

  afterAll(async () => {
    await world?.close()
  })

  beforeEach(async () => {
    forgetGuestCodes()
    limiter.clear()
    await world.owner.query(
      'update restro.sittings set ended_at = now(), end_reason = $2 where table_id = $1 and ended_at is null',
      [tableId, 'staff_closed'],
    )
    await world.owner.query('delete from restro.sent_orders where table_id = $1', [tableId])
    await world.openSitting(tableId)
    code = `code${randomUUID().replaceAll('-', '')}`
    await world.owner.query(
      'update restro.tables set qr_token = $2, qr_code_hash = $3 where id = $1',
      [tableId, code, await hashTableCode(code)],
    )
    await read([price(beer, 500), price(gin, 900), delta(tonic, 200)])
  })

  it('asks about the newest prices read from the POS while the published menu has the old ones', async () => {
    await act({ type: 'order.add', ...line(beer) })
    await act({ type: 'order.add', ...line(gin, [tonic]) })
    // The beer went down and the gin's tonic up, and nobody published.
    await read([price(beer, 450), delta(tonic, 250)])

    const asked = await sendAt([line(beer), 500], [line(gin, [tonic]), 1100])
    expect(asked).toMatchObject({
      status: 'rejected',
      code: 'price_changed',
      priceChanges: [
        { itemId: beer, optionIds: [], oldMinor: 500, newMinor: 450 },
        { itemId: gin, optionIds: [tonic], oldMinor: 1100, newMinor: 1150 },
      ],
    })
    expect(await sentOrders()).toEqual([])

    const confirmed = await sendAt([line(beer), 450], [line(gin, [tonic]), 1150])
    expect(confirmed).toMatchObject({ status: 'accepted', code: null })
    expect(await sentOrders()).toEqual([{ totalMinor: 1600 }])
  })

  it('asks about an item the draft no longer holds while the published menu still shows it', async () => {
    const place = (id: string) => ({
      op: 'setPlacement',
      item: { id },
      section: { id: section },
      sortKey: 'end',
    })
    const take = (id: string) => ({ op: 'removePlacement', item: { id }, section: { id: section } })
    await act({ type: 'order.add', ...line(beer) })
    await act({ type: 'order.add', ...line(gin, [tonic]) })
    // Out of every section, not published: the phones still offer both.
    await byHand([take(beer), take(gin)])
    try {
      await read([price(beer, 550), delta(tonic, 250)])
      expect(await sendAt([line(beer), 500], [line(gin, [tonic]), 1100])).toMatchObject({
        status: 'rejected',
        code: 'price_changed',
        priceChanges: [
          { itemId: beer, optionIds: [], oldMinor: 500, newMinor: 550 },
          { itemId: gin, optionIds: [tonic], oldMinor: 1100, newMinor: 1150 },
        ],
      })
      expect(await sentOrders()).toEqual([])
    } finally {
      await byHand([place(beer), place(gin)])
    }
  })

  it('never stores a price the phone made up, and takes no Send that names none', async () => {
    await act({ type: 'order.add', ...line(beer) })
    expect(await sendAt([line(beer), 1])).toMatchObject({
      status: 'rejected',
      code: 'price_changed',
      priceChanges: [{ itemId: beer, optionIds: [], oldMinor: 1, newMinor: 500 }],
    })
    expect(await sendAt([line(beer), undefined])).toMatchObject({
      status: 'rejected',
      code: 'page_outdated',
    })
    expect(await sentOrders()).toEqual([])
    expect(await sendAt([line(beer), 500])).toMatchObject({ status: 'accepted' })
    expect(await sentOrders()).toEqual([{ totalMinor: 500 }])
  })

  it('keeps the published price of an item made by hand while its new price is a draft', async () => {
    await byHand([manual(snack, 'price', EUR(350))])
    await read([price(beer, 450)])
    const menu = await loadSendMenu(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      tableId,
    })
    expect(menu?.items.get(snack)?.priceMinor).toBe(300)
    expect(menu === null ? null : unitPriceMinor(menu, line(beer))).toBe(450)
  })

  describe('a price the POS gave right before the order was to go in (#1482)', () => {
    const beerUp = (oldMinor: number, newMinor: number) => [
      { itemId: beer, optionIds: [], oldMinor, newMinor },
    ]

    it('tells the phones the old and the new price, and why the order was not sent', async () => {
      await act({ type: 'order.add', ...line(beer) })
      await act({ type: 'order.add', ...line(gin, [tonic]) })
      await sendAt([line(beer), 500], [line(gin, [tonic]), 1100])
      await posSays([
        ...beerUp(500, 550),
        { itemId: gin, optionIds: [tonic], oldMinor: 1100, newMinor: 1050 },
      ])

      const [sent] = (await guestState()).sentOrders
      expect(sent).toMatchObject({
        state: 'not_sent',
        reason: 'price_changed',
        priceChanges: [
          { itemId: beer, optionIds: [], oldMinor: 500, newMinor: 550 },
          { itemId: gin, optionIds: [tonic], oldMinor: 1100, newMinor: 1050 },
        ],
      })
    })

    it('sends at the price the guest then agreed to, without asking about it again', async () => {
      await act({ type: 'order.add', ...line(beer) })
      expect(await sendAt([line(beer), 500])).toMatchObject({ status: 'accepted' })
      await posSays(beerUp(500, 550))

      // Still the old price: asked, as anyone would be.
      expect(await sendAt([line(beer), 500])).toMatchObject({
        code: 'price_changed',
        priceChanges: beerUp(500, 550),
      })
      expect(await sendAt([line(beer), 550])).toMatchObject({ status: 'accepted', code: null })
      expect((await sentOrders()).map((one) => one.totalMinor).sort()).toEqual([500, 550])
    })

    it('asks again when the price changed once more before the guest agreed', async () => {
      await act({ type: 'order.add', ...line(beer) })
      await sendAt([line(beer), 500])
      await posSays(beerUp(500, 550))
      await sendAt([line(beer), 550])
      await posSays(beerUp(550, 600))
      expect(await sendAt([line(beer), 550])).toMatchObject({
        code: 'price_changed',
        priceChanges: beerUp(550, 600),
      })
      expect(await sendAt([line(beer), 600])).toMatchObject({ status: 'accepted' })
    })

    it('is for that item with those options only, and never a price of the menu', async () => {
      await act({ type: 'order.add', ...line(gin, [tonic]) })
      await sendAt([line(gin, [tonic]), 1100])
      await posSays([{ itemId: gin, optionIds: [tonic], oldMinor: 1100, newMinor: 1150 }])

      const menu = await sendMenu()
      expect(unitPriceMinor(menu, line(gin, [tonic]))).toBe(1150)
      expect(unitPriceMinor(menu, line(gin))).toBe(900)
      expect(menu.items.get(gin)?.priceMinor).toBe(900)
      const { rows } = await world.owner.query(
        `select value from restro.field_values
          where node_id = any($1) and field_key in ('price', 'price_delta') and layer = 'till'`,
        [[gin, tonic]],
      )
      expect(rows.map((row) => row.value.amount_minor).sort()).toEqual([200, 900])
    })

    it("ends with the table's group", async () => {
      await act({ type: 'order.add', ...line(beer) })
      await sendAt([line(beer), 500])
      await posSays(beerUp(500, 550))
      expect(unitPriceMinor(await sendMenu(), line(beer))).toBe(550)

      // Another group at the table starts from the menu.
      await world.owner.query(
        'update restro.sittings set ended_at = now(), end_reason = $2 where table_id = $1 and ended_at is null',
        [tableId, 'staff_closed'],
      )
      expect(unitPriceMinor(await sendMenu(), line(beer))).toBe(500)
    })

    // Last: it moves the beer's link on.
    it('gives way to a later reading of the menu', async () => {
      await act({ type: 'order.add', ...line(beer) })
      await sendAt([line(beer), 500])
      await posSays(beerUp(500, 550))
      expect(unitPriceMinor(await sendMenu(), line(beer))).toBe(550)

      // The next full reading of the menu saw the beer at its own price.
      await read([
        {
          op: 'setLinkState',
          link: link(beer, 'article'),
          state: 'active',
          seenAt: new Date(Date.now() + 1000).toISOString(),
        },
      ])
      expect(unitPriceMinor(await sendMenu(), line(beer))).toBe(500)
    })
  })
})
