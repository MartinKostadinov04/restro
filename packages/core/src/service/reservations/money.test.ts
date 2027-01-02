// The money on a reservation (#584; spec #322 stories 21–23; D136), on a real Postgres as the
// restro_app role: "Record money…" fills the record in by hand under the pay rule's key; Cancel and
// Delete with money nobody answered for are refused until they say whether it is kept, to be given
// back or given back, and then write the answer in the same command and Log entry; calling a party
// off through the status door is refused while money waits for its answer; and a no-show and the
// night's end leave the record exactly as it was. Who may send a payment link and mark "Paid in
// cash" (whoever manages reservations, Martin 11-30 on #322), and "Record money…" on a closed
// booking whose prepayment is still pending, which ends it (#669). The online half (a capture
// marking it, a refund notice giving it back) is the worker's `prepayment-money.test.ts`. Skipped
// without a database.
import { randomUUID } from 'node:crypto'

import { reservations, withTenant } from '@restro/db'
import { eq } from 'drizzle-orm'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { hasDatabase } from '../../apply/test-database'
import { type Id, newId } from '../../ids'
import { DEFAULT_ORDERING_SETTINGS, type ServiceHours } from '../../ordering-settings'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { applyService } from '../apply-service'
import type { ServiceActor, ServiceContext } from '../context'
import type { ServiceCommand } from '../index'
import { readTonight } from '../read'
import { readMoney } from './money'
import { prepaymentCaptureDue } from './prepayment'
import { readReservationDetail, readReservationNight } from './read'

// Friday nights: open 22:00, closes 05:30 (Sofia, service day 07:00), as the night's end test.
const HOURS: ServiceHours = {
  ...DEFAULT_ORDERING_SETTINGS.serviceHours,
  fri: { opens: '22:00', lastOrders: '04:30', closes: '05:30' },
}
/** Friday 23 October 2026's night. */
const NIGHT = '2026-10-23'
/** 02:00 in Sofia, during that night. */
const NOW = new Date('2026-10-23T23:00:00Z')
/** 23:00 in Sofia on that night: every party's hour here. */
const AT = '2026-10-23T20:00:00.000Z'

describe.skipIf(!hasDatabase)('the money on a reservation (as the restro_app role)', () => {
  let world: ServiceWorld
  let ownerId: string
  /** Works tonight's floor: cancels, and may not touch the money. */
  let hostessId: string

  const staff = (userId: string): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'staff',
    actor: { kind: 'user', userId, sessionId: `sess-${randomUUID()}` } satisfies ServiceActor,
    jobId: `req-${randomUUID()}`,
    signedInAt: NOW,
    now: NOW,
  })
  const run = async (command: ServiceCommand, context: ServiceContext = staff(ownerId)) =>
    (await applyService(world.app, command, context)).result
  async function accept(command: ServiceCommand, context: ServiceContext = staff(ownerId)) {
    const result = await run(command, context)
    if (result.status !== 'accepted') {
      throw new Error(`${command.type} refused: ${result.code} ${JSON.stringify(result.details)}`)
    }
    return result.details
  }

  const book = async () =>
    (
      await accept({
        type: 'reservation.create',
        serviceDate: NIGHT,
        startsAt: AT,
        kind: 'booking',
        status: 'reserved',
        partySize: 4,
        guestName: `Guest ${randomUUID().slice(0, 6)}`,
        phone: `+35988${Math.floor(1_000_000 + Math.random() * 8_999_999)}`,
        spotIds: [],
      } as ServiceCommand)
    ).reservationId as Id<'rv'>
  /** A booking with 30.00 paid in cash, recorded by hand. */
  const paid = async () => {
    const id = await book()
    await accept({
      type: 'reservation.record_money',
      reservationId: id,
      amountMinor: 3000,
      method: 'cash',
    } as ServiceCommand)
    return id
  }

  const money = async (id: string) =>
    (
      await world.owner.query<{
        status: string
        deleted: boolean
        prepay_minor: string | null
        prepay_currency: string | null
        prepay_method: string | null
        prepay_return: string
      }>(
        `select status, deleted_at is not null as deleted, prepay_minor, prepay_currency,
                prepay_method, prepay_return
           from restro.reservations where id = $1`,
        [id],
      )
    ).rows[0]
  const lines = async (id: string, kind: string) =>
    (
      await world.owner.query<{
        to_state: string
        reason: string | null
        details: Record<string, unknown>
      }>(
        `select to_state, reason, details from restro.log_entries
          where reservation_id = $1 and kind = $2 order by seq`,
        [id, kind],
      )
    ).rows

  beforeAll(async () => {
    world = await openServiceWorld('money')
    ownerId = await world.addUser('owner')
    hostessId = await world.addUser('member')
    await world.addStaff(['reservations.tonight'], hostessId)
    await world.owner.query(
      `update restro.venues set settings = jsonb_set(settings, '{ordering}', $2::jsonb) where id = $1`,
      [world.venueId, JSON.stringify({ ...DEFAULT_ORDERING_SETTINGS, serviceHours: HOURS })],
    )
    await accept({ type: 'reservation_settings.set', turnMinutes: 90 } as ServiceCommand)
  }, 60_000)

  afterAll(async () => {
    await world?.close()
  })

  it('records money by hand under the pay rule’s key, and the sheet reads it', async () => {
    const id = await book()
    // Nothing recorded: an answer alone has nothing to be about.
    expect(
      await run({ type: 'reservation.record_money', reservationId: id, returned: 'kept' }),
    ).toMatchObject({ status: 'refused', code: 'money_missing' })
    // Whoever works tonight may not: it is the pay rule's key (Manager-class).
    expect(
      await run(
        {
          type: 'reservation.record_money',
          reservationId: id,
          amountMinor: 3000,
          method: 'cash',
        },
        staff(hostessId),
      ),
    ).toMatchObject({ status: 'refused', code: 'permission_denied' })
    // An amount without how it came is not a command.
    expect(
      await run({
        type: 'reservation.record_money',
        reservationId: id,
        amountMinor: 3000,
      } as ServiceCommand),
    ).toMatchObject({ status: 'refused' })
    expect(await money(id)).toMatchObject({ prepay_method: null, prepay_minor: null })

    await accept({
      type: 'reservation.record_money',
      reservationId: id,
      amountMinor: 3000,
      method: 'bank_transfer',
    } as ServiceCommand)
    expect(await money(id)).toMatchObject({
      prepay_minor: '3000',
      prepay_currency: 'EUR',
      prepay_method: 'bank_transfer',
      prepay_return: 'none',
    })
    // The same again changes nothing and logs nothing.
    expect(
      await accept({
        type: 'reservation.record_money',
        reservationId: id,
        amountMinor: 3000,
        method: 'bank_transfer',
      } as ServiceCommand),
    ).toMatchObject({ changed: false })
    expect((await lines(id, 'reservation.money')).map((line) => line.to_state)).toEqual([
      'recorded',
    ])

    const read = await readReservationDetail(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: staff(ownerId).actor,
      reservationId: id,
    })
    if (!read.ok || read.detail === null) throw new Error('detail not read')
    expect(read.detail.money).toEqual({
      amountMinor: 3000,
      currency: 'EUR',
      method: 'bank_transfer',
      returned: 'none',
      refundedMinor: 0,
      refundHeldMinor: 0,
      taking: false,
      dispute: null,
    })
    expect(read.detail.history.some((line) => line.kind === 'reservation.money')).toBe(true)
  })

  it('refuses a cancel with money nobody answered for, and writes nothing', async () => {
    const id = await paid()
    expect(await run({ type: 'reservation.cancel', reservationId: id })).toMatchObject({
      status: 'refused',
      code: 'money_unanswered',
      details: { reservationId: id, amountMinor: 3000, currency: 'EUR' },
    })
    expect(await money(id)).toMatchObject({ status: 'reserved', prepay_return: 'none' })
    expect(await lines(id, 'reservation.status')).toEqual([])
  })

  for (const answer of ['kept', 'to_give_back', 'given_back'] as const) {
    it(`cancels with the money ${answer}, in the same command and its Log entry`, async () => {
      const id = await paid()
      await accept(
        { type: 'reservation.cancel', reservationId: id, money: answer } as ServiceCommand,
        staff(hostessId),
      )
      expect(await money(id)).toMatchObject({
        status: 'cancelled',
        prepay_minor: '3000',
        prepay_method: 'cash',
        prepay_return: answer,
      })
      const [status] = await lines(id, 'reservation.status')
      expect(status).toMatchObject({ to_state: 'cancelled' })
      expect(status?.details.money).toBe(answer)
      const moneyLines = await lines(id, 'reservation.money')
      expect(moneyLines.at(-1)).toMatchObject({ to_state: answer, reason: 'cancel' })
    })

    it(`deletes with the money ${answer}, the record kept on the deleted row`, async () => {
      const id = await paid()
      expect(await run({ type: 'reservation.delete', reservationId: id })).toMatchObject({
        status: 'refused',
        code: 'money_unanswered',
      })
      expect(await money(id)).toMatchObject({ deleted: false })
      await accept({
        type: 'reservation.delete',
        reservationId: id,
        money: answer,
      } as ServiceCommand)
      expect(await money(id)).toMatchObject({
        deleted: true,
        prepay_minor: '3000',
        prepay_return: answer,
      })
      expect((await lines(id, 'reservation.money')).at(-1)).toMatchObject({
        to_state: answer,
        reason: 'delete',
      })
    })
  }

  it('cancels a booking with no money, or money already answered for, without asking', async () => {
    const none = await book()
    await accept({ type: 'reservation.cancel', reservationId: none })
    expect(await money(none)).toMatchObject({ status: 'cancelled', prepay_method: null })

    const answered = await paid()
    await accept({
      type: 'reservation.record_money',
      reservationId: answered,
      returned: 'kept',
    } as ServiceCommand)
    await accept({ type: 'reservation.cancel', reservationId: answered })
    expect(await money(answered)).toMatchObject({ status: 'cancelled', prepay_return: 'kept' })
  })

  it('refuses calling a party off through the status door while its money waits', async () => {
    const id = await paid()
    expect(
      await run({ type: 'reservation.set_status', reservationId: id, status: 'cancelled' }),
    ).toMatchObject({ status: 'refused', code: 'money_unanswered' })
    expect(await money(id)).toMatchObject({ status: 'reserved', prepay_return: 'none' })
  })

  it('leaves the money untouched at a no-show and at the night’s end (story 23)', async () => {
    const noShow = await paid()
    const swept = await paid()
    const before = { noShow: await money(noShow), swept: await money(swept) }

    await accept({ type: 'reservation.set_status', reservationId: noShow, status: 'no_show' })
    await accept({ type: 'night.end' } as ServiceCommand)

    expect(await money(noShow)).toEqual({ ...before.noShow, status: 'no_show' })
    expect(await money(swept)).toEqual({ ...before.swept, status: 'no_show' })
    // Neither wrote the money's own Log kind: only its recording is there.
    for (const id of [noShow, swept]) {
      expect((await lines(id, 'reservation.money')).map((line) => line.to_state)).toEqual([
        'recorded',
      ])
    }
    // The record outlives its night: what became of the money is still written afterwards.
    await accept({
      type: 'reservation.record_money',
      reservationId: swept,
      returned: 'given_back',
    } as ServiceCommand)
    expect(await money(swept)).toMatchObject({ status: 'no_show', prepay_return: 'given_back' })
  })

  /** What Tonight's "Needs you" lists as money to answer for, as `userId` reads it. */
  const toAnswer = async (userId: string = ownerId) => {
    const result = await readTonight(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: staff(userId).actor,
      now: NOW,
    })
    if (!result.ok) throw new Error(result.code)
    return result.tonight.moneyToAnswer
  }

  it('lists a cancelled booking’s money nobody answered for on Tonight, until someone answers', async () => {
    // Cancelled with nothing on it, and the money recorded afterwards: nobody was asked.
    const id = await book()
    await accept({ type: 'reservation.cancel', reservationId: id })
    await accept({
      type: 'reservation.record_money',
      reservationId: id,
      amountMinor: 3000,
      method: 'cash',
    } as ServiceCommand)
    expect((await toAnswer())?.find((one) => one.reservationId === id)).toMatchObject({
      serviceDate: NIGHT,
      amountMinor: 3000,
      currency: 'EUR',
      method: 'cash',
      deleted: false,
    })
    // Whoever may not record a booking's money is not asked to.
    expect(await toAnswer(hostessId)).toBeNull()
    // A booking still on, or one answered for, is not listed.
    const open = await paid()
    expect((await toAnswer())?.some((one) => one.reservationId === open)).toBe(false)

    await accept({
      type: 'reservation.record_money',
      reservationId: id,
      returned: 'kept',
    } as ServiceCommand)
    expect((await toAnswer())?.some((one) => one.reservationId === id)).toBe(false)
  })

  it('changes only the answer on a deleted booking, from Tonight', async () => {
    // A deleted booking with money nobody answered for, as a capture landing after the delete
    // leaves it (the worker's test makes it so for real).
    const id = await paid()
    await world.owner.query(`update restro.reservations set deleted_at = now() where id = $1`, [id])
    expect((await toAnswer())?.find((one) => one.reservationId === id)).toMatchObject({
      amountMinor: 3000,
      deleted: true,
    })
    // The amount and how it came stay as they were.
    expect(
      await run({
        type: 'reservation.record_money',
        reservationId: id,
        amountMinor: 5000,
        method: 'card',
      } as ServiceCommand),
    ).toMatchObject({ status: 'refused', code: 'reservation_missing' })
    await accept({
      type: 'reservation.record_money',
      reservationId: id,
      returned: 'given_back',
    } as ServiceCommand)
    expect(await money(id)).toMatchObject({
      deleted: true,
      prepay_minor: '3000',
      prepay_method: 'cash',
      prepay_return: 'given_back',
    })
    expect((await lines(id, 'reservation.money')).at(-1)).toMatchObject({ to_state: 'given_back' })
    expect((await toAnswer())?.some((one) => one.reservationId === id)).toBe(false)
  })

  describe('while a prepayment is still pending (#583, #669)', () => {
    /** Manages reservations, without the pay rule. */
    let managerId: string
    /** Holds the pay rule, without managing reservations. */
    let rulerId: string
    /** A closed night of its own, with its totals written at its close. */
    const CLOSED_NIGHT = '2026-10-16'
    const AMOUNT = 2000

    beforeAll(async () => {
      managerId = await world.addUser('member')
      await world.addStaff(['reservations.tonight', 'reservations.manage'], managerId)
      rulerId = await world.addUser('member')
      await world.addStaff(['reservations.tonight', 'reservations.pay_rule'], rulerId)
      // The venue asks a prepayment and its account takes cards: the link has something to ask.
      await world.owner.query(
        `insert into restro.payment_accounts
           (tenant_id, venue_id, provider_kind, account_ref, state, checks, connected_at, source, actor, job_id)
         values ($1, $2, 'sim-pay', $3, 'connected', '{"cardPayments":true}'::jsonb, now(), 'restro', 'system', 'test-seed')`,
        [world.tenantId, world.venueId, `acct_${randomUUID().slice(0, 8)}`],
      )
      await accept({ type: 'reservation_online.set', bookingPage: true } as ServiceCommand)
      await accept({
        type: 'reservation_online_prepayment.set',
        prepayment: true,
        prepaymentMinor: AMOUNT,
        providerMinimumMinor: 50,
      } as ServiceCommand)
      await world.owner.query(
        `insert into restro.service_days
           (tenant_id, venue_id, service_date, totals, source, actor, job_id)
         values ($1, $2, $3, '{}'::jsonb, 'worker', 'system', 'test-seed')`,
        [world.tenantId, world.venueId, CLOSED_NIGHT],
      )
    })

    /**
     * A booking whose prepayment was asked for and is not in (`prepay_state`), in `status`; a week
     * earlier, on the closed night, where `closed` (set as the row stands: no command opens it).
     */
    const pending = async (status: string, prepayState = 'asked', closed = false) => {
      const id = await book()
      await world.owner.query(
        `update restro.reservations
            set status = $2, prepay_state = $3, prepay_minor = $4, prepay_currency = 'EUR',
                service_date = service_date - $5::int,
                starts_at = starts_at - make_interval(days => $5::int)
          where id = $1`,
        [id, status, prepayState, AMOUNT, closed ? 7 : 0],
      )
      return id
    }
    const prepay = async (id: string) =>
      (
        await world.owner.query<{
          prepay_state: string
          prepay_method: string | null
          prepay_minor: string | null
        }>(
          'select prepay_state, prepay_method, prepay_minor from restro.reservations where id = $1',
          [id],
        )
      ).rows[0]
    const cash = (id: string) =>
      ({
        type: 'reservation.paid_in_cash',
        reservationId: id,
        amountMinor: AMOUNT,
      }) as ServiceCommand
    const link = (id: string) =>
      ({
        type: 'reservation.send_payment_link',
        reservationId: id,
        tokenHash: randomUUID().replaceAll('-', '').padEnd(64, '0'),
        email: 'guest-322@example.test',
      }) as ServiceCommand
    const record = (id: string, over: Record<string, unknown> = {}) =>
      ({
        type: 'reservation.record_money',
        reservationId: id,
        amountMinor: AMOUNT,
        method: 'cash',
        ...over,
      }) as ServiceCommand
    const actorOf = async (id: string, kind: string, toState: string) =>
      (
        await world.owner.query<{ actor: string }>(
          `select actor from restro.log_entries
            where reservation_id = $1 and kind = $2 and to_state = $3 order by seq`,
          [id, kind, toState],
        )
      ).rows.map((row) => row.actor)

    it('lets whoever manages reservations send the payment link, the Log naming them', async () => {
      const id = await pending('reserved', 'none')
      // The pay rule alone, or tonight's floor alone, no longer reaches it (Martin 11-30, #322).
      expect(await run(link(id), staff(rulerId))).toMatchObject({
        status: 'refused',
        code: 'permission_denied',
      })
      expect(await run(link(id), staff(hostessId))).toMatchObject({
        status: 'refused',
        code: 'permission_denied',
      })
      expect(await prepay(id)).toMatchObject({ prepay_state: 'none' })
      await accept(link(id), staff(managerId))
      expect(await prepay(id)).toMatchObject({ prepay_state: 'asked' })
      const sent = await actorOf(id, 'reservation.prepayment', 'link_sent')
      expect(sent).toHaveLength(1)
      expect(sent[0]).toContain(managerId)
    })

    it('lets whoever manages reservations mark it paid in cash, and not the pay rule alone', async () => {
      const id = await pending('reserved')
      expect(await run(cash(id), staff(rulerId))).toMatchObject({
        status: 'refused',
        code: 'permission_denied',
      })
      expect(await run(cash(id), staff(hostessId))).toMatchObject({
        status: 'refused',
        code: 'permission_denied',
      })
      expect(await prepay(id)).toMatchObject({ prepay_state: 'asked', prepay_method: null })
      await accept(cash(id), staff(managerId))
      expect(await prepay(id)).toMatchObject({ prepay_state: 'none', prepay_method: 'cash' })
      const marked = await actorOf(id, 'reservation.prepayment', 'cash')
      expect(marked).toHaveLength(1)
      expect(marked[0]).toContain(managerId)
    })

    it('says in its history why the prepayment ended, and that Restro could not finish it (#1290)', async () => {
      const id = await pending('reserved')
      // The owner recorded cash first and took it back; the manager's is the one that counts.
      await world.owner.query(
        `insert into restro.log_entries
           (tenant_id, venue_id, service_date, kind, reservation_id, to_state, details, retention,
            source, actor, job_id)
         values ($1, $2, $3, 'reservation.prepayment', $4, 'cash', '{}'::jsonb, 'record', 'staff',
                 $5, 'test-seed')`,
        [world.tenantId, world.venueId, NIGHT, id, `user:${ownerId}`],
      )
      await accept(cash(id), staff(managerId))
      const paymentId = newId('py')
      await world.owner.query(
        `insert into restro.payments
           (id, tenant_id, venue_id, reservation_id, service_date, kind, state, handle_hash,
            amount_minor, currency, provider_kind, provider_account_ref, provider_payment_ref,
            settled_at, source, actor, job_id)
         values ($1, $2, $3, $4, $5, 'prepayment', 'released', $6, $7, 'EUR', 'sim-pay',
                 'acct_hidden', 'simpay_hidden', now(), 'restro', 'system', 'test-seed')`,
        [
          paymentId,
          world.tenantId,
          world.venueId,
          id,
          NIGHT,
          randomUUID().replaceAll('-', '').repeat(2),
          AMOUNT,
        ],
      )
      const wrote = (
        kind: string,
        toState: string | null,
        reason: string,
        details: Record<string, unknown> = {},
      ) =>
        world.owner.query(
          `insert into restro.log_entries
             (tenant_id, venue_id, service_date, kind, reservation_id, payment_id, to_state, reason,
              details, retention, source, actor, job_id)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, 'record', 'worker', 'system',
                   'test-seed')`,
          [
            world.tenantId,
            world.venueId,
            NIGHT,
            kind,
            id,
            paymentId,
            toState,
            reason,
            JSON.stringify(details),
          ],
        )
      await wrote('payment.not_ended', null, 'account_unrecorded', { providerKind: 'sim-pay' })
      await wrote('payment.team_told', 'held', 'not_moving', { stateReason: 'access_removed' })
      await wrote('reservation.prepayment', 'released', 'paid_cash')
      const read = await readReservationDetail(world.app, {
        tenantId: world.tenantId,
        venueId: world.venueId,
        actor: staff(managerId).actor,
        reservationId: id,
      })
      if (!read.ok || read.detail === null) throw new Error('detail not read')
      const { history } = read.detail
      const said = (kind: string) => history.filter((line) => line.kind === kind)
      expect(said('payment.not_ended')).toMatchObject([
        { reason: 'account_unrecorded', providerKind: 'sim-pay' },
      ])
      expect(said('payment.team_told')).toMatchObject([
        {
          toState: 'held',
          reason: 'not_moving',
          because: { reason: 'access_removed', pausedBy: null, by: null },
        },
      ])
      // Who took the cash is who recorded it, never Restro, which let the card go.
      expect(
        said('reservation.prepayment').find((line) => line.toState === 'released'),
      ).toMatchObject({
        providerKind: 'sim-pay',
        because: { reason: 'paid_cash', by: { kind: 'person', name: 'Waiter' } },
      })
      expect(JSON.stringify(history)).not.toMatch(new RegExp(`hidden|${paymentId}`))
    })

    it('keeps changing the amount the pay rule’s', async () => {
      const id = await pending('requested')
      expect(
        await run(
          {
            type: 'reservation.prepayment_amount',
            reservationId: id,
            amountMinor: 1500,
            providerMinimumMinor: 50,
          } as ServiceCommand,
          staff(managerId),
        ),
      ).toMatchObject({ status: 'refused', code: 'permission_denied' })
    })

    it('leaves the money to Paid in cash while the party is still to come', async () => {
      // (Waiting is a walk-in's: the queue, never a booking's prepayment.)
      for (const status of ['requested', 'reserved', 'seated']) {
        const id = await pending(status)
        expect(await run(record(id)), status).toMatchObject({
          status: 'refused',
          code: 'prepayment_pending',
        })
        expect(await prepay(id), status).toMatchObject({
          prepay_state: 'asked',
          prepay_method: null,
        })
      }
    })

    it('records money on a closed booking, which ends the pending prepayment (#669)', async () => {
      const id = await pending('no_show')
      // Still the pay rule's key: managing reservations is not enough to record money.
      expect(await run(record(id), staff(managerId))).toMatchObject({
        status: 'refused',
        code: 'permission_denied',
      })
      await accept(record(id, { amountMinor: 2500 }), staff(rulerId))
      expect(await prepay(id)).toMatchObject({
        prepay_state: 'none',
        prepay_method: 'cash',
        prepay_minor: '2500',
      })
      const logged = await lines(id, 'reservation.money')
      expect(logged.at(-1)).toMatchObject({
        to_state: 'recorded',
        details: { amountMinor: 2500, method: 'cash', endedPrepayState: 'asked' },
      })

      // It no longer reads pending: its life is taken, and Record money stays offered.
      const read = await readReservationDetail(world.app, {
        tenantId: world.tenantId,
        venueId: world.venueId,
        actor: staff(ownerId).actor,
        reservationId: id,
      })
      if (!read.ok || read.detail === null) throw new Error('detail not read')
      expect(read.detail.row.prepayment).toBe('taken')
      expect(read.detail.prepayment).toMatchObject({ state: 'cash', life: 'taken' })
      expect(read.detail.prepaymentOffers).toMatchObject({ cash: false, record: true })
    })

    it('records card or bank transfer on a cancelled or finished booking, and drops it from the filter', async () => {
      const night = async () => {
        const read = await readReservationNight(world.app, {
          tenantId: world.tenantId,
          venueId: world.venueId,
          actor: staff(ownerId).actor,
          now: NOW,
          day: NIGHT,
        })
        if (!read.ok) throw new Error(read.code)
        return read.night
      }
      const cancelled = await pending('cancelled')
      const finished = await pending('finished')
      const before = await night()
      const pendingOf = (id: string) => before.rows.find((one) => one.id === id)?.prepayment
      expect([pendingOf(cancelled), pendingOf(finished)]).toEqual(['pending', 'pending'])

      const detail = await readReservationDetail(world.app, {
        tenantId: world.tenantId,
        venueId: world.venueId,
        actor: staff(ownerId).actor,
        reservationId: finished,
      })
      if (!detail.ok || detail.detail === null) throw new Error('detail not read')
      expect(detail.detail.prepaymentOffers).toMatchObject({ cash: false, record: true })

      await accept(record(finished, { method: 'card' }))
      await accept(record(cancelled, { method: 'bank_transfer', returned: 'kept' }))
      expect(await prepay(finished)).toMatchObject({ prepay_state: 'none', prepay_method: 'card' })
      expect(await prepay(cancelled)).toMatchObject({
        prepay_state: 'none',
        prepay_method: 'bank_transfer',
      })
      const after = await night()
      expect(after.counts.prepayment).toBe(before.counts.prepayment - 2)
      expect(after.rows.find((one) => one.id === finished)?.prepayment).toBe('taken')
    })

    it('refuses a card still holding it, closed or not', async () => {
      for (const status of ['reserved', 'cancelled']) {
        const id = await pending(status, 'held')
        expect(await run(record(id)), status).toMatchObject({
          status: 'refused',
          code: 'prepayment_open',
        })
        expect(await prepay(id), status).toMatchObject({
          prepay_state: 'held',
          prepay_method: null,
        })
      }
    })

    describe('once Restro lost access to the payment account (D213)', () => {
      /** A booking in `prepayState` whose prepayment ended `ending`, its hold due `due`. */
      const ended = async (
        ending: 'not_charged' | 'outcome_unknown',
        prepayState = 'held',
        due: 'ahead' | 'past' = 'ahead',
      ) => {
        const id = await pending('requested', prepayState)
        const paymentId = `py_${randomUUID().replaceAll('-', '').slice(0, 22)}`
        const tokenHash = randomUUID().replaceAll('-', '').padEnd(64, '0')
        await world.owner.query(
          `insert into restro.payments
             (id, tenant_id, venue_id, reservation_id, service_date, kind, state, handle_hash,
              currency, amount_minor, provider_kind, capture_before, settled_at, retain_until,
              source, actor, job_id)
           values ($1, $2, $3, $4, $5, 'prepayment', $6, $7, 'EUR', $8, 'sim-pay', $9, $10, $10,
                   'restro', 'system', 'test-seed')`,
          [
            paymentId,
            world.tenantId,
            world.venueId,
            id,
            NIGHT,
            ending,
            randomUUID().replaceAll('-', '').padEnd(64, '0'),
            AMOUNT,
            new Date(NOW.getTime() + (due === 'ahead' ? 1 : -1) * 3_600_000),
            NOW,
          ],
        )
        await world.owner.query(
          'update restro.reservations set prepay_payment_id = $2, guest_token_hash = $3 where id = $1',
          [id, paymentId, tokenHash],
        )
        return { id, paymentId, tokenHash }
      }
      const amount = (id: string) =>
        ({
          type: 'reservation.prepayment_amount',
          reservationId: id,
          amountMinor: 1500,
          providerMinimumMinor: 50,
        }) as ServiceCommand
      const close = (id: string) =>
        ({ type: 'reservation.prepayment_close_unresolved', reservationId: id }) as ServiceCommand
      const guestPay = (tokenHash: string) =>
        run(
          {
            type: 'reservation.guest_pay',
            actionId: randomUUID(),
            tokenHash,
            handleHash: randomUUID().replaceAll('-', '').padEnd(64, '0'),
          } as ServiceCommand,
          {
            tenantId: world.tenantId,
            venueId: world.venueId,
            origin: 'guest',
            actor: { kind: 'guest' },
            jobId: `guest-${randomUUID()}`,
            via: 'guest_page',
            now: NOW,
          },
        )
      const stateOf = async (paymentId: string) =>
        (
          await world.owner.query<{ state: string }>(
            'select state from restro.payments where id = $1',
            [paymentId],
          )
        ).rows[0]?.state
      /** Records that the booking's capture is to be taken, as Confirm does. */
      const makeDue = async (booking: { readonly id: string; readonly paymentId: string }) => {
        await world.owner.query(
          `insert into restro.log_entries
             (tenant_id, venue_id, at, service_date, kind, reservation_id, payment_id, to_state,
              details, retention, source, actor, job_id)
           values ($1, $2, $3, $4, 'reservation.prepayment', $5, $6, 'due', '{}'::jsonb, 'night',
                   'restro', 'system', 'test-seed')`,
          [world.tenantId, world.venueId, NOW, NIGHT, booking.id, booking.paymentId],
        )
      }
      /** The usual way there: Reserved, its capture made due by Confirm, then the access lost. */
      const endedAfterConfirm = async (ending: 'not_charged' | 'outcome_unknown') => {
        const booking = await ended(ending)
        await world.owner.query(
          "update restro.reservations set status = 'reserved' where id = $1",
          [booking.id],
        )
        await makeDue(booking)
        return booking
      }
      const worker = (): ServiceContext => ({
        tenantId: world.tenantId,
        venueId: world.venueId,
        origin: 'worker',
        actor: { kind: 'system' },
        jobId: `late-${randomUUID()}`,
        now: NOW,
      })
      /** The provider's answer to the capture of a payment that had already ended. */
      const step = (paymentId: string, outcome: 'done' | 'refused') =>
        accept(
          {
            type: 'payment.step',
            paymentId,
            step: 'capture',
            outcome,
            answer: outcome === 'done' ? null : 'card_declined',
            idempotencyKey: `restro:${paymentId}:capture`,
          } as ServiceCommand,
          worker(),
        )
      const chargedLate = (paymentId: string) => step(paymentId, 'done')
      /** The payment's whole row: what no act on the booking may touch. */
      const paymentRow = async (paymentId: string) =>
        (await world.owner.query('select * from restro.payments where id = $1', [paymentId]))
          .rows[0]
      const sheet = async (id: string) => {
        const answer = await readReservationDetail(world.app, {
          tenantId: world.tenantId,
          venueId: world.venueId,
          actor: staff(ownerId).actor,
          reservationId: id,
          now: NOW,
        })
        if (!answer.ok || answer.detail === null) throw new Error('detail not read')
        return answer.detail
      }
      const read = async (id: string) => (await sheet(id)).prepayment

      it('refuses all four staff commands and the guest’s own pay step on an unknown outcome', async () => {
        const { id, paymentId, tokenHash } = await ended('outcome_unknown')
        const refusal = { status: 'refused', code: 'prepayment_unknown' }
        for (const command of [link(id), cash(id), amount(id), close(id)]) {
          expect(await run(command), command.type).toMatchObject(refusal)
        }
        expect(await guestPay(tokenHash)).toMatchObject(refusal)
        expect(await prepay(id)).toEqual({
          prepay_state: 'held',
          prepay_method: null,
          prepay_minor: String(AMOUNT),
        })
        expect(await stateOf(paymentId)).toBe('outcome_unknown')
      })

      it('changes and closes nothing on a payment never charged, and may ask again', async () => {
        const { id, paymentId, tokenHash } = await ended('not_charged')
        const refusal = { status: 'refused', code: 'prepayment_not_charged' }
        for (const command of [amount(id), close(id)]) {
          expect(await run(command), command.type).toMatchObject(refusal)
        }
        // Nobody asked again yet: there is nothing for the guest to pay.
        expect(await guestPay(tokenHash)).toMatchObject({
          status: 'refused',
          code: 'prepayment_not_asked',
        })
        expect(await prepay(id)).toMatchObject({ prepay_state: 'held', prepay_minor: '2000' })
        await accept(link(id))
        expect(await prepay(id)).toMatchObject({ prepay_state: 'asked' })
        // Pending again: the amount changes as it does after one that was not taken.
        await accept(amount(id))
        expect(await prepay(id)).toMatchObject({ prepay_minor: '1500' })
        expect(await run(close(id))).toMatchObject(refusal)
        expect(await stateOf(paymentId)).toBe('not_charged')

        const other = await ended('not_charged')
        await accept(cash(other.id))
        expect(await prepay(other.id)).toMatchObject({
          prepay_state: 'none',
          prepay_method: 'cash',
        })
      })

      // The provider's answer after the ending: the card was charged, so nobody may ask again.
      it('asks for no second payment once the provider says the card was charged', async () => {
        const first = await ended('not_charged')
        await chargedLate(first.paymentId)
        expect(await actorOf(first.id, 'payment.late_answer', 'charged')).toHaveLength(1)
        const second = await ended('not_charged')
        const sent = link(second.id) as ServiceCommand & { readonly tokenHash: string }
        await accept(sent)
        await chargedLate(second.paymentId)
        expect({
          'link, never sent': (await run(link(first.id))).status,
          'cash, no link sent': (await run(cash(first.id))).status,
          'pay step of a link sent before': (await guestPay(sent.tokenHash)).status,
          'cash after a link sent before': (await run(cash(second.id))).status,
        }).toEqual({
          'link, never sent': 'refused',
          'cash, no link sent': 'refused',
          'pay step of a link sent before': 'refused',
          'cash after a link sent before': 'refused',
        })
      })

      describe('charged after all (#1290)', () => {
        const LATE = { status: 'refused', code: 'prepayment_charged_late' }
        const late = async (ending: 'not_charged' | 'outcome_unknown') => {
          const booking = await ended(ending)
          await chargedLate(booking.paymentId)
          return booking
        }
        /** The provider's reading of the charge, with one refund of it. */
        const readsRefund = async (paymentId: string, over: object = {}) => {
          const ref = `simpay_${paymentId}`
          await world.owner.query(
            'update restro.payments set provider_payment_ref = $2 where id = $1',
            [paymentId, ref],
          )
          const refund = { ref: `re_${paymentId}`, amountMinor: AMOUNT, failed: false }
          await run(
            {
              type: 'payment.observe',
              paymentId,
              providerKind: 'sim-pay',
              providerPaymentRef: ref,
              capturedMinor: AMOUNT,
              refunds: [{ ...refund, pending: false, ...over }],
              dispute: null,
            } as ServiceCommand,
            worker(),
          )
        }
        /** Every alert of that payment, oldest first, as it was raised. */
        const alertsOf = async (paymentId: string) =>
          (
            await world.owner.query<{ id: string; open: boolean; details: object }>(
              `select id, done_at is null as open, details from restro.alerts
                where subject_id = $1 and kind = 'payment_check_failed' order by raised_at, id`,
              [paymentId],
            )
          ).rows
        /** What Tonight is given to say of that payment's open alert. */
        const saidOnTonight = async (paymentId: string) => {
          const tonight = await readTonight(world.app, {
            tenantId: world.tenantId,
            venueId: world.venueId,
            actor: staff(ownerId).actor,
            now: NOW,
          })
          if (!tonight.ok) throw new Error('no Tonight')
          return tonight.tonight.alerts.find((alert) => alert.subjectId === paymentId)
        }

        it.each(['not_charged', 'outcome_unknown'] as const)(
          'ended %s: the sheet says so, and nobody can ask for the prepayment again',
          async (ending) => {
            const { id, paymentId } = await late(ending)
            expect(await read(id)).toMatchObject({ state: 'charged_late', life: 'charged_late' })
            for (const command of [link(id), cash(id), amount(id)]) {
              expect(await run(command), command.type).toMatchObject(LATE)
            }
            expect(await stateOf(paymentId)).toBe(ending)
            expect((await prepay(id))?.prepay_method).toBeNull()
          },
        )

        it.each(['not_charged', 'outcome_unknown'] as const)(
          'ended %s: what staff record by hand ends it, as no second payment',
          async (ending) => {
            const { id, paymentId } = await late(ending)
            await accept(record(id, { method: 'card' }))
            expect(await prepay(id)).toMatchObject({ prepay_method: 'card', prepay_minor: '2000' })
            expect(await read(id)).toMatchObject({ life: 'taken' })
            expect((await sheet(id)).prepaymentLate).toBeNull()
            expect(await saidOnTonight(paymentId)).toMatchObject({ checkFailed: 'booking' })
          },
        )

        it('is recorded by hand too where a new link was sent before, which then asks no more', async () => {
          const { id, paymentId } = await ended('not_charged')
          const sent = link(id) as ServiceCommand & { readonly tokenHash: string }
          await accept(sent)
          await chargedLate(paymentId)
          expect(await read(id)).toMatchObject({ state: 'charged_late', life: 'charged_late' })
          expect(await guestPay(sent.tokenHash)).toMatchObject(LATE)
          await accept(record(id, { method: 'card' }))
          // As "Paid in cash" ends an asked prepayment: nothing is asked, the money is recorded.
          expect(await read(id)).toBeNull()
          expect(await prepay(id)).toMatchObject({ prepay_method: 'card', prepay_state: 'none' })
          expect((await guestPay(sent.tokenHash)).status).toBe('refused')
        })

        it('is raised once, naming the provider and the booking’s night, and no money or guest', async () => {
          const { id, paymentId } = await ended('not_charged')
          expect(await alertsOf(paymentId)).toEqual([])
          await chargedLate(paymentId)
          await chargedLate(paymentId)
          await readsRefund(paymentId, { failed: true })
          const raised = await alertsOf(paymentId)
          expect(raised).toMatchObject([{ open: true }])
          expect(raised[0]?.details).toMatchObject({
            reservationId: id,
            paymentDate: NIGHT,
            providerKind: 'sim-pay',
          })
          expect(JSON.stringify(raised)).not.toMatch(/guest|phone|email/i)
          expect(await saidOnTonight(paymentId)).toMatchObject({
            checkFailed: 'booking',
            lateProviderKind: 'sim-pay',
          })
          // Whoever works the floor can't put it away; who may follow up payments can, for good.
          const alertId = raised[0]?.id
          const done = { type: 'alert.done', alertId } as ServiceCommand
          expect(await run(done, staff(hostessId))).toMatchObject({ code: 'permission_denied' })
          await accept(done)
          await chargedLate(paymentId)
          expect(await alertsOf(paymentId)).toMatchObject([{ open: false }])
        })

        it.each([
          ['not_charged', 'cash'],
          ['not_charged', 'card'],
          ['outcome_unknown', 'cash'],
        ] as const)(
          'ended %s and paid by %s before: paid twice, and nothing is undone',
          async (ending, method) => {
            const { id, paymentId } = await ended(ending)
            await accept(record(id, { method }))
            const before = [await money(id), await paymentRow(paymentId)]
            await chargedLate(paymentId)
            expect([await money(id), await paymentRow(paymentId)]).toEqual(before)
            expect(await alertsOf(paymentId)).toHaveLength(1)
            expect(await saidOnTonight(paymentId)).toMatchObject({ checkFailed: 'booking_twice' })
            const detail = await sheet(id)
            expect(detail.prepayment).toMatchObject({ life: 'taken' })
            expect(detail.prepaymentLate).toBe('charged_too')
          },
        )

        // What staff recorded while the end was not known is this very charge, found at the provider.
        it('is no second payment where staff had recorded that very charge before', async () => {
          const { id, paymentId } = await ended('outcome_unknown')
          await accept(record(id, { method: 'card' }))
          await chargedLate(paymentId)
          expect(await saidOnTonight(paymentId)).toMatchObject({ checkFailed: 'booking' })
          expect((await sheet(id)).prepaymentLate).toBeNull()
        })

        it('opens the link and cash again only once the whole charge is given back', async () => {
          const { id, paymentId } = await late('not_charged')
          for (const over of [{ amountMinor: 1999 }, { pending: true }, { failed: true }]) {
            await readsRefund(paymentId, over)
            expect(await run(link(id)), JSON.stringify(over)).toMatchObject(LATE)
            expect(await alertsOf(paymentId)).toMatchObject([{ open: true }])
          }
          await readsRefund(paymentId)
          expect(await alertsOf(paymentId)).toMatchObject([{ open: false }])
          expect(await read(id)).toMatchObject({ state: 'released', life: 'released' })
          // That refund fails after all: refused again, until the next one.
          await readsRefund(paymentId, { failed: true })
          expect(await run(cash(id))).toMatchObject(LATE)
          await readsRefund(paymentId)
          await accept(link(id))
          expect(await read(id)).toMatchObject({ state: 'asked', life: 'pending' })
        })

        it('says what to do where the booking was deleted before', async () => {
          const { id, paymentId } = await ended('not_charged')
          await accept({ type: 'reservation.delete', reservationId: id } as ServiceCommand)
          await chargedLate(paymentId)
          expect(await alertsOf(paymentId)).toHaveLength(1)
          expect(await saidOnTonight(paymentId)).toMatchObject({ checkFailed: 'booking_deleted' })
        })

        it('tells the sheet of one that ended unknown and was not charged, still asking nobody', async () => {
          const { id, paymentId } = await ended('outcome_unknown')
          expect((await sheet(id)).prepaymentLate).toBeNull()
          await step(paymentId, 'refused')
          const detail = await sheet(id)
          expect(detail.prepayment).toMatchObject({ state: 'outcome_unknown', life: 'unknown' })
          expect(detail.prepaymentLate).toBe('not_charged')
          expect(await alertsOf(paymentId)).toEqual([])
          expect(await run(link(id))).toMatchObject({ code: 'prepayment_unknown' })
        })

        it('is read for a whole night in as many statements as one booking needs', async () => {
          const counted = async () => {
            const spy = vi.spyOn(pg.Client.prototype, 'query')
            try {
              const night = await readReservationNight(world.app, {
                tenantId: world.tenantId,
                venueId: world.venueId,
                actor: staff(ownerId).actor,
                day: NIGHT,
                now: NOW,
              })
              expect(night.ok).toBe(true)
              return spy.mock.calls.length
            } finally {
              spy.mockRestore()
            }
          }
          await late('not_charged')
          const before = await counted()
          for (const ending of ['not_charged', 'outcome_unknown'] as const) await late(ending)
          expect(await counted()).toBe(before)
        })
      })

      it('takes what a person found in the old account by hand, the sheet still naming the ending', async () => {
        const { id } = await ended('outcome_unknown')
        await accept(record(id, { method: 'card' }))
        expect(await prepay(id)).toMatchObject({ prepay_method: 'card', prepay_minor: '2000' })
        expect(await read(id)).toMatchObject({ state: 'outcome_unknown', life: 'taken' })
      })

      it('names each ending on the sheet, before and after the hold’s deadline', async () => {
        for (const due of ['ahead', 'past'] as const) {
          expect(await read((await ended('not_charged', 'held', due)).id), due).toMatchObject({
            state: 'not_charged',
            life: 'released',
            closableAt: null,
          })
          expect(await read((await ended('outcome_unknown', 'held', due)).id), due).toMatchObject({
            state: 'outcome_unknown',
            life: 'unknown',
            closableAt: null,
          })
        }
      })

      describe.each(['not_charged', 'outcome_unknown'] as const)(
        'ended %s after Confirm made its capture due',
        (ending) => {
          it('is no money: the sheet shows no money line', async () => {
            const { id } = await endedAfterConfirm(ending)
            const row = await withTenant(world.app, world.tenantId, async (tx) => {
              const [found] = await tx.select().from(reservations).where(eq(reservations.id, id))
              if (found === undefined) throw new Error('no reservation')
              // The premise: without the ending, this capture is due and the money counts.
              expect(await prepaymentCaptureDue(tx, id, found.prepayPaymentId ?? '')).toBe(true)
              return { found, money: await readMoney(tx, found) }
            })
            expect(row.found.prepayState).toBe('held')
            expect(row.money).toBeNull()
            const detail = await sheet(id)
            expect(detail.money).toBeNull()
            expect(detail.prepayment).toMatchObject({ state: ending })
          })

          it.each([
            [{ type: 'reservation.cancel' }, { status: 'cancelled' }],
            [{ type: 'reservation.set_status', status: 'cancelled' }, { status: 'cancelled' }],
            [{ type: 'reservation.delete' }, { deleted: true }],
          ])('goes through $type without the money question', async (command, after) => {
            const { id, paymentId } = await endedAfterConfirm(ending)
            const before = await paymentRow(paymentId)
            expect(await run({ ...command, reservationId: id } as ServiceCommand)).toMatchObject({
              status: 'accepted',
            })
            expect(await money(id)).toMatchObject(after)
            expect(await lines(id, 'reservation.money')).toEqual([])
            expect(await paymentRow(paymentId)).toEqual(before)
          })

          it('counts what a person found and recorded, and then a cancel asks about it', async () => {
            const { id, paymentId } = await endedAfterConfirm(ending)
            const before = await paymentRow(paymentId)
            await accept(record(id, { method: 'card' }))
            expect((await sheet(id)).money).toMatchObject({
              amountMinor: AMOUNT,
              method: 'card',
              returned: 'none',
              taking: false,
            })
            expect(await run({ type: 'reservation.cancel', reservationId: id })).toMatchObject({
              status: 'refused',
              code: 'money_unanswered',
            })
            expect(await paymentRow(paymentId)).toEqual(before)
          })

          it('leaves the ended payment as it is at a no-show, a moved hour and a copy to another night', async () => {
            const noShow = await endedAfterConfirm(ending)
            const moved = await endedAfterConfirm(ending)
            const before = {
              noShow: await paymentRow(noShow.paymentId),
              moved: await paymentRow(moved.paymentId),
            }
            await accept({
              type: 'reservation.set_status',
              reservationId: noShow.id,
              status: 'no_show',
            })
            await accept({
              type: 'reservation.edit',
              reservationId: moved.id,
              startsAt: '2026-10-23T21:00:00.000Z',
            } as ServiceCommand)
            const { reservationId: copy } = await accept({
              type: 'reservation.copy',
              reservationId: moved.id,
              serviceDate: '2026-10-30',
              startsAt: '2026-10-30T20:00:00.000Z',
            } as ServiceCommand)

            expect(await money(noShow.id)).toMatchObject({ status: 'no_show', prepay_method: null })
            expect(await money(moved.id)).toMatchObject({ status: 'reserved', prepay_method: null })
            // The new night's booking starts with no prepayment of its own.
            expect(await prepay(copy as string)).toMatchObject({
              prepay_state: 'none',
              prepay_method: null,
            })
            expect(await paymentRow(noShow.paymentId)).toEqual(before.noShow)
            expect(await paymentRow(moved.paymentId)).toEqual(before.moved)
          })
        },
      )

      describe('while its capture has no answer (#1290)', () => {
        /** What the payment keeps of one kind: its own entries, in the order they were written. */
        const traceOf = async (payment: string, kind: string) =>
          (
            await world.owner.query(
              `select reason, to_state as state, reservation_id as reservation, details, retention
                 from restro.log_entries where payment_id = $1 and kind = $2 order by seq`,
              [payment, kind],
            )
          ).rows
        const asWorker = (command: ServiceCommand) =>
          accept(command, {
            tenantId: world.tenantId,
            venueId: world.venueId,
            origin: 'worker',
            actor: { kind: 'system' },
            jobId: `account-${randomUUID()}`,
            now: NOW,
          })
        const accountRow = async () =>
          (
            await world.owner.query<{ account_ref: string; state: string; checks: unknown }>(
              'select account_ref, state, checks from restro.payment_accounts where venue_id = $1',
              [world.venueId],
            )
          ).rows[0]
        /**
         * A reserved booking whose card is held and still open, its deadline two months before the
         * database's clock (the 7 days are read from that) or an hour ahead of `NOW`. Its capture
         * was asked for once with no answer, unless `captured` is false.
         */
        const open = async (over: { captured?: boolean; ahead?: boolean } = {}) => {
          const booking = await ended('outcome_unknown', 'held', over.ahead ? 'ahead' : 'past')
          await world.owner.query(
            "update restro.reservations set status = 'reserved' where id = $1",
            [booking.id],
          )
          await world.owner.query(
            `update restro.payments
                set state = 'held', settled_at = null, provider_account_ref = $2 where id = $1`,
            [booking.paymentId, (await accountRow())?.account_ref],
          )
          if (over.captured !== false) {
            await world.owner.query(
              `insert into restro.payment_steps
                 (tenant_id, venue_id, payment_id, step, outcome, answer, source, actor, job_id)
               values ($1, $2, $3, 'capture', 'attempting', null, 'restro', 'system', 'test-seed'),
                      ($1, $2, $3, 'capture', 'unknown', 'timeout', 'restro', 'system', 'test-seed')`,
              [world.tenantId, world.venueId, booking.paymentId],
            )
          }
          return booking
        }
        const closed = async () => {
          const booking = await open()
          await accept(close(booking.id))
          expect(await paymentRow(booking.paymentId)).toMatchObject({
            state: 'unconfirmed',
            reason: 'closed_unresolved',
          })
          return booking
        }
        const offers = async (id: string) => (await sheet(id)).prepaymentOffers
        const unknown = { status: 'refused', code: 'prepayment_unknown' }

        it('sends no payment link once it is closed as unresolved', async () => {
          const { id } = await closed()
          expect(await run(link(id))).toMatchObject(unknown)
          expect(await offers(id)).toMatchObject({ link: false, confirmLink: false })
        })

        it('takes no payment from the guest once it is closed as unresolved', async () => {
          const { tokenHash } = await closed()
          expect(await guestPay(tokenHash)).toMatchObject(unknown)
        })

        it('is not marked paid in cash once it is closed as unresolved', async () => {
          const { id } = await closed()
          expect(await run(cash(id))).toMatchObject(unknown)
          expect(await offers(id)).toMatchObject({ cash: false })
        })

        it('takes what a person found once it is closed as unresolved, and then reads taken', async () => {
          const { id } = await closed()
          expect(await read(id)).toMatchObject({ life: 'unknown' })
          expect(await offers(id)).toMatchObject({ record: true })
          await accept(record(id, { method: 'card' }))
          expect(await read(id)).toMatchObject({ life: 'taken' })
        })

        it('is no money once it is closed as unresolved, and a cancel asks nothing about it', async () => {
          const booking = await open()
          await makeDue(booking)
          // The premise: until it is closed, a capture that is due counts as money being taken.
          expect((await sheet(booking.id)).money).toMatchObject({ taking: true })
          await accept(close(booking.id))
          expect((await sheet(booking.id)).money).toBeNull()
          await accept({ type: 'reservation.cancel', reservationId: booking.id } as ServiceCommand)
          expect(await lines(booking.id, 'reservation.money')).toEqual([])
        })

        it('offers no link and no cash past its deadline while it is not settled', async () => {
          const { id, tokenHash } = await open({ captured: false })
          expect(await offers(id)).toMatchObject({ link: false, cash: false, confirmLink: false })
          for (const command of [link(id), cash(id)]) {
            expect(await run(command), command.type).toMatchObject({
              status: 'refused',
              code: 'prepayment_checking',
            })
          }
          expect(await guestPay(tokenHash)).toMatchObject({ status: 'refused' })
          expect(await read(id)).toMatchObject({ life: 'checking' })
          expect(await run(record(id))).toMatchObject({ code: 'prepayment_open' })
        })

        // What the sheet says and what a refused link or cash says are one answer (#1290).
        it('reads a refused capture past its deadline as being checked, until the hold is let go', async () => {
          const { id, paymentId } = await open({ captured: false })
          await world.owner.query(
            `update restro.payments set state = 'cancelling', reason = 'not_taken_access_lost'
              where id = $1`,
            [paymentId],
          )
          expect(await run(link(id))).toMatchObject({ code: 'prepayment_checking' })
          expect(await read(id)).toMatchObject({ state: 'checking', life: 'checking' })
          await asWorker({
            type: 'prepayment.settle',
            paymentId,
            from: 'cancelling',
            reason: 'not_taken_access_lost',
          } as ServiceCommand)
          expect(await read(id)).toMatchObject({ state: 'not_taken' })
        })

        it('offers the link again for a hold let go with the provider’s answer', async () => {
          const { id, paymentId } = await open({ captured: false })
          await world.owner.query(
            "update restro.payments set state = 'cancelling', reason = 'declined' where id = $1",
            [paymentId],
          )
          await asWorker({
            type: 'prepayment.settle',
            paymentId,
            from: 'cancelling',
            reason: 'declined',
          } as ServiceCommand)
          expect(await read(id)).toMatchObject({ life: 'released' })
          expect(await offers(id)).toMatchObject({ link: true, cash: true })
          await accept(link(id))
        })

        it('ends unknown at once where the venue removed Restro from its account', async () => {
          const { id, paymentId, tokenHash } = await open({ ahead: true })
          const account = await accountRow()
          let gone: Awaited<ReturnType<typeof asWorker>>
          try {
            await asWorker({
              type: 'payment_account.lost',
              accountRef: account?.account_ref,
            } as ServiceCommand)
            gone = await asWorker({ type: 'prepayment.account_gone', paymentId } as ServiceCommand)
          } finally {
            // The venue's account is back as it was: nothing below is refused for its absence.
            await world.owner.query(
              'update restro.payment_accounts set state = $2, checks = $3::jsonb where venue_id = $1',
              [world.venueId, account?.state, JSON.stringify(account?.checks)],
            )
          }
          expect(gone).toMatchObject({ state: 'outcome_unknown', changed: true })
          expect(await paymentRow(paymentId)).toMatchObject({
            state: 'outcome_unknown',
            reason: 'access_removed',
            settled_at: expect.any(Date),
          })
          for (const command of [link(id), cash(id)]) {
            expect(await run(command), command.type).toMatchObject(unknown)
          }
          expect(await guestPay(tokenHash)).toMatchObject(unknown)
          expect(await read(id)).toMatchObject({ state: 'outcome_unknown', life: 'unknown' })
          await accept(record(id, { method: 'card' }))
          expect(await read(id)).toMatchObject({ life: 'taken' })
        })

        it('stays open for its 7 days where no removal is recorded', async () => {
          const { id, paymentId } = await open()
          const context: ServiceContext = {
            tenantId: world.tenantId,
            venueId: world.venueId,
            origin: 'worker',
            actor: { kind: 'system' },
            jobId: `account-${randomUUID()}`,
            now: NOW,
          }
          const gone = { type: 'prepayment.account_gone', paymentId } as ServiceCommand
          const notEnded = {
            status: 'accepted',
            details: { state: 'held', changed: false, notEnded: 'capture_unanswered' },
          }
          // The payment keeps why, once, and nothing else about it changes (#1290).
          for (const answer of await Promise.all([run(gone, context), run(gone, context)])) {
            expect(answer).toMatchObject(notEnded)
          }
          expect(await run(gone, context)).toMatchObject(notEnded)
          expect(await traceOf(paymentId, 'payment.not_ended')).toMatchObject([
            { reason: 'capture_unanswered', reservation: id, retention: 'record' },
          ])
          expect(await stateOf(paymentId)).toBe('held')
          // Restro's team is told that it is not moving on: the booking's payment says where it stands.
          const stuck = { type: 'prepayment.stuck', paymentId } as ServiceCommand
          await world.owner.query(
            "update restro.payments set capture_before = now() - interval '1 hour' where id = $1",
            [paymentId],
          )
          expect(await run(stuck, context)).toMatchObject({ details: { changed: true } })
          expect(await run(stuck, context)).toMatchObject({ details: { changed: false } })
          expect(await traceOf(paymentId, 'payment.team_told')).toMatchObject([
            {
              reason: 'not_moving',
              state: 'held',
              reservation: id,
              retention: 'record',
              details: { lastCall: 'capture', lastAnswer: 'timeout' },
            },
          ])
          const alert = await world.owner.query<{ details: Record<string, unknown> }>(
            "select details from restro.alerts where subject_id = $1 and kind = 'payment_stuck'",
            [paymentId],
          )
          expect(alert.rows).toMatchObject([
            { details: { reservationId: id, lastCall: 'capture', lastAnswer: 'timeout' } },
          ])
          // Six days past its deadline it can't be closed; two months past, it can.
          const past = (days: number) =>
            world.owner.query(
              `update restro.payments
                  set capture_before = now() - make_interval(days => $2::int) where id = $1`,
              [paymentId, days],
            )
          await past(6)
          expect(await run(close(id))).toMatchObject({ code: 'prepayment_not_overdue' })
          await past(8)
          await accept(close(id))
        })
      })
    })

    it('re-rolls the closed night it was booked for (D144)', async () => {
      const id = await pending('no_show', 'asked', true)
      const totals = async () =>
        (
          await world.owner.query<{ totals: Record<string, number> }>(
            'select totals from restro.service_days where venue_id = $1 and service_date = $2',
            [world.venueId, CLOSED_NIGHT],
          )
        ).rows[0]?.totals
      expect(await totals()).toEqual({})
      await accept(record(id))
      expect(await totals()).toMatchObject({
        resPrepayAsked: 1,
        resPrepayTaken: 1,
        resPrepayMinor: AMOUNT,
      })
    })
  })
})
