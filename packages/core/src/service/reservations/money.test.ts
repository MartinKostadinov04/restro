// The money on a reservation (#584; spec #322 stories 21–23; D136), on a real Postgres as the
// restro_app role: "Record money…" fills the record in by hand under the pay rule's key; Cancel and
// Delete with money nobody answered for are refused until they say whether it is kept, to be given
// back or given back, and then write the answer in the same command and Log entry; calling a party
// off through the status door is refused while money waits for its answer; and a no-show and the
// night's end leave the record exactly as it was. The online half (a capture marking it, a refund
// notice giving it back) is the worker's `prepayment-money.test.ts`. Skipped without a database.
import { randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase } from '../../apply/test-database'
import type { Id } from '../../ids'
import { DEFAULT_ORDERING_SETTINGS, type ServiceHours } from '../../ordering-settings'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { applyService } from '../apply-service'
import type { ServiceActor, ServiceContext } from '../context'
import type { ServiceCommand } from '../index'
import { readTonight } from '../read'
import { readReservationDetail } from './read'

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
})
