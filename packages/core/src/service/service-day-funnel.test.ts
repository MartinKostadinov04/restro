// The phone's funnel and the tip count in a night's totals (#358; D144 §2, D142) on a real
// Postgres, as the restro_app role: each count of the day's `guest_events`, the distinct-sitting
// counts, the language object, the median of the POS's answers, `paymentsTipped` against tipped and
// untipped payments, the zeros of a day without events, and what `service_day.close` writes. The
// reader of a night closed before the funnel existed is pure and runs without a database.
import { createHash, randomUUID } from 'node:crypto'

import { withTenant } from '@restro/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import type { ServiceContext } from './context'
import { applyService } from './index'
import { readStoredTotals, serviceDayTotals } from './service-day-close'

const DAY = '2026-02-10'
const EMPTY_DAY = '2026-02-11'
const QUIET_DAY = '2026-02-12'

describe('a night closed before the funnel was written', () => {
  it('reads the original numbers as before and every later one as unknown, not 0', () => {
    const read = readStoredTotals({ sittings: 7, sentOrders: 9, addedMinor: 4200 })
    expect(read).toMatchObject({ sittings: 7, sentOrders: 9, addedMinor: 4200, waiterCalls: 0 })
    expect(read.menusOpened).toBeNull()
    expect(read.sendsTried).toBeNull()
    expect(read.paymentsTipped).toBeNull()
    expect(read.posAnswerSeconds).toBeNull()
    expect(read.languageChosen).toBeNull()
  })

  it('keeps what a night that did count wrote, a zero included', () => {
    const read = readStoredTotals({
      menusOpened: 0,
      languageChosen: { bg_BG: 2 },
      paymentsTipped: 1,
    })
    expect(read.menusOpened).toBe(0)
    expect(read.languageChosen).toEqual({ bg_BG: 2 })
    expect(read.paymentsTipped).toBe(1)
  })
})

describe.skipIf(!hasDatabase)(
  'the phone funnel in the night totals (as the restro_app role)',
  () => {
    let world: ServiceWorld
    const worker = (): ServiceContext => ({
      tenantId: world.tenantId,
      venueId: world.venueId,
      origin: 'worker',
      actor: { kind: 'system' },
      jobId: `funnel-test-${randomUUID()}`,
    })
    const totals = async (day: string) =>
      withTenant(world.app, world.tenantId, (tx) => serviceDayTotals(tx, world.venueId, day))

    async function event(
      kind: string,
      fields: { sittingId?: string; outcome?: string; locale?: string; nodeId?: string } = {},
      day = DAY,
    ): Promise<void> {
      await world.owner.query(
        `insert into restro.guest_events
           (tenant_id, venue_id, service_date, kind, table_id, sitting_id, node_id, locale,
            outcome, retention, source, actor, job_id)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'record', 'guest', 'guest', 'test-seed')`,
        [
          world.tenantId,
          world.venueId,
          day,
          kind,
          world.tables[0],
          fields.sittingId ?? null,
          fields.nodeId ?? null,
          fields.locale ?? null,
          fields.outcome ?? null,
        ],
      )
    }

    let paying: string | undefined
    async function payment(tipMinor: number, captured: boolean): Promise<void> {
      paying ??= await world.openSitting(world.tables[2] as string, DAY)
      const sittingId = paying
      await world.owner.query(
        `insert into restro.payments
           (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, handle_hash,
            action_id, amount_minor, tip_minor, captured_minor, currency, provider_kind, source,
            actor, job_id, settled_at)
         values ($1, $2, $3, $4, $5, $6, 'on_bill', 'captured', $7, $8, $10, $9, $11, 'EUR',
                 'sim', 'guest', 'guest', 'test-seed', now())`,
        [
          newId('py'),
          world.tenantId,
          world.venueId,
          world.tables[2],
          sittingId,
          DAY,
          createHash('sha256').update(randomUUID()).digest('hex'),
          randomUUID(),
          tipMinor,
          1200 + tipMinor,
          captured ? 1200 + tipMinor : null,
        ],
      )
    }

    let reference = 0
    /** A sent order of the day with one Log step, `seconds` after the order entered `sending`. */
    async function step(
      seconds: number,
      from: string,
      to: string,
      sentAt: boolean,
      table: string,
      sittingId: string,
    ): Promise<void> {
      reference += 1
      const so = await world.addSentOrder({
        tableId: table,
        sittingId,
        actionId: randomUUID(),
        reference: `Q${String.fromCharCode(64 + reference)}Z`,
        serviceDate: DAY,
      })
      await world.owner.query(
        `update restro.sent_orders
            set sent_at = case when $2::boolean then '2026-02-10T21:00:00Z'::timestamptz end
          where id = $1`,
        [so, sentAt],
      )
      await world.owner.query(
        `insert into restro.log_entries
           (tenant_id, venue_id, at, service_date, kind, sent_order_id, from_state, to_state,
            retention, source, actor, job_id)
         values ($1, $2, '2026-02-10T21:00:00Z'::timestamptz + make_interval(secs => $3), $4,
                 'sent_order.state', $5, $6, $7, 'night', 'worker', 'system', 'test-seed')`,
        [world.tenantId, world.venueId, seconds, DAY, so, from, to],
      )
    }

    beforeAll(async () => {
      world = await openServiceWorld('funnel')
      const [t1, t2] = world.tables as [string, string, string]
      const sittingA = await world.openSitting(t1, DAY)
      const sittingB = await world.openSitting(t2, DAY)
      const item = newId('nd')
      for (const sittingId of [sittingA, sittingA, sittingB]) {
        await event('menu.opened', { sittingId })
      }
      // A menu opened with no sitting is a tap, but no sitting.
      await event('menu.opened')
      await event('item.opened', { nodeId: item, sittingId: sittingA })
      await event('item.opened', { nodeId: item, sittingId: sittingB })
      await event('order.line_added', { nodeId: item, sittingId: sittingA })
      await event('order.line_added', { nodeId: item, sittingId: sittingA })
      await event('order.line_removed', { nodeId: item, sittingId: sittingA })
      await event('order.send_attempted', { outcome: 'ok', sittingId: sittingA })
      await event('order.send_attempted', { outcome: 'ordering_paused', sittingId: sittingA })
      await event('order.send_attempted', { outcome: 'ordering_paused', sittingId: sittingB })
      await event('pay.started', { sittingId: sittingA })
      await event('pay.started', { sittingId: sittingA })
      await event('pay.finished', { outcome: 'ok', sittingId: sittingA })
      await event('pay.finished', { outcome: 'failed', sittingId: sittingA })
      await event('waiter.call_opened', { sittingId: sittingB })
      await event('language.chosen', { locale: 'bg_BG' })
      await event('language.chosen', { locale: 'bg_BG' })
      await event('language.chosen', { locale: 'en_GB' })
      // Another night's events count for nothing on this one.
      await event('menu.opened', { sittingId: sittingA }, EMPTY_DAY)

      // Tipped, tipped, untipped, and a tip on a payment that captured nothing.
      await payment(200, true)
      await payment(50, true)
      await payment(0, true)
      await payment(300, false)

      // The POS answered in 2, 4 and 10 seconds (the median is 4). Not counted: an answer a
      // person gave much later, a Not sent that never reached the POS, an Unconfirmed one.
      await step(2, 'sending', 'added', true, t1, sittingA)
      await step(4, 'checking', 'added', true, t1, sittingA)
      await step(10, 'sending', 'not_sent', true, t2, sittingB)
      await step(7200, 'unconfirmed', 'added', true, t2, sittingB)
      await step(1, 'waiting', 'not_sent', false, t2, sittingB)
      await step(5, 'sending', 'unconfirmed', true, t2, sittingB)
    })

    afterAll(async () => {
      await world?.close()
    })

    it('counts each kind of the day, the distinct sittings, and the languages', async () => {
      expect(await totals(DAY)).toMatchObject({
        menusOpened: 4,
        itemsOpened: 2,
        linesAdded: 2,
        linesRemoved: 1,
        sendsTried: 3,
        sendsRefused: 2,
        paysStarted: 2,
        paysFinished: 2,
        paysFailed: 1,
        callsOpened: 1,
        // Two sittings opened the menu (a fourth tap had none); one built a basket.
        sittingsWithMenuOpened: 2,
        sittingsWithLinesAdded: 1,
        languageChosen: { bg_BG: 2, en_GB: 1 },
      })
    })

    it('counts the payments that carried a tip, under the rule of the tip money', async () => {
      const day = await totals(DAY)
      expect(day.payments).toBe(4)
      expect(day.paymentsTipped).toBe(2)
      expect(day.tipMinor).toBe(250)
    })

    it('takes the median of the POS answers only, in whole seconds', async () => {
      expect((await totals(DAY)).posAnswerSeconds).toBe(4)
    })

    it('gives zeros for a day with no events, and no median where there is nothing to take', async () => {
      expect(await totals(QUIET_DAY)).toMatchObject({
        menusOpened: 0,
        itemsOpened: 0,
        sendsTried: 0,
        paysFailed: 0,
        callsOpened: 0,
        sittingsWithMenuOpened: 0,
        languageChosen: {},
        paymentsTipped: 0,
        posAnswerSeconds: null,
      })
    })

    it('writes the funnel with the close', async () => {
      await world.owner.query(
        `update restro.sent_orders set state = 'added', settled_at = now() where service_date = $1`,
        [DAY],
      )
      const { result } = await applyService(
        world.app,
        { type: 'service_day.close', serviceDate: DAY },
        worker(),
      )
      expect(result).toMatchObject({ status: 'accepted', details: { changed: true } })
      const { rows } = await world.owner.query(
        'select totals from restro.service_days where venue_id = $1 and service_date = $2',
        [world.venueId, DAY],
      )
      expect(rows[0]?.totals).toMatchObject({
        menusOpened: 4,
        sendsRefused: 2,
        paysFailed: 1,
        sittingsWithMenuOpened: 2,
        languageChosen: { bg_BG: 2, en_GB: 1 },
        paymentsTipped: 2,
        posAnswerSeconds: 4,
      })
    })
  },
)
