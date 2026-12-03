// A booking's prepayment in the night's payments (#690): it has no table, it belongs to its
// booking's night, and the report names the booking: its refund is a refund of that night and its
// card dispute is a dispute of that night, counted among the open ones. Runs as the restro_app
// role; skipped without a database.

import { createHash, randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import type { ServiceActor } from './context'
import { readNightPayments } from './night-payments'

const NIGHT = '2026-11-20'
const OTHER_NIGHT = '2026-11-21'

describe.skipIf(!hasDatabase)("a booking's prepayment in the night's payments", () => {
  let world: ServiceWorld
  let managerUser: string
  let staffUser: string
  const ids: Record<string, string> = {}

  const user = (userId: string): ServiceActor => ({
    kind: 'user',
    userId,
    sessionId: `sess-${randomUUID()}`,
  })
  const read = async (userId: string, day: string) => {
    const result = await readNightPayments(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: user(userId),
      day,
    })
    if (!result.ok) throw new Error(result.code)
    return result.payments
  }

  /** A booking of a night, party size 4 at 20:00, and its captured prepayment. */
  async function prepayment(
    name: string,
    night: string,
    label: string,
    fields: { dispute?: string; dueAt?: string; refundSeenOn?: string } = {},
  ) {
    const booking = newId('rv')
    await world.owner.query(
      `insert into restro.reservations
         (id, tenant_id, venue_id, service_date, starts_at, kind, status, party_size, party_label,
          source, actor, job_id)
       values ($1, $2, $3, $4::date, ($4::date + time '20:00') at time zone 'UTC', 'booking', 'reserved', 4, $5,
               'restro', 'system', 'test-seed')`,
      [booking, world.tenantId, world.venueId, night, label],
    )
    const id = newId('py')
    ids[name] = id
    await world.owner.query(
      `insert into restro.payments
         (id, tenant_id, venue_id, reservation_id, service_date, kind, state, handle_hash,
          amount_minor, tip_minor, captured_minor, refunded_minor, currency, provider_kind,
          provider_payment_ref, settled_at, dispute, dispute_opened_at, dispute_due_at,
          source, actor, job_id)
       values ($1, $2, $3, $4, $5::date, 'prepayment', 'captured', $6, 3000, 0, 3000, 0, 'EUR',
               'sim-pay', $7, now(), $8,
               -- A dispute is opened late on its booking's night (23:00 in Sofia).
               case when $8::text is null then null else ($5::date + time '21:00') at time zone 'UTC' end,
               $9::timestamptz, 'guest', 'guest', 'test-seed')`,
      [
        id,
        world.tenantId,
        world.venueId,
        booking,
        night,
        createHash('sha256').update(id).digest('hex'),
        `simpay_${randomUUID().replaceAll('-', '')}`,
        fields.dispute ?? null,
        fields.dueAt ?? null,
      ],
    )
    if (fields.refundSeenOn !== undefined) {
      await world.owner.query(
        `insert into restro.payment_refunds
           (id, tenant_id, venue_id, payment_id, amount_minor, service_date, source, actor, job_id)
         values ($1, $2, $3, $4, 3000, $5::date, 'worker', 'system', 'test-seed')`,
        [newId('rf'), world.tenantId, world.venueId, id, fields.refundSeenOn],
      )
    }
    return id
  }

  beforeAll(async () => {
    world = await openServiceWorld('night-payments-prepayments')
    managerUser = await world.addUser('member')
    await world.addStaff(['night.view_full', 'log.view', 'money.follow_up'], managerUser)
    staffUser = await world.addUser('member')
    await world.addStaff(['night.view'], staffUser)

    await prepayment('tonight', NIGHT, 'Maria')
    await prepayment('other', OTHER_NIGHT, 'Georgi')
    await prepayment('disputed', NIGHT, 'Ivan', {
      dispute: 'open',
      dueAt: '2026-11-30T12:00:00Z',
    })
    // The booking was cancelled two days after its night: the refund was seen on the later day.
    await prepayment('cancelled', NIGHT, 'Petya', { refundSeenOn: '2026-11-22' })
  })

  afterAll(async () => {
    await world?.close()
  })

  it("lists the night's prepayments by their booking, never a table, and not another night's", async () => {
    const night = await read(managerUser, NIGHT)
    expect(night.prepayments.map((row) => row.booking.partyLabel).sort()).toEqual([
      'Ivan',
      'Maria',
      'Petya',
    ])
    const maria = night.prepayments.find((row) => row.id === ids.tonight)
    expect(maria?.booking.partySize).toBe(4)
    expect(maria?.booking.startsAt.toISOString()).toBe('2026-11-20T20:00:00.000Z')
    expect(Object.keys(maria ?? {})).not.toContain('table')
    // A table's payments are counted as before: a prepayment is not one of them.
    expect(night.counts.all).toBe(0)
    const other = await read(managerUser, OTHER_NIGHT)
    expect(other.prepayments.map((row) => row.booking.partyLabel)).toEqual(['Georgi'])
  })

  it('shows a disputed prepayment with its answer-by date and counts it among the open disputes', async () => {
    const night = await read(managerUser, NIGHT)
    const { disputes } = night.money ?? { disputes: null }
    expect(disputes?.rows).toHaveLength(1)
    const row = disputes?.rows[0]
    expect(row?.paymentId).toBe(ids.disputed)
    expect(row?.booking?.partyLabel).toBe('Ivan')
    expect(row?.table).toBe('')
    expect(row?.state).toBe('open')
    expect(row?.dueAt?.toISOString()).toBe('2026-11-30T12:00:00.000Z')
    expect(disputes?.openCount).toBe(1)
    // Another night's page still counts it: the count is of the venue.
    const other = await read(managerUser, OTHER_NIGHT)
    expect(other.money?.disputes.openCount).toBe(1)
    expect(other.money?.disputes.rows).toHaveLength(0)
  })

  it("shows a cancelled booking's refunded prepayment in the refunds of its booking's night", async () => {
    const night = await read(managerUser, NIGHT)
    const refunds = night.money?.refunds ?? []
    expect(refunds.map((refund) => [refund.paymentId, refund.booking?.partyLabel])).toEqual([
      [ids.cancelled, 'Petya'],
    ])
    expect(refunds[0]?.amountMinor).toBe(3000)
    expect(refunds[0]?.table).toBe('')
    expect(refunds[0]?.earlier).toBe(false)
    // It belongs to its booking's night only: not to the day it was seen, and it never waits on a
    // later page as an earlier night's refund (a prepayment has no storno to wait for).
    for (const day of ['2026-11-22', '2026-11-25']) {
      const later = await read(managerUser, day)
      expect(later.money?.refunds).toEqual([])
    }
    // Neither night's page has it twice, and a night with no such booking has none.
    const other = await read(managerUser, OTHER_NIGHT)
    expect(other.money?.refunds).toEqual([])
  })

  it('shows a reader without the whole night no dispute section and no refunds', async () => {
    const night = await read(staffUser, NIGHT)
    expect(night.money).toBeNull()
  })
})
