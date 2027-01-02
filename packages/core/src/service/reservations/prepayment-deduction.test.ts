// A party's prepayment taken off the bill when guests pay in the app, on a real Postgres as the
// restro_app role (D181, #682). Maria's party prepaid 200.00 online, the POS issued its receipt, and
// the venue's setting is on: a phone paying lines worth at least 200.00 claims the credit with the
// lines, and the payment holds the lines less it; lines worth less leave D180's reserve alone. The
// claim is the payment's own; it goes with every end without a close and stays on `unconfirmed`.
// Two phones never claim one credit; another venue can neither switch the setting here nor lend a
// table its party's credit; and the setting is refused where the prepayment is off or no POS of the
// venue can take it off. A card dispute open or lost on the prepayment keeps it on the waiter's
// side (#656); one opening while a payment holds the credit tells the owners once. Skipped without
// a database.
import { createHash, randomUUID } from 'node:crypto'

import { reservations, withTenant } from '@restro/db'
import { eq } from 'drizzle-orm'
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
import { readMoney } from './money'

const KEY = 'prepayment-deduction-test-key-'.padEnd(48, 'x')
const ACCOUNT = `acct_${randomUUID().replaceAll('-', '')}`
const LOOSE = Object.fromEntries(
  Object.entries(GUEST_LIMITS).map(([name, limit]) => [name, { ...limit, max: 10_000 }]),
) as Record<GuestLimitName, GuestLimit>

describe.skipIf(!hasDatabase)("a party's prepayment off the bill (as the restro_app role)", () => {
  let world: ServiceWorld
  let ownerId: string
  let today: string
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
  /** Each party's online prepayment: its payment and the provider's reference. */
  const prepayments = new Map<string, { readonly id: string; readonly ref: string }>()

  /**
   * A party seated on `names` whose 200.00 came online, captured, and whose receipt the POS
   * issued (`issued`, #585), unless `receipt` is false.
   */
  async function prepaidOnline(names: readonly string[], options: { receipt?: boolean } = {}) {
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
    await accept({
      type: 'reservation.record_money',
      reservationId: id,
      amountMinor: 20_000,
      method: 'cash',
    } as ServiceCommand)
    const paymentId = newId('py')
    const ref = `simpay_${randomUUID().replaceAll('-', '')}`
    await world.owner.query(
      `insert into restro.payments
         (id, tenant_id, venue_id, reservation_id, service_date, kind, state, handle_hash,
          amount_minor, tip_minor, captured_minor, refunded_minor, currency, provider_kind,
          provider_payment_ref, receipt_number, settled_at, source, actor, job_id)
       values ($1, $2, $3, $4, $5::date, 'prepayment', 'captured', $6, 20000, 0, 20000, 0, 'EUR',
               'sim-pay', $7, $8, now(), 'restro', 'system', 'test-seed')`,
      [
        paymentId,
        world.tenantId,
        world.venueId,
        id,
        today,
        createHash('sha256').update(paymentId).digest('hex'),
        ref,
        options.receipt === false ? null : 'R-000777',
      ],
    )
    prepayments.set(id, { id: paymentId, ref })
    await world.owner.query(
      `update restro.reservations
          set prepay_method = 'online', prepay_payment_id = $2, prepay_state = 'taken'
        where id = $1`,
      [id, paymentId],
    )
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

  /** The provider's reading of a party's prepayment: its refunds and its dispute. */
  const observePrepayment = (
    party: string,
    reading: {
      readonly refunds?: readonly {
        ref: string
        amountMinor: number
        pending?: boolean
        failed?: boolean
      }[]
      readonly dispute?: 'open' | 'won' | 'lost' | null
    },
  ) => {
    const prepayment = prepayments.get(party)
    return applyService(
      world.app,
      {
        type: 'payment.observe',
        paymentId: prepayment?.id,
        providerKind: 'sim-pay',
        providerPaymentRef: prepayment?.ref,
        capturedMinor: 20_000,
        refunds: (reading.refunds ?? []).map((one) => ({ failed: false, pending: false, ...one })),
        dispute: reading.dispute ?? null,
        disputeDueAt: reading.dispute === 'open' ? '2026-12-20T00:00:00.000Z' : null,
      } as never,
      { ...worker(), via: 'provider' },
    )
  }

  /** The worker, as the payment route's jobs run. */
  const worker = (): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'worker',
    actor: { kind: 'system' },
    jobId: `jb-${randomUUID()}`,
  })

  /** The open alerts of `kind` about `subjectId`. */
  const alertsOf = async (kind: string, subjectId: string) =>
    (
      await world.owner.query<{ details: Record<string, unknown> }>(
        'select details from restro.alerts where kind = $1 and subject_id = $2',
        [kind, subjectId],
      )
    ).rows

  /** `payment.price` by the worker on the table's fresh reading of these lines. */
  const price = async (
    paymentId: string,
    name: string,
    amounts: readonly number[],
    advanceAllowed: boolean,
  ) =>
    (
      await applyService(
        world.app,
        {
          type: 'payment.price',
          paymentId,
          lines: amounts.map((amountMinor, index) => ({
            pos: `B-${name}-${index + 1}`,
            quantity: '1',
            amountMinor,
          })),
          providerMinimumMinor: 50,
          tipAllowed: true,
          advanceAllowed,
        } as never,
        {
          tenantId: world.tenantId,
          venueId: world.venueId,
          origin: 'worker',
          actor: { kind: 'integration', integrationId },
          jobId: `pay-${randomUUID()}`,
        },
      )
    ).result

  /** A phone's code on `name`'s table. */
  const codeOn = async (name: string) => {
    forgetGuestCodes()
    const code = `code${randomUUID().replaceAll('-', '')}`
    await world.owner.query(
      'update restro.tables set qr_token = $2, qr_code_hash = $3 where id = $1',
      [tableOf(name), code, await hashTableCode(code)],
    )
    return code
  }

  async function phoneState(code: string): Promise<GuestTableState> {
    const read = await guestState(world.app, { code, view: 'bill', limiter })
    if (!read.ok || read.answer.unchanged) throw new Error('no table state')
    return read.answer
  }

  /**
   * A `pay.start` of the own table's lines of these amounts, as the phone was shown them: the
   * credit and whether it came off, unless `seen` says otherwise.
   */
  async function pay(
    code: string,
    amounts: readonly number[] | 'whole',
    seen: { prepaidMinor?: number; prepaidDeducts?: boolean } = {},
  ) {
    const state = await phoneState(code)
    const shown = state.bill?.parts.flatMap((part) => part.lines) ?? []
    const left = [...shown]
    const picked =
      amounts === 'whole'
        ? shown
        : amounts.map((amount) => {
            const index = left.findIndex((line) => line.amountMinor === amount)
            const [line] = left.splice(index, 1)
            if (line === undefined) throw new Error(`no line of ${amount}`)
            return line
          })
    const pickedMinor = picked.reduce((sum, line) => sum + line.amountMinor, 0)
    const prepaidMinor = seen.prepaidMinor ?? state.bill?.prepaidMinor ?? 0
    const deducts =
      seen.prepaidDeducts ??
      (state.bill?.prepaidOffBill === true && prepaidMinor > 0 && pickedMinor >= prepaidMinor)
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
        tipPercent: 10,
        prepaidMinor,
        ...(deducts ? { prepaidDeducts: true } : {}),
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

  /** The table's newest payment: what it holds and what it claimed. */
  const lastPayment = async (name: string) =>
    (
      await world.owner.query<{
        id: string
        amount_minor: string | null
        tip_minor: string
        advance_minor: string
        advance_reservation_id: string | null
      }>(
        `select id, amount_minor, tip_minor, advance_minor, advance_reservation_id
           from restro.payments where table_id = $1 order by created_at desc limit 1`,
        [tableOf(name)],
      )
    ).rows[0]

  const setOnline = (online: Record<string, unknown>) =>
    world.owner.query(
      `update restro.reservation_settings set online = online || $2::jsonb where venue_id = $1`,
      [world.venueId, JSON.stringify(online)],
    )

  beforeAll(async () => {
    world = await openServiceWorld('prepayment-deduction')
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
    await world.declareCapabilities({ recordTipOnClose: true, advanceDiscountOnClose: true })
    await accept({ type: 'reservation_settings.set', turnMinutes: 90 } as ServiceCommand)
    await setOnline({ prepayment: true, prepaymentMinor: 20_000 })
    await accept({ type: 'reservation_prepayment_off_bill.set', on: true } as ServiceCommand)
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

  it('claims the credit with the lines: the payment holds the lines less it, plus the tip', async () => {
    // 300.00 and 240.00 on C1; 200.00 prepaid.
    const party = await prepaidOnline(['C1'])
    await record('C1', [30_000, 24_000])
    const code = await codeOn('C1')

    const shown = (await phoneState(code)).bill
    expect(shown).toMatchObject({ prepaidMinor: 20_000, prepaidOffBill: true })
    expect(JSON.stringify(shown)).not.toContain(party)
    expect(await pay(code, 'whole')).toMatchObject({ status: 'accepted' })
    const claim = await lastPayment('C1')
    expect(claim).toMatchObject({
      tip_minor: '5400',
      advance_minor: '20000',
      advance_reservation_id: party,
    })
    // The credit is claimed: nothing is left for the phone to show.
    expect((await phoneState(code)).bill?.prepaidMinor).toBeUndefined()
    // Held: 540.00 − 200.00 + 10 % of 540.00.
    expect(await price(claim?.id ?? '', 'C1', [30_000, 24_000], true)).toMatchObject({
      status: 'accepted',
      details: { state: 'priced', amountMinor: 39_400 },
    })
  })

  it('lets the payment go where the POS can no longer take the advance off the close', async () => {
    await prepaidOnline(['C1'])
    await record('C1', [30_000, 24_000])
    const code = await codeOn('C1')

    expect(await pay(code, 'whole')).toMatchObject({ status: 'accepted' })
    const claim = await lastPayment('C1')
    expect(await price(claim?.id ?? '', 'C1', [30_000, 24_000], false)).toMatchObject({
      status: 'accepted',
      details: { state: 'released' },
    })
    // Released: the credit is the party's again.
    expect((await phoneState(code)).bill?.prepaidMinor).toBe(20_000)
  })

  it('leaves the reserve alone where the lines are worth less than the credit', async () => {
    await prepaidOnline(['C1'])
    await record('C1', [30_000, 4_000])
    const code = await codeOn('C1')

    expect(await pay(code, [4_000])).toMatchObject({ status: 'accepted' })
    expect(await lastPayment('C1')).toMatchObject({
      advance_minor: '0',
      advance_reservation_id: null,
    })
    // The credit stays, and D180's reserve still keeps 200.00 open.
    expect((await phoneState(code)).bill?.prepaidMinor).toBe(20_000)
  })

  it('is bill_changed where the phone showed it taken off and it is not, or the other way round', async () => {
    await prepaidOnline(['C1'])
    await record('C1', [30_000, 4_000])
    const code = await codeOn('C1')

    expect(await pay(code, 'whole', { prepaidDeducts: false })).toMatchObject({
      status: 'rejected',
      code: 'bill_changed',
    })
    // 40.00 is worth less than the credit: nothing comes off it.
    expect(await pay(code, [4_000], { prepaidDeducts: true })).toMatchObject({
      status: 'rejected',
      code: 'bill_changed',
    })
  })

  it('takes nothing off where the POS has not issued the prepayment receipt', async () => {
    await prepaidOnline(['C1'], { receipt: false })
    await record('C1', [30_000, 24_000])
    const code = await codeOn('C1')

    expect((await phoneState(code)).bill?.prepaidOffBill).toBeUndefined()
    // D180's reserve: the whole bill would leave nothing of the credit open.
    expect(await pay(code, 'whole')).toMatchObject({
      status: 'rejected',
      code: 'prepayment_reserved',
    })
  })

  it('lets the credit go on every end without a close, and keeps it on unconfirmed', async () => {
    const party = await prepaidOnline(['C1'])
    await record('C1', [30_000, 24_000])
    const code = await codeOn('C1')
    // The last column: the items were proven back on the guests' table (`lines_back_at`, D213).
    for (const [state, freed, back] of [
      ['released', true, false],
      ['stranded', true, false],
      ['unconfirmed', false, false],
      ['closed', false, false],
      ['captured', false, false],
      ['not_charged', false, false],
      ['not_charged', true, true],
      ['outcome_unknown', false, false],
      ['outcome_unknown', false, true],
    ] as const) {
      const named = `${state}, items ${back ? '' : 'not '}back`
      expect(await pay(code, 'whole'), named).toMatchObject({ status: 'accepted' })
      const claim = await lastPayment('C1')
      expect(claim?.advance_reservation_id).toBe(party)
      // `closed` is not final: no settled time (`payments_settled`).
      await world.owner.query(
        `update restro.payments
            set state = $2, settled_at = case when $2 = 'closed' then null else now() end,
                lines_back_at = case when $3::boolean then now() end
          where id = $1`,
        [claim?.id, state, back],
      )
      await world.owner.query(
        `update restro.payment_lines set open = false where payment_id = $1`,
        [claim?.id],
      )
      expect((await phoneState(code)).bill?.prepaidMinor, named).toBe(freed ? 20_000 : undefined)
      // Free the claim for the next ending.
      await world.owner.query(
        `update restro.payments set state = 'released', settled_at = now() where id = $1`,
        [claim?.id],
      )
    }
  })

  it('never lets two phones claim one credit', async () => {
    // The party sits on C1 and C2, each table's lines worth more than the credit.
    const party = await prepaidOnline(['C1', 'C2'])
    await record('C1', [25_000])
    await record('C2', [26_000])
    const first = await codeOn('C1')
    const second = await codeOn('C2')
    // Both phones were shown the credit taken off.
    for (const code of [first, second]) {
      expect((await phoneState(code)).bill).toMatchObject({
        prepaidMinor: 20_000,
        prepaidOffBill: true,
      })
    }
    const seen = { prepaidMinor: 20_000, prepaidDeducts: true }
    const answers = await Promise.all([pay(first, 'whole', seen), pay(second, 'whole', seen)])
    expect(answers.filter((answer) => answer.status === 'accepted')).toHaveLength(1)
    expect(answers.filter((answer) => answer.status !== 'accepted')).toEqual([
      expect.objectContaining({ status: 'rejected', code: 'bill_changed' }),
    ])
    const claims = await world.owner.query<{ n: string }>(
      `select count(*) as n from restro.payments
        where advance_reservation_id = $1 and state not in ('released', 'stranded')`,
      [party],
    )
    expect(claims.rows[0]?.n).toBe('1')
  })

  it('tells the owners when the closed bill does not show the discount for exactly the credit', async () => {
    const party = await prepaidOnline(['C1'])
    await record('C1', [30_000, 24_000])
    const code = await codeOn('C1')
    const close = async (advanceMinor: number | null) => {
      expect(await pay(code, 'whole')).toMatchObject({ status: 'accepted' })
      const claim = await lastPayment('C1')
      expect(await price(claim?.id ?? '', 'C1', [30_000, 24_000], true)).toMatchObject({
        status: 'accepted',
      })
      // Held and checked: the close is next (the hold's own steps are pay-route.test.ts's).
      await world.owner.query(`update restro.payments set state = 'checked' where id = $1`, [
        claim?.id,
      ])
      const { result } = await applyService(
        world.app,
        {
          type: 'payment.closed',
          paymentId: claim?.id,
          outcome: 'done',
          code: null,
          receiptNumber: 'R-000900',
          fiscalMemoryNumber: 'FM-12345',
          advanceMinor,
        } as never,
        worker(),
      )
      expect(result).toMatchObject({ status: 'accepted', details: { state: 'closed' } })
      return claim?.id ?? ''
    }
    // The discount read back is the credit: nothing to check.
    const proven = await close(20_000)
    expect(await alertsOf('prepayment_deduction_unproven', proven)).toEqual([])
    // Free the claim, as the close's capture would end it here.
    await world.owner.query(
      `update restro.payments set state = 'released', settled_at = now() where id = $1`,
      [proven],
    )
    await world.owner.query('update restro.payment_lines set open = false where payment_id = $1', [
      proven,
    ])
    // A bill read back without it, or not read at all: the owners are told, with the booking only.
    const unproven = await close(null)
    expect(await alertsOf('prepayment_deduction_unproven', unproven)).toEqual([
      expect.objectContaining({ details: expect.objectContaining({ reservationId: party }) }),
    ])
  })

  it('tells the owners once when the prepayment is refunded while a payment holds its credit', async () => {
    const party = await prepaidOnline(['C1'])
    await record('C1', [30_000, 24_000])
    const code = await codeOn('C1')
    expect(await pay(code, 'whole')).toMatchObject({ status: 'accepted' })
    const claim = await lastPayment('C1')
    const observe = (refunds: readonly { ref: string; amountMinor: number }[]) =>
      observePrepayment(party, { refunds })
    expect((await observe([{ ref: 're_1', amountMinor: 5_000 }])).result).toMatchObject({
      status: 'accepted',
    })
    expect(
      (
        await observe([
          { ref: 're_1', amountMinor: 5_000 },
          { ref: 're_2', amountMinor: 1_000 },
        ])
      ).result,
    ).toMatchObject({
      status: 'accepted',
    })
    const told = await alertsOf('prepayment_refunded_while_deducted', claim?.id ?? '')
    expect(told).toEqual([
      expect.objectContaining({
        details: { paymentId: claim?.id, tableId: tableOf('C1'), reservationId: party },
      }),
    ])
  })

  it.each(['made', 'failed'] as const)(
    'a refund the provider holds is told of once it is made, not before nor where it fails: %s (#1398)',
    async (ends) => {
      const party = await prepaidOnline(['C1'])
      await record('C1', [30_000, 24_000])
      const code = await codeOn('C1')
      expect(await pay(code, 'whole')).toMatchObject({ status: 'accepted' })
      const claim = await lastPayment('C1')
      const observe = (more: { pending?: boolean; failed?: boolean }) =>
        observePrepayment(party, { refunds: [{ ref: 're_held', amountMinor: 5_000, ...more }] })
      await observe({ pending: true })
      const told = () => alertsOf('prepayment_refunded_while_deducted', claim?.id ?? '')
      expect(await told(), ends).toEqual([])
      await observe(ends === 'made' ? {} : { failed: true })
      expect(await told(), ends).toHaveLength(ends === 'made' ? 1 : 0)
    },
  )

  it('a bill that took the credit off after the refund was held is not told of it (#1398)', async () => {
    // What is held had already left the credit, so that bill took none of it.
    const party = await prepaidOnline(['C1'])
    await record('C1', [30_000, 24_000])
    const refund = { ref: 're_before', amountMinor: 5_000 }
    await observePrepayment(party, { refunds: [{ ...refund, pending: true }] })
    expect(await pay(await codeOn('C1'), 'whole')).toMatchObject({ status: 'accepted' })
    const claim = await lastPayment('C1')
    await observePrepayment(party, { refunds: [refund] })
    expect(await alertsOf('prepayment_refunded_while_deducted', claim?.id ?? '')).toEqual([])
  })

  /** What the Log says of a booking's money, oldest first, and how its record stands. */
  const moneyOf = async (party: string) => {
    const log = await world.owner.query<{ to_state: string; details: Record<string, unknown> }>(
      `select to_state, details from restro.log_entries
        where reservation_id = $1 and kind = 'reservation.money' order by seq`,
      [party],
    )
    const record = await world.owner.query<{ prepay_return: string }>(
      'select prepay_return from restro.reservations where id = $1',
      [party],
    )
    return {
      log: log.rows.map((row) => row.to_state),
      last: log.rows.at(-1)?.details,
      returned: record.rows[0]?.prepay_return,
    }
  }

  it.each([
    ['held in between', true],
    ['not held in between', false],
  ] as const)(
    'a booking marked given back whose refund fails: the Log says so once, %s (#1398)',
    async (_, held) => {
      // The app before this one read a refund the provider holds as made.
      const party = await prepaidOnline(['C1'])
      const refund = { ref: 're_whole', amountMinor: 20_000 }
      const before = (await moneyOf(party)).log
      await observePrepayment(party, { refunds: [refund] })
      const told = [...before, 'given_back']
      expect(await moneyOf(party)).toMatchObject({ log: told, returned: 'given_back' })
      if (held) {
        await observePrepayment(party, { refunds: [{ ...refund, pending: true }] })
        // Still under way: nothing was taken back.
        expect(await moneyOf(party)).toMatchObject({ log: told, returned: 'given_back' })
      }
      for (const _again of [1, 2]) {
        await observePrepayment(party, { refunds: [{ ...refund, failed: true }] })
        expect(await moneyOf(party)).toMatchObject({
          log: [...told, 'refund_undone'],
          last: { refundedMinor: 0, fromRefundedMinor: 20_000, fromReturned: 'given_back' },
          returned: 'given_back',
        })
      }
    },
  )

  it.each([
    ['refunded', { refundedMinor: 20_000, refundHeldMinor: 0, returned: 'given_back' }],
    ['not_refunded', { refundedMinor: 0, refundHeldMinor: 0, returned: 'none' }],
  ] as const)(
    'a refund Restro can no longer follow is not known on the booking until somebody says "%s" (#1412)',
    async (answer, then) => {
      const party = await prepaidOnline(['C1'])
      const moneyNow = () =>
        withTenant(world.app, world.tenantId, async (tx) => {
          const [row] = await tx.select().from(reservations).where(eq(reservations.id, party))
          return row === undefined ? null : readMoney(tx, row)
        })
      await observePrepayment(party, {
        refunds: [{ ref: 're_lost', amountMinor: 20_000, pending: true }],
      })
      expect(await moneyNow()).toMatchObject({ refundHeldMinor: 20_000, refundNotKnownMinor: 0 })
      await observePrepayment(party, { refunds: [] })
      const { rows } = await world.owner.query<{ id: string }>(
        'select id from restro.payment_refunds where payment_id = $1',
        [prepayments.get(party)?.id],
      )
      const refundId = rows[0]?.id
      const { result } = await applyService(
        world.app,
        { type: 'payment.refund_held', refundId, listed: false } as never,
        worker(),
      )
      expect(result).toMatchObject({ status: 'accepted', details: { changed: true } })
      expect(await moneyNow()).toMatchObject({
        refundedMinor: 20_000,
        refundHeldMinor: 20_000,
        refundNotKnownMinor: 20_000,
        returned: 'none',
      })
      await accept({ type: 'payment.refund_answer', refundId, answer } as never)
      expect(await moneyNow()).toMatchObject({ ...then, refundNotKnownMinor: 0 })
    },
  )

  it('a held refund that fails says nothing on a booking nobody marked given back (#1398)', async () => {
    const party = await prepaidOnline(['C1'])
    const refund = { ref: 're_never', amountMinor: 20_000 }
    const before = await moneyOf(party)
    await observePrepayment(party, { refunds: [{ ...refund, pending: true }] })
    await observePrepayment(party, { refunds: [{ ...refund, failed: true }] })
    expect(await moneyOf(party)).toEqual(before)
  })

  it('takes nothing off a prepayment whose card dispute is open or lost; a won one is taken off', async () => {
    for (const [dispute, deducts] of [
      ['open', false],
      ['lost', false],
      ['won', true],
    ] as const) {
      const party = await prepaidOnline(['C1'])
      await record('C1', [30_000, 24_000])
      const code = await codeOn('C1')
      // A won dispute was open first, as the provider reads it.
      if (dispute !== 'open') {
        expect((await observePrepayment(party, { dispute: 'open' })).result).toMatchObject({
          status: 'accepted',
        })
      }
      expect((await observePrepayment(party, { dispute })).result, dispute).toMatchObject({
        status: 'accepted',
      })
      const shown = (await phoneState(code)).bill
      expect(shown?.prepaidMinor, dispute).toBe(20_000)
      expect(shown?.prepaidOffBill, dispute).toBe(deducts ? true : undefined)
      if (deducts) {
        expect(await pay(code, 'whole'), dispute).toMatchObject({ status: 'accepted' })
        expect(await lastPayment('C1')).toMatchObject({ advance_reservation_id: party })
      } else {
        // D180's reserve: the party settles the credit with the waiter.
        expect(await pay(code, 'whole'), dispute).toMatchObject({
          status: 'rejected',
          code: 'prepayment_reserved',
        })
      }
      await world.owner.query(
        `update restro.payments set state = 'released', reason = 'test', settled_at = now()
          where venue_id = $1 and settled_at is null`,
        [world.venueId],
      )
      await world.owner.query(
        `update restro.payment_lines set open = false where venue_id = $1 and open`,
        [world.venueId],
      )
      await world.owner.query(
        `update restro.reservations set status = 'finished', ended_at = now()
          where id = $1`,
        [party],
      )
      await world.owner.query(
        `update restro.reservation_spots set released_at = now()
          where released_at is null and tenant_id = $1`,
        [world.tenantId],
      )
      await world.owner.query(
        `update restro.sittings set ended_at = now(), end_reason = 'staff_closed'
          where venue_id = $1 and ended_at is null`,
        [world.venueId],
      )
    }
  })

  it('tells the owners once when a card dispute opens while a payment holds the credit', async () => {
    const party = await prepaidOnline(['C1'])
    await record('C1', [30_000, 24_000])
    const code = await codeOn('C1')
    expect(await pay(code, 'whole')).toMatchObject({ status: 'accepted' })
    const claim = await lastPayment('C1')
    expect((await observePrepayment(party, { dispute: 'open' })).result).toMatchObject({
      status: 'accepted',
    })
    // The same open dispute read again, and a refund beside it: no second dispute alert.
    expect((await observePrepayment(party, { dispute: 'open' })).result).toMatchObject({
      status: 'accepted',
    })
    expect(await alertsOf('prepayment_disputed_while_deducted', claim?.id ?? '')).toEqual([
      expect.objectContaining({
        details: { paymentId: claim?.id, tableId: tableOf('C1'), reservationId: party },
      }),
    ])
    // #656's own alert about the dispute stands beside it.
    expect(await alertsOf('payment_disputed', prepayments.get(party)?.id ?? '')).toHaveLength(1)
  })

  it('tells nobody about a dispute when no payment holds the credit', async () => {
    const party = await prepaidOnline(['C1'])
    expect((await observePrepayment(party, { dispute: 'open' })).result).toMatchObject({
      status: 'accepted',
    })
    const told = await world.owner.query(
      `select 1 from restro.alerts
        where kind = 'prepayment_disputed_while_deducted' and details->>'reservationId' = $1`,
      [party],
    )
    expect(told.rowCount).toBe(0)
  })

  it("lets no other venue switch the setting here, nor take another venue's party's credit", async () => {
    const other = await prepareVenue(world.app, world.tenantId, {
      name: 'Second club',
      slug: testSlug('deduction-second'),
    })
    // The other venue's own switch is its own (it has no settings row): nothing here changes.
    expect(
      await run(
        { type: 'reservation_prepayment_off_bill.set', on: false } as ServiceCommand,
        staff(other.id),
      ),
    ).toMatchObject({ status: 'refused', code: 'settings_missing' })

    const party = await prepaidOnline(['C1'])
    await record('C1', [30_000, 24_000])
    const code = await codeOn('C1')
    expect((await phoneState(code)).bill?.prepaidOffBill).toBe(true)

    // The same booking, filed under the other venue, gives this venue's table nothing to claim.
    await world.owner.query('update restro.reservations set venue_id = $2 where id = $1', [
      party,
      other.id,
    ])
    try {
      expect((await phoneState(code)).bill?.prepaidMinor).toBeUndefined()
      expect(
        await pay(code, 'whole', { prepaidMinor: 20_000, prepaidDeducts: true }),
      ).toMatchObject({ status: 'rejected', code: 'bill_changed' })
      expect(await pay(code, 'whole', { prepaidMinor: 0 })).toMatchObject({ status: 'accepted' })
      expect(await lastPayment('C1')).toMatchObject({ advance_minor: '0' })
    } finally {
      await world.owner.query('update restro.reservations set venue_id = $2 where id = $1', [
        party,
        world.venueId,
      ])
    }
  })

  it('refuses the setting where the prepayment is off or no POS can take it off, and logs a change', async () => {
    await setOnline({ prepayment: false })
    try {
      expect(
        await run({ type: 'reservation_prepayment_off_bill.set', on: false } as ServiceCommand),
      ).toMatchObject({ status: 'accepted' })
      expect(
        await run({ type: 'reservation_prepayment_off_bill.set', on: true } as ServiceCommand),
      ).toMatchObject({ status: 'refused', code: 'prepayment_not_on' })
      await setOnline({ prepayment: true })
      await world.declareCapabilities({ recordTipOnClose: true, advanceDiscountOnClose: false })
      expect(
        await run({ type: 'reservation_prepayment_off_bill.set', on: true } as ServiceCommand),
      ).toMatchObject({ status: 'refused', code: 'not_supported' })
    } finally {
      await setOnline({ prepayment: true })
      await world.declareCapabilities({ recordTipOnClose: true, advanceDiscountOnClose: true })
    }
    expect(
      await run({ type: 'reservation_prepayment_off_bill.set', on: true } as ServiceCommand),
    ).toMatchObject({ status: 'accepted', details: { prepaymentOffBill: true, changed: true } })
    const logged = await world.owner.query<{ to_state: string }>(
      `select to_state from restro.log_entries
        where venue_id = $1 and kind = 'reservation_settings.changed' order by seq desc limit 1`,
      [world.venueId],
    )
    expect(logged.rows[0]?.to_state).toBe('prepayment_off_bill_on')
  })
})
