// The payments nobody knows the end of (`outcome_unknown`, D213) on the end of the night, on a real
// Postgres as the restro_app role: they stand under "To fix" from the payment's state alone, so the
// answered alert, the day's close and the next night do not take one off; only those who see a card
// not charged see them; a group payment is one line with how many of its cards; a song request's has
// no table; and the closing message to the staff's group does not name them. Skipped without a
// database.
import { createHash, randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import type { ServiceActor } from './context'
import { applyService } from './index'
import { readNightPayments, readNightPaymentsReport } from './night-payments'
import { readNight } from './night-read'
import { paymentNumberOf } from './payment-number'

describe.skipIf(!hasDatabase)(
  'the payments nobody knows the end of, on the end of the night',
  () => {
    let world: ServiceWorld
    let staffUser: string
    let managerUser: string
    let today: string
    let yesterday: string
    const seed = ['worker', 'system', 'test-seed']
    const hash = () => createHash('sha256').update(randomUUID()).digest('hex')

    const user = (userId: string): ServiceActor => ({
      kind: 'user',
      userId,
      sessionId: `sess-${randomUUID()}`,
    })
    const read = async (userId: string, day?: string) => {
      const answer = await readNightPayments(world.app, {
        tenantId: world.tenantId,
        venueId: world.venueId,
        actor: user(userId),
        ...(day === undefined ? {} : { day }),
      })
      if (!answer.ok) throw new Error(answer.code)
      return answer.payments
    }

    /** A payment at the first table, or of a song request, on `day`. */
    async function addPayment(
      day: string,
      fields: { state?: string; group?: boolean; songRequestId?: string } = {},
    ): Promise<string> {
      const id = newId('py')
      const song = fields.songRequestId !== undefined
      const tableId = song ? null : (world.tables[0] as string)
      const sittingId = tableId === null ? null : await sitting(tableId)
      await world.owner.query(
        `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, song_request_id, service_date, kind, state,
          reason, handle_hash, amount_minor, tip_minor, shared_minor, currency, provider_kind,
          settled_at, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'access_removed', $10, 3800, 0, $11, 'EUR',
               'sim-pay', now(), $12, $13, $14)`,
        [
          id,
          world.tenantId,
          world.venueId,
          tableId,
          sittingId,
          fields.songRequestId ?? null,
          day,
          song ? 'song_request' : 'on_bill',
          fields.state ?? 'outcome_unknown',
          hash(),
          fields.group ? 3800 : null,
          ...seed,
        ],
      )
      return id
    }

    const sittings = new Map<string, string>()
    async function sitting(tableId: string): Promise<string> {
      const known = sittings.get(tableId)
      if (known !== undefined) return known
      const id = await world.openSitting(tableId, today)
      sittings.set(tableId, id)
      return id
    }

    /** One guest's card of a group payment; `given` is a card the provider held money on. */
    async function addCard(paymentId: string, state: string, given: boolean): Promise<void> {
      await world.owner.query(
        `insert into restro.payment_holds
         (id, tenant_id, venue_id, payment_id, state, handle_hash, amount_minor, tip_minor, currency,
          provider_kind, capture_before, settled_at, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, 1000, 0, 'EUR', 'sim-pay',
               case when $7 then now() end, now(), $8, $9, $10)`,
        [newId('ph'), world.tenantId, world.venueId, paymentId, state, hash(), given, ...seed],
      )
    }

    beforeAll(async () => {
      world = await openServiceWorld('night-unknown')
      staffUser = await world.addUser('member')
      await world.addStaff(['night.view', 'alerts.answer'], staffUser)
      managerUser = await world.addUser('member')
      await world.addStaff(['night.view_full', 'money.follow_up', 'alerts.answer'], managerUser)
      const first = await readNight(world.app, {
        tenantId: world.tenantId,
        venueId: world.venueId,
        actor: user(staffUser),
      })
      if (!first.ok) throw new Error(first.code)
      today = first.night.day
      yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10)
    })

    afterAll(async () => {
      await world?.close()
    })

    it('stays after its alert is answered, its day is closed and the next night has begun', async () => {
      const id = await addPayment(yesterday)
      const alertId = newId('al')
      await world.owner.query(
        `insert into restro.alerts
         (id, tenant_id, venue_id, service_date, kind, audience, subject_id, permission, details,
          source, actor, job_id)
       values ($1, $2, $3, $4, 'payment_stranded', 'venue', $5, 'alerts.answer', $6::jsonb,
               $7, $8, $9)`,
        [
          alertId,
          world.tenantId,
          world.venueId,
          yesterday,
          id,
          JSON.stringify({ paymentId: id, amountMinor: 3800, outcome: 'unknown' }),
          ...seed,
        ],
      )
      const line = {
        paymentId: id,
        paymentNumber: paymentNumberOf(id),
        song: null,
        cards: null,
      }
      expect((await read(managerUser)).unknown).toMatchObject([{ ...line, earlier: yesterday }])

      const done = await applyService(
        world.app,
        { type: 'alert.done', alertId: alertId as `al_${string}` },
        {
          tenantId: world.tenantId,
          venueId: world.venueId,
          origin: 'staff',
          actor: user(staffUser),
          jobId: `test-${randomUUID()}`,
        },
      )
      expect(done.result.status).toBe('accepted')
      const closed = await applyService(
        world.app,
        { type: 'service_day.close', serviceDate: yesterday },
        {
          tenantId: world.tenantId,
          venueId: world.venueId,
          origin: 'worker',
          actor: { kind: 'system' },
          jobId: `test-${randomUUID()}`,
        },
      )
      expect(closed.result.status).toBe('accepted')

      // Its own night's page, and today's as an earlier night's line. Nobody is asked to answer it.
      const own = await read(managerUser, yesterday)
      expect(own.unknown).toMatchObject([{ ...line, earlier: null }])
      expect(own.fix).toEqual([])
      const now = await read(managerUser)
      expect(now.unknown).toMatchObject([{ ...line, earlier: yesterday }])
      const [payment] = (
        await world.owner.query('select state, lines_back_at from restro.payments where id = $1', [
          id,
        ])
      ).rows
      expect(payment).toEqual({ state: 'outcome_unknown', lines_back_at: null })
    })

    it('is for owners and managers: staff and the message to their group are not told', async () => {
      await addPayment(today)
      expect((await read(managerUser)).unknown.some((entry) => entry.earlier === null)).toBe(true)
      expect((await read(staffUser)).unknown).toEqual([])
      const report = await readNightPaymentsReport(world.app, {
        tenantId: world.tenantId,
        venueId: world.venueId,
        day: today,
      })
      expect(report.fix).toEqual([])
    })

    it('names how many cards of a group payment only when some are known', async () => {
      const some = await addPayment(today, { group: true })
      await addCard(some, 'outcome_unknown', true)
      await addCard(some, 'captured', true)
      await addCard(some, 'not_charged', true)
      // Left before giving a card: never a card of this payment.
      await addCard(some, 'released', false)
      const all = await addPayment(today, { group: true })
      await addCard(all, 'outcome_unknown', true)
      await addCard(all, 'outcome_unknown', true)
      const { unknown } = await read(managerUser)
      const lines = (id: string) => unknown.filter((entry) => entry.paymentId === id)
      expect(lines(some)).toMatchObject([{ cards: { unknown: 1, total: 3 } }])
      expect(lines(all)).toMatchObject([{ cards: null }])
    })

    it('names a song request by its song, with no table', async () => {
      const songRequestId = newId('sq')
      const priceId = newId('pl')
      await world.owner.query(
        `insert into restro.song_prices
         (id, tenant_id, venue_id, request_minor, greeting_minor, currency, source, actor, job_id)
       values ($1, $2, $3, 1000, 3800, 'EUR', $4, $5, $6)`,
        [priceId, world.tenantId, world.venueId, ...seed],
      )
      await world.owner.query(
        `insert into restro.song_requests
         (id, tenant_id, venue_id, service_date, kind, greeting_text, guest_session_hash, status, is_free,
          amount_minor, price_id, currency, supporters, asked_at, release_by, marked_at, marked_by, settled_at,
            source, actor, job_id)
       values ($1, $2, $3, $4, 'greeting', 'Hello', $5, 'played', false, 3800, $6, 'EUR', 1, now(),
               now() + interval '1 hour', now(), 'system', now(), $7, $8, $9)`,
        [songRequestId, world.tenantId, world.venueId, today, hash(), priceId, ...seed],
      )
      const id = await addPayment(today, { songRequestId })
      const entry = (await read(managerUser)).unknown.find((one) => one.paymentId === id)
      expect(entry).toMatchObject({
        table: '',
        song: { songRequestId, greeting: true },
        cards: null,
      })
    })

    it.each([
      ['refused', 'not_charged'],
      ['done', 'charged'],
    ])('says what the provider answered late: %s', async (outcome, late) => {
      const id = await addPayment(today)
      const { result } = await applyService(
        world.app,
        {
          type: 'payment.step',
          paymentId: id as `py_${string}`,
          step: 'capture',
          outcome: outcome as 'done' | 'refused',
          answer: outcome === 'refused' ? 'card_declined' : null,
          idempotencyKey: `restro:${id}:capture`,
        },
        {
          tenantId: world.tenantId,
          venueId: world.venueId,
          origin: 'worker',
          actor: { kind: 'system' },
          jobId: `test-${randomUUID()}`,
        },
      )
      expect(result.status).toBe('accepted')
      const entry = (await read(managerUser)).unknown.find((one) => one.paymentId === id)
      expect(entry).toMatchObject({ late, providerKind: 'sim-pay' })
    })

    it('leaves out every payment whose end is known', async () => {
      const before = (await read(managerUser)).unknown.length
      await addPayment(today, { state: 'not_charged' })
      await addPayment(today, { state: 'released' })
      expect((await read(managerUser)).unknown).toHaveLength(before)
    })
  },
)
