// The prepaid party's reserve on a real Postgres, as the restro_app role (D180, #648). Maria's
// party prepaid 200.00 and sits on two linked tables: no payment from a phone may leave the party's
// open lines, on both tables, worth less than the credit, one line at a time included; the phone
// sees the credit's amount and nothing that names the party; a credit that changed since the phone
// looked is `bill_changed`; Tonight's "Deducted in the POS" writes the Log with who said it and
// leaves the reserve standing; another venue can neither log a deduction on this party nor lend
// this table its credit; and a prepaid booking whose table is open without Arrived is flagged.
// Skipped without a database.
import { randomUUID } from 'node:crypto'

import { withTenant } from '@restro/db'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { hasDatabase, testSlug } from '../../apply/test-database'
import { type Id, newId } from '../../ids'
import { DEFAULT_ORDERING_SETTINGS } from '../../ordering-settings'
import { hashTableCode } from '../../qr'
import { serviceDate as serviceDateOf } from '../../service-day'
import { prepareVenue } from '../../testing/prepare-venue'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { applyService } from '../apply-service'
import type { ServiceActor, ServiceContext } from '../context'
import { forgetGuestCodes, type GuestTableState, guestAct, guestState } from '../guest'
import { GUEST_LIMITS, type GuestLimit, GuestLimiter, type GuestLimitName } from '../guest-limits'
import type { ServiceCommand } from '../index'
import { creditOf, prepaidNotArrivedAtTables } from './prepaid-credit'
import { seatedPartiesAtTables } from './seated-parties'

const KEY = 'prepaid-reserve-test-key-'.padEnd(48, 'x')
const ACCOUNT = `acct_${randomUUID().replaceAll('-', '')}`
const LOOSE = Object.fromEntries(
  Object.entries(GUEST_LIMITS).map(([name, limit]) => [name, { ...limit, max: 10_000 }]),
) as Record<GuestLimitName, GuestLimit>

type BillLine = NonNullable<GuestTableState['bill']>['parts'][number]['lines'][number]

describe.skipIf(!hasDatabase)("a prepaid party's reserve (as the restro_app role)", () => {
  let world: ServiceWorld
  let ownerId: string
  let today: string
  let code: string
  const integrationId = newId('in')
  const limiter = new GuestLimiter(LOOSE)
  const spots = new Map<string, string>()

  const staff = (venueId: string = world.venueId): ServiceContext => ({
    tenantId: world.tenantId,
    venueId,
    origin: 'staff',
    actor: {
      kind: 'user',
      userId: ownerId,
      sessionId: `sess-${randomUUID()}`,
    } satisfies ServiceActor,
    jobId: `req-${randomUUID()}`,
    signedInAt: new Date(),
  })
  const run = async (command: ServiceCommand, context: ServiceContext = staff()) =>
    (await applyService(world.app, command, context)).result
  async function accept(command: ServiceCommand): Promise<Record<string, unknown>> {
    const result = await run(command)
    if (result.status !== 'accepted') {
      throw new Error(`${command.type} refused: ${result.code} ${JSON.stringify(result.details)}`)
    }
    return result.details
  }

  const tableOf = (name: string) => world.tables[Number(name.slice(1)) - 1] as Id<'tb'>
  const spotIds = (...names: string[]) => names.map((name) => spots.get(name) as Id<'sp'>)

  /** A booking on `names`, with `prepaidMinor` paid in cash, recorded by hand. */
  const booked = async (names: readonly string[], prepaidMinor: number | null) => {
    const id = (
      await accept({
        type: 'reservation.create',
        serviceDate: today,
        startsAt: new Date().toISOString(),
        kind: 'booking',
        status: 'reserved',
        partySize: 6,
        guestName: `Maria ${randomUUID().slice(0, 6)}`,
        phone: `+35988${Math.floor(1_000_000 + Math.random() * 8_999_999)}`,
        spotIds: spotIds(...names),
      } as ServiceCommand)
    ).reservationId as Id<'rv'>
    if (prepaidMinor !== null) {
      await accept({
        type: 'reservation.record_money',
        reservationId: id,
        amountMinor: prepaidMinor,
        method: 'cash',
      } as ServiceCommand)
    }
    return id
  }
  /** The booking above, marked Arrived: its sittings open (D137). */
  const seated = async (names: readonly string[], prepaidMinor: number | null) => {
    const id = await booked(names, prepaidMinor)
    await accept({ type: 'reservation.arrive', reservationId: id } as ServiceCommand)
    return id
  }

  /** A reading of the table's POS bill, by the worker: one bill of these lines. */
  const record = async (name: string, amounts: readonly number[]) => {
    const pos = `B-${name}`
    const { result } = await applyService(
      world.app,
      {
        type: 'reading.record',
        tableId: tableOf(name),
        reading: {
          complete: true,
          currency: 'EUR',
          bills: [
            {
              pos,
              totalMinor: amounts.reduce((sum, amount) => sum + amount, 0),
              paidMinor: 0,
              openedAt: '2026-11-30T20:00:00.000Z',
              openedByRestro: false,
              paymentInFlight: false,
              lines: amounts.map((amountMinor, index) => ({
                pos: `${pos}-${index + 1}`,
                itemPos: null,
                posName: `POS name ${name} ${index + 1}`,
                quantity: '1',
                amountMinor,
                enteredBy: 'staff',
                enteredAt: null,
                restroRef: null,
              })),
            },
          ],
        },
      } as never,
      {
        tenantId: world.tenantId,
        venueId: world.venueId,
        origin: 'worker',
        actor: { kind: 'integration', integrationId },
        jobId: `table-read-${randomUUID()}`,
      },
      { billIdKey: KEY },
    )
    if (result.status !== 'accepted') throw new Error(`refused: ${JSON.stringify(result)}`)
  }

  /** The phone's code on `name`'s table. */
  const codeOn = async (name: string) => {
    forgetGuestCodes()
    code = `code${randomUUID().replaceAll('-', '')}`
    await world.owner.query(
      'update restro.tables set qr_token = $2, qr_code_hash = $3 where id = $1',
      [tableOf(name), code, await hashTableCode(code)],
    )
  }

  async function phoneState(): Promise<GuestTableState> {
    const read = await guestState(world.app, { code, view: 'bill', limiter })
    if (!read.ok || read.answer.unchanged) throw new Error('no table state')
    return read.answer
  }

  /** A `pay.start` of the own table's lines of these amounts, with the credit the phone saw. */
  async function pay(amounts: readonly number[] | 'whole', prepaidMinor?: number) {
    const state = await phoneState()
    const shown = state.bill?.parts.flatMap((part) => part.lines) ?? []
    const left = [...shown]
    const picked: BillLine[] =
      amounts === 'whole'
        ? shown
        : amounts.map((amount) => {
            const index = left.findIndex((line) => line.amountMinor === amount)
            const [line] = left.splice(index, 1)
            if (line === undefined) throw new Error(`no line of ${amount}`)
            return line
          })
    const answer = await guestAct(world.app, {
      code,
      command: {
        actionId: randomUUID(),
        type: 'pay.start',
        pick:
          amounts === 'whole'
            ? { kind: 'whole' }
            : {
                kind: 'lines',
                lines: picked.map((line) => ({ lineId: line.id, quantity: line.quantity })),
              },
        seen: picked.map((line) => ({
          lineId: line.id,
          quantity: line.quantity,
          amountMinor: line.amountMinor,
        })),
        tipMinor: null,
        tipPercent: null,
        prepaidMinor: prepaidMinor ?? state.bill?.prepaidMinor ?? 0,
      } as never,
      ageMs: 50,
      view: 'bill',
      phone: randomUUID(),
      limiter,
      check: { humanToken: 'XXXX.DUMMY.TOKEN.XXXX' },
      humanCheck: async () => 'passed',
      queuePayment: async () => {},
    })
    if (!answer.ok) throw new Error(`the code was refused: ${answer.code}`)
    return answer.result
  }

  const moneyLog = async (reservationId: string) =>
    (
      await world.owner.query<{ to_state: string | null; actor: string; details: unknown }>(
        `select to_state, actor, details from restro.log_entries
          where venue_id = $1 and kind = 'reservation.money' and reservation_id = $2 order by seq`,
        [world.venueId, reservationId],
      )
    ).rows

  beforeAll(async () => {
    world = await openServiceWorld('prepaid-reserve')
    ownerId = await world.addUser('owner')
    const venue = (
      await world.owner.query<{ timezone: string; ends_at: string }>(
        'select timezone, service_day_ends_at::text as ends_at from restro.venues where id = $1',
        [world.venueId],
      )
    ).rows[0]
    today = serviceDateOf(new Date(), venue?.timezone ?? 'UTC', venue?.ends_at ?? '07:00:00')
    await world.owner.query(
      `insert into restro.integrations (id, tenant_id, kind, host)
       values ($1, $2, 'sim', '127.0.0.1:9')`,
      [integrationId, world.tenantId],
    )
    await world.owner.query(
      `update restro.venues set settings = jsonb_set(settings, '{ordering}', $2::jsonb) where id = $1`,
      [world.venueId, JSON.stringify({ ...DEFAULT_ORDERING_SETTINGS, locationCheck: false })],
    )
    // Paying on: legal details, a connected account and a payment table (#198, D125 2.3).
    await world.owner.query(
      `update restro.venues set settings = settings || '{"legalDetails":{"name":"Club EOOD","eik":"123456789","address":"Sofia, 1 Vitosha Blvd","privacyUrl":"https://club.example/privacy"}}'::jsonb where id = $1`,
      [world.venueId],
    )
    await world.owner.query(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, checks, connected_at, source, actor, job_id)
       values ($1, $2, 'sim-pay', $3, 'connected', '{"cardPayments":true,"ticks":{"cardTypeInTill":{"at":"2026-10-27T00:00:00Z","by":"system"},"receiptEmailsOff":{"at":"2026-10-27T00:00:00Z","by":"system"}}}'::jsonb, now(), 'restro', 'system', 'test-seed')`,
      [world.tenantId, world.venueId, ACCOUNT],
    )
    await world.owner.query(`update restro.tables set tag = 'payment' where id = $1`, [
      world.tables[3],
    ])
    await world.declareCapabilities({ recordTipOnClose: true })
    await accept({ type: 'reservation_settings.set', turnMinutes: 90 } as ServiceCommand)
    const planId = (await accept({ type: 'plan.save', name: 'Floor', makeCurrent: true } as never))
      .planId as string
    await accept({
      type: 'spot_kind.save',
      key: 'table',
      label: 'Table',
      defaultSeats: 4,
    } as never)
    for (const [index, name] of ['C1', 'C2', 'C3', 'C4'].entries()) {
      const details = await accept({
        type: 'spot.save',
        planId,
        name,
        kind: 'table',
        shape: 'rect',
        x: index * 100,
        y: 0,
        width: 80,
        height: 80,
        tableId: world.tables[index],
      } as ServiceCommand)
      spots.set(name, details.spotId as string)
    }
  }, 60_000)

  afterAll(async () => {
    await world?.close()
  })

  beforeEach(() => {
    limiter.clear()
  })

  afterEach(async () => {
    if (world === undefined) return
    await world.owner.query(
      `update restro.payments set state = 'released', reason = 'test', form_values = null,
         settled_at = now() where venue_id = $1 and settled_at is null`,
      [world.venueId],
    )
    await world.owner.query(
      `update restro.payment_lines set open = false where venue_id = $1 and open`,
      [world.venueId],
    )
    await world.owner.query(
      `update restro.reservation_spots set released_at = now()
        where released_at is null and tenant_id = $1`,
      [world.tenantId],
    )
    await world.owner.query(
      `update restro.reservations set status = 'finished', ended_at = now()
        where venue_id = $1 and status in ('requested', 'reserved', 'waiting', 'seated')`,
      [world.venueId],
    )
    await world.owner.query(
      `update restro.sittings set ended_at = now(), end_reason = 'staff_closed'
        where venue_id = $1 and ended_at is null`,
      [world.venueId],
    )
  })

  it('keeps the credit open across the linked group, one line at a time included', async () => {
    // Maria's party: 200.00 prepaid; 300.00 and 200.00 on C1, 40.00 on C2.
    await seated(['C1', 'C2'], 20_000)
    await record('C1', [30_000, 20_000])
    await record('C2', [4_000])
    await codeOn('C1')

    expect((await phoneState()).bill?.prepaidMinor).toBe(20_000)
    // The whole of C1 would leave 40.00 open: refused.
    expect(await pay('whole')).toMatchObject({ status: 'rejected', code: 'prepayment_reserved' })
    // Their own 300.00 leaves 240.00: it goes.
    expect(await pay([30_000])).toMatchObject({ status: 'accepted' })
    // The 200.00 next, on its own: 40.00 would be left. The same refusal.
    expect(await pay([20_000])).toMatchObject({ status: 'rejected', code: 'prepayment_reserved' })
  })

  it('shows the phone the amount alone, and a changed credit is bill_changed', async () => {
    const party = await seated(['C1', 'C2'], 20_000)
    await record('C1', [30_000, 20_000])
    await record('C2', [4_000])
    await codeOn('C1')

    const state = await phoneState()
    expect(state.bill?.prepaidMinor).toBe(20_000)
    const shown = JSON.stringify(state)
    expect(shown).not.toContain(party)
    expect(shown).not.toContain('Maria')

    // A phone that saw no credit, or another one, is told the bill changed.
    expect(await pay([30_000], 0)).toMatchObject({ status: 'rejected', code: 'bill_changed' })
    expect(await pay([30_000], 15_000)).toMatchObject({
      status: 'rejected',
      code: 'bill_changed',
    })
    expect(await pay([30_000], 20_000)).toMatchObject({ status: 'accepted' })
  })

  it('logs "Deducted in the POS" with who said it, and the reserve stays', async () => {
    const party = await seated(['C1', 'C2'], 20_000)
    await record('C1', [30_000, 20_000])
    await record('C2', [4_000])
    await codeOn('C1')

    expect(await run({ type: 'reservation.deducted_at_pos', reservationId: party })).toMatchObject({
      status: 'accepted',
      details: { amountMinor: 20_000, currency: 'EUR' },
    })
    expect((await moneyLog(party)).at(-1)).toMatchObject({
      to_state: 'deducted_at_pos',
      actor: `user:${ownerId}`,
      details: { amountMinor: 20_000 },
    })
    expect((await phoneState()).bill?.prepaidMinor).toBe(20_000)
    expect(await pay('whole')).toMatchObject({ status: 'rejected', code: 'prepayment_reserved' })
  })

  it('refuses a deduction for a party not seated or with no money', async () => {
    const waiting = await booked(['C3'], 20_000)
    expect(
      await run({ type: 'reservation.deducted_at_pos', reservationId: waiting }),
    ).toMatchObject({ status: 'refused', code: 'party_not_seated' })
    const unpaid = await seated(['C1'], null)
    expect(await run({ type: 'reservation.deducted_at_pos', reservationId: unpaid })).toMatchObject(
      { status: 'refused', code: 'money_missing' },
    )
    expect(await moneyLog(unpaid)).toEqual([])
  })

  it('lets no other venue log a deduction on this party, nor lend its credit to this table', async () => {
    const other = await prepareVenue(world.app, world.tenantId, {
      name: 'Second club',
      slug: testSlug('prepaid-second'),
    })
    const party = await seated(['C1', 'C2'], 20_000)
    await record('C1', [30_000, 20_000])
    await record('C2', [4_000])
    await codeOn('C1')

    expect(
      await run(
        { type: 'reservation.deducted_at_pos', reservationId: party } as ServiceCommand,
        staff(other.id),
      ),
    ).toMatchObject({ status: 'refused', code: 'reservation_missing' })
    expect(await moneyLog(party)).toHaveLength(1)

    // The same booking, filed under the other venue, holds no credit at this venue's table.
    await world.owner.query('update restro.reservations set venue_id = $2 where id = $1', [
      party,
      other.id,
    ])
    try {
      expect((await phoneState()).bill?.prepaidMinor).toBeUndefined()
      expect(await pay('whole', 0)).toMatchObject({ status: 'accepted' })
    } finally {
      await world.owner.query('update restro.reservations set venue_id = $2 where id = $1', [
        party,
        world.venueId,
      ])
    }
  })

  describe.each(['not_charged', 'outcome_unknown'] as const)(
    'a prepayment that ended %s after Confirm made its capture due (D213)',
    (ending) => {
      /** Gives the booking a 200.00 prepayment held online, due to be taken, then ended. */
      const endPrepayment = async (reservationId: string) => {
        const paymentId = newId('py')
        await world.owner.query(
          `insert into restro.payments
             (id, tenant_id, venue_id, reservation_id, service_date, kind, state, handle_hash,
              currency, amount_minor, provider_kind, capture_before, settled_at, retain_until,
              source, actor, job_id)
           values ($1, $2, $3, $4, $5, 'prepayment', $6, $7, 'EUR', 20000, 'sim-pay',
                   now() + interval '1 day', now(), now(), 'restro', 'system', 'test-seed')`,
          [
            paymentId,
            world.tenantId,
            world.venueId,
            reservationId,
            today,
            ending,
            randomUUID().replaceAll('-', '').padEnd(64, '0'),
          ],
        )
        await world.owner.query(
          `insert into restro.log_entries
             (tenant_id, venue_id, at, service_date, kind, reservation_id, payment_id, to_state,
              details, retention, source, actor, job_id)
           values ($1, $2, now(), $3, 'reservation.prepayment', $4, $5, 'due', '{}'::jsonb,
                   'night', 'restro', 'system', 'test-seed')`,
          [world.tenantId, world.venueId, today, reservationId, paymentId],
        )
        await world.owner.query(
          `update restro.reservations
              set prepay_state = 'held', prepay_minor = 20000, prepay_currency = 'EUR',
                  prepay_payment_id = $2
            where id = $1`,
          [reservationId, paymentId],
        )
        return paymentId
      }
      const partyAt = async (name: string) =>
        (
          await withTenant(world.app, world.tenantId, (tx) =>
            seatedPartiesAtTables(tx, { venueId: world.venueId }),
          )
        ).get(tableOf(name))

      it('is no prepaid party on Tonight', async () => {
        const party = await seated(['C1'], null)
        await endPrepayment(party)
        expect(await partyAt('C1')).toEqual([
          expect.objectContaining({ reservationId: party, prepaid: null }),
        ])
      })

      it('holds no credit back from the bill', async () => {
        await endPrepayment(await seated(['C1'], null))
        await record('C1', [30_000])
        await codeOn('C1')
        expect((await phoneState()).bill?.prepaidMinor).toBeUndefined()
        expect(await pay('whole')).toMatchObject({ status: 'accepted' })
      })

      it('is no prepaid booking waiting for Arrived', async () => {
        await endPrepayment(await booked(['C3'], null))
        await world.openSitting(tableOf('C3'), today)
        const flagged = await withTenant(world.app, world.tenantId, (tx) =>
          prepaidNotArrivedAtTables(tx, { venueId: world.venueId, serviceDate: today }),
        )
        expect(flagged.has(tableOf('C3'))).toBe(false)
      })

      it('stays as it ended when the party moves to another table', async () => {
        const party = await seated(['C1'], null)
        const paymentId = await endPrepayment(party)
        const payment = async () =>
          (await world.owner.query('select * from restro.payments where id = $1', [paymentId]))
            .rows[0]
        const before = await payment()
        await accept({
          type: 'reservation.change_tables',
          reservationId: party,
          from: spotIds('C1'),
          spotIds: spotIds('C2'),
        } as ServiceCommand)

        expect(await partyAt('C2')).toEqual([
          expect.objectContaining({ reservationId: party, prepaid: null }),
        ])
        expect(await payment()).toEqual(before)
      })

      it('becomes credit once a person records the money they found', async () => {
        const party = await seated(['C1'], null)
        await endPrepayment(party)
        await record('C1', [30_000])
        await codeOn('C1')
        await accept({
          type: 'reservation.record_money',
          reservationId: party,
          amountMinor: 20_000,
          method: 'card',
        } as ServiceCommand)

        expect(await partyAt('C1')).toEqual([
          expect.objectContaining({
            reservationId: party,
            prepaid: { amountMinor: 20_000, currency: 'EUR' },
          }),
        ])
        expect((await phoneState()).bill?.prepaidMinor).toBe(20_000)
        expect(await pay('whole')).toMatchObject({
          status: 'rejected',
          code: 'prepayment_reserved',
        })
      })
    },
  )

  // The credit is money the club holds already: a stop of paying takes none of it and gives none back.
  it('keeps the credit unchanged while paying is stopped, and after (D214)', async () => {
    const party = await seated(['C1'], 20_000)
    await record('C1', [30_000, 20_000])
    await codeOn('C1')
    const paying = await pay([30_000])
    expect(paying).toMatchObject({ status: 'accepted' })
    const breaker = (action: 'pause' | 'lift') =>
      applyService(
        world.app,
        {
          type: 'paying.breaker',
          action,
          cause: 'provider_unreachable',
          breaker: { cause: 'provider_unreachable', probes: 1 },
          unstable: false,
        } as never,
        {
          tenantId: world.tenantId,
          venueId: world.venueId,
          origin: 'worker',
          actor: { kind: 'system' },
          jobId: 'pay-breaker-test',
        },
      )
    const credit = async () => {
      const { creditMinor, credits } = await withTenant(world.app, world.tenantId, (tx) =>
        creditOf(tx, world.venueId, [party]),
      )
      return { creditMinor, credits, shown: (await phoneState()).bill?.prepaidMinor }
    }
    const before = { log: await moneyLog(party), credit: await credit() }
    expect(before.credit).toMatchObject({ creditMinor: 20_000, shown: 20_000 })
    try {
      expect((await breaker('pause')).result).toMatchObject({ status: 'accepted' })
      expect({ log: await moneyLog(party), credit: await credit() }).toEqual(before)
    } finally {
      expect((await breaker('lift')).result).toMatchObject({ status: 'accepted' })
    }
    expect({ log: await moneyLog(party), credit: await credit() }).toEqual(before)
    // The live payment holds the 300.00; the 200.00 left still covers the credit, so it stays.
    expect(await pay([20_000])).toMatchObject({ status: 'rejected', code: 'prepayment_reserved' })
  })

  it('flags a prepaid booking whose table is open but nobody tapped Arrived', async () => {
    const party = await booked(['C3'], 20_000)
    await booked(['C2'], null)
    await world.openSitting(tableOf('C3'), today)
    await world.openSitting(tableOf('C2'), today)
    const flagged = await withTenant(world.app, world.tenantId, (tx) =>
      prepaidNotArrivedAtTables(tx, { venueId: world.venueId, serviceDate: today }),
    )
    expect(flagged.get(tableOf('C3'))).toEqual([
      expect.objectContaining({ reservationId: party, amountMinor: 20_000, currency: 'EUR' }),
    ])
    expect(flagged.has(tableOf('C2'))).toBe(false)
  })
})
