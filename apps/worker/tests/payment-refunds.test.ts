// The refund job (the 11-18 refund decision, 148) on Postgres, as the restro_app role, with a
// provider whose answers each test scripts: a refund row a person's tap wrote is sent once with its
// id as the idempotency key, recorded as sent with the provider's id, and only "confirmed" when the
// provider's list shows it (D72); a timeout is asked again with the same key and never twice made;
// a refusal marks the row failed; a refund outside Restro's own bounds is never sent; a venue whose
// route was switched off still gets the refund staff already confirmed; a provider with no line
// refund fails it with a word. While the provider refuses Restro's access a refund waits instead, and
// Restro's team is told after 30 minutes (#1290). Skipped without a database.
import { randomUUID } from 'node:crypto'

import {
  newId,
  type PaymentProvider,
  type PaymentWriteOutcome,
  type ProviderPayment,
  type ProviderRef,
  type ProviderRefund,
  providerRef,
  type RefundLineRequest,
} from '@restro/core'
import { createArea, createTable, provisionTenant, provisionVenue } from '@restro/core/apply'
import { applyService } from '@restro/core/service'
import { createPool, type DbPool } from '@restro/db'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { runPaymentRefunds } from '../src/jobs/payment-refunds'
import { createLogger } from '../src/logger'
import {
  allowSlowSetup,
  createTestDatabase,
  hasDatabase,
  type TestDatabase,
  testSlug,
  withOwnerClient,
} from './database'

allowSlowSetup()

const KIND = 'test-pay'
const ACCOUNT = 'acct_venue_refund'

describe.skipIf(!hasDatabase)('the refund job', () => {
  let db: TestDatabase
  let pool: DbPool
  let log: Awaited<ReturnType<typeof createLogger>>
  const tenantId = newId('tn')
  let venueId: string
  let tableId: string
  let sittingId: string
  let serviceDay: string

  /** What `refundLine` answers, in order; the last repeats. */
  let answers: PaymentWriteOutcome<ProviderRefund>[] = []
  const requests: RefundLineRequest[] = []
  /** The refunds the provider lists, by payment ref. */
  const listed = new Map<string, ProviderRefund[]>()
  let lineRefund = true
  /** Set while the provider's readings tell nothing. */
  let unread = false
  /** What happens once the provider answered a refund, before the worker goes on. */
  let onAnswer: () => void = () => {}
  /** The account of every call, in order. */
  const accounts: string[] = []

  const provider = (): PaymentProvider =>
    ({
      kind: KIND,
      capabilities: {
        holdDays: 7,
        partialCapture: true,
        wallets: [],
        refundNotices: false,
        lineRefund,
        minimumMinor: () => 50,
      },
      async readPayment(account: ProviderRef, paymentRef: ProviderRef) {
        accounts.push(account.provider)
        if (unread) return { complete: false, reason: 'the reading told nothing' }
        const row = payments.get(paymentRef.provider)
        return { complete: true, value: row as ProviderPayment }
      },
      async readRefunds(account: ProviderRef, paymentRef: ProviderRef) {
        accounts.push(account.provider)
        return { complete: true, value: listed.get(paymentRef.provider) ?? [] }
      },
      async refundLine(request: RefundLineRequest) {
        requests.push(request)
        accounts.push(request.accountRef.provider)
        const answer = answers[Math.min(requests.length - 1, answers.length - 1)]
        if (answer === undefined) throw new Error('no scripted answer')
        if (answer.kind === 'done') {
          listed.set(request.paymentRef.provider, [
            ...(listed.get(request.paymentRef.provider) ?? []),
            answer.result,
          ])
        }
        onAnswer()
        return answer
      },
    }) as unknown as PaymentProvider
  const payments = new Map<string, ProviderPayment>()

  const query = <Row extends object = Record<string, unknown>>(
    sql: string,
    values: unknown[] = [],
  ) =>
    withOwnerClient(db.ownerUrl, async (client) => (await client.query(sql, values)).rows as Row[])

  beforeAll(async () => {
    db = await createTestDatabase()
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-refund-tests', max: 4 })
    await provisionTenant(pool, { tenantId, name: 'Refund club' })
    await query(
      `insert into restro.auth_organization (id, name, slug) values ($1, 'Refund club', $2)`,
      [tenantId, `refund-${newId('tn').slice(3, 11)}`],
    )
    const venue = await provisionVenue(pool, tenantId, { name: 'Club', slug: testSlug('refund') })
    venueId = venue.id
    const area = await createArea(pool, tenantId, venueId, 'Hall')
    if (!area.ok) throw new Error('no area')
    const table = await createTable(pool, tenantId, {
      areaId: area.area.id,
      name: null,
      number: '1',
    })
    if (!table.ok) throw new Error('no table')
    tableId = table.table.id
    sittingId = newId('st')
    const [day] = await query<{ day: string }>(
      `insert into restro.sittings (id, tenant_id, venue_id, table_id, service_date, opened_how, source, actor, job_id)
       values ($1, $2, $3, $4, current_date, 'one', 'restro', 'system', 'test-seed')
       returning service_date::text as day`,
      [sittingId, tenantId, venueId, tableId],
    )
    serviceDay = day?.day ?? ''
    await query(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, source, actor, job_id)
       values ($1, $2, $3, $4, 'connected', 'restro', 'system', 'test-seed')`,
      [tenantId, venueId, KIND, ACCOUNT],
    )
    log = await createLogger({ level: 'debug', pretty: false, destination: { write: () => {} } })
  })

  afterAll(async () => {
    await pool?.end()
    await db?.drop()
  })

  beforeEach(async () => {
    // A refund another test left waiting is no work of this one.
    await query(
      `update restro.payment_refunds set failed_at = now()
        where failed_at is null and confirmed_at is null and origin <> 'provider'`,
    )
    requests.length = 0
    listed.clear()
    answers = []
    accounts.length = 0
    lineRefund = true
    unread = false
    onAnswer = () => {}
  })

  /** A captured payment of 22.00 with one paid line of 12.00, and a refund row of `amount` for it. */
  async function asked(
    amountMinor = 1_200,
  ): Promise<{ paymentId: string; refundId: string; ref: string }> {
    const paymentId = newId('py')
    const ref = `pay_${randomUUID().replaceAll('-', '')}`
    await query(
      `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, handle_hash,
          amount_minor, captured_minor, currency, provider_kind, provider_payment_ref, settled_at,
          source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, 'on_bill', 'captured', encode(sha256(convert_to($1, 'UTF8')), 'hex'),
               2200, 2200, 'EUR', $7, $8, now(), 'restro', 'system', 'test-seed')`,
      [paymentId, tenantId, venueId, tableId, sittingId, serviceDay, KIND, ref],
    )
    await query(
      `insert into restro.payment_lines
         (tenant_id, venue_id, payment_id, table_id, position, quantity, pos_amount_minor,
          display_name, closed_minor, closed_quantity, open, source, actor, job_id)
       values ($1, $2, $3, (select p.table_id from restro.payments p where p.id = $3), 1, 2, 1200, 'Jägermeister', 1200, 2, false, 'restro', 'system', 'test-seed')`,
      [tenantId, venueId, paymentId],
    )
    const refundId = newId('rf')
    await query(
      `insert into restro.payment_refunds
         (id, tenant_id, venue_id, payment_id, origin, line_position, amount_minor, service_date,
          source, actor, job_id)
       values ($1, $2, $3, $4, 'line', 1, $5, $6, 'staff', 'user:waiter1', 'test-tap')`,
      [refundId, tenantId, venueId, paymentId, amountMinor, serviceDay],
    )
    payments.set(ref, {
      ref: providerRef(ref),
      paymentId: paymentId as ProviderPayment['paymentId'],
      status: 'captured',
      needsGuestAction: false,
      currency: 'EUR',
      amountMinor: 2_200,
      heldMinor: 0,
      capturedMinor: 2_200,
      refundedMinor: 0,
      dispute: null,
      disputeDueAt: null,
      captureBefore: null,
      threeDs: 'authenticated',
      authorisationCode: null,
      cardKey: null,
    })
    return { paymentId, refundId, ref }
  }

  const rowOf = async (refundId: string) =>
    (
      await query<{
        provider_refund_ref: string | null
        failed_at: Date | null
        confirmed_at: Date | null
      }>(
        'select provider_refund_ref, failed_at, confirmed_at from restro.payment_refunds where id = $1',
        [refundId],
      )
    )[0]
  const run = () =>
    runPaymentRefunds(
      { pool, log, jobId: `refund-test-${randomUUID()}` },
      {
        providers: new Map([[KIND, provider()]]),
      },
    )
  const made = (
    refundId: string,
    ref = 're_1',
    amountMinor = 1_200,
  ): PaymentWriteOutcome<ProviderRefund> => ({
    kind: 'done',
    result: {
      ref: providerRef(ref),
      amountMinor,
      failed: false,
      restroRefundId: refundId as RefundLineRequest['refundId'],
    },
  })

  it('sends a refund once with its row id as the key, records it sent, and confirms it only when listed', async () => {
    const target = await asked()
    answers = [made(target.refundId)]
    const first = await run()
    expect(first).toMatchObject({ sent: 1, failed: 0, readBack: 1 })
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      refundId: target.refundId,
      idempotencyKey: target.refundId,
      amountMinor: 1_200,
      paymentRef: providerRef(target.ref),
    })
    const row = await rowOf(target.refundId)
    expect(row?.provider_refund_ref).toBe('re_1')
    expect(row?.confirmed_at).not.toBeNull()
    // Nothing is left to do: a second run asks nothing.
    expect(await run()).toMatchObject({ sent: 0, failed: 0, readBack: 0 })
    expect(requests).toHaveLength(1)
  })

  it('does not call a refund confirmed until the provider lists it', async () => {
    const target = await asked()
    answers = [made(target.refundId)]
    // The provider answers the call but its list does not show the refund yet.
    const original = listed.set.bind(listed)
    listed.set = () => listed
    await run()
    listed.set = original
    const row = await rowOf(target.refundId)
    expect(row?.provider_refund_ref).toBe('re_1')
    expect(row?.confirmed_at).toBeNull()
    // Next run only reads back: the call is not made again, and the list now shows it.
    listed.set(target.ref, [(made(target.refundId) as { result: ProviderRefund }).result])
    expect(await run()).toMatchObject({ sent: 0, readBack: 1 })
    expect(requests).toHaveLength(1)
    expect((await rowOf(target.refundId))?.confirmed_at).not.toBeNull()
  })

  it('asks again with the same key after a timeout, and the refund is made once', async () => {
    const target = await asked()
    answers = [{ kind: 'unknown', reason: 'timed out' }, made(target.refundId)]
    expect(await run()).toMatchObject({ sent: 0, waiting: 1 })
    expect((await rowOf(target.refundId))?.provider_refund_ref).toBeNull()
    expect(await run()).toMatchObject({ sent: 1 })
    expect(requests.map((request) => request.idempotencyKey)).toEqual([
      target.refundId,
      target.refundId,
    ])
    expect((await rowOf(target.refundId))?.provider_refund_ref).toBe('re_1')
  })

  it('marks a refused refund failed, and does not ask again', async () => {
    const target = await asked()
    answers = [
      {
        kind: 'refused',
        refusal: { code: 'amount_above_remaining', scope: 'payment', detail: null },
      },
    ]
    expect(await run()).toMatchObject({ sent: 0, failed: 1 })
    expect((await rowOf(target.refundId))?.failed_at).not.toBeNull()
    expect(await run()).toMatchObject({ sent: 0, failed: 0 })
    expect(requests).toHaveLength(1)
  })

  it('logs the provider’s trace of a refusal, never its words', async () => {
    const target = await asked()
    const email = 'guest.name@example.com'
    const key = ['sk', 'live', 'AbCdEf1234567890'].join('_')
    const lines: string[] = []
    const capture = await createLogger({
      level: 'debug',
      pretty: false,
      destination: { write: (line: string) => void lines.push(line) },
    })
    const trace = {
      type: 'StripePermissionError',
      status: 403,
      code: null,
      requestId: 'req_Abc123',
    }
    answers = [
      {
        kind: 'refused',
        refusal: {
          code: 'access_lost',
          scope: 'account',
          detail: `permission_error 403 mail ${email} with ${key}`,
          trace,
        },
      },
    ]
    await runPaymentRefunds(
      { pool, log: capture, jobId: `refund-test-${randomUUID()}` },
      { providers: new Map([[KIND, provider()]]) },
    )
    const entry = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((line) => line.msg === 'the provider refused a refund')
    expect(entry).toMatchObject({
      refundId: target.refundId,
      code: 'access_lost',
      scope: 'account',
      trace,
    })
    const output = lines.join('')
    expect(output).not.toContain(email)
    expect(output).not.toContain(key)
  })

  it('never sends a refund outside Restro’s own bounds', async () => {
    const target = await asked(1_300)
    answers = [made(target.refundId, 're_x', 1_300)]
    expect(await run()).toMatchObject({ sent: 0, failed: 1 })
    expect(requests).toHaveLength(0)
    expect((await rowOf(target.refundId))?.failed_at).not.toBeNull()
  })

  it('still sends a refund staff confirmed after the route was switched off', async () => {
    const target = await asked()
    answers = [made(target.refundId)]
    await query(
      `update restro.payment_accounts set refund_route_off_at = now(), refund_route_off_reason = 'stray'
        where venue_id = $1`,
      [venueId],
    )
    expect(await run()).toMatchObject({ sent: 1 })
    await query(
      'update restro.payment_accounts set refund_route_off_at = null, refund_route_off_reason = null where venue_id = $1',
      [venueId],
    )
  })

  it('fails a refund with a word where the provider offers no line refund, and calls nothing', async () => {
    const target = await asked()
    lineRefund = false
    const lines: string[] = []
    const capture = await createLogger({
      level: 'debug',
      pretty: false,
      destination: { write: (line: string) => void lines.push(line) },
    })
    const result = await runPaymentRefunds(
      { pool, log: capture, jobId: `refund-test-${randomUUID()}` },
      { providers: new Map([[KIND, provider()]]) },
    )
    expect(result).toMatchObject({ failed: 1 })
    expect(
      lines
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .find((line) => line.msg === 'the provider offers no line refund here'),
    ).toMatchObject({ refundId: target.refundId, code: 'not_supported' })
    expect(requests).toHaveLength(0)
    expect((await rowOf(target.refundId))?.failed_at).not.toBeNull()
  })

  // #1290: a refusal of Restro's access says nothing about the refund, so it is no try of it.
  describe('while the provider refuses Restro’s access', () => {
    const REQUEST = 'req_Refund1290'
    const noAccess = (
      code: 'access_lost' | 'account_restricted' = 'access_lost',
      requestId: string | null = REQUEST,
    ): PaymentWriteOutcome<ProviderRefund> => ({
      kind: 'refused',
      refusal: {
        code,
        scope: 'account',
        detail: null,
        trace: { type: 'StripePermissionError', status: 403, code: null, requestId },
      },
    })
    const tooMuch: PaymentWriteOutcome<ProviderRefund> = {
      kind: 'refused',
      refusal: { code: 'amount_above_remaining', scope: 'payment', detail: null },
    }
    const unanswered: PaymentWriteOutcome<ProviderRefund> = { kind: 'unknown', reason: 'timed out' }

    /** Every refund row of a payment, oldest first. */
    const rowsOf = (paymentId: string) =>
      query<{ id: string; amount: number; failed: boolean; sent: boolean }>(
        `select id, amount_minor::int as amount, failed_at is not null as failed,
                provider_refund_ref is not null as sent
           from restro.payment_refunds where payment_id = $1 and origin <> 'provider'
          order by seen_at, id`,
        [paymentId],
      )
    const alertsOf = (paymentId: string) =>
      query<{ kind: string; audience: string; details: Record<string, unknown> }>(
        'select kind, audience, details from restro.alerts where subject_id = $1 order by id',
        [paymentId],
      )
    /** What Restro's team was told; the owners' own alert about money that went back is no part. */
    const toldTeam = async (paymentId: string) =>
      (await alertsOf(paymentId)).filter(({ audience }) => audience === 'restro')
    /** The payment's recorded steps are `minutes` older. */
    const older = (paymentId: string, minutes: number) =>
      query(
        `update restro.payment_steps set at = at - make_interval(mins => $2) where payment_id = $1`,
        [paymentId, minutes],
      )
    const lost = async (reason: string | null) => {
      await query(
        `update restro.payment_accounts set checks = jsonb_build_object('lostReason', $2::text)
          where venue_id = $1`,
        [venueId, reason],
      )
    }

    /**
     * A group payment's captured card of 22.00, and its whole refund (`share_ended`): of a payment
     * of its own, or one more card of the payment named.
     */
    async function askedOfCard(amountMinor = 2_200, another?: string) {
      const paymentId = another ?? newId('py')
      const holdId = newId('ph')
      const refundId = newId('rf')
      const ref = `pay_${randomUUID().replaceAll('-', '')}`
      if (another === undefined) {
        await query(
          `insert into restro.payments
             (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, handle_hash,
              amount_minor, shared_minor, captured_minor, currency, provider_kind, settled_at,
              source, actor, job_id)
           values ($1, $2, $3, $4, $5, $6, 'on_bill', 'captured', encode(sha256(convert_to($1, 'UTF8')), 'hex'),
                   2200, 2200, 2200, 'EUR', $7, now(), 'restro', 'system', 'test-seed')`,
          [paymentId, tenantId, venueId, tableId, sittingId, serviceDay, KIND],
        )
      }
      await query(
        `insert into restro.payment_holds
           (id, tenant_id, venue_id, payment_id, state, handle_hash, amount_minor, captured_minor,
            currency, provider_kind, provider_payment_ref, settled_at, source, actor, job_id)
         values ($1, $2, $3, $4, 'captured', encode(sha256(convert_to($1, 'UTF8')), 'hex'),
                 2200, 2200, 'EUR', $5, $6, now(), 'restro', 'system', 'test-seed')`,
        [holdId, tenantId, venueId, paymentId, KIND, ref],
      )
      await query(
        `insert into restro.payment_refunds
           (id, tenant_id, venue_id, payment_id, hold_id, origin, amount_minor, service_date,
            source, actor, job_id)
         values ($1, $2, $3, $4, $5, 'share_ended', $6, $7, 'restro', 'system', 'test-seed')`,
        [refundId, tenantId, venueId, paymentId, holdId, amountMinor, serviceDay],
      )
      const reading = (refundedMinor: number): ProviderPayment => ({
        ref: providerRef(ref),
        paymentId: paymentId as ProviderPayment['paymentId'],
        status: 'captured',
        needsGuestAction: false,
        currency: 'EUR',
        amountMinor: 2_200,
        heldMinor: 0,
        capturedMinor: 2_200,
        refundedMinor,
        dispute: null,
        disputeDueAt: null,
        captureBefore: null,
        threeDs: 'authenticated',
        authorisationCode: null,
        cardKey: null,
      })
      payments.set(ref, reading(0))
      /** The venue gives `amount` back on the provider's own page. */
      const givenBack = (amount: number) => {
        payments.set(ref, reading(amount))
        listed.set(ref, [
          { ref: providerRef(`re_page_${ref}`), amountMinor: amount, failed: false },
        ])
      }
      return { paymentId, holdId, refundId, ref, givenBack }
    }

    it('leaves one card’s refund standing, and sends it once access is back', async () => {
      const target = await asked()
      answers = [noAccess()]
      for (let tick = 0; tick < 5; tick += 1) {
        expect(await run()).toMatchObject({ sent: 0, failed: 0, waiting: 1 })
      }
      expect(await rowOf(target.refundId)).toMatchObject({ failed_at: null })
      answers = [made(target.refundId)]
      expect(await run()).toMatchObject({ sent: 1, failed: 0 })
      const row = await rowOf(target.refundId)
      expect(row?.provider_refund_ref).toBe('re_1')
      expect(row?.confirmed_at).not.toBeNull()
      expect(await rowsOf(target.paymentId)).toHaveLength(1)
    })

    it('asks again under a new key after each refusal of access: that call made nothing', async () => {
      const target = await asked()
      answers = [noAccess(), noAccess('account_restricted'), made(target.refundId)]
      for (let tick = 0; tick < 3; tick += 1) await run()
      expect(requests.map((request) => request.idempotencyKey)).toEqual([
        target.refundId,
        `${target.refundId}:2`,
        `${target.refundId}:3`,
      ])
    })

    it('uses up no try of a group card’s refund, whatever number of runs were refused', async () => {
      const target = await askedOfCard()
      answers = [noAccess('account_restricted')]
      for (let tick = 0; tick < 5; tick += 1) {
        expect(await run()).toMatchObject({ failed: 0, waiting: 1 })
      }
      expect(await rowsOf(target.paymentId)).toEqual([
        { id: target.refundId, amount: 2_200, failed: false, sent: false },
      ])
      answers = [made(target.refundId, 're_card', 2_200)]
      expect(await run()).toMatchObject({ sent: 1 })
    })

    it('ends as a failure once the venue’s removal of Restro is recorded', async () => {
      const target = await asked()
      answers = [noAccess()]
      await run()
      expect((await rowOf(target.refundId))?.failed_at).toBeNull()
      await lost('access_removed')
      try {
        expect(await run()).toMatchObject({ sent: 0, failed: 1 })
      } finally {
        await lost(null)
      }
      expect((await rowOf(target.refundId))?.failed_at).not.toBeNull()
    })

    it('reads the refunds back before a new key where an earlier call got no answer', async () => {
      const target = await asked()
      answers = [unanswered, noAccess()]
      await run()
      // The call with no answer had landed at the provider.
      listed.set(target.ref, [(made(target.refundId) as { result: ProviderRefund }).result])
      await run()
      expect(requests).toHaveLength(2)
      expect(await run()).toMatchObject({ sent: 0, failed: 0, readBack: 1 })
      expect(requests).toHaveLength(2)
      const row = await rowOf(target.refundId)
      expect(row).toMatchObject({ provider_refund_ref: 're_1', failed_at: null })
      expect(row?.confirmed_at).not.toBeNull()
    })

    it('never sends again a refund that landed and was never recorded, once access is back', async () => {
      const target = await asked()
      answers = [made(target.refundId), noAccess(), made(target.refundId, 're_2')]
      onAnswer = () => {
        throw new Error('the worker died before the record')
      }
      expect(await run()).toMatchObject({ sent: 0, waiting: 1 })
      expect(await rowOf(target.refundId)).toMatchObject({ provider_refund_ref: null })
      onAnswer = () => {}
      expect(await run()).toMatchObject({ sent: 0, failed: 0, waiting: 1 })
      // Access is back: a new key would make it a second time, so the list is read first.
      expect(await run()).toMatchObject({ sent: 0, failed: 0, readBack: 1 })
      expect(listed.get(target.ref)?.map((refund) => refund.ref.provider)).toEqual(['re_1'])
      expect(requests).toHaveLength(2)
      const row = await rowOf(target.refundId)
      expect(row).toMatchObject({ provider_refund_ref: 're_1', failed_at: null })
      expect(row?.confirmed_at).not.toBeNull()
    })

    it('makes no call while the refunds can’t be read back, and ends as a failure once Restro was removed', async () => {
      const target = await asked()
      answers = [unanswered, noAccess(), made(target.refundId)]
      await run()
      await run()
      unread = true
      await older(target.paymentId, 29)
      expect(await run()).toMatchObject({ sent: 0, failed: 0, waiting: 1 })
      expect(await alertsOf(target.paymentId)).toEqual([])
      await older(target.paymentId, 2)
      expect(await run()).toMatchObject({ sent: 0, failed: 0, waiting: 1 })
      // No call was made, so the alert names none.
      expect(await alertsOf(target.paymentId)).toMatchObject([{ kind: 'payment_access_waiting' }])
      expect((await alertsOf(target.paymentId))[0]?.details).not.toHaveProperty('requestId')
      expect(await rowOf(target.refundId)).toMatchObject({ failed_at: null })
      await lost('access_removed')
      try {
        expect(await run()).toMatchObject({ sent: 0, failed: 1 })
      } finally {
        await lost(null)
      }
      expect((await rowOf(target.refundId))?.failed_at).not.toBeNull()
      expect(requests).toHaveLength(2)
    })

    it('a refund the provider already made is no failure where it says too little is left', async () => {
      const target = await asked()
      // Made by a call whose answer never came, under a key the provider keeps no more.
      listed.set(target.ref, [(made(target.refundId) as { result: ProviderRefund }).result])
      answers = [tooMuch]
      expect(await run()).toMatchObject({ sent: 0, failed: 0, readBack: 1 })
      const row = await rowOf(target.refundId)
      expect(row).toMatchObject({ provider_refund_ref: 're_1', failed_at: null })
      expect(row?.confirmed_at).not.toBeNull()
      expect(await rowsOf(target.paymentId)).toHaveLength(1)
    })

    it('too little left and no reading: told once after 30 minutes, then the next try asks for what is left', async () => {
      const target = await askedOfCard()
      target.givenBack(700)
      answers = [tooMuch]
      unread = true
      for (const [minutes, told] of [
        [0, 0],
        [29, 0],
        [2, 1],
        [2, 1],
      ] as const) {
        await older(target.paymentId, minutes)
        expect(await run()).toMatchObject({ sent: 0, failed: 0, waiting: 1 })
        expect((await alertsOf(target.paymentId)).map(({ kind }) => kind)).toEqual(
          Array(told).fill('payment_stuck'),
        )
      }
      expect(await rowsOf(target.paymentId)).toEqual([
        { id: target.refundId, amount: 2_200, failed: false, sent: false },
      ])
      unread = false
      expect(await run()).toMatchObject({ failed: 1 })
      expect(new Set(requests.map((request) => request.idempotencyKey))).toEqual(
        new Set([target.refundId]),
      )
      expect(
        (await rowsOf(target.paymentId)).map(({ amount, failed }) => [amount, failed]),
      ).toEqual([
        [2_200, true],
        [1_500, false],
      ])
      expect(await toldTeam(target.paymentId)).toHaveLength(1)
    })

    it('tells Restro’s team once for two cards of one payment, and once for a refund and a release', async () => {
      const first = await askedOfCard()
      await askedOfCard(2_200, first.paymentId)
      answers = [noAccess()]
      expect(await run()).toMatchObject({ waiting: 2 })
      await older(first.paymentId, 31)
      expect(await run()).toMatchObject({ waiting: 2 })
      expect(await alertsOf(first.paymentId)).toHaveLength(1)

      const both = await askedOfCard()
      await run()
      await query(
        `insert into restro.payment_steps
           (tenant_id, venue_id, payment_id, step, outcome, answer, idempotency_key,
            source, actor, job_id)
         values ($1, $2, $3, 'release', 'refused', 'access_lost', $4,
                 'worker', 'system', 'test-seed')`,
        [tenantId, venueId, both.paymentId, `${both.paymentId}:release`],
      )
      await older(both.paymentId, 31)
      await run()
      await applyService(
        pool,
        { type: 'payment.access_waiting', paymentId: both.paymentId, step: 'release' },
        {
          tenantId,
          venueId,
          origin: 'worker',
          actor: { kind: 'system' },
          jobId: `refund-test-${randomUUID()}`,
          via: 'worker',
        },
      )
      expect((await alertsOf(both.paymentId)).map(({ details }) => details.step)).toEqual([
        'refund',
      ])
    })

    it('counts the 30 minutes anew where the provider answered in between', async () => {
      const target = await askedOfCard()
      target.givenBack(700)
      answers = [noAccess(), tooMuch, noAccess()]
      await run()
      await older(target.paymentId, 20)
      // Access is back: the provider answers this call, and the next try asks for what is left.
      expect(await run()).toMatchObject({ failed: 1 })
      await run()
      expect(requests.map((request) => request.amountMinor)).toEqual([2_200, 2_200, 1_500])
      await older(target.paymentId, 20)
      await run()
      expect(await toldTeam(target.paymentId)).toEqual([])
      await older(target.paymentId, 11)
      await run()
      expect(await toldTeam(target.paymentId)).toMatchObject([{ kind: 'payment_access_waiting' }])
    })

    it.each(['the payment’s', 'the card’s'])(
      'asks at the account the card was charged at, %s own, while the venue has another now',
      async (whose) => {
        const earlier = 'acct_venue_earlier'
        const target = await askedOfCard()
        await (whose === 'the card’s'
          ? query('update restro.payment_holds set provider_account_ref = $2 where id = $1', [
              target.holdId,
              earlier,
            ])
          : query('update restro.payments set provider_account_ref = $2 where id = $1', [
              target.paymentId,
              earlier,
            ]))
        answers = [noAccess(), noAccess(), made(target.refundId, 're_card', 2_200)]
        await run()
        // Restro was removed at the venue's account now: that says nothing about the earlier one.
        await lost('access_removed')
        try {
          expect(await run()).toMatchObject({ failed: 0, waiting: 1 })
        } finally {
          await lost(null)
        }
        expect(await run()).toMatchObject({ sent: 1 })
        expect(requests).toHaveLength(3)
        expect(new Set(accounts)).toEqual(new Set([earlier]))
      },
    )

    it('tells Restro’s team once when a refund has waited 30 minutes, and pauses nothing', async () => {
      const target = await asked()
      answers = [noAccess()]
      await run()
      await older(target.paymentId, 29)
      await run()
      expect(await alertsOf(target.paymentId)).toEqual([])
      await older(target.paymentId, 2)
      await run()
      await run()
      expect(await alertsOf(target.paymentId)).toEqual([
        {
          kind: 'payment_access_waiting',
          audience: 'restro',
          details: expect.objectContaining({
            paymentId: target.paymentId,
            providerKind: KIND,
            step: 'refund',
            requestId: REQUEST,
          }),
        },
      ])
      expect(JSON.stringify(await alertsOf(target.paymentId))).not.toContain('1200')
      const [account] = await query<{ state: string; breaker: unknown }>(
        'select state, breaker from restro.payment_accounts where venue_id = $1',
        [venueId],
      )
      expect(account).toEqual({ state: 'connected', breaker: null })
    })

    it('tells Restro’s team once when a refund gets no answer for 30 minutes', async () => {
      const target = await asked()
      answers = [unanswered]
      await run()
      await run()
      expect(await alertsOf(target.paymentId)).toEqual([])
      await older(target.paymentId, 31)
      await run()
      await run()
      expect(await alertsOf(target.paymentId)).toEqual([
        {
          kind: 'payment_stuck',
          audience: 'restro',
          details: expect.objectContaining({ paymentId: target.paymentId }),
        },
      ])
      // The same key all along: the provider makes it once.
      expect(new Set(requests.map((request) => request.idempotencyKey))).toEqual(
        new Set([target.refundId]),
      )
    })

    it('works the next try’s amount out again after a part was given back on the provider’s page', async () => {
      const target = await askedOfCard()
      target.givenBack(700)
      answers = [tooMuch, { kind: 'unknown', reason: 'the test stops here' }]
      expect(await run()).toMatchObject({ failed: 1 })
      expect(
        (await rowsOf(target.paymentId)).map(({ amount, failed }) => [amount, failed]),
      ).toEqual([
        [2_200, true],
        [1_500, false],
      ])
      await run()
      expect(requests.map((request) => request.amountMinor)).toEqual([2_200, 1_500])
    })

    it('makes no new try when the provider’s page gave everything back', async () => {
      const target = await askedOfCard()
      target.givenBack(2_200)
      answers = [tooMuch]
      expect(await run()).toMatchObject({ failed: 1 })
      expect(await rowsOf(target.paymentId)).toHaveLength(1)
      await run()
      expect(requests).toHaveLength(1)
    })
  })
})
