// Integration tests of the service read side on a real Postgres, as the restro_app role: a phone's
// poll answers `unchanged` while the table's version stands, and Tonight shows each actor only
// what they may see (alerts by permission, waiter calls for `alerts.answer`, the Log for
// `log.view`, Restro's own alerts for its admin team). Skipped without a database.
import { randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { PAYMENT_CAPTURE_FAILED_KIND } from './alert-rules'
import type { ServiceActor } from './context'
import { readTableState, readTonight } from './read'

describe.skipIf(!hasDatabase)('the service read side (as the restro_app role)', () => {
  let world: ServiceWorld
  let ownerId: string
  let waiterId: string
  let barmanId: string
  let idleId: string
  let operatorId: string
  let day: string
  const alertIds: Record<string, string> = {}
  let waiterCallId: string

  beforeAll(async () => {
    world = await openServiceWorld('read')
    ownerId = await world.addUser('owner')
    waiterId = await world.addUser('member')
    await world.addStaff(['tables.open_close', 'alerts.answer'], waiterId)
    barmanId = await world.addUser('member')
    await world.addStaff(['sold_out'], barmanId)
    idleId = await world.addUser('member')
    operatorId = await world.addUser()
    await world.addOperator(operatorId)

    const first = await readTonight(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: user(ownerId),
    })
    if (!first.ok) throw new Error(`owner refused: ${first.code}`)
    day = first.tonight.serviceDate

    const tableId = world.tables[0] as string
    const sittingId = await world.openSitting(tableId, day)
    const seed = ['worker', 'system', 'test-seed']
    // The kind says who an alert is for, whatever permission its row was stored with.
    for (const [name, kind, audience] of [
      ['answer', 'send_failed', 'venue'],
      ['money', PAYMENT_CAPTURE_FAILED_KIND, 'venue'],
      ['restro', 'send_failed', 'restro'],
    ] as const) {
      alertIds[name] = newId('al')
      await world.owner.query(
        `insert into restro.alerts
           (id, tenant_id, venue_id, service_date, kind, audience, subject_id, permission,
            source, actor, job_id)
         values ($1, $2, $3, $4, $5, $6, $7, 'alerts.answer', $8, $9, $10)`,
        [alertIds[name], world.tenantId, world.venueId, day, kind, audience, tableId, ...seed],
      )
    }
    waiterCallId = newId('wc')
    await world.owner.query(
      `insert into restro.waiter_calls
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, 'guest', 'guest', 'test-seed')`,
      [waiterCallId, world.tenantId, world.venueId, tableId, sittingId, day],
    )
    await world.owner.query(
      `insert into restro.log_entries
         (tenant_id, venue_id, service_date, kind, table_id, via, retention, source, actor, job_id)
       values ($1, $2, $3, 'waiter_call.called', $4, 'guest_page', 'night', 'guest', 'guest',
               'test-seed')`,
      [world.tenantId, world.venueId, day, tableId],
    )
  })

  afterAll(async () => {
    await world?.close()
  })

  function user(userId: string, sessionId = `sess-${randomUUID()}`): ServiceActor {
    return { kind: 'user', userId, sessionId }
  }

  const tonightOf = async (actor: ServiceActor) => {
    const read = await readTonight(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor,
    })
    if (!read.ok) throw new Error(`refused: ${read.code}`)
    return read.tonight
  }
  const alertNames = (alerts: readonly { id: string }[]) =>
    Object.entries(alertIds)
      .filter(([, id]) => alerts.some((alert) => alert.id === id))
      .map(([name]) => name)
      .sort()

  it('shows the owner every venue alert, the waiter calls and the Log', async () => {
    const tonight = await tonightOf(user(ownerId))
    expect(alertNames(tonight.alerts)).toEqual(['answer', 'money'])
    expect(tonight.waiterCalls?.map((call) => call.id)).toEqual([waiterCallId])
    expect(tonight.log).toHaveLength(1)
    expect(tonight.tables).toHaveLength(4)
    expect(tonight.tables[0]?.sitting).not.toBeNull()
    expect(tonight.tables[1]?.sitting).toBeNull()
  })

  it('shows a waiter the alerts they may answer and the waiter calls, but no Log', async () => {
    const tonight = await tonightOf(user(waiterId))
    expect(tonight.keys).toContain('calls.answer')
    expect(tonight.keys).not.toContain('payments.todo_see')
    expect(alertNames(tonight.alerts)).toEqual(['answer'])
    expect(tonight.waiterCalls).toHaveLength(1)
    expect(tonight.log).toBeNull()
  })

  it('leaves the waiter calls out for someone who does not answer them', async () => {
    const tonight = await tonightOf(user(barmanId))
    expect(alertNames(tonight.alerts)).toEqual([])
    expect(tonight.waiterCalls).toBeNull()
    expect(tonight.log).toBeNull()
  })

  it("shows Restro's team every alert, its own included (D211)", async () => {
    const tonight = await tonightOf({
      kind: 'operator',
      userId: operatorId,
      sessionId: 'sess-operator',
    })
    expect(alertNames(tonight.alerts)).toEqual(['answer', 'money', 'restro'])
  })

  it("shows a shared device's own account what Staff see, without the Log (#85)", async () => {
    const session = `sess-${randomUUID()}`
    await world.addSharedDevice(session)
    const tonight = await tonightOf(user(ownerId, session))
    expect(tonight.device).toBe(true)
    // The parts of its own role these screens ask about: a PIN's level is nobody's here.
    expect(tonight.keys).toEqual([
      'tonight.see',
      'tonight.bill_see',
      'tonight.orders_see',
      'tonight.table_open',
      'tonight.new_guests',
      'tonight.share_cancel',
      'tonight.pause',
      'calls.see',
      'calls.answer',
      'calls.receipt',
      'calls.receipt_number',
      'calls.push',
      'payments.todo_see',
      'payments.see',
      'records.night',
      'records.past',
      'bookings.see',
      'booking_money.till',
    ])
    expect(tonight.log).toBeNull()
    expect(tonight.waiterCalls).toHaveLength(1)
    expect((await tonightOf(user(ownerId))).device).toBe(false)
  })

  it('names the bars and who started a staff pause, and nobody for one Restro started', async () => {
    const barId = newId('br')
    const memberId = await world.addStaff(['ordering.pause'])
    await world.owner.query(
      `insert into restro.bars (id, tenant_id, venue_id, name, source_key) values ($1, $2, $3, 'Main bar', 'main')`,
      [barId, world.tenantId, world.venueId],
    )
    const insert = `insert into restro.pauses
        (id, tenant_id, venue_id, service_date, scope, target_id, cause, restro_started, source, actor, job_id)
      values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'test-seed')`
    const staffPause = newId('pa')
    const restroPause = newId('pa')
    await world.owner.query(insert, [
      staffPause,
      world.tenantId,
      world.venueId,
      day,
      'bar',
      barId,
      'staff',
      false,
      'staff',
      `staff:${memberId}`,
    ])
    await world.owner.query(insert, [
      restroPause,
      world.tenantId,
      world.venueId,
      day,
      'venue',
      world.venueId,
      'staff_restro',
      true,
      'worker',
      'system',
    ])
    const tonight = await tonightOf(user(ownerId))
    expect(tonight.bars).toEqual([{ id: barId, name: 'Main bar' }])
    const byId = new Map(tonight.pauses.map((pause) => [pause.id, pause]))
    expect(byId.get(staffPause)).toMatchObject({
      scope: 'bar',
      targetId: barId,
      startedBy: 'Waiter',
    })
    expect(byId.get(restroPause)).toMatchObject({ restroStarted: true, startedBy: null })
    await world.owner.query('delete from restro.pauses where id = any($1)', [
      [staffPause, restroPause],
    ])
  })

  it('names an owner’s own pause, never a shared device’s account (RR-77)', async () => {
    const session = `sess-${randomUUID()}`
    const deviceAccount = await world.addUser('member')
    await world.owner.query(
      `insert into restro.auth_session (id, token, user_id, expires_at, updated_at)
       values ($1, $2, $3, now() + interval '1 day', now())`,
      [session, `tok-${session}`, deviceAccount],
    )
    await world.addSharedDevice(session)
    const insert = `insert into restro.pauses
        (id, tenant_id, venue_id, service_date, scope, target_id, cause, restro_started, source, actor, job_id)
       values ($1, $2, $3, $4, 'venue', $3, 'staff', false, 'staff', $5, 'test-seed')`
    const byOwner = newId('pa')
    const byDevice = newId('pa')
    await world.owner.query(insert, [
      byOwner,
      world.tenantId,
      world.venueId,
      day,
      `user:${ownerId}`,
    ])
    const tonight = await tonightOf(user(ownerId))
    expect(tonight.pauses.find((pause) => pause.id === byOwner)).toMatchObject({
      startedBy: 'Test person',
      startedByRestroTeam: false,
    })
    await world.owner.query('delete from restro.pauses where id = $1', [byOwner])

    // An account of Restro's team is the team, never a person at the venue (D211).
    const byTeam = newId('pa')
    await world.owner.query(insert, [
      byTeam,
      world.tenantId,
      world.venueId,
      day,
      `operator:${ownerId}`,
    ])
    expect((await tonightOf(user(ownerId))).pauses.find((one) => one.id === byTeam)).toMatchObject({
      startedBy: null,
      startedByRestroTeam: true,
    })
    await world.owner.query('delete from restro.pauses where id = $1', [byTeam])

    await world.owner.query(insert, [
      byDevice,
      world.tenantId,
      world.venueId,
      day,
      `user:${deviceAccount}`,
    ])
    const onDevice = await tonightOf(user(ownerId))
    expect(onDevice.pauses.find((pause) => pause.id === byDevice)?.startedBy).toBeNull()
    await world.owner.query('delete from restro.pauses where id = $1', [byDevice])
  })

  it('names the first open Paying setup check while the account is connected (RR-O1)', async () => {
    expect((await tonightOf(user(ownerId))).payingSetup).toBeNull()
    await world.owner.query(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, checks, connected_at, source, actor, job_id)
       values ($1, $2, 'sim-pay', 'acct_setup1', 'connected', '{"cardPayments":true,"ticks":{}}'::jsonb, now(), 'restro', 'system', 'test-seed')`,
      [world.tenantId, world.venueId],
    )
    try {
      expect((await tonightOf(user(ownerId))).payingSetup).toBe('cardTypeInTill')
    } finally {
      await world.owner.query('delete from restro.payment_accounts where venue_id = $1', [
        world.venueId,
      ])
    }
  })

  it('shows a shared device the money alerts and the managers’ to-dos, without a tip; a staff phone not (#85)', async () => {
    const subject = newId('py')
    const seed = ['worker', 'system', 'test-seed']
    await world.owner.query(
      `insert into restro.alerts
         (id, tenant_id, venue_id, service_date, kind, audience, subject_id, permission, details,
          source, actor, job_id)
       values ($1, $2, $3, $4, 'payment_unconfirmed', 'venue', $5, 'money.follow_up', $6::jsonb, $7, $8, $9)`,
      [
        newId('al'),
        world.tenantId,
        world.venueId,
        day,
        subject,
        JSON.stringify({ paymentId: subject, amountMinor: 3800, tipMinor: 200, currency: 'EUR' }),
        ...seed,
      ],
    )
    const session = `sess-${randomUUID()}`
    await world.addSharedDevice(session)
    const device = await tonightOf(user(ownerId, session))
    const money = device.alerts.find((alert) => alert.kind === 'payment_unconfirmed')
    // The charge less its tip (#220): the total would give the tip away.
    expect(money?.details).toMatchObject({ amountMinor: 3600 })
    expect(money?.details).not.toHaveProperty('tipMinor')
    // The device's confirmation, behind a manager's PIN, is told the true charge (Martin 10-29).
    expect(money?.details).toMatchObject({ chargeMinor: 3800 })
    // A member with Staff's rights on a phone of their own sees that a payment question waits (#115),
    // without a tip, but no other manager's alert.
    const phone = await tonightOf(user(waiterId))
    const seen = phone.alerts.find((alert) => alert.kind === 'payment_unconfirmed')
    expect(seen?.details).not.toHaveProperty('tipMinor')
    expect(seen?.details).toMatchObject({ amountMinor: 3600 })
    // A waiter does not confirm: no true charge.
    expect(seen?.details).not.toHaveProperty('chargeMinor')
    await world.owner.query(
      "update restro.alerts set kind = 'payment_capture_failed' where kind = 'payment_unconfirmed' and tenant_id = $1",
      [world.tenantId],
    )
    expect((await tonightOf(user(waiterId))).alerts.map((alert) => alert.kind)).not.toContain(
      'payment_capture_failed',
    )
    await world.owner.query(
      "delete from restro.alerts where kind = 'payment_unconfirmed' and tenant_id = $1",
      [world.tenantId],
    )
  })

  it('tells when Restro found an Unconfirmed sent order on the bill (#135), changing nothing (#85)', async () => {
    const tableId = world.tables[1] as string
    const sittingId = await world.openSitting(tableId, day)
    const sentOrderId = await world.addSentOrder({
      tableId,
      sittingId,
      actionId: randomUUID(),
      reference: 'LATE',
      serviceDate: day,
    })
    await world.owner.query("update restro.sent_orders set state = 'unconfirmed' where id = $1", [
      sentOrderId,
    ])
    await world.owner.query(
      `insert into restro.alerts
         (id, tenant_id, venue_id, service_date, kind, audience, subject_id, permission, details,
          source, actor, job_id)
       values ($1, $2, $3, $4, 'order_unconfirmed', 'venue', $5, 'alerts.answer', $6::jsonb,
               'worker', 'system', 'test-seed')`,
      [
        newId('al'),
        world.tenantId,
        world.venueId,
        day,
        sentOrderId,
        JSON.stringify({ sentOrderId }),
      ],
    )
    expect((await tonightOf(user(ownerId))).landedLate).toEqual([])
    await world.owner.query(
      `insert into restro.log_entries
         (tenant_id, venue_id, service_date, kind, sent_order_id, table_id, retention, source, actor, job_id)
       values ($1, $2, $3, 'sent_order.landed_late', $4, $5, 'night', 'worker', 'system', 'test-seed')`,
      [world.tenantId, world.venueId, day, sentOrderId, tableId],
    )
    const landed = (await tonightOf(user(waiterId))).landedLate
    expect(landed.map((entry) => entry.sentOrderId)).toEqual([sentOrderId])
    expect(landed[0]?.at).toBeInstanceOf(Date)
  })

  it('opens for a role left with only the permissions to see a screen (D212)', async () => {
    // "Re-issue table codes" is not carried into the new list; that it opened the screens is.
    const viewer = await world.addUser('member')
    await world.addStaff(['settings.codes'], viewer)
    const read = await tonightOf(user(viewer))
    expect(read.keys).toEqual(
      expect.arrayContaining(['tonight.see', 'tonight.bill_see', 'tonight.orders_see']),
    )
    expect(read.keys).not.toContain('tonight.table_open')
  })

  it('refuses a guest, a member with no permission here, and an outsider', async () => {
    const base = { tenantId: world.tenantId, venueId: world.venueId }
    expect(await readTonight(world.app, { ...base, actor: { kind: 'guest' } })).toEqual({
      ok: false,
      code: 'origin_not_allowed',
    })
    expect(await readTonight(world.app, { ...base, actor: user(idleId) })).toEqual({
      ok: false,
      code: 'permission_denied',
    })
    const outsider = await world.addUser()
    expect(await readTonight(world.app, { ...base, actor: user(outsider) })).toEqual({
      ok: false,
      code: 'actor_unknown',
    })
    expect(
      await readTonight(world.app, { ...base, venueId: newId('vn'), actor: user(ownerId) }),
    ).toEqual({ ok: false, code: 'venue_missing' })
  })

  it("answers a phone's poll with unchanged while the version stands", async () => {
    const tableId = world.tables[0] as string
    const state = await readTableState(world.app, { tenantId: world.tenantId, tableId })
    if (state === null || state.unchanged) throw new Error('expected a full state')
    expect(state.sitting).not.toBeNull()
    expect(state.order).toBeNull()
    expect(
      await readTableState(world.app, { tenantId: world.tenantId, tableId, since: state.version }),
    ).toMatchObject({ unchanged: true, version: state.version, nextChangeAt: null })
    expect(
      await readTableState(world.app, {
        tenantId: world.tenantId,
        tableId,
        since: state.version + 1,
      }),
    ).toMatchObject({ unchanged: false })
  })

  it('reads no table of another tenant (row-level security)', async () => {
    const elsewhere = await openServiceWorld('read-other')
    try {
      expect(
        await readTableState(world.app, {
          tenantId: world.tenantId,
          tableId: elsewhere.tables[0] as string,
        }),
      ).toBeNull()
    } finally {
      await elsewhere.close()
    }
  })
})

// S10: a table paused by the cap per sent order names the order's amount and the cap, from the
// trip's own Log entry. Only an exact match counts: the entry the same transaction wrote, at the
// pause's own start, and no trip of another guard since.
describe.skipIf(!hasDatabase)('the amount a cap pause names (S10)', () => {
  let world: ServiceWorld
  let ownerId: string
  let day: string
  const pauseOf: Record<string, string> = {}

  beforeAll(async () => {
    world = await openServiceWorld('read-cap')
    ownerId = await world.addUser('owner')
    const first = await readTonight(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: { kind: 'user', userId: ownerId, sessionId: `sess-${randomUUID()}` },
    })
    if (!first.ok) throw new Error(`owner refused: ${first.code}`)
    day = first.tonight.serviceDate
    const startedAt = new Date(Date.now() - 10 * 60_000)
    const at = (seconds: number) => new Date(startedAt.getTime() + seconds * 1000).toISOString()
    // Four tables, one story each: the trip is [reason, seconds from the pause's start] pairs.
    const stories: Record<string, readonly (readonly [string, number])[]> = {
      cap: [['order_cap', 0]],
      paceAfter: [
        ['order_cap', 0],
        ['order_pace', 30],
      ],
      minuteBefore: [['order_cap', -90]],
      notExact: [['order_cap', -30]],
    }
    for (const [index, [name, trips]] of Object.entries(stories).entries()) {
      const tableId = world.tables[index] as string
      pauseOf[name] = newId('pa')
      await world.owner.query(
        `insert into restro.pauses
           (id, tenant_id, venue_id, service_date, scope, target_id, cause, restro_started,
            started_at, details, source, actor, job_id)
         values ($1, $2, $3, $4, 'table', $5, 'guard_tripped', true, $6,
                 '{"guard": "cap"}'::jsonb, 'restro', 'system', 'test-seed')`,
        [pauseOf[name], world.tenantId, world.venueId, day, tableId, at(0)],
      )
      for (const [reason, seconds] of trips) {
        await world.owner.query(
          `insert into restro.log_entries
             (tenant_id, venue_id, service_date, kind, table_id, reason, details, at, retention,
              source, actor, job_id)
           values ($1, $2, $3, 'guard.tripped', $4, $5, $6::jsonb, $7, 'night', 'restro',
                   'system', 'test-seed')`,
          [
            world.tenantId,
            world.venueId,
            day,
            tableId,
            reason,
            JSON.stringify(
              reason === 'order_cap' ? { capMinor: 5000, totalMinor: 7200 } : { perMinute: 3 },
            ),
            at(seconds),
          ],
        )
      }
    }
  })

  afterAll(async () => {
    await world?.close()
  })

  async function capOf(name: string) {
    const read = await readTonight(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: { kind: 'user', userId: ownerId, sessionId: `sess-${randomUUID()}` },
    })
    if (!read.ok) throw new Error(`refused: ${read.code}`)
    const pause = read.tonight.pauses.find((each) => each.id === pauseOf[name])
    if (pause === undefined) throw new Error(`no pause ${name}`)
    return pause.cap
  }

  it('names the amount and the cap of the trip that started the pause', async () => {
    expect(await capOf('cap')).toEqual({ totalMinor: 7200, capMinor: 5000 })
  })

  it('names nothing once a trip of another guard came after it', async () => {
    expect(await capOf('paceAfter')).toBeUndefined()
  })

  it('names nothing for a trip that is not the pause’s own, a minute and a half or half a minute off', async () => {
    expect(await capOf('minuteBefore')).toBeUndefined()
    expect(await capOf('notExact')).toBeUndefined()
  })
})
