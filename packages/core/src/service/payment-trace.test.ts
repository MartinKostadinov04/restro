// What each payment keeps of why it stopped (#1290, D213), on a real Postgres as the restro_app
// role: why Restro could not end it by itself, that Restro's team was told of it and what the last
// call was answered, the provider's own name for each call, and which pause ended it. Everything is
// read back as it is stored. Skipped without a database.
//
// The songs' part is in `songs/undo-minute.test.ts`, a booking's in `reservations/money.test.ts`,
// and the count of a stop in `stop-chain.test.ts`.
import { randomUUID } from 'node:crypto'

import { withTenant } from '@restro/db'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { cancelsOf } from './cancelled-by'
import type { ServiceActor } from './context'
import { applyService, type ServiceCommand } from './index'
import { readNightPayments, readPaymentDetail } from './night-payments'
import { readLog, readNight } from './night-read'
import { readTonight } from './read'

const NOT_ENDED = 'payment.not_ended'
const TEAM_TOLD = 'payment.team_told'
const NOTICE = {
  eventId: 'evt_trace_1',
  providerAt: '2026-12-20T20:00:00.000Z',
  receivedAt: '2026-12-20T20:00:05.000Z',
}

interface Entry {
  readonly reason: string | null
  readonly toState: string | null
  readonly cause: string | null
  readonly details: Record<string, unknown>
  readonly retention: string
}

describe.skipIf(!hasDatabase)('what a payment keeps of why it stopped (restro_app role)', () => {
  let world: ServiceWorld
  let ownerId: string
  let account: string

  beforeAll(async () => {
    world = await openServiceWorld('payment-trace')
    ownerId = await world.addUser('owner')
  })
  afterAll(async () => {
    await world?.close()
  })

  const owner = (): ServiceActor => ({
    kind: 'user',
    userId: ownerId,
    sessionId: `sess-${randomUUID()}`,
  })
  const apply = async (command: Record<string, unknown>, origin: 'worker' | 'staff' = 'worker') => {
    const { result } = await applyService(world.app, command as unknown as ServiceCommand, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      origin,
      actor: origin === 'worker' ? { kind: 'system' } : owner(),
      jobId: `job-${randomUUID()}`,
      ...(origin === 'staff' ? { signedInAt: new Date() } : {}),
    })
    return result
  }
  const accepted = async (...args: Parameters<typeof apply>) => {
    const result = await apply(...args)
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'accepted' })
    return (result as { details?: Record<string, unknown> }).details ?? {}
  }

  const connect = async () => {
    const ref = `acct_${randomUUID().slice(0, 8)}`
    await accepted({ type: 'payment_account.connect', providerKind: 'sim-pay' }, 'staff')
    await accepted({ type: 'payment_account.started', accountRef: ref, guestHost: null })
    await accepted({
      type: 'payment_account.observed',
      accountRef: ref,
      canTakePayments: true,
      missing: [],
      afterReturn: true,
      guestHost: null,
      displayName: null,
    })
    return ref
  }
  const removed = (ref = account) =>
    accepted({ type: 'payment_account.lost', accountRef: ref, notice: NOTICE })
  const lastRemoval = async () =>
    (
      await world.owner.query<{ seq: string }>(
        `select max(seq) as seq from restro.log_entries
          where venue_id = $1 and kind = 'payment_account.removed'`,
        [world.venueId],
      )
    ).rows[0]?.seq ?? null

  /** A table payment as it stands; its place is the world's second table. */
  const seed = async (state = 'held', more: Record<string, unknown> = {}) => {
    const tableId = world.tables[1] as string
    const open = await world.owner.query<{ id: string }>(
      'select id from restro.sittings where table_id = $1 and ended_at is null',
      [tableId],
    )
    const row = {
      id: newId('py'),
      tenant_id: world.tenantId,
      venue_id: world.venueId,
      table_id: tableId,
      sitting_id: open.rows[0]?.id ?? (await world.openSitting(tableId)),
      service_date: '2026-12-20',
      kind: 'on_bill',
      state,
      handle_hash: randomUUID().replaceAll('-', '').repeat(2),
      currency: 'EUR',
      provider_kind: 'sim-pay',
      provider_account_ref: account as string | null,
      amount_minor: 1000,
      source: 'restro',
      actor: 'system',
      job_id: 'test-seed',
      ...more,
    }
    const names = Object.keys(row)
    await world.owner.query(
      `insert into restro.payments (${names.join(', ')})
       values (${names.map((_, index) => `$${index + 1}`).join(', ')})`,
      Object.values(row),
    )
    return row.id
  }
  /** One recorded call of the payment, some minutes ago. */
  const stepped = (
    id: string,
    step: string,
    outcome: string,
    answer: string | null = null,
    { minutesAgo = 0, key = null as string | null } = {},
  ) =>
    world.owner.query(
      `insert into restro.payment_steps
         (tenant_id, venue_id, payment_id, step, outcome, answer, idempotency_key, at,
          source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, now() - make_interval(mins => $8::int),
               'restro', 'system', 'test-seed')`,
      [world.tenantId, world.venueId, id, step, outcome, answer, key, minutesAgo],
    )
  const entries = async (id: string, kind: string) =>
    (
      await world.owner.query<Entry>(
        `select reason, to_state as "toState", cause_seq as cause, details, retention
           from restro.log_entries
          where venue_id = $1 and payment_id = $2 and kind = $3 order by seq`,
        [world.venueId, id, kind],
      )
    ).rows
  const alertsOf = async (id: string) =>
    (
      await world.owner.query<{ kind: string; details: Record<string, unknown> }>(
        `select kind, details from restro.alerts
          where venue_id = $1 and subject_id = $2 order by raised_at, id`,
        [world.venueId, id],
      )
    ).rows
  const stateOf = async (id: string) =>
    (
      await world.owner.query<Record<string, unknown>>(
        'select state, reason, settled_at from restro.payments where id = $1',
        [id],
      )
    ).rows[0]

  /** The payment's lines of a night of the Log (today's), newest first, as the owner reads them. */
  const logOf = async (paymentId: string, actor = owner(), day?: string) => {
    const read = await readLog(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor,
      ...(day === undefined ? {} : { day }),
      limit: 500,
    })
    if (!read.ok) throw new Error(read.code)
    return read.page.rows.filter((line) => line.paymentId === paymentId) as (Omit<
      (typeof read.page.rows)[number],
      'because' | 'cards'
    > & { readonly because?: unknown; readonly cards?: unknown })[]
  }

  beforeEach(async () => {
    account = await connect()
  })
  afterEach(async () => {
    await world.owner.query(
      `update restro.payments set state = 'released', reason = 'test', settled_at = now()
        where venue_id = $1 and settled_at is null`,
      [world.venueId],
    )
    await world.owner.query('delete from restro.alerts where venue_id = $1', [world.venueId])
    await world.owner.query('delete from restro.payment_accounts where venue_id = $1', [
      world.venueId,
    ])
    await world.owner.query(
      "update restro.pauses set lifted_at = now(), lifted_by = 'system' where venue_id = $1",
      [world.venueId],
    )
  })

  describe('why Restro could not end it by itself', () => {
    const gone = (paymentId: string) => accepted({ type: 'payment.account_gone', paymentId })

    it('is kept once, with the provider’s kind, and the payment stays as it is', async () => {
      const id = await seed()
      const before = await stateOf(id)
      expect(await gone(id)).toMatchObject({
        state: 'held',
        changed: false,
        notEnded: 'account_not_removed',
      })
      expect(await gone(id)).toMatchObject({ changed: false, notEnded: 'account_not_removed' })
      expect(await entries(id, NOT_ENDED)).toEqual([
        {
          reason: 'account_not_removed',
          toState: null,
          cause: null,
          details: { providerKind: 'sim-pay' },
          retention: 'record',
        },
      ])
      expect(await stateOf(id)).toEqual(before)
      expect(await alertsOf(id)).toEqual([])
    })

    it('says which one, and points at the removal', async () => {
      const cases: [string, () => Promise<string>][] = [
        ['account_unrecorded', () => seed('held', { provider_account_ref: null })],
        ['payment_captured', () => seed('checked', { captured_minor: 1000 })],
        [
          'close_attempted',
          async () => {
            const id = await seed('checked')
            await stepped(id, 'payAndClose', 'attempting', 'pos-bill-7')
            return id
          },
        ],
        [
          'lines_moving',
          async () => {
            const id = await seed('queued')
            await stepped(id, 'isolateLines', 'attempting')
            return id
          },
        ],
      ]
      const seeded: [string, string][] = []
      for (const [code, make] of cases) seeded.push([code, await make()])
      await removed()
      const cause = await lastRemoval()
      expect(cause).not.toBeNull()
      for (const [code, id] of seeded) {
        expect(await gone(id), code).toMatchObject({ changed: false, notEnded: code })
        expect(await entries(id, NOT_ENDED), code).toMatchObject([{ reason: code, cause }])
      }
      // The till's own name of the bill stays in the backend (rule 3).
      expect(JSON.stringify(await entries(seeded[2]?.[1] ?? '', NOT_ENDED))).not.toContain(
        'pos-bill',
      )
    })

    it('writes one more for another reason, and one more for another removal', async () => {
      const id = await seed('queued')
      await stepped(id, 'isolateLines', 'attempting')
      await gone(id)
      await removed()
      const first = await lastRemoval()
      await gone(id)
      await gone(id)
      const said = async () =>
        (await entries(id, NOT_ENDED)).map((entry) => [entry.reason, entry.cause])
      expect(await said()).toEqual([
        ['account_not_removed', null],
        ['lines_moving', first],
      ])
      // The venue connects the same account again, and removes Restro again.
      await world.owner.query('delete from restro.payment_accounts where venue_id = $1', [
        world.venueId,
      ])
      const again = await connect()
      await world.owner.query(
        'update restro.payment_accounts set account_ref = $2 where venue_id = $1',
        [world.venueId, account],
      )
      expect(again).not.toBe(account)
      await removed()
      const second = await lastRemoval()
      expect(second).not.toBe(first)
      await gone(id)
      await gone(id)
      expect(await said()).toEqual([
        ['account_not_removed', null],
        ['lines_moving', first],
        ['lines_moving', second],
      ])
    })

    it('is written once by looks at the same moment', async () => {
      const id = await seed()
      const answers = await Promise.all([gone(id), gone(id), gone(id), gone(id)])
      expect(answers).toHaveLength(4)
      expect(await entries(id, NOT_ENDED)).toHaveLength(1)
    })

    it('is not written for a payment that ends, nor for one that is over', async () => {
      const ends = await seed()
      const over = await seed('released', { settled_at: new Date() })
      await removed()
      expect(await gone(ends)).toMatchObject({ state: 'not_charged', changed: true })
      expect(await gone(over)).toMatchObject({ state: 'released', changed: false })
      expect(await entries(ends, NOT_ENDED)).toEqual([])
      expect(await entries(over, NOT_ENDED)).toEqual([])
    })
  })

  describe('that Restro’s team was told', () => {
    const stuck = (paymentId: string) => accepted({ type: 'payment.stuck', paymentId })
    const chargeRefused = (paymentId: string, holdId: string) =>
      accepted({ type: 'payment.charge_refused', paymentId, holdId })
    /** A charge of this card that Restro refused to record half an hour ago. */
    const refusedCharge = async (id: string) => {
      const holdId = newId('ph')
      await stepped(id, 'chargeRefused', 'refused', 'payment_mismatch', {
        minutesAgo: 31,
        key: holdId,
      })
      return holdId
    }

    it('is on the payment that is not moving on: its state, the last call and its answer', async () => {
      const id = await seed('cancelling', { reason: 'access_refused' })
      await stepped(id, 'release', 'attempting')
      await stepped(id, 'release', 'refused', 'access_lost')
      expect(await stuck(id)).toMatchObject({ changed: true })
      expect(await stuck(id)).toMatchObject({ changed: false })
      expect(await entries(id, TEAM_TOLD)).toEqual([
        {
          reason: 'not_moving',
          toState: 'cancelling',
          cause: null,
          details: {
            providerKind: 'sim-pay',
            stateReason: 'access_refused',
            lastCall: 'release',
            lastAnswer: 'access_lost',
          },
          retention: 'record',
        },
      ])
      expect(await alertsOf(id)).toMatchObject([
        {
          kind: 'payment_stuck',
          details: { state: 'cancelling', lastCall: 'release', lastAnswer: 'access_lost' },
        },
      ])
    })

    it('says nothing of a last call where none was made, and never the till’s bill', async () => {
      const none = await seed('cancelling')
      await stuck(none)
      const [entry] = await entries(none, TEAM_TOLD)
      expect(entry).toMatchObject({ reason: 'not_moving', details: { providerKind: 'sim-pay' } })
      for (const said of [entry?.details, (await alertsOf(none))[0]?.details]) {
        expect(said).toBeDefined()
        expect(said).not.toHaveProperty('lastCall')
        expect(said).not.toHaveProperty('lastAnswer')
      }

      const closing = await seed('checked')
      await stepped(closing, 'payAndClose', 'attempting', 'posbill7')
      await stuck(closing)
      const told = { lastCall: 'payAndClose', lastAnswer: 'attempting' }
      expect(await entries(closing, TEAM_TOLD)).toMatchObject([{ details: told }])
      expect(await alertsOf(closing)).toMatchObject([{ details: told }])
      const all = JSON.stringify([await entries(closing, TEAM_TOLD), await alertsOf(closing)])
      expect(all).not.toContain('posbill7')
    })

    it('names the last call made, never Restro’s own record that it will not charge', async () => {
      const id = await seed('cancelling', { reason: 'access_refused' })
      await stepped(id, 'release', 'refused', 'access_lost', { minutesAgo: 1 })
      await stepped(id, 'stopCapture', 'done', 'access_refused')
      await stuck(id)
      const told = { lastCall: 'release', lastAnswer: 'access_lost' }
      expect(await entries(id, TEAM_TOLD)).toMatchObject([{ details: told }])
      expect(await alertsOf(id)).toMatchObject([{ details: told }])
    })

    it('says that a card was charged and not recorded, in its own words’ code', async () => {
      const id = await seed('held', { shared_minor: 1000 })
      const hold = await refusedCharge(id)
      expect(await chargeRefused(id, hold)).toMatchObject({ changed: true })
      expect(await chargeRefused(id, hold)).toMatchObject({ changed: false })
      expect(await alertsOf(id)).toHaveLength(1)
      const told = await entries(id, TEAM_TOLD)
      expect(told).toMatchObject([
        {
          reason: 'charge_not_recorded',
          toState: 'held',
          details: { providerKind: 'sim-pay', code: 'payment_mismatch' },
        },
      ])
      expect(JSON.stringify(told)).not.toContain(hold)
    })

    it('not before Restro’s team is told: the first refusal alone says nothing', async () => {
      const id = await seed('held', { shared_minor: 1000 })
      await chargeRefused(id, newId('ph'))
      expect(await entries(id, TEAM_TOLD)).toEqual([])
      expect(await alertsOf(id)).toEqual([])
    })

    it('says so also while an earlier alert is open, which stays the only one', async () => {
      const id = await seed('cancelling', { shared_minor: 1000 })
      await stuck(id)
      const hold = await refusedCharge(id)
      expect(await alertsOf(id)).toHaveLength(1)
      // Nobody new is alerted, and the worker's answer says what it said before.
      const answers = await Promise.all([chargeRefused(id, hold), chargeRefused(id, hold)])
      expect(answers).toMatchObject([{ changed: false }, { changed: false }])
      expect(await alertsOf(id)).toHaveLength(1)
      expect((await entries(id, TEAM_TOLD)).map((entry) => entry.reason)).toEqual([
        'not_moving',
        'charge_not_recorded',
      ])
    })

    it('is on the payment whose capture or release waited for access, once per telling', async () => {
      for (const step of ['capture', 'release']) {
        const id = await seed(step === 'capture' ? 'closed' : 'cancelling')
        await stepped(id, step, 'refused', 'access_lost', { minutesAgo: 40 })
        const waits = { type: 'payment.access_waiting', paymentId: id, step, requestId: 'req_wait' }
        expect(await accepted(waits)).toMatchObject({ changed: true })
        expect(await accepted(waits)).toMatchObject({ changed: false })
        const told = await entries(id, TEAM_TOLD)
        expect(told).toMatchObject([
          {
            reason: 'not_moving',
            details: { code: 'access_waiting', lastCall: step, lastAnswer: 'access_lost' },
          },
        ])
        expect(JSON.stringify(told)).not.toContain('req_wait')
      }
    })

    it('is not written for a refund: its payment is over', async () => {
      const id = await seed('captured', { captured_minor: 1000, settled_at: new Date() })
      const refundId = newId('rf')
      await world.owner.query(
        `insert into restro.payment_refunds
           (id, tenant_id, venue_id, payment_id, provider_refund_ref, amount_minor, service_date,
            seen_at, source, actor, job_id)
         values ($1, $2, $3, $4, $5, 100, '2026-12-20', now() - interval '3 days',
                 'restro', 'system', 'test-seed')`,
        [refundId, world.tenantId, world.venueId, id, `simref_${refundId}`],
      )
      expect(await accepted({ type: 'payment.refund_unread', refundId })).toMatchObject({
        changed: true,
      })
      expect(await alertsOf(id)).toHaveLength(1)
      expect(await entries(id, TEAM_TOLD)).toEqual([])
    })
  })

  describe('the provider’s own name for each call', () => {
    const call = (paymentId: string, more: Record<string, unknown>) =>
      accepted({
        type: 'payment.step',
        paymentId,
        holdId: null,
        step: 'release',
        outcome: 'done',
        answer: null,
        idempotencyKey: 'release:1',
        ...more,
      })
    const requestIds = async (id: string) =>
      (
        await world.owner.query<{ outcome: string; request_id: string | null }>(
          'select outcome, request_id from restro.payment_steps where payment_id = $1 order by seq',
          [id],
        )
      ).rows.map((row) => [row.outcome, row.request_id])

    it('is stored with the answer, and never made up where there was none', async () => {
      const id = await seed('cancelling')
      await call(id, { outcome: 'attempting', requestId: 'req_early' })
      await call(id, { outcome: 'refused', answer: 'access_lost', requestId: 'req_one' })
      // No answer at all, and a server error the provider did answer and name.
      await call(id, { outcome: 'unknown', answer: 'timeout' })
      await call(id, { outcome: 'unknown', requestId: 'req_serverError' })
      await call(id, { outcome: 'refused', answer: 'not_landed' })
      // One it cannot read is no reason to lose the step itself.
      await call(id, { outcome: 'refused', answer: 'declined', requestId: 'not a request id' })
      await call(id, { requestId: 'req_two' })
      expect(await requestIds(id)).toEqual([
        ['attempting', null],
        ['refused', 'req_one'],
        ['unknown', null],
        ['unknown', 'req_serverError'],
        ['refused', null],
        ['refused', null],
        ['done', 'req_two'],
      ])
    })

    it('the database itself keeps none for a call not answered yet', async () => {
      const id = await seed()
      await expect(
        world.owner.query(
          `insert into restro.payment_steps
             (tenant_id, venue_id, payment_id, step, outcome, request_id, source, actor, job_id)
           values ($1, $2, $3, 'release', 'attempting', 'req_x', 'restro', 'system', 'test-seed')`,
          [world.tenantId, world.venueId, id],
        ),
      ).rejects.toThrow(/payment_steps_request_id/)
    })

    it('is in nothing a screen is given, no alert and no line of the Log', async () => {
      // What the screens do get: why it is stuck, and nothing that names it at the provider.
      const id = await seed('cancelling', { provider_payment_ref: 'simpay_secret_ref' })
      await call(id, { outcome: 'refused', answer: 'access_lost', requestId: 'req_hidden' })
      expect(await requestIds(id)).toEqual([['refused', 'req_hidden']])
      await accepted({ type: 'payment.account_gone', paymentId: id })
      await accepted({ type: 'payment.stuck', paymentId: id })
      const asked = { tenantId: world.tenantId, venueId: world.venueId, actor: owner() }
      const day = '2026-12-20'
      const reads = [
        await readPaymentDetail(world.app, { ...asked, paymentId: id }),
        await readNightPayments(world.app, { ...asked, day }),
        await readLog(world.app, { ...asked, limit: 500 }),
        await readNight(world.app, asked),
      ]
      expect(reads.map((read) => read.ok)).toEqual([true, true, true, true])
      const stored = await world.owner.query(
        `select kind, reason, details from restro.log_entries
          where venue_id = $1 and payment_id = $2`,
        [world.venueId, id],
      )
      expect(stored.rows.map((row) => row.kind)).toEqual(
        expect.arrayContaining([NOT_ENDED, TEAM_TOLD]),
      )
      const told = JSON.stringify([await alertsOf(id), stored.rows])
      const all = JSON.stringify(reads) + told
      expect(all).toContain(id)
      for (const secret of ['req_hidden', account, NOTICE.eventId]) {
        expect(all).not.toContain(secret)
      }
      // The payment's own screen has always named the provider's payment; what is new here does not.
      expect(told).not.toContain('simpay_secret_ref')
      const shown = JSON.stringify(reads[2])
      expect(shown).toContain(NOT_ENDED)
      expect(shown).toContain(TEAM_TOLD)
      expect(shown).not.toContain('simpay_secret_ref')
    })
  })

  describe('which pause ended it, where no entry of the Log is linked', () => {
    const waiting = (more: Record<string, unknown> = {}) =>
      seed('queued', { queue_ends_at: new Date(Date.now() - 60_000), ...more })
    const claim = (paymentId: string) =>
      accepted({ type: 'payment.claim_table', paymentId, freeTables: [] })
    const ending = async (id: string) =>
      (await entries(id, 'payment.state')).filter((entry) => entry.toState === 'cancelling')
    const pauseOrdering = async () => {
      const id = newId('pa')
      await world.owner.query(
        `insert into restro.pauses
           (id, tenant_id, venue_id, service_date, scope, target_id, cause, restro_started,
            source, actor, job_id)
         values ($1, $2, $3, '2026-12-20', 'venue', $3, 'staff', false, 'restro', $4, 'test-seed')`,
        [id, world.tenantId, world.venueId, `user:${ownerId}`],
      )
      return id
    }

    const outage = (action: 'pause' | 'lift') =>
      accepted({
        type: 'paying.breaker',
        action,
        cause: 'provider_unreachable',
        breaker: { open: { cause: 'provider_unreachable' } },
      })
    const lastOutage = async () =>
      (
        await world.owner.query<{ seq: string }>(
          `select max(seq) as seq from restro.log_entries
            where venue_id = $1 and kind = 'alert.raised' and reason = 'paying_paused'`,
          [world.venueId],
        )
      ).rows[0]?.seq
    const settle = (paymentId: string, from: string) =>
      accepted({ type: 'payment.settle', paymentId, from, reason: 'paying_paused' })

    it('ordering was paused: the pause itself, which keeps who began it', async () => {
      const pauseId = await pauseOrdering()
      const id = await waiting()
      await claim(id)
      expect(await ending(id)).toMatchObject([
        { reason: 'paying_paused', cause: null, details: { pausedBy: 'ordering', pauseId } },
      ])
    })

    it('Restro paused paying, before a pause said which entry it is', async () => {
      await world.owner.query(
        `update restro.payment_accounts
            set paying_paused_at = now() - interval '1 minute', paying_paused_seq = null
          where venue_id = $1`,
        [world.venueId],
      )
      const id = await waiting()
      await claim(id)
      const [entry] = await ending(id)
      expect(entry).toMatchObject({ reason: 'paying_paused', cause: null })
      expect(entry?.details).toMatchObject({ pausedBy: 'paying' })
      expect(entry?.details).not.toHaveProperty('pauseId')
    })

    it('a pause with its own entry is linked, and nothing more is said', async () => {
      await outage('pause')
      await pauseOrdering()
      const id = await waiting()
      await claim(id)
      const [entry] = await ending(id)
      expect(entry?.cause).not.toBeNull()
      expect(entry?.details).not.toHaveProperty('pausedBy')
    })

    it('ordering’s pause ended it: an outage that began since is not said to have', async () => {
      const pauseId = await pauseOrdering()
      const id = await waiting()
      await claim(id)
      await outage('pause')
      await settle(id, 'cancelling')
      const [entry] = (await entries(id, 'payment.state')).slice(-1)
      expect(entry).toMatchObject({
        toState: 'released',
        cause: null,
        details: { pausedBy: 'ordering', pauseId },
      })
    })

    it('an outage had already stopped it for good: the outage, not ordering’s pause after it', async () => {
      const id = await waiting()
      await outage('pause')
      await outage('lift')
      await pauseOrdering()
      await claim(id)
      await settle(id, 'cancelling')
      const moves = (await entries(id, 'payment.state')).slice(-2)
      expect(moves.map((entry) => entry.toState)).toEqual(['cancelling', 'released'])
      for (const entry of moves) {
        expect(entry.cause).toBe(await lastOutage())
        expect(entry.details).not.toHaveProperty('pausedBy')
        expect(entry.details).not.toHaveProperty('pauseId')
      }
    })

    it('names in the Log who paused ordering, or only that paying was paused (#1290)', async () => {
      const read = async (id: string) => {
        const lines = await logOf(id)
        return lines.find((line) => line.toState === 'cancelling')?.because
      }
      await pauseOrdering()
      const ordering = await waiting()
      await claim(ordering)
      expect(await read(ordering)).toEqual({
        reason: 'paying_paused',
        pausedBy: 'ordering',
        by: { kind: 'person', name: 'Test person' },
      })
      await world.owner.query(
        `update restro.payment_accounts
            set paying_paused_at = now() - interval '1 minute', paying_paused_seq = null
          where venue_id = $1`,
        [world.venueId],
      )
      const paying = await waiting()
      await claim(paying)
      expect(await read(paying)).toEqual({ reason: 'paying_paused', pausedBy: 'paying', by: null })
      const unknown = await seed('priced')
      await settle(unknown, 'priced')
      expect((await logOf(unknown))[0]?.because).toEqual({
        reason: 'paying_paused',
        pausedBy: null,
        by: null,
      })
    })

    it('says nothing where it can not tell', async () => {
      const id = await seed('priced')
      await settle(id, 'priced')
      const [entry] = (await entries(id, 'payment.state')).slice(-1)
      expect(entry).toMatchObject({ reason: 'paying_paused', cause: null })
      expect(entry?.details ?? {}).not.toHaveProperty('pausedBy')
    })
  })
  describe('what the screens say of a payment that ended or is stuck (#1290)', () => {
    /** A bill three guests shared, which Restro could not charge: how each card ended. */
    const ended = async () => {
      const id = await seed('not_charged', {
        amount_minor: 3300,
        tip_minor: 300,
        shared_minor: 3000,
        reason: 'access_removed',
        settled_at: new Date(),
      })
      const cards: string[] = []
      for (const [index, [state, reason]] of [
        ['captured', 'access_removed'],
        ['released', 'withdrawn'],
        ['released', 'access_removed'],
      ].entries()) {
        const card = newId('ph')
        cards.push(card)
        await world.owner.query(
          `insert into restro.payment_holds
             (id, tenant_id, venue_id, payment_id, state, reason, handle_hash, amount_minor,
              tip_minor, captured_minor, currency, provider_kind, provider_payment_ref, settled_at,
              created_at, source, actor, job_id)
           values ($1, $2, $3, $4, $5, $6, $7, 1100, 100, $8, 'EUR', 'sim-pay', $9, now(),
                   now() + make_interval(secs => $10), 'restro', 'system', 'test-seed')`,
          [
            card,
            world.tenantId,
            world.venueId,
            id,
            state,
            reason,
            randomUUID().replaceAll('-', '').repeat(2),
            state === 'captured' ? 1100 : null,
            `simpay_${card}`,
            index,
          ],
        )
      }
      const refundId = newId('rf')
      await world.owner.query(
        `insert into restro.payment_refunds
           (id, tenant_id, venue_id, payment_id, origin, hold_id, amount_minor, seen_at,
            service_date, unknown_at, failed_at, source, actor, job_id)
         values ($1, $2, $3, $4, 'share_ended', $5, 1100, now(), '2026-12-20', now(), now(),
                 'restro', 'system', 'test-seed')`,
        [refundId, world.tenantId, world.venueId, id, cards[0]],
      )
      await world.owner.query(
        `insert into restro.log_entries
           (tenant_id, venue_id, service_date, kind, payment_id, table_id, from_state, to_state,
            reason, details, retention, source, actor, job_id)
         values ($1, $2, '2026-12-20', 'payment.state', $3, $4, 'capturing', 'not_charged',
                 'access_removed', '{}'::jsonb, 'record', 'worker', 'system', 'test-seed')`,
        [world.tenantId, world.venueId, id, world.tables[1]],
      )
      return { id, cards, refundId }
    }
    const nightOf = async (actor = owner()) => {
      const read = await readNightPayments(world.app, {
        tenantId: world.tenantId,
        venueId: world.venueId,
        actor,
        day: '2026-12-20',
      })
      if (!read.ok) throw new Error(read.code)
      return read as unknown as {
        payments: {
          rows: { id: string; cards?: { state: string; refundFailed: boolean }[] }[]
          cardRefunds: { refundId: string; amountMinor: number }[]
        }
      }
    }
    /** Tonight's rows of refunds that did not go through. */
    const tonightOf = async (actor = owner()) => {
      const read = await readTonight(world.app, {
        tenantId: world.tenantId,
        venueId: world.venueId,
        actor,
      })
      if (!read.ok) throw new Error(read.code)
      return read.tonight.refunds?.failed ?? []
    }
    /** What the three screens say of the charged card: a row on two of them, a mark on the third. */
    const standing = async (id: string, refundId: string, actor = owner()) => {
      const night = await nightOf(actor)
      const card = (cards?: readonly { state: string; refundFailed: boolean }[]) =>
        cards?.find((one) => one.state === 'captured')?.refundFailed ?? null
      const [line] = await logOf(id, actor, '2026-12-20')
      return {
        tonight: (await tonightOf(actor)).some((one) => one.refundId === refundId),
        fix: night.payments.cardRefunds.some((one) => one.refundId === refundId),
        night: card(night.payments.rows.find((one) => one.id === id)?.cards),
        log: card(line?.cards as Parameters<typeof card>[0]),
      }
    }
    /** The charged card as the provider reads it, after the venue gave money back there by hand. */
    const byHand = (id: string, card: string, amountMinor: number) =>
      accepted({
        type: 'payment.observe',
        paymentId: id,
        providerKind: 'sim-pay',
        providerPaymentRef: `simpay_${card}`,
        capturedMinor: 1100,
        refunds: [{ ref: `re_${randomUUID()}`, amountMinor, failed: false, pending: false }],
        dispute: null,
        disputeDueAt: null,
      })
    const changed = (table: string, id: string, values: Record<string, unknown>) =>
      world.owner.query(
        `update restro.${table} set ${Object.keys(values)
          .map((name, index) => `${name} = $${index + 2}`)
          .join(', ')} where id = $1`,
        [id, ...Object.values(values)],
      )

    it('names the provider of a stuck payment, and what its state was waiting on', async () => {
      const id = await seed('cancelling', { reason: 'busy' })
      await accepted({ type: 'payment.account_gone', paymentId: id })
      await accepted({ type: 'payment.stuck', paymentId: id })
      const lines = await logOf(id)
      expect(lines.find((line) => line.kind === NOT_ENDED)).toMatchObject({
        providerKind: 'sim-pay',
        tableId: world.tables[1],
      })
      expect(lines.find((line) => line.kind === TEAM_TOLD)).toMatchObject({
        reason: 'not_moving',
        toState: 'cancelling',
        providerKind: 'sim-pay',
        because: { reason: 'busy', pausedBy: null, by: null },
      })
    })

    it('reads the stop from an entry whose own reason says something else', async () => {
      const id = await seed('released', { reason: 'released', settled_at: new Date() })
      const wrote = async (reason: string, details: Record<string, unknown>) => {
        await world.owner.query(
          `insert into restro.log_entries
             (tenant_id, venue_id, service_date, kind, payment_id, table_id, from_state, to_state,
              reason, details, retention, source, actor, job_id)
           values ($1, $2, '2026-12-21', 'payment.state', $3, $4, 'capturing', 'released', $5,
                   $6::jsonb, 'record', 'worker', 'system', 'test-seed')`,
          [world.tenantId, world.venueId, id, world.tables[1], reason, JSON.stringify(details)],
        )
        const [line] = await logOf(id, owner(), '2026-12-21')
        return line?.because
      }
      // Where the items were left is the entry's reason; why it stopped is the removal.
      expect(await wrote('lines_kept', { cause: 'access_removed' })).toMatchObject({
        reason: 'access_removed',
      })
      // The till refused nothing: Restro stopped the close itself.
      expect(
        await wrote('close_refused', { code: 'capture_stopped', why: 'access_refused' }),
      ).toMatchObject({ reason: 'access_refused' })
    })

    it('says of a group payment which cards were charged or let go, on the line of its ending alone', async () => {
      const { id, cards } = await ended()
      const [line] = await logOf(id, owner(), '2026-12-20')
      const card = { amountMinor: 1100, providerKind: 'sim-pay' }
      expect(line?.cards).toEqual([
        { ...card, state: 'captured', refundFailed: true, reason: null },
        // Its own reason: the guest took their part back before Restro lost access.
        { ...card, state: 'released', refundFailed: false, reason: 'withdrawn' },
        { ...card, state: 'released', refundFailed: false, reason: null },
      ])
      const night = await nightOf()
      const row = night.payments.rows.find((one) => one.id === id)
      expect(row?.cards).toMatchObject([
        { state: 'captured', refundFailed: true },
        { state: 'released' },
        { state: 'released' },
      ])
      const all = JSON.stringify([line, night])
      for (const hidden of [...cards, account]) expect(all).not.toContain(hidden)
    })

    it('gives a reader of the Log who sees no tips each card without its tip', async () => {
      const { id } = await ended()
      const reader = await world.addUser('member')
      await world.addStaff(['log.view'], reader)
      const [line] = await logOf(id, { ...owner(), userId: reader } as ServiceActor, '2026-12-20')
      expect(line?.cards).toMatchObject([
        { amountMinor: 1000 },
        { amountMinor: 1000 },
        { amountMinor: 1000 },
      ])
    })

    it('lists the charged card whose refund failed among what to fix, until it is seen', async () => {
      const { id, refundId } = await ended()
      const listed = async (actor = owner()) =>
        (await nightOf(actor)).payments.cardRefunds.filter((one) => one.refundId === refundId)
      expect(await listed()).toMatchObject([
        { paymentId: id, amountMinor: 1100, currency: 'EUR', providerKind: 'sim-pay' },
      ])
      // Only for those who follow up on money.
      const reader = await world.addUser('member')
      await world.addStaff(['night.view', 'night.view_full'], reader)
      expect(await listed({ ...owner(), userId: reader } as ServiceActor)).toEqual([])
      await accepted({ type: 'payment.refund_failed_seen', refundId }, 'staff')
      expect(await listed()).toEqual([])
    })

    describe.each([
      ['whose tries ran out', { answer: null }],
      [
        'which a person recorded as not refunded',
        { answer: 'not_refunded', answered_at: new Date(), answered_by: 'system' },
      ],
    ])('a failed refund %s', (_name, answer) => {
      it.each([
        ['nothing', 0, true],
        ['a part', 400, true],
        ['all but a cent', 1099, true],
      ])(
        'still stands on each screen while the venue gave back %s by hand',
        async (_said, amount) => {
          const { id, cards, refundId } = await ended()
          await changed('payment_refunds', refundId, answer)
          if (amount > 0) await byHand(id, cards[0] as string, amount)
          expect(await standing(id, refundId)).toEqual({
            tonight: true,
            fix: true,
            night: true,
            log: true,
          })
        },
      )

      it('stands on no screen once the venue gave the whole card back by hand', async () => {
        const { id, cards, refundId } = await ended()
        await changed('payment_refunds', refundId, answer)
        await byHand(id, cards[0] as string, 1100)
        // Nothing is left to say of the card: it is no longer among those that stopped.
        expect(await standing(id, refundId)).toEqual({
          tonight: false,
          fix: false,
          night: null,
          log: null,
        })
      })
    })

    it('never lists a card whose refund went through, or is under way', async () => {
      for (const went of [
        { failed_at: null, unknown_at: null, confirmed_at: new Date() },
        { failed_at: null, unknown_at: null },
      ]) {
        const { id, refundId } = await ended()
        await changed('payment_refunds', refundId, went)
        expect(await standing(id, refundId)).toEqual({
          tonight: false,
          fix: false,
          // Charged for the removal, and not yet given back as far as the card says.
          night: false,
          log: false,
        })
      }
    })

    it('says a card charged after it was let go was charged, with no refund tried yet', async () => {
      const { id, refundId } = await ended()
      await world.owner.query('delete from restro.payment_refunds where id = $1', [refundId])
      expect(await standing(id, refundId)).toEqual({
        tonight: false,
        fix: false,
        night: false,
        log: false,
      })
    })

    it('keeps the cards off an entry whose state the payment has left', async () => {
      const { id } = await ended()
      await changed('payments', id, { state: 'released' })
      const [line] = await logOf(id, owner(), '2026-12-20')
      expect(line?.toState).toBe('not_charged')
      expect(line?.cards ?? []).toEqual([])
    })

    it('lists a card to give back on its own night and in its own venue alone', async () => {
      const venueId = newId('vn')
      await world.owner.query(
        `insert into restro.venues (id, tenant_id, name, slug, public_id, settings)
         select $1, tenant_id, $1, $1, $2, settings from restro.venues where id = $3`,
        [venueId, randomUUID().replaceAll('-', '').slice(0, 12), world.venueId],
      )
      const fixes = async (refundId: string) =>
        (await nightOf()).payments.cardRefunds.some((one) => one.refundId === refundId)
      const { refundId } = await ended()
      expect(await fixes(refundId)).toBe(true)
      const night = await ended()
      await changed('payments', night.id, { service_date: '2026-12-19' })
      expect(await fixes(night.refundId)).toBe(false)
      const refund = await ended()
      await changed('payment_refunds', refund.refundId, { venue_id: venueId })
      expect(await fixes(refund.refundId)).toBe(false)
      const payment = await ended()
      await changed('payments', payment.id, { venue_id: venueId })
      expect(await fixes(payment.refundId)).toBe(false)
    })

    it('gives the card back without its tip to who reads no tips, and on the shared tablet', async () => {
      const { refundId } = await ended()
      const amounts = async (actor: ServiceActor) => ({
        tonight: (await tonightOf(actor)).find((one) => one.refundId === refundId)?.amountMinor,
        night: (await nightOf(actor)).payments.cardRefunds.find((one) => one.refundId === refundId)
          ?.amountMinor,
      })
      expect(await amounts(owner())).toEqual({ tonight: 1100, night: 1100 })
      const reader = await world.addUser('member')
      await world.addStaff(['tonight.see', 'night.view', 'money.follow_up'], reader)
      expect(await amounts({ ...owner(), userId: reader } as ServiceActor)).toEqual({
        tonight: 1000,
        night: 1000,
      })
      const sessionId = `sess-${randomUUID()}`
      const tablet = await world.addUser('member')
      await world.owner.query(
        `insert into restro.auth_session (id, token, user_id, expires_at, updated_at)
         values ($1, $2, $3, now() + interval '1 day', now())`,
        [sessionId, `tok-${sessionId}`, tablet],
      )
      await world.addSharedDevice(sessionId)
      expect(await amounts({ kind: 'user', userId: tablet, sessionId })).toEqual({
        tonight: 1000,
        night: 1000,
      })
    })

    it('gives a card’s refund nobody knows the end of less that card’s tip, never as nothing', async () => {
      const { refundId } = await ended()
      await changed('payment_refunds', refundId, { failed_at: null })
      const unknown = async (actor = owner()) => {
        const read = await readTonight(world.app, {
          tenantId: world.tenantId,
          venueId: world.venueId,
          actor,
        })
        if (!read.ok) throw new Error(read.code)
        const row = read.tonight.refunds?.unknown.find((one) => one.refundId === refundId)
        return row && [row.amountMinor, row.tipMinor, row.chargeMinor]
      }
      expect(await unknown()).toEqual([1100, 100, 1100])
      const reader = await world.addUser('member')
      await world.addStaff(['tonight.see', 'night.view', 'money.follow_up'], reader)
      // The whole amount stays for a manager's PIN to confirm.
      expect(await unknown({ ...owner(), userId: reader } as ServiceActor)).toEqual([1000, 0, 1100])
    })
  })

  describe('who cancelled a payment (#1290)', () => {
    const DAY = '2026-12-20'
    const wrote = (
      id: string,
      entry: {
        readonly actor: string
        readonly to: string
        readonly from?: string
        readonly reason?: string
        readonly card?: string
        readonly cause?: string
      },
    ) =>
      world.owner.query(
        `insert into restro.log_entries
           (tenant_id, venue_id, service_date, kind, payment_id, table_id, from_state, to_state,
            reason, details, retention, source, actor, job_id)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, 'record', 'restro', $11,
                 'test-seed')`,
        [
          world.tenantId,
          world.venueId,
          DAY,
          entry.card === undefined ? 'payment.state' : 'payment.hold',
          id,
          world.tables[1],
          entry.from ?? 'cancelling',
          entry.to,
          entry.reason ?? 'cancelled',
          JSON.stringify({
            ...(entry.card === undefined ? {} : { holdId: entry.card }),
            ...(entry.cause === undefined ? {} : { cause: entry.cause }),
          }),
          entry.actor,
        ],
      )
    const over = (more: Record<string, unknown> = {}) =>
      seed('released', { reason: 'cancelled', settled_at: new Date(), service_date: DAY, ...more })
    /** A group payment that is over, with one card let go for each of these reasons. */
    const shared = async (reasons: readonly string[], reason = 'cancelled') => {
      const id = await over({ amount_minor: null, shared_minor: 3000, reason })
      const cards: string[] = []
      for (const [index, why] of reasons.entries()) {
        const card = newId('ph')
        cards.push(card)
        await world.owner.query(
          `insert into restro.payment_holds
             (id, tenant_id, venue_id, payment_id, state, reason, handle_hash, amount_minor,
              tip_minor, currency, provider_kind, settled_at, created_at, source, actor, job_id)
           values ($1, $2, $3, $4, 'released', $5, $6, 1000, 0, 'EUR', 'sim-pay', now(),
                   now() + make_interval(secs => $7), 'restro', 'system', 'test-seed')`,
          [
            card,
            world.tenantId,
            world.venueId,
            id,
            why,
            randomUUID().replaceAll('-', '').repeat(2),
            index,
          ],
        )
      }
      return { id, cards }
    }
    const pick = (of?: unknown) => {
      const { cancelledBy = null, by = null } = (of ?? {}) as { cancelledBy?: string; by?: unknown }
      return { cancelledBy, by }
    }
    /** What each screen is told: the Log's ending, End of night's row, the sheet and its steps. */
    const told = async (id: string, day: string | undefined = DAY) => {
      const scope = { tenantId: world.tenantId, venueId: world.venueId, actor: owner() }
      const line = (await logOf(id, owner(), day)).find((one) => one.toState === 'released')
      const night = await readNightPayments(world.app, { ...scope, day: DAY })
      const sheet = await readPaymentDetail(world.app, { ...scope, paymentId: id })
      if (!night.ok || !sheet.ok || sheet.detail === null) throw new Error('not read')
      const row = night.payments.rows.find((one) => one.id === id)
      const cards = (of?: unknown) => ((of ?? []) as unknown[]).map((card) => pick(card))
      return {
        log: pick(line?.because),
        logCards: cards(line?.cards),
        night: pick(row).cancelledBy,
        nightCards: cards(row?.cards),
        sheet: pick(sheet.detail.payment).cancelledBy,
        steps: sheet.detail.steps.map((step) => pick(step).cancelledBy),
      }
    }
    const nobody = { cancelledBy: null, by: null }
    const member = async (name: string) => {
      const id = await world.addStaff([])
      await world.owner.query('update restro.staff_members set display_name = $2 where id = $1', [
        id,
        name,
      ])
      return { actor: `staff:${id}`, by: { kind: 'person', name } }
    }

    it('is the guest, for a payment of one phone', async () => {
      const id = await over()
      await wrote(id, { actor: 'system', to: 'released' })
      expect(await told(id)).toEqual({
        log: { cancelledBy: 'guest', by: null },
        logCards: [],
        night: 'guest',
        nightCards: [],
        sheet: 'guest',
        steps: ['guest'],
      })
    })

    it('is the person who pressed "Cancel sharing", for the group payment and each of its cards', async () => {
      const { actor, by } = await member('Mila')
      const { id, cards } = await shared(['cancelled', 'cancelled', 'withdrawn'])
      const [first] = cards as [string]
      await wrote(id, { actor, card: first, from: 'held', to: 'releasing' })
      await wrote(id, { actor, from: 'awaiting_guest', to: 'cancelling' })
      // The worker lets the cards go and ends it: the second card has no entry but the worker's.
      for (const card of cards) await wrote(id, { actor: 'system', card, to: 'released' })
      await wrote(id, { actor: 'system', to: 'released' })
      const staff = { cancelledBy: 'staff', by }
      expect(await told(id)).toEqual({
        log: staff,
        // The Log's line leaves out a card's reason where it is the payment's own.
        logCards: [nobody, nobody, nobody],
        night: 'staff',
        nightCards: [staff, staff, nobody],
        sheet: 'staff',
        steps: ['staff', 'staff'],
      })
    })

    it('is staff with nobody named, where the person is not known any more', async () => {
      const { id } = await shared(['cancelled'])
      await wrote(id, { actor: `staff:${newId('sm')}`, from: 'awaiting_guest', to: 'cancelling' })
      await wrote(id, { actor: 'system', to: 'released' })
      const staff = { cancelledBy: 'staff', by: null }
      expect(await told(id)).toMatchObject({ log: staff, night: 'staff', nightCards: [staff] })
    })

    it.each([
      ['the worker alone', 'system'],
      ['Restro’s team', 'operator:op_1'],
    ])('is not known, where the group payment’s cancel is by %s', async (_, actor) => {
      const { id, cards } = await shared(['cancelled'])
      await wrote(id, { actor, card: cards[0] as string, from: 'held', to: 'releasing' })
      await wrote(id, { actor, from: 'awaiting_guest', to: 'cancelling' })
      await wrote(id, { actor: 'system', to: 'released' })
      expect(await told(id)).toEqual({
        log: nobody,
        logCards: [nobody],
        night: null,
        nightCards: [nobody],
        sheet: null,
        steps: [null, null],
      })
    })

    it('is not known, where the entry that cancelled the group payment is erased', async () => {
      const { id } = await shared(['cancelled'])
      await wrote(id, { actor: 'system', to: 'released' })
      expect(await told(id)).toMatchObject({ log: nobody, night: null, nightCards: [nobody] })
    })

    it('is told of a card that staff let go, where the group payment’s own cancel is not known', async () => {
      const { actor, by } = await member('Mila')
      const { id, cards } = await shared(['cancelled'])
      await wrote(id, { actor, card: cards[0] as string, from: 'held', to: 'releasing' })
      await wrote(id, { actor: 'system', to: 'released' })
      const staff = { cancelledBy: 'staff', by }
      expect(await told(id)).toMatchObject({ log: nobody, logCards: [staff], nightCards: [staff] })
    })

    it('is not known, on an entry whose payment is not kept any more', async () => {
      const gone = newId('py')
      const id = await over()
      await wrote(id, { actor: 'system', to: 'released' })
      const read = await withTenant(world.app, world.tenantId, (tx) =>
        cancelsOf(tx, world.venueId, [id, gone]),
      )
      expect(read.payment(id, false)).toEqual({ cancelledBy: 'guest', by: null })
      expect(read.payment(gone, null)).toBeNull()
    })

    it('is never read from the Log of another venue', async () => {
      const { actor, by } = await member('Mila')
      const { id, cards } = await shared(['cancelled'])
      const [card] = cards as [string]
      await wrote(id, { actor, card, from: 'held', to: 'releasing' })
      await wrote(id, { actor, from: 'awaiting_guest', to: 'cancelling' })
      const second = newId('vn')
      await world.owner.query(
        `insert into restro.venues (id, tenant_id, name, slug, public_id, settings)
         select $1, tenant_id, $1, $1, $2, settings from restro.venues where id = $3`,
        [second, randomUUID().replaceAll('-', '').slice(0, 12), world.venueId],
      )
      // Both venues are one business's, so row security shows it the entries of both.
      const readFor = (venueId: string) =>
        withTenant(world.app, world.tenantId, async (tx) => {
          const read = await cancelsOf(tx, venueId, [id])
          return [read.payment(id, true), read.card(id, card)]
        })
      const staff = { cancelledBy: 'staff', by }
      expect(await readFor(world.venueId)).toEqual([staff, staff])
      expect(await readFor(second)).toEqual([null, null])
    })

    it('is not known for a card whose own cancel came before, by nobody who can be named', async () => {
      const { actor, by } = await member('Mila')
      const { id, cards } = await shared(['cancelled', 'cancelled'])
      await wrote(id, { actor: 'system', card: cards[0] as string, from: 'held', to: 'releasing' })
      await wrote(id, { actor, from: 'awaiting_guest', to: 'cancelling' })
      await wrote(id, { actor: 'system', to: 'released' })
      expect((await told(id)).nightCards).toEqual([nobody, { cancelledBy: 'staff', by }])
    })

    it('leaves a group payment with charged cards its own words, and tells each card let go', async () => {
      const { actor, by } = await member('Mila')
      const staff = { cancelledBy: 'staff', by }
      // Before the bill's close, the payment's own entry keeps the cancel as its cause.
      const closing = await shared(['cancelled'], 'share_refunded')
      await wrote(closing.id, {
        actor,
        from: 'checked',
        to: 'isolated',
        reason: 'share_refunded',
        cause: 'cancelled',
      })
      await wrote(closing.id, { actor: 'system', to: 'released', reason: 'share_refunded' })
      // While it gathers, each card's does.
      const gathering = await shared(['cancelled'], 'share_refunded')
      const [card] = gathering.cards as [string]
      await wrote(gathering.id, { actor, card, from: 'held', to: 'releasing' })
      await wrote(gathering.id, { actor: 'system', to: 'released', reason: 'share_refunded' })
      for (const { id } of [closing, gathering]) {
        expect(await told(id)).toMatchObject({
          log: nobody,
          logCards: [staff],
          night: null,
          nightCards: [staff],
          sheet: null,
        })
      }
    })

    it('is told of a cancel as staff really send it, whoever ends the payment after them', async () => {
      const gather = () =>
        seed('awaiting_guest', { amount_minor: null, shared_minor: 3000, service_date: DAY })
      const cancel = (id: string) =>
        accepted({ type: 'share.cancel', tableId: world.tables[1], paymentId: id }, 'staff')
      const told = async (id: string) => {
        const lines = await logOf(id)
        return pick(lines.find((one) => one.toState === 'released')?.because)
      }
      // Nothing to let go: the same command ends it.
      const alone = await gather()
      await cancel(alone)
      expect(await stateOf(alone)).toMatchObject({ state: 'released', reason: 'cancelled' })
      expect((await told(alone)).cancelledBy).toBe('staff')
      // A card that reached the provider: the worker ends it later, as itself.
      const id = await gather()
      const card = newId('ph')
      await world.owner.query(
        `insert into restro.payment_holds
           (id, tenant_id, venue_id, payment_id, state, handle_hash, amount_minor, tip_minor,
            currency, provider_kind, provider_payment_ref, source, actor, job_id)
         values ($1, $2, $3, $4, 'held', $5, 1000, 0, 'EUR', 'sim-pay', $6, 'restro', 'system',
                 'test-seed')`,
        [
          card,
          world.tenantId,
          world.venueId,
          id,
          randomUUID().replaceAll('-', '').repeat(2),
          `simpay_${card}`,
        ],
      )
      await cancel(id)
      expect(await stateOf(id)).toMatchObject({ state: 'cancelling', reason: 'cancelled' })
      await accepted({
        type: 'share.hold_settle',
        paymentId: id,
        holdId: card,
        reason: 'cancelled',
      })
      expect(await stateOf(id)).toMatchObject({ state: 'released', reason: 'cancelled' })
      expect((await told(id)).cancelledBy).toBe('staff')
      const night = await readNightPayments(world.app, {
        tenantId: world.tenantId,
        venueId: world.venueId,
        actor: owner(),
        day: DAY,
      })
      if (!night.ok) throw new Error(night.code)
      const row = night.payments.rows.find((one) => one.id === id)
      expect(row?.cards?.map((one) => pick(one).cancelledBy)).toEqual(['staff'])
    })
  })
})
