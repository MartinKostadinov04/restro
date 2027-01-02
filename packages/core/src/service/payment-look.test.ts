// "Card payment needs a look" and the "card payments are stopped" flag (#1290), as each staff screen
// reads them, on a real Postgres and as the restro_app role: what marks a table, a booking and a song
// request, and what does not. Skipped without a database.

import { createHash, randomUUID } from 'node:crypto'
import { PAYMENT_FINAL_STATES, withTenant } from '@restro/db'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { seedAuthority, seedCan } from '../access/seed-authority'
import { createArea, createTable } from '../apply/tables'
import { hasDatabase, testSlug } from '../apply/test-database'
import { newId } from '../ids'
import { prepareModules, prepareOpenedModules, prepareVenue } from '../testing/prepare-venue'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { applyService } from './apply-service'
import type { ServiceActor } from './context'
import { endedAnswersOf, endedMoneyOf } from './ended-money'
import {
  readFloorPlan,
  readGuestList,
  readNightPayments,
  readReservationDetail,
  readReservationNight,
  readSongQueue,
  readTablesPaying,
  readTonight,
  type ServiceCommand,
} from './index'
import { CLOSED_UNRESOLVED } from './reservations/prepayment-life'

const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const HOUR = 3_600_000
// The night every read here is told it is, and never the real one: a read that takes the computer's
// clock instead looks at another service day and fails.
const NOW = new Date('2026-11-14T21:00:00.000Z')
const DAY = '2026-11-14'

describe.skipIf(!hasDatabase)('a card payment that needs a look', () => {
  let world: ServiceWorld
  let other: ServiceWorld
  let owner: ServiceActor
  const account = `simacct_${randomUUID().replaceAll('-', '')}`
  const EARLIER = 'simacct_earlier'
  const sittings = new Map<string, string>()
  const SEED = `'worker', 'system', 'test-seed'`

  const run = (text: string, values: unknown[] = []) => world.owner.query(text, values)
  const input = () => ({ tenantId: world.tenantId, venueId: world.venueId, actor: owner, now: NOW })
  const tablesPaying = (at: ServiceWorld = world) =>
    readTablesPaying(at.app, seedCan('tables.see', at.tenantId, at.venueId), NOW)
  const table = (number: number, at: ServiceWorld = world) => at.tables[number - 1] as string

  async function addAccount(at: ServiceWorld, ref: string) {
    await run(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, connected_at, source, actor, job_id)
       values ($1, $2, 'sim-pay', $3, 'connected', now(), 'restro', 'system', 'test-seed')`,
      [at.tenantId, at.venueId, ref],
    )
  }

  interface PaymentFields {
    readonly state: string
    readonly table?: number
    readonly paymentTable?: number
    /** An order paid before it goes to the POS, instead of a payment of the table's bill. */
    readonly payFirst?: boolean
    readonly song?: string
    readonly booking?: string
    readonly reason?: string
    readonly shared?: boolean
    /** What the provider answered it charged. */
    readonly chargedMinor?: number
    readonly provider?: string
    /** The provider's account it was made at, instead of the venue's own now. */
    readonly madeAt?: string
    readonly itemsBack?: boolean
    readonly serviceDate?: string
    readonly captureBefore?: Date
    readonly at?: ServiceWorld
  }

  const ENDED: readonly string[] = PAYMENT_FINAL_STATES

  /** An order of the table that is paid before it goes to the POS. */
  async function addPayFirstOrder(tableId: string) {
    const id = await world.addSentOrder({
      tableId,
      sittingId: sittings.get(tableId) as string,
      actionId: randomUUID(),
      reference: randomUUID().slice(0, 6).toUpperCase(),
      serviceDate: DAY,
    })
    await run("update restro.sent_orders set kind = 'pay_first' where id = $1", [id])
    return id
  }

  async function addPayment(fields: PaymentFields) {
    const at = fields.at ?? world
    const elsewhere = fields.song !== undefined || fields.booking !== undefined
    const tableId = elsewhere ? null : table(fields.table ?? 1, at)
    if (tableId !== null && !sittings.has(tableId)) {
      sittings.set(tableId, await at.openSitting(tableId, DAY))
    }
    const sentOrderId =
      fields.payFirst === true && tableId !== null ? await addPayFirstOrder(tableId) : null
    const id = newId('py')
    await run(
      `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, reservation_id, song_request_id,
          payment_table_id, service_date, kind, state, reason, handle_hash, amount_minor, tip_minor,
          captured_minor, shared_minor, currency, provider_kind, provider_account_ref,
          capture_before, lines_back_at, settled_at, sent_order_id, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 4000, 0, $14, $15, 'EUR',
               $21, $16, $17, $18, $19, $20, ${SEED})`,
      [
        id,
        at.tenantId,
        at.venueId,
        tableId,
        tableId === null ? null : sittings.get(tableId),
        fields.booking ?? null,
        fields.song ?? null,
        fields.paymentTable === undefined ? null : table(fields.paymentTable, at),
        fields.serviceDate ?? DAY,
        fields.booking !== undefined
          ? 'prepayment'
          : fields.song !== undefined
            ? 'song_request'
            : sentOrderId !== null
              ? 'pay_first'
              : 'on_bill',
        fields.state,
        fields.reason ?? null,
        sha(id),
        fields.chargedMinor ?? (fields.state === 'captured' ? 4000 : null),
        fields.shared === true ? 4000 : null,
        fields.madeAt ?? (at === world ? account : null),
        fields.captureBefore ?? null,
        fields.itemsBack === true ? new Date() : null,
        ENDED.includes(fields.state) ? new Date() : null,
        sentOrderId,
        fields.provider ?? 'sim-pay',
      ],
    )
    return id
  }

  async function addStep(
    paymentId: string,
    step: string,
    outcome: string,
    answer: string | null = null,
    /** The card of a group payment it is of, and the venue where it is not the world's own. */
    of: { readonly holdId?: string; readonly at?: ServiceWorld } = {},
  ) {
    await run(
      `insert into restro.payment_steps
         (tenant_id, venue_id, payment_id, step, outcome, answer, idempotency_key, hold_id,
          source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, ${SEED})`,
      [
        world.tenantId,
        (of.at ?? world).venueId,
        paymentId,
        step,
        outcome,
        answer,
        `${paymentId}:${randomUUID()}`,
        of.holdId ?? null,
      ],
    )
  }

  /** One card of a group payment. */
  async function addCard(
    paymentId: string,
    state: string,
    chargedMinor: number | null = null,
    madeAt = account,
    at: ServiceWorld = world,
  ) {
    const id = newId('ph')
    await run(
      `insert into restro.payment_holds
         (id, tenant_id, venue_id, payment_id, state, handle_hash, amount_minor, tip_minor,
          captured_minor, currency, provider_kind, provider_account_ref, settled_at,
          source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, 2000, 0, $7, 'EUR', 'sim-pay', $8, $9, ${SEED})`,
      [
        id,
        world.tenantId,
        at.venueId,
        paymentId,
        state,
        sha(id),
        chargedMinor,
        madeAt,
        ENDED.includes(state) ? new Date() : null,
      ],
    )
    return id
  }

  /** One step of asking for the money, recorded as the worker records it: the real command. */
  async function asks(
    paymentId: string,
    said: 'attempting' | 'charged' | 'not_charged',
    /** The card of a group payment it is of. */
    holdId?: string,
    at: ServiceWorld = world,
  ) {
    const command = {
      type: 'payment.step',
      paymentId,
      ...(holdId === undefined ? {} : { holdId }),
      step: 'capture',
      outcome: { attempting: 'attempting', charged: 'done', not_charged: 'refused' }[said],
      answer: said === 'not_charged' ? 'gone' : null,
      idempotencyKey: `restro:${holdId ?? paymentId}:capture`,
    } as ServiceCommand
    const { result } = await applyService(world.app, command, {
      tenantId: world.tenantId,
      venueId: at.venueId,
      origin: 'worker',
      actor: { kind: 'system' },
      jobId: `jb-${randomUUID()}`,
    })
    if (result.status !== 'accepted') throw new Error(`refused: ${result.code}`)
  }
  /** What the Log says the provider answered after the payment had ended. */
  async function lateInLog(paymentId: string): Promise<readonly string[]> {
    const { rows } = await run(
      `select to_state from restro.log_entries
        where payment_id = $1 and kind = 'payment.late_answer' order by seq`,
      [paymentId],
    )
    return rows.map((row) => row.to_state)
  }
  /**
   * The provider's answer to asking for the money. For a payment that has ended it is a late one: the
   * payment stays as it is and the Log says it.
   */
  async function answers(paymentId: string, answer: 'charged' | 'not_charged', holdId?: string) {
    await asks(paymentId, answer, holdId)
    expect((await lateInLog(paymentId)).at(-1)).toBe(answer)
  }
  const LATE = ['charged', 'not_charged'] as const

  /** Paying is paused at the venue's account, as the provider's notice records it. */
  const pausePaying = (at: ServiceWorld = world) =>
    run('update restro.payment_accounts set paying_paused_at = now() where venue_id = $1', [
      at.venueId,
    ])

  /** The venue connected another account since, and Restro lost its access to the earlier one. */
  const removeEarlierAccount = () =>
    run('update restro.payment_accounts set checks = $2 where venue_id = $1', [
      world.venueId,
      JSON.stringify({
        earlierAccounts: [
          { providerKind: 'sim-pay', accountRef: EARLIER, removedAt: '2026-11-01T10:00:00.000Z' },
        ],
      }),
    ])

  async function tonight() {
    const read = await readTonight(world.app, input())
    if (!read.ok) throw new Error(`refused: ${read.code}`)
    return read.tonight
  }
  /** What marks the table on Tonight, and on Tables: the same rule, so always the same answer. */
  async function looksOf(number: number) {
    const onTonight = (await tonight()).tables.find((one) => one.id === table(number))
    const onTables = await tablesPaying()
    const looks = (onTonight?.paymentLooks ?? []).map((one) => one.look)
    expect((onTables.looks.get(table(number)) ?? []).map((one) => one.look)).toEqual(looks)
    return looks
  }

  /** How many statements a read sends to Postgres. */
  async function statementsOf(read: () => Promise<unknown>) {
    const spy = vi.spyOn(pg.Client.prototype, 'query')
    try {
      await read()
      return spy.mock.calls.length
    } finally {
      spy.mockRestore()
    }
  }

  /** Another venue of the same organisation, with one table and guests at it. */
  async function secondVenue(): Promise<ServiceWorld> {
    const { id: venueId } = await prepareVenue(world.app, world.tenantId, {
      name: 'Second',
      slug: testSlug('look-second'),
    })
    const area = await createArea(world.app, seedAuthority(world.tenantId), venueId, 'Hall')
    if (!area.ok) throw new Error('area refused')
    const made = await createTable(world.app, seedAuthority(world.tenantId), {
      areaId: area.area.id,
      name: null,
      number: '1',
    })
    if (!made.ok) throw new Error('table refused')
    const there = made.table.id
    const sitting = newId('st')
    await run(
      `insert into restro.sittings
         (id, tenant_id, venue_id, table_id, service_date, opened_how, source, actor, job_id)
       values ($1, $2, $3, $4, $5, 'one', ${SEED})`,
      [sitting, world.tenantId, venueId, there, DAY],
    )
    sittings.set(there, sitting)
    return { ...world, venueId, tables: [there] }
  }

  beforeAll(async () => {
    world = await openServiceWorld('payment-look')
    other = await openServiceWorld('payment-look-other')
    owner = { kind: 'user', userId: await world.addUser('owner'), sessionId: 'sess-look' }
    await world.switchSongRequestsOn()
    const modules = { reservations: true, song_requests: true }
    await prepareOpenedModules(world.app, world.tenantId, {
      venueId: world.venueId,
      opened: modules,
    })
    await prepareModules(world.app, world.tenantId, { venueId: world.venueId, modules })
    await run(
      `insert into restro.reservation_settings
         (tenant_id, venue_id, turn_minutes, source, actor, job_id)
       values ($1, $2, 120, 'staff', 'system', 'test-seed')
       on conflict do nothing`,
      [world.tenantId, world.venueId],
    )
    await run(
      `insert into restro.song_settings (tenant_id, venue_id, source, actor, job_id)
       values ($1, $2, 'staff', 'system', 'test-seed') on conflict do nothing`,
      [world.tenantId, world.venueId],
    )
    await addAccount(world, account)
    await addAccount(other, `simacct_${randomUUID().replaceAll('-', '')}`)
    expect((await tonight()).serviceDate).toBe(DAY)
  }, 180_000)

  beforeEach(async () => {
    await run(
      `update restro.payments set state = 'released', reason = null, settled_at = now()
        where venue_id = any($1)`,
      [[world.venueId, other.venueId]],
    )
    await run(
      `update restro.payment_accounts set paying_paused_at = null, state = 'connected', checks = '{}'
        where venue_id = $1`,
      [world.venueId],
    )
  })

  afterAll(async () => {
    for (const one of [world, other]) {
      await one?.owner.query('delete from restro.payment_accounts where tenant_id = $1', [
        one.tenantId,
      ])
      await one?.close()
    }
  })

  describe('a table', () => {
    it('is marked for an open payment that cannot go on while paying is stopped', async () => {
      await addPayment({ state: 'held', table: 1 })
      expect(await looksOf(1)).toEqual([])
      await pausePaying()
      expect(await looksOf(1)).toEqual(['open'])
      expect(await looksOf(2)).toEqual([])
    })

    it('is marked while the provider refuses Restro, and not for a refused card', async () => {
      const refused = await addPayment({ state: 'closed', table: 1 })
      await addStep(refused, 'capture', 'attempting')
      await addStep(refused, 'capture', 'refused', 'access_lost')
      const card = await addPayment({ state: 'closed', table: 2 })
      await addStep(card, 'capture', 'refused', 'card_declined')
      expect(await looksOf(1)).toEqual(['open'])
      expect(await looksOf(2)).toEqual([])
      // Paying works again: the last answer is what counts.
      await addStep(refused, 'capture', 'done')
      expect(await looksOf(1)).toEqual([])
    })

    it('is marked while a payment Restro stopped asking for is not over', async () => {
      const stopped = await addPayment({ state: 'cancelling', table: 1 })
      await addStep(stopped, 'stopCapture', 'done', 'access_removed')
      expect(await looksOf(1)).toEqual(['open'])
    })

    it('is not marked by a payment that is only slow', async () => {
      const slow = await addPayment({ state: 'closed', table: 1 })
      await addStep(slow, 'capture', 'attempting')
      await addStep(slow, 'capture', 'unknown')
      await run(
        `update restro.payments set created_at = now() - interval '5 hours' where id = $1`,
        [slow],
      )
      expect(await looksOf(1)).toEqual([])
    })

    it('is marked by one that ended with nobody knowing if the card was charged', async () => {
      await addPayment({ state: 'outcome_unknown', table: 1 })
      await addPayment({ state: 'captured', table: 2 })
      expect(await looksOf(1)).toEqual(['unknown'])
      expect(await looksOf(2)).toEqual([])
    })

    it('is marked by one not charged only while its items are still set aside', async () => {
      await addPayment({ state: 'not_charged', table: 1 })
      await addPayment({ state: 'not_charged', table: 2, itemsBack: true })
      expect(await looksOf(1)).toEqual(['locked'])
      expect(await looksOf(2)).toEqual([])
    })

    it('says apart a shared bill with one card charged, whose items are still set aside', async () => {
      const shared = await addPayment({ state: 'not_charged', table: 1, shared: true })
      await addCard(shared, 'captured', 2000)
      await addCard(shared, 'not_charged')
      expect(await looksOf(1)).toEqual(['locked_charged'])
    })

    it("says apart an order paid first, whose items were never on the guests' bill", async () => {
      await addPayment({ state: 'not_charged', table: 1, payFirst: true })
      expect(await looksOf(1)).toEqual(['locked_order'])
      // Its items went back to the guests' phones: nothing to look at.
      await addPayment({ state: 'not_charged', table: 2, payFirst: true, itemsBack: true })
      expect(await looksOf(2)).toEqual([])
    })

    it('no longer says "not charged" of a card the provider says later it charged', async () => {
      const id = await addPayment({ state: 'not_charged' })
      expect(await looksOf(1)).toEqual(['locked'])
      await answers(id, 'charged')
      expect(await looksOf(1)).toEqual(['locked_charged'])
    })

    it('nor of a shared bill with one card that it says later it charged', async () => {
      const id = await addPayment({ state: 'not_charged', shared: true })
      const card = await addCard(id, 'not_charged')
      await addCard(id, 'not_charged')
      expect(await looksOf(1)).toEqual(['locked'])
      await answers(id, 'charged', card)
      expect(await looksOf(1)).toEqual(['locked_charged'])
    })

    it.each(LATE)('no longer says "not known" once the provider answers: %s', async (answer) => {
      const id = await addPayment({ state: 'outcome_unknown' })
      expect(await looksOf(1)).toEqual(['unknown'])
      await answers(id, answer)
      expect(await looksOf(1)).toEqual(['unknown_answered'])
    })

    describe('with a shared bill that ended not known', () => {
      /** Its cards: each is charged, or was asked for and has not answered. */
      async function endedBill(cards: readonly ('charged' | 'unanswered')[], number = 1) {
        const id = await addPayment({
          state: 'outcome_unknown',
          table: number,
          shared: true,
          ...(cards.includes('charged') ? { chargedMinor: 2000 } : {}),
        })
        const ids: string[] = []
        for (const card of cards) {
          if (card === 'charged') ids.push(await addCard(id, 'captured', 2000))
          else {
            const asked = await addCard(id, 'outcome_unknown')
            await asks(id, 'attempting', asked)
            ids.push(asked)
          }
        }
        return { id, cards: ids as [string, string] }
      }

      it('no longer says "not known" once its last card is not charged, another charged', async () => {
        const { id, cards } = await endedBill(['charged', 'unanswered'])
        expect(await looksOf(1)).toEqual(['unknown'])
        await asks(id, 'not_charged', cards[1])
        // The Log never says "not charged" of a bill a card of which was charged.
        expect(await lateInLog(id)).toEqual([])
        expect(await looksOf(1)).toEqual(['unknown_answered'])
      })

      it.each(LATE)(
        'says "not known" while a card has not answered, until that one is %s',
        async (answer) => {
          const { id, cards } = await endedBill(['unanswered', 'unanswered'])
          await answers(id, 'charged', cards[0])
          expect(await looksOf(1)).toEqual(['unknown'])
          await asks(id, answer, cards[1])
          expect(await looksOf(1)).toEqual(['unknown_answered'])
        },
      )

      it('says whether all its cards were charged, some of them or none', async () => {
        const answerOf = async (id: string) => {
          const ended = [{ id, state: 'outcome_unknown', sharedMinor: 4000 }]
          const answer = await withTenant(world.app, world.tenantId, (tx) =>
            endedAnswersOf(tx, world.venueId, ended),
          )
          return answer.get(id)
        }
        const all = await endedBill(['charged', 'unanswered'])
        expect(await answerOf(all.id)).toBeUndefined()
        await answers(all.id, 'charged', all.cards[1])
        expect(await answerOf(all.id)).toBe('all')
        const some = await endedBill(['charged', 'unanswered'])
        await asks(some.id, 'not_charged', some.cards[1])
        expect(await answerOf(some.id)).toBe('some')
        const none = await endedBill(['unanswered', 'unanswered'])
        await asks(none.id, 'not_charged', none.cards[0])
        await asks(none.id, 'not_charged', none.cards[1])
        expect(await answerOf(none.id)).toBe('none')
      })

      it('says "not known" while no card has answered, and while only one has', async () => {
        const { id, cards } = await endedBill(['unanswered', 'unanswered'])
        expect(await looksOf(1)).toEqual(['unknown'])
        await asks(id, 'not_charged', cards[0])
        expect(await looksOf(1)).toEqual(['unknown'])
        await answers(id, 'not_charged', cards[1])
        expect(await looksOf(1)).toEqual(['unknown_answered'])
      })

      it.each([
        ['done', null, 'unknown_answered'],
        ['unknown', 'landed', 'unknown_answered'],
        ['refused', 'access_lost', 'unknown'],
      ])(
        'reads a card let go as answered, and not one it could not let go: %s %s',
        async (outcome, answer, look) => {
          const { id, cards } = await endedBill(['charged', 'unanswered'])
          await addStep(id, 'release', outcome, answer, { holdId: cards[1] })
          expect(await looksOf(1)).toEqual([look])
        },
      )

      it("is never read with the cards, steps or Log of the organisation's other venue", async () => {
        const at = await secondVenue()
        const bill = () => addPayment({ state: 'not_charged', shared: true, at })
        const [card, step, entry] = [await bill(), await bill(), await bill()]
        await addCard(card, 'captured', 2000, account, at)
        const asked = await addCard(step, 'outcome_unknown', null, account, at)
        await addStep(step, 'capture', 'attempting', null, { holdId: asked, at })
        await asks(entry, 'charged', await addCard(entry, 'outcome_unknown', null, account, at), at)
        const moneyAt = async (venueId: string) => {
          const ended = [card, step, entry].map((id) => ({
            id,
            state: 'not_charged',
            shared: true,
          }))
          const money = await withTenant(world.app, world.tenantId, (tx) =>
            endedMoneyOf(tx, venueId, ended),
          )
          return ended.map(({ id }) => money.get(id))
        }
        expect(await moneyAt(at.venueId)).toEqual(['charged', 'unknown', 'charged'])
        expect(await moneyAt(world.venueId)).toEqual(Array(3).fill('not_charged'))
      })

      it('is read in the same number of statements, however many there are', async () => {
        await endedBill(['charged', 'unanswered'])
        const one = await statementsOf(tonight)
        for (const number of [2, 3, 4]) await endedBill(['unanswered', 'unanswered'], number)
        expect(await statementsOf(tonight)).toBe(one)
      })
    })

    it('keeps what it says of a payment when the late answer is of another one there', async () => {
      await addPayment({ state: 'not_charged' })
      await addPayment({ state: 'outcome_unknown' })
      const another = await addPayment({ state: 'not_charged', itemsBack: true })
      expect(await looksOf(1)).toEqual(['unknown', 'locked'])
      await answers(another, 'charged')
      expect(await looksOf(1)).toEqual(['unknown', 'locked'])
    })

    it('stays unmarked by a late answer once the items are back', async () => {
      const id = await addPayment({ state: 'not_charged', itemsBack: true })
      await answers(id, 'charged')
      expect(await looksOf(1)).toEqual([])
    })

    it('no longer says "not charged" of an order paid first, charged late', async () => {
      const id = await addPayment({ state: 'not_charged', payFirst: true })
      expect(await looksOf(1)).toEqual(['locked_order'])
      await answers(id, 'charged')
      expect(await looksOf(1)).toEqual(['locked_order_charged'])
    })

    it.each([
      ['its card not charged', {}, 'locked'],
      ['an order whose items may be at the POS', { payFirst: true }, 'locked_order'],
    ])('is on the end of the night too, "To fix": %s', async (_, fields, look) => {
      const id = await addPayment({ state: 'not_charged', ...fields })
      expect(await looksOf(1)).toEqual([look])
      const end = await readNightPayments(world.app, input())
      if (!end.ok) throw new Error(end.code)
      const { fix, unknown } = end.payments
      const ids = [...fix.map((row) => row.payment.id), ...unknown.map((row) => row.paymentId)]
      expect(ids).toEqual([id])
    })

    /** The payments of table 1, and what a person has to look at there. */
    const CASES: readonly (readonly [string, readonly string[], () => Promise<unknown>])[] = [
      [
        'one Restro stopped asking for, whose bill is closed at the POS',
        [],
        async () => addStep(await addPayment({ state: 'closed' }), 'stopCapture', 'done'),
      ],
      [
        'one the provider has charged, with only its own ending left',
        [],
        async () => {
          await addPayment({ state: 'closed', chargedMinor: 4000 })
          await pausePaying()
        },
      ],
      [
        'a shared bill with one card charged, the others no longer asked for',
        ['open'],
        async () => {
          const id = await addPayment({ state: 'cancelling', shared: true, chargedMinor: 2000 })
          await addStep(id, 'stopCapture', 'done')
        },
      ],
      [
        'one with no card yet, while paying is stopped',
        [],
        async () => {
          await addPayment({ state: 'requested' })
          await addPayment({ state: 'priced' })
          await pausePaying()
        },
      ],
      [
        'one made at an earlier account that Restro lost, while the account now works',
        ['open'],
        async () => {
          await addPayment({ state: 'held', madeAt: EARLIER })
          await removeEarlierAccount()
        },
      ],
      [
        'a shared bill with one open card at that earlier account',
        ['open'],
        async () => {
          const id = await addPayment({ state: 'held', shared: true })
          await addCard(id, 'held')
          await addCard(id, 'held', null, EARLIER)
          await removeEarlierAccount()
        },
      ],
      [
        'one the provider refused Restro, asked again with no answer yet',
        ['open'],
        async () => {
          const id = await addPayment({ state: 'closed' })
          await addStep(id, 'capture', 'refused', 'access_lost')
          await addStep(id, 'capture', 'attempting')
          await addStep(id, 'capture', 'unknown')
        },
      ],
      [
        'an order paid first, with nobody knowing if the card was charged',
        ['unknown'],
        () => addPayment({ state: 'outcome_unknown', payFirst: true }),
      ],
      [
        'two of those from two providers, each to be looked up at its own',
        ['unknown', 'unknown'],
        async () => {
          await addPayment({ state: 'outcome_unknown' })
          await addPayment({ state: 'outcome_unknown', provider: 'sim-pay-two' })
        },
      ],
    ]
    it.each(CASES)('%s: %j', async (_what, looks, arrange) => {
      await arrange()
      expect(await looksOf(1)).toEqual(looks)
    })

    it('is marked once for a group payment, however many cards it has', async () => {
      const shared = await addPayment({ state: 'held', table: 1, shared: true })
      await addCard(shared, 'held')
      await addCard(shared, 'held')
      await addCard(shared, 'awaiting_guest')
      await pausePaying()
      expect(await looksOf(1)).toEqual(['open'])
    })

    it("marks the guests' table and not the payment table", async () => {
      await addPayment({ state: 'closed', table: 1, paymentTable: 4 })
      await pausePaying()
      expect(await looksOf(1)).toEqual(['open'])
      expect(await looksOf(4)).toEqual([])
    })

    it('keeps an open mark on any day, and an ended one only on its own service day', async () => {
      await addPayment({ state: 'held', table: 1, serviceDate: '2020-01-01' })
      await addPayment({ state: 'outcome_unknown', table: 2, serviceDate: '2020-01-01' })
      await addPayment({ state: 'not_charged', table: 3, serviceDate: '2020-01-01' })
      await pausePaying()
      expect(await looksOf(1)).toEqual(['open'])
      expect(await looksOf(2)).toEqual([])
      expect(await looksOf(3)).toEqual([])
    })

    it('says the same truth once and two truths in one order, whichever came first', async () => {
      await addPayment({ state: 'not_charged', table: 1 })
      await addPayment({ state: 'held', table: 1 })
      await addPayment({ state: 'closed', table: 1 })
      await pausePaying()
      expect(await looksOf(1)).toEqual(['open', 'locked'])
    })

    it("is never read with the tables of the organisation's other venue", async () => {
      const at = await secondVenue()
      await addPayment({ state: 'outcome_unknown', table: 1, at })
      const mine = await tablesPaying()
      expect([...mine.looks.keys()]).toEqual([])
    })

    it("is never marked by another venue's payment", async () => {
      await addPayment({ state: 'outcome_unknown', table: 1, at: other })
      const mine = await tablesPaying()
      const theirs = await tablesPaying(other)
      expect([...mine.looks.keys()]).toEqual([])
      expect([...theirs.looks.keys()]).toEqual([table(1, other)])
    })
  })

  describe('a booking', () => {
    const paymentOf = new Map<string, string>()
    /** A booking of tonight with its prepayment, and what marks it in the list and on its sheet. */
    async function addBooking(fields: {
      state: string
      reason?: string
      captureBefore?: Date
      prepay?: string
    }) {
      const id = newId('rv')
      await run(
        `insert into restro.reservations
           (id, tenant_id, venue_id, service_date, starts_at, kind, status, party_size, party_label,
            source, actor, job_id)
         values ($1, $2, $3, $4::date, ($4::date + time '20:00') at time zone 'UTC', 'booking',
                 'reserved', 4, 'Maria', 'restro', 'system', 'test-seed')`,
        [id, world.tenantId, world.venueId, DAY],
      )
      const paymentId = await addPayment({ ...fields, booking: id })
      paymentOf.set(id, paymentId)
      await run(
        `update restro.reservations
            set prepay_payment_id = $2, prepay_state = $3, prepay_minor = 4000,
                prepay_currency = 'EUR',
                prepay_method = case when $3 = 'taken' then 'online' end
          where id = $1`,
        [id, paymentId, fields.prepay ?? 'held'],
      )
      return id
    }
    async function lookOf(id: string) {
      const list = await readReservationNight(world.app, input())
      const sheet = await readReservationDetail(world.app, { ...input(), reservationId: id })
      if (!list.ok || !sheet.ok) throw new Error('refused')
      const row = list.night.rows.find((one) => one.id === id)
      expect(row).toBeDefined()
      expect(sheet.detail?.row.paymentLook).toBe(row?.paymentLook)
      return row?.paymentLook
    }

    it('is marked once its open prepayment is past its deadline, and not before', async () => {
      const past = new Date(NOW.getTime() - HOUR)
      const ahead = new Date(NOW.getTime() + 100 * HOUR)
      expect(await lookOf(await addBooking({ state: 'held', captureBefore: past }))).toBe('open')
      expect(await lookOf(await addBooking({ state: 'held', captureBefore: ahead }))).toBeNull()
      // The guest is still paying it: nothing to look at.
      const paying = await addBooking({ state: 'awaiting_guest', prepay: 'asked' })
      expect(await lookOf(paying)).toBeNull()
    })

    it('is marked where nobody knows if the prepayment was charged, and not once it was', async () => {
      expect(await lookOf(await addBooking({ state: 'outcome_unknown' }))).toBe('unknown')
      expect(await lookOf(await addBooking({ state: 'captured', prepay: 'taken' }))).toBeNull()
      // A person closed it as unresolved: they looked at it already.
      const closed = await addBooking({ state: 'unconfirmed', reason: CLOSED_UNRESOLVED })
      expect(await lookOf(closed)).toBeNull()
    })

    it.each(LATE)(
      'stays marked, and is told as answered, after a late answer: %s',
      async (answer) => {
        const id = await addBooking({ state: 'outcome_unknown' })
        const other = await addBooking({ state: 'outcome_unknown' })
        await answers(paymentOf.get(id) as string, answer)
        expect(await lookOf(id)).toBe('unknown_answered')
        expect(await lookOf(other)).toBe('unknown')
      },
    )

    it('is told as answered in the bin too', async () => {
      const id = await addBooking({ state: 'outcome_unknown' })
      await run('update restro.reservations set deleted_at = now() where id = $1', [id])
      const binned = async () => {
        const list = await readReservationNight(world.app, input())
        if (!list.ok) throw new Error('refused')
        return list.night.deleted.find((one) => one.id === id)?.paymentLook
      }
      expect(await binned()).toBe('unknown')
      await answers(paymentOf.get(id) as string, 'not_charged')
      expect(await binned()).toBe('unknown_answered')
    })

    it('is listed in the same number of statements, however many are not known', async () => {
      const list = () => readReservationNight(world.app, input())
      await addBooking({ state: 'outcome_unknown' })
      const one = await statementsOf(list)
      for (const _ of [2, 3]) await addBooking({ state: 'outcome_unknown' })
      expect(await statementsOf(list)).toBe(one)
    })
  })

  describe('a song request', () => {
    const priceId = newId('pl')
    const paymentOf = new Map<string, string>()
    let entered = 0

    beforeAll(async () => {
      await run(
        `insert into restro.song_prices
           (id, tenant_id, venue_id, request_minor, greeting_minor, currency, source, actor, job_id)
         values ($1, $2, $3, 1000, 3800, 'EUR', 'staff', 'system', 'test-seed')`,
        [priceId, world.tenantId, world.venueId],
      )
    })

    /** A paid song the DJ has, with its payment. */
    async function addSong(state: string) {
      const [songId, id] = [newId('sg'), newId('sq')]
      await run(
        `insert into restro.songs (id, provider_kind, provider_ref, title, artist, source, actor, job_id)
         values ($1, 'sim-music', $2, 'Alpha', 'A Band', 'restro', 'system', 'test-seed')`,
        [songId, `ref-${songId}`],
      )
      await run(
        `insert into restro.song_requests
           (id, tenant_id, venue_id, service_date, kind, song_id, guest_session_hash, status,
            is_free, amount_minor, price_id, currency, supporters, asked_at, release_by,
            source, actor, job_id)
         values ($1, $2, $3, $4, 'song', $5, $6, 'with_dj', false, 1000, $7, 'EUR', 1, $8,
                 $8::timestamptz + interval '1 hour', 'guest', 'guest', 'test-seed')`,
        [id, world.tenantId, world.venueId, DAY, songId, sha(id), priceId, NOW],
      )
      entered += 1
      await run(
        `insert into restro.song_awaiting
           (tenant_id, venue_id, service_date, song_request_id, entered_no, source, actor, job_id)
         values ($1, $2, $3, $4, $5, 'restro', 'system', 'test-seed')`,
        [world.tenantId, world.venueId, DAY, id, entered],
      )
      paymentOf.set(id, await addPayment({ state, song: id }))
      return id
    }
    /** A paid song behind the DJ's set: a guest's hold stands behind it. */
    async function addWaiting() {
      const id = await addSong('held')
      await run('delete from restro.song_awaiting where song_request_id = $1', [id])
      await run("update restro.song_requests set status = 'waiting' where id = $1", [id])
      await run(
        `insert into restro.song_supports
           (id, tenant_id, venue_id, song_request_id, guest_session_hash, payment_id, amount_minor,
            source, actor, job_id)
         select $1, tenant_id, venue_id, song_request_id, $2, id, 1000, 'guest', 'guest', 'test-seed'
           from restro.payments where song_request_id = $3`,
        [newId('sb'), sha(id), id],
      )
      return id
    }
    async function queue() {
      const read = await readSongQueue(world.app, input())
      if (!read.ok) throw new Error(`refused: ${read.code}`)
      return read.queue
    }
    async function looks(id: string) {
      const found = (await queue()).set.find((one) => one.id === id)
      expect(found).toBeDefined()
      return found?.paymentLooks.map((one) => one.look)
    }

    it('is marked while its payment is open and cannot go on', async () => {
      const id = await addSong('held')
      expect(await looks(id)).toEqual([])
      await pausePaying()
      expect(await looks(id)).toEqual(['open'])
      expect((await queue()).cardsStopped).toMatchObject({ problem: 'paused' })
    })

    it('is marked where nobody knows if the card was charged, and not once it was', async () => {
      expect(await looks(await addSong('outcome_unknown'))).toEqual(['unknown'])
      expect(await looks(await addSong('captured'))).toEqual([])
    })

    it.each(LATE)('no longer says "not known" once the provider answers: %s', async (answer) => {
      const id = await addSong('outcome_unknown')
      await answers(paymentOf.get(id) as string, answer)
      expect(await looks(id)).toEqual(['unknown_answered'])
    })

    it('is marked behind the set as in it', async () => {
      const id = await addWaiting()
      const waiting = async () =>
        (await queue()).queue.find((one) => one.id === id)?.paymentLooks.map((one) => one.look)
      expect(await waiting()).toEqual([])
      await pausePaying()
      expect(await waiting()).toEqual(['open'])
    })
  })

  describe('the flag', () => {
    /** The flag as each panel reads it. */
    async function flags() {
      const [tables, night, plan, guests, songs, end] = [
        await tablesPaying(),
        await readReservationNight(world.app, input()),
        await readFloorPlan(world.app, input()),
        await readGuestList(world.app, input()),
        await readSongQueue(world.app, input()),
        await readNightPayments(world.app, input()),
      ]
      if (!night.ok || !plan.ok || !guests.ok || !songs.ok || !end.ok) throw new Error('refused')
      return {
        tables: tables.cardsStopped?.problem ?? null,
        night: night.access.cardsStopped?.problem ?? null,
        plan: plan.access.cardsStopped?.problem ?? null,
        guests: guests.access.cardsStopped?.problem ?? null,
        songs: songs.queue.cardsStopped?.problem ?? null,
        end: end.payments.cardsStopped?.problem ?? null,
      }
    }
    const everywhere = (state: string | null) => ({
      tables: state,
      night: state,
      plan: state,
      guests: state,
      songs: state,
      end: state,
    })

    it('shows on every panel while card payments are stopped, and on none while they work', async () => {
      expect(await flags()).toEqual(everywhere(null))
      await pausePaying()
      expect(await flags()).toEqual(everywhere('paused'))
      expect((await tonight()).paying).toBe('paused')
    })

    it("is the venue's own, never that of the organisation's other venue", async () => {
      const second = await secondVenue()
      await addAccount(second, `simacct_${randomUUID().replaceAll('-', '')}`)
      const problems = async () =>
        [await tablesPaying(), await tablesPaying(second)].map(
          (one) => one.cardsStopped?.problem ?? null,
        )
      await pausePaying()
      expect(await problems()).toEqual(['paused', null])
      await pausePaying(second)
      await run('update restro.payment_accounts set paying_paused_at = null where venue_id = $1', [
        world.venueId,
      ])
      expect(await problems()).toEqual([null, 'paused'])
    })

    it.each([
      ['account_closed', 'closed'],
      ['access_removed', 'lost'],
    ])('tells why Restro lost its access: %s', async (lostReason, problem) => {
      await run(
        "update restro.payment_accounts set state = 'lost_access', checks = $2 where venue_id = $1",
        [world.venueId, JSON.stringify({ lostReason })],
      )
      expect(await flags()).toEqual(everywhere(problem))
    })

    it("stays away while Restro's own connection pause shows", async () => {
      await pausePaying()
      const pause = newId('pa')
      await run(
        `insert into restro.pauses
           (id, tenant_id, venue_id, service_date, scope, target_id, cause, restro_started,
            source, actor, job_id)
         values ($1, $2, $3, $4, 'venue', $3, 'pos_unreachable', true, ${SEED})`,
        [pause, world.tenantId, world.venueId, DAY],
      )
      try {
        expect(await flags()).toEqual(everywhere(null))
      } finally {
        await run('update restro.pauses set lifted_at = now() where id = $1', [pause])
      }
    })

    it('stays while only a person paused ordering', async () => {
      await pausePaying()
      const pause = newId('pa')
      await run(
        `insert into restro.pauses
           (id, tenant_id, venue_id, service_date, scope, target_id, cause, restro_started,
            source, actor, job_id)
         values ($1, $2, $3, $4, 'venue', $3, 'staff', false, ${SEED})`,
        [pause, world.tenantId, world.venueId, DAY],
      )
      try {
        expect(await flags()).toEqual(everywhere('paused'))
        expect((await tonight()).paying).toBe('paused')
      } finally {
        await run('update restro.pauses set lifted_at = now() where id = $1', [pause])
      }
    })

    it('is on no panel of a venue with no payment account', async () => {
      await run('delete from restro.payment_accounts where venue_id = $1', [world.venueId])
      try {
        expect(await flags()).toEqual(everywhere(null))
      } finally {
        await addAccount(world, account)
      }
    })
  })

  it('reads Tonight in the same number of statements, however many tables are marked', async () => {
    const counted = () => statementsOf(tonight)
    await addPayment({ state: 'held', table: 1 })
    const none = await counted()
    await pausePaying()
    expect(await counted()).toBe(none)
    for (const number of [2, 3, 4]) await addPayment({ state: 'held', table: number })
    expect(await counted()).toBe(none)
    expect(
      (await tonight()).tables.filter((each) => (each.paymentLooks ?? []).length > 0),
    ).toHaveLength(4)
  })
})
