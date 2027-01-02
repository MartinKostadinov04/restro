// The refund job (the 11-18 refund decision, 148) on Postgres, as the restro_app role, with a
// provider whose answers each test scripts: a refund row a person's tap wrote is sent once with its
// id as the idempotency key, recorded as sent with the provider's id, and only "confirmed" when the
// provider's list shows it (D72); a timeout is asked again with the same key and never twice made;
// a refusal marks the row failed; a refund outside Restro's own bounds is never sent; a venue whose
// route was switched off still gets the refund staff already confirmed; a provider with no line
// refund fails it with a word. While the provider refuses Restro's access a refund waits instead; one
// whose call may have landed is looked for in the provider's list before it is sent again; and
// Restro's team is told after 30 minutes (#1290). A refund the provider holds is read again once an
// hour until it is made or fails (#1398). Skipped without a database.

import { randomUUID } from 'node:crypto'
import {
  newId,
  type PaymentProvider,
  type PaymentWriteOutcome,
  type PlatformAccess,
  type ProviderPayment,
  type ProviderRef,
  type ProviderRefund,
  providerRef,
  type RefundLineRequest,
} from '@restro/core'
import { createArea, createTable } from '@restro/core/apply'
import { prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { seedAuthority } from '@restro/core/seed-authority'
import { applyService } from '@restro/core/service'
import { createPool, type DbPool } from '@restro/db'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { type HeldRefundTimes, readHeldRefunds } from '../src/jobs/held-refunds'
import { type RefundProgress, runPaymentRefunds } from '../src/jobs/payment-refunds'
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
/** What the control read made with the refund key answers (#1290). */
const KEY_TAKEN: PlatformAccess = {
  answer: 'good',
  platformRef: providerRef('acct_restro'),
  call: 'read the platform',
  status: 200,
  requestId: 'req_key',
}
const KEY_REFUSED: PlatformAccess = {
  answer: 'refused',
  why: 'access',
  code: 'api_key_expired',
  call: 'read the platform',
  status: 401,
  requestId: 'req_key',
}
const KEY_UNREAD: PlatformAccess = {
  answer: 'unknown',
  code: 'timed_out',
  call: 'read the platform',
  status: null,
  requestId: null,
}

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
  /** Set while reading the refunds throws. */
  let readThrows = false
  /** What the reading made with the refund key answers, and how often it was made. */
  let refundAccess: PlatformAccess
  let refundAccessReads = 0
  /** What the test looks at when the provider is asked for a refund, before it answers. */
  let onAsk: () => Promise<void> = async () => {}
  /** What happens after the provider listed the refunds, before the worker has the list. */
  let onRead: () => Promise<void> = async () => {}
  /** What happens once the provider answered a refund, before the worker goes on. */
  let onAnswer: () => void = () => {}
  /** Every reading of the refunds and every refund asked for, in order. */
  const calls: ('read' | 'send')[] = []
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
        calls.push('read')
        if (readThrows) throw new Error('the reading broke')
        const value = listed.get(paymentRef.provider) ?? []
        await onRead()
        return { complete: true, value }
      },
      async readRefundAccess() {
        refundAccessReads += 1
        return refundAccess
      },
      async refundLine(request: RefundLineRequest) {
        requests.push(request)
        accounts.push(request.accountRef.provider)
        calls.push('send')
        await onAsk()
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
    await prepareTenant(pool, { tenantId, name: 'Refund club' })
    await query(
      `insert into restro.auth_organization (id, name, slug) values ($1, 'Refund club', $2)`,
      [tenantId, `refund-${newId('tn').slice(3, 11)}`],
    )
    const venue = await prepareVenue(pool, tenantId, { name: 'Club', slug: testSlug('refund') })
    venueId = venue.id
    const area = await createArea(pool, seedAuthority(tenantId), venueId, 'Hall')
    if (!area.ok) throw new Error('no area')
    const table = await createTable(pool, seedAuthority(tenantId), {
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
    readThrows = false
    refundAccess = KEY_TAKEN
    refundAccessReads = 0
    onAsk = async () => {}
    onRead = async () => {}
    onAnswer = () => {}
    calls.length = 0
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
      pending: false,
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

  describe('a refund the provider holds (#1398)', () => {
    const HOUR = 60 * 60_000
    /** The provider's answer to a refund it took and holds: the balance doesn't cover it. */
    const held = (
      refundId: string,
      ref = `re_${refundId}`,
    ): PaymentWriteOutcome<ProviderRefund> => {
      const answer = made(refundId, ref)
      if (answer.kind !== 'done') throw new Error('not made')
      return { ...answer, result: { ...answer.result, pending: true } }
    }
    /** The provider lists the payment's refunds so from now on. */
    const lists = (ref: string, change: Partial<ProviderRefund>) =>
      listed.set(
        ref,
        (listed.get(ref) ?? []).map((refund) => ({ ...refund, ...change })),
      )
    const stateOf = async (paymentId: string) =>
      (
        await query<{ held: boolean; made: boolean; failed: boolean }>(
          `select pending_at is not null as held, confirmed_at is not null as made,
                  failed_at is not null as failed
             from restro.payment_refunds where payment_id = $1 order by seen_at, id`,
          [paymentId],
        )
      ).map(({ held, made, failed }) =>
        [held && 'held', made && 'made', failed && 'failed'].filter(Boolean).join(' '),
      )
    const heldAlerts = async (paymentId: string) =>
      (
        await query<{ open: boolean }>(
          `select done_at is null as open from restro.alerts
            where subject_id = $1 and kind = 'payment_refund_held'`,
          [paymentId],
        )
      ).map(({ open }) => open)
    /** The refunds of every payment here were found held this much earlier. */
    const heldEarlier = (hours: number) =>
      query(
        'update restro.payment_refunds set pending_at = pending_at - make_interval(hours => $1)',
        [hours],
      )
    /** One pass of the hourly reading at this time. */
    const pass = (times: HeldRefundTimes, at: number, mayGoOn = () => true) =>
      readHeldRefunds(
        { pool, log, jobId: `held-test-${randomUUID()}` },
        { providers: new Map([[KIND, provider()]]) },
        times,
        mayGoOn,
        () => at,
      )
    /** A refund Restro asked for that the provider's answer to the call already says is held. */
    async function askedAndHeld() {
      const target = await asked()
      answers = [held(target.refundId)]
      requests.length = 0
      expect(await run()).toMatchObject({ sent: 1, readBack: 1, failed: 0 })
      calls.length = 0
      return target
    }
    /** A refund made on the provider's own page, which a notice's reading found held. */
    async function outsideAndHeld() {
      const target = await asked()
      await query('delete from restro.payment_refunds where id = $1', [target.refundId])
      const refund: ProviderRefund = {
        ref: providerRef(`re_outside_${target.paymentId}`),
        amountMinor: 1_200,
        failed: false,
        pending: true,
      }
      listed.set(target.ref, [refund])
      const { result } = await applyService(
        pool,
        {
          type: 'payment.observe',
          paymentId: target.paymentId,
          providerKind: KIND,
          providerPaymentRef: target.ref,
          capturedMinor: 2_200,
          refunds: [{ ...refund, ref: refund.ref.provider }],
          dispute: null,
          disputeDueAt: null,
        },
        {
          tenantId,
          venueId,
          origin: 'worker',
          actor: { kind: 'system' },
          jobId: `held-test-${randomUUID()}`,
        },
      )
      expect(result).toMatchObject({ status: 'accepted' })
      return target
    }

    beforeEach(() =>
      // A held refund of another test is no work of this one.
      query('update restro.payment_refunds set failed_at = now() where failed_at is null'),
    )

    it.each([
      ['asked for by Restro', askedAndHeld, 'made'],
      // Nobody asked Restro for it, so there is no answer to record: held no more says it is made.
      ['made outside Restro', outsideAndHeld, ''],
    ] as const)('is read again once an hour until it is made, %s', async (_, start, settled) => {
      const target = await start()
      expect(await stateOf(target.paymentId)).toEqual(['held'])
      const times: HeldRefundTimes = new Map()
      const begun = Date.now()
      expect(await pass(times, begun)).toEqual({ read: 0, unread: 0 })
      expect(await pass(times, begun + HOUR - 60_000)).toEqual({ read: 0, unread: 0 })
      expect(await pass(times, begun + HOUR)).toEqual({ read: 1, unread: 0 })
      expect(await stateOf(target.paymentId)).toEqual(['held'])
      expect(await pass(times, begun + 2 * HOUR - 60_000)).toEqual({ read: 0, unread: 0 })
      // A reading that told nothing waits its hour too.
      unread = true
      expect(await pass(times, begun + 2 * HOUR)).toEqual({ read: 0, unread: 1 })
      unread = false
      expect(await pass(times, begun + 2 * HOUR + 60_000)).toEqual({ read: 0, unread: 0 })
      lists(target.ref, { pending: false })
      expect(await pass(times, begun + 3 * HOUR)).toEqual({ read: 1, unread: 0 })
      expect(await stateOf(target.paymentId)).toEqual([settled])
      expect(await pass(times, begun + 30 * HOUR)).toEqual({ read: 0, unread: 0 })
      expect(calls).toEqual(['read', 'read'])
    })

    it('fails as the provider says, and is not read again', async () => {
      const target = await askedAndHeld()
      lists(target.ref, { pending: false, failed: true })
      const times: HeldRefundTimes = new Map()
      await pass(times, Date.now())
      expect(await pass(times, Date.now() + HOUR)).toEqual({ read: 1, unread: 0 })
      expect(await stateOf(target.paymentId)).toEqual(['failed'])
      expect(await pass(times, Date.now() + 30 * HOUR)).toEqual({ read: 0, unread: 0 })
    })

    it('is never sent again while it is held, and a refund that waits goes first', async () => {
      const target = await askedAndHeld()
      const next = await asked()
      lists(target.ref, { pending: false })
      answers = [held(target.refundId), made(next.refundId, `re_${next.refundId}`)]
      const progress: RefundProgress = {
        after: null,
        heldTimes: new Map([[`${target.paymentId}|`, 0]]),
      }
      // No time at all is left after the refund that waits: one held card is read all the same.
      expect(
        await runPaymentRefunds(
          { pool, log, jobId: `held-test-${randomUUID()}` },
          { providers: new Map([[KIND, provider()]]) },
          progress,
          0,
        ),
      ).toMatchObject({ failed: 0 })
      expect(requests.filter(({ refundId }) => refundId === target.refundId)).toHaveLength(1)
      expect(calls).toEqual(['send', 'read', 'read'])
      expect(await stateOf(next.paymentId)).toEqual(['made'])
      expect(await stateOf(target.paymentId)).toEqual(['made'])
    })

    it('reads one card whose hour has come whatever the time left, the longest waiting first', async () => {
      const first = await askedAndHeld()
      await heldEarlier(5)
      const second = await askedAndHeld()
      const times: HeldRefundTimes = new Map()
      await pass(times, Date.now())
      const later = Date.now() + HOUR
      lists(first.ref, { pending: false })
      lists(second.ref, { pending: false })
      expect(await pass(times, later, () => false)).toEqual({ read: 1, unread: 0 })
      expect(await stateOf(first.paymentId)).toEqual(['made'])
      expect(await stateOf(second.paymentId)).toEqual(['held'])
      expect(await pass(times, later, () => false)).toEqual({ read: 1, unread: 0 })
      expect(await stateOf(second.paymentId)).toEqual(['made'])
    })

    it('tells the venue once after a day, and ends that when it is made', async () => {
      const target = await askedAndHeld()
      await heldEarlier(25)
      const times: HeldRefundTimes = new Map()
      await pass(times, Date.now())
      await pass(times, Date.now() + HOUR)
      await pass(times, Date.now() + 2 * HOUR)
      expect(await heldAlerts(target.paymentId)).toEqual([true])
      lists(target.ref, { pending: false })
      await pass(times, Date.now() + 3 * HOUR)
      expect(await heldAlerts(target.paymentId)).toEqual([false])
      expect(await stateOf(target.paymentId)).toEqual(['made'])
    })

    it('says nothing after a day of one that the same reading shows made', async () => {
      const target = await askedAndHeld()
      await heldEarlier(25)
      lists(target.ref, { pending: false })
      const times: HeldRefundTimes = new Map()
      await pass(times, Date.now())
      await pass(times, Date.now() + HOUR)
      expect(await heldAlerts(target.paymentId)).toEqual([])
    })

    it('stops reading once a complete list no longer holds it, and records neither made nor failed', async () => {
      const target = await askedAndHeld()
      listed.set(target.ref, [])
      const times: HeldRefundTimes = new Map()
      await pass(times, Date.now())
      // A reading that told nothing concludes nothing.
      unread = true
      await pass(times, Date.now() + HOUR)
      unread = false
      expect(await pass(times, Date.now() + 2 * HOUR)).toEqual({ read: 1, unread: 0 })
      expect(await pass(times, Date.now() + 4 * HOUR)).toEqual({ read: 0, unread: 0 })
      expect(await stateOf(target.paymentId)).toEqual(['held'])
      expect(await heldAlerts(target.paymentId)).toEqual([])
    })

    /** The venue's removal of Restro is recorded while `act` runs. */
    async function whileRemoved(act: () => Promise<unknown>) {
      const say = (reason: string | null) =>
        query(
          `update restro.payment_accounts set state = $2, checks = $3::jsonb where venue_id = $1`,
          [
            venueId,
            reason === null ? 'connected' : 'lost_access',
            JSON.stringify(reason === null ? {} : { lostReason: reason }),
          ],
        )
      await say('access_removed')
      try {
        await act()
      } finally {
        await say(null)
      }
    }
    const notKnown = async (paymentId: string) =>
      (
        await query<{ unknown: boolean; failed: boolean; made: boolean }>(
          `select unknown_at is not null as unknown, failed_at is not null as failed,
                  confirmed_at is not null as made
             from restro.payment_refunds where payment_id = $1`,
          [paymentId],
        )
      ).map(({ unknown, failed, made }) => unknown && !failed && !made)
    /** A refund the provider named, whose end no reading told yet. */
    async function askedAndNamed() {
      const target = await asked()
      answers = [made(target.refundId, `re_${target.refundId}`)]
      requests.length = 0
      onAnswer = () => {
        unread = true
      }
      expect(await run()).toMatchObject({ sent: 1, readBack: 0, failed: 0 })
      return target
    }

    it.each([
      ['asked for by Restro and named, not read back', askedAndNamed],
      ['asked for by Restro and held', askedAndHeld],
      ['made outside Restro and held', outsideAndHeld],
    ] as const)(
      'nobody knows how it ended once Restro was removed from the account: %s',
      async (_, start) => {
        const target = await start()
        await heldEarlier(25)
        await pass(new Map([[`${target.paymentId}|`, 0]]), Date.now())
        await whileRemoved(run)
        expect(await notKnown(target.paymentId)).toEqual([true])
        expect(await heldAlerts(target.paymentId)).not.toContain(true)
      },
    )

    it.each([
      ['asked for by Restro', askedAndHeld],
      ['made outside Restro', outsideAndHeld],
    ] as const)(
      'nobody knows how it ended once a complete list no longer holds it: %s',
      async (_, start) => {
        const target = await start()
        listed.set(target.ref, [])
        await pass(new Map([[`${target.paymentId}|`, 0]]), Date.now())
        expect(await notKnown(target.paymentId)).toEqual([true])
      },
    )
  })

  // #1290: a refusal of Restro's access says nothing about the refund, so it is no try of it; nor
  // does a call that got no answer, which may have landed.
  describe('while a refund waits', () => {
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
        'select kind, audience, details from restro.alerts where subject_id = $1 order by raised_at, id',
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
          {
            ref: providerRef(`re_page_${ref}`),
            amountMinor: amount,
            failed: false,
            pending: false,
          },
        ])
      }
      return { paymentId, holdId, refundId, ref, givenBack }
    }

    /**
     * A line of 12.00 on a bill that used 5.00 of a booking's prepayment, and the refund of that part
     * on the prepayment's own card (D181).
     */
    async function askedOfBooking() {
      const reservationId = newId('rv')
      const paymentId = newId('py')
      const billId = newId('py')
      const refundId = newId('rf')
      const ref = `pay_${randomUUID().replaceAll('-', '')}`
      await query(
        `insert into restro.reservations
           (id, tenant_id, venue_id, service_date, starts_at, kind, status, party_size, party_label,
            prepay_minor, prepay_currency, source, actor, job_id)
         values ($1, $2, $3, $4::date, $4::date + time '20:00', 'booking', 'reserved', 4, 'Party',
                 20000, 'EUR', 'restro', 'system', 'test-seed')`,
        [reservationId, tenantId, venueId, serviceDay],
      )
      await query(
        `insert into restro.payments
           (id, tenant_id, venue_id, reservation_id, service_date, kind, state, handle_hash,
            amount_minor, captured_minor, currency, provider_kind, provider_payment_ref,
            receipt_number, settled_at, source, actor, job_id)
         values ($1, $2, $3, $4, $5::date, 'prepayment', 'captured',
                 encode(sha256(convert_to($1, 'UTF8')), 'hex'), 20000, 20000, 'EUR', $6, $7,
                 'R-000181', now(), 'guest', 'guest', 'test-seed')`,
        [paymentId, tenantId, venueId, reservationId, serviceDay, KIND, ref],
      )
      await query(
        `update restro.reservations
            set prepay_method = 'online', prepay_payment_id = $2, prepay_state = 'taken'
          where id = $1`,
        [reservationId, paymentId],
      )
      await query(
        `insert into restro.payments
           (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, handle_hash,
            amount_minor, advance_minor, advance_reservation_id, captured_minor, currency,
            provider_kind, provider_payment_ref, receipt_number, settled_at, source, actor, job_id)
         values ($1, $2, $3, $4, $5, $6::date, 'on_bill', 'captured',
                 encode(sha256(convert_to($1, 'UTF8')), 'hex'), 700, 500, $7, 700, 'EUR', $8, $9,
                 'R-000210', now(), 'restro', 'system', 'test-seed')`,
        [
          billId,
          tenantId,
          venueId,
          tableId,
          sittingId,
          serviceDay,
          reservationId,
          KIND,
          `pay_${randomUUID().replaceAll('-', '')}`,
        ],
      )
      await query(
        `insert into restro.payment_lines
           (tenant_id, venue_id, payment_id, table_id, position, quantity, pos_amount_minor,
            display_name, closed_minor, closed_quantity, open, source, actor, job_id)
         values ($1, $2, $3, $4, 1, 1, 1200, 'Line 1', 1200, 1, false, 'restro', 'system',
                 'test-seed')`,
        [tenantId, venueId, billId, tableId],
      )
      await query(
        `insert into restro.payment_refunds
           (id, tenant_id, venue_id, payment_id, origin, line_position, amount_minor, service_date,
            source, actor, job_id)
         values ($1, $2, $3, $4, 'line', 1, 500, $5, 'staff', 'user:waiter1', 'test-tap')`,
        [refundId, tenantId, venueId, paymentId, serviceDay],
      )
      payments.set(ref, {
        ref: providerRef(ref),
        paymentId: paymentId as ProviderPayment['paymentId'],
        status: 'captured',
        needsGuestAction: false,
        currency: 'EUR',
        amountMinor: 20_000,
        heldMinor: 0,
        capturedMinor: 20_000,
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

    /** The provider made the refund, whatever became of the call's answer. */
    const landed = (
      target: { refundId: string; ref: string },
      amountMinor = 1_200,
      ...more: ProviderRefund[]
    ) => {
      const answer = made(target.refundId, 're_1', amountMinor)
      if (answer.kind !== 'done') throw new Error('not made')
      listed.set(target.ref, [answer.result, ...more])
    }
    /** An entry of the provider's list that core refuses, and with it the whole reading. */
    const unreadable: ProviderRefund = {
      ref: providerRef('re_0'),
      amountMinor: 0,
      failed: false,
      pending: false,
    }
    /** The recorded calls of a refund, oldest first. */
    const callsOf = (refundId: string) =>
      query<{ outcome: string; key: string }>(
        `select outcome, idempotency_key as key from restro.payment_steps
          where step = 'refundLine' and split_part(idempotency_key, ':', 1) = $1 order by seq`,
        [refundId],
      )
    const command = (input: Record<string, unknown>) =>
      applyService(pool, input, {
        tenantId,
        venueId,
        origin: 'worker',
        actor: { kind: 'system' },
        jobId: `refund-test-${randomUUID()}`,
        via: 'worker',
      })
    /** A closed or open `payment_stuck` alert that the payment itself raised, not its refund. */
    const paymentToldStuck = (paymentId: string, done: boolean) =>
      query(
        `insert into restro.alerts
           (id, tenant_id, venue_id, service_date, kind, audience, subject_id, details, done_at,
            source, actor, job_id)
         values ($1, $2, $3, $4, 'payment_stuck', 'restro', $5, $6::jsonb,
                 case when $7 then now() end, 'worker', 'system', 'test-seed')`,
        [
          newId('al'),
          tenantId,
          venueId,
          serviceDay,
          paymentId,
          JSON.stringify({ paymentId, state: 'capturing' }),
          done,
        ],
      )
    /** Restro's team marks every alert of the payment done. */
    const markDone = (paymentId: string) =>
      query('update restro.alerts set done_at = now() where subject_id = $1 and done_at is null', [
        paymentId,
      ])
    /** The payment's alerts were raised `minutes` earlier. */
    const olderAlerts = (paymentId: string, minutes: number) =>
      query(
        `update restro.alerts set raised_at = raised_at - make_interval(mins => $2)
          where subject_id = $1`,
        [paymentId, minutes],
      )
    /** An alert of Restro's team about a capture or a release that waits for access. */
    const accessToldOf = (paymentId: string, step: string | null, done: boolean) =>
      query(
        `insert into restro.alerts
           (id, tenant_id, venue_id, service_date, kind, audience, subject_id, details, done_at,
            source, actor, job_id)
         values ($1, $2, $3, $4, 'payment_access_waiting', 'restro', $5, $6::jsonb,
                 case when $7 then now() end, 'worker', 'system', 'test-seed')`,
        [
          newId('al'),
          tenantId,
          venueId,
          serviceDay,
          paymentId,
          JSON.stringify({ paymentId, providerKind: KIND, ...(step === null ? {} : { step }) }),
          done,
        ],
      )
    /** The payment's release was refused for access, on record. */
    const releaseRefused = (paymentId: string) =>
      query(
        `insert into restro.payment_steps
           (tenant_id, venue_id, payment_id, step, outcome, answer, idempotency_key,
            source, actor, job_id)
         values ($1, $2, $3, 'release', 'refused', 'access_lost', $4,
                 'worker', 'system', 'test-seed')`,
        [tenantId, venueId, paymentId, `${paymentId}:release`],
      )
    /** The worker says the release still waits. */
    const releaseWaits = (paymentId: string) =>
      command({ type: 'payment.access_waiting', paymentId, step: 'release' })
    const KINDS_OF_REFUND = [
      ['a line of a card', 1_200, () => asked()],
      ['a booking’s prepayment', 500, askedOfBooking],
      ['a whole card of a group payment', 2_200, () => askedOfCard()],
    ] as const

    describe.each(KINDS_OF_REFUND)('a call that landed with no answer, %s', (_, amount, seed) => {
      it('is found in the provider’s list and not made again, once the provider has dropped its key', async () => {
        const target = await seed()
        // The provider keeps the first key no more: a second call would make a second refund.
        answers = [unanswered, made(target.refundId, 're_2', amount)]
        expect(await run()).toMatchObject({ sent: 0, waiting: 1 })
        landed(target, amount)
        expect(await run()).toMatchObject({ sent: 0, failed: 0, readBack: 1 })
        await run()
        expect(requests).toHaveLength(1)
        expect(listed.get(target.ref)?.map((refund) => refund.ref.provider)).toEqual(['re_1'])
        expect(await rowOf(target.refundId)).toMatchObject({
          provider_refund_ref: 're_1',
          failed_at: null,
        })
      })

      it('is looked for as well where the worker died in the call and stored no answer', async () => {
        const target = await seed()
        const before: unknown[] = []
        onAsk = async () => {
          before.push(...(await callsOf(target.refundId)))
        }
        answers = [unanswered, made(target.refundId, 're_2', amount)]
        await run()
        // On record before the provider was asked: that much is left of a worker that died here.
        expect(before).toEqual([{ outcome: 'attempting', key: target.refundId }])
        await query(
          `delete from restro.payment_steps where payment_id = $1 and outcome <> 'attempting'`,
          [target.paymentId],
        )
        landed(target, amount)
        expect(await run()).toMatchObject({ sent: 0, failed: 0, readBack: 1 })
        expect(requests).toHaveLength(1)
        expect((await rowOf(target.refundId))?.provider_refund_ref).toBe('re_1')
      })
    })

    it('reads nothing before a refund’s first call, and the list before every later one', async () => {
      const target = await asked()
      answers = [unanswered, unanswered, made(target.refundId)]
      for (let tick = 0; tick < 3; tick += 1) await run()
      expect(calls).toEqual(['send', 'read', 'send', 'read', 'send', 'read'])
      // Not in the list: the same key is still the right one.
      expect(new Set(requests.map((request) => request.idempotencyKey))).toEqual(
        new Set([target.refundId]),
      )
      expect(await callsOf(target.refundId)).toEqual([
        { outcome: 'attempting', key: target.refundId },
        { outcome: 'unknown', key: target.refundId },
      ])
    })

    it('asks the provider nothing where the call can’t be put on record first', async () => {
      const target = await asked()
      answers = [made(target.refundId)]
      await query(
        `create function restro.no_attempt() returns trigger language plpgsql as
           $$ begin raise exception 'no attempt'; end $$`,
      )
      await query(
        `create trigger no_attempt before insert on restro.payment_steps
           for each row when (new.outcome = 'attempting') execute function restro.no_attempt()`,
      )
      try {
        expect(await run()).toMatchObject({ sent: 0, waiting: 1 })
      } finally {
        await query('drop trigger no_attempt on restro.payment_steps')
        await query('drop function restro.no_attempt()')
      }
      expect(requests).toHaveLength(0)
      expect(await run()).toMatchObject({ sent: 1 })
    })

    // Two workers, or a run that outlived its tick: the second's list is from before the first's calls.
    it.each([
      ['was refused for access and called again without an answer', [noAccess(), unanswered]],
      ['got no answer', [unanswered]],
    ])('makes no first call from an old list where another worker’s call %s', async (_, others) => {
      const first = await asked()
      const second = await asked()
      onAsk = async () => {
        // This worker is in the first refund's call. The other one goes over both meanwhile.
        onAsk = async () => {}
        for (const answer of others) {
          answers = [answer]
          await run()
        }
        landed(second)
      }
      const keys = () =>
        requests
          .filter((request) => request.refundId === second.refundId)
          .map((request) => request.idempotencyKey)
      expect(first.refundId).not.toBe(second.refundId)
      expect(await run()).toMatchObject({ sent: 0, failed: 0, waiting: 2 })
      const theirs = [second.refundId, `${second.refundId}:2`].slice(0, others.length)
      expect(keys()).toEqual(theirs)
      // The next run reads first, and finds it.
      expect(await run()).toMatchObject({ failed: 0, readBack: 1 })
      expect(keys()).toEqual(theirs)
      expect((await rowOf(second.refundId))?.provider_refund_ref).toBe('re_1')
    })

    it('sends no key another worker has moved on from since the list was read', async () => {
      const target = await asked()
      answers = [unanswered]
      await run()
      onRead = async () => {
        onRead = async () => {}
        for (const answer of [noAccess(), unanswered]) {
          answers = [answer]
          await run()
        }
        landed(target)
      }
      expect(await run()).toMatchObject({ sent: 0, failed: 0, waiting: 1 })
      const keys = [target.refundId, target.refundId, `${target.refundId}:2`]
      expect(requests.map((request) => request.idempotencyKey)).toEqual(keys)
      expect(await run()).toMatchObject({ sent: 0, readBack: 1 })
      expect(requests).toHaveLength(3)
    })

    // From before calls were put on record: one with no answer left nothing.
    it.each([
      ['on the provider’s list: recorded, nothing sent', true],
      ['not on it: sent, and on record from now on', false],
    ])('reads first for a refund over an hour old with no call on record, %s', async (_, there) => {
      const target = await asked()
      await query(
        `update restro.payment_refunds set seen_at = now() - interval '61 minutes' where id = $1`,
        [target.refundId],
      )
      if (there) landed(target)
      answers = [made(target.refundId, there ? 're_2' : 're_1')]
      expect(await run()).toMatchObject({ sent: there ? 0 : 1, failed: 0, readBack: 1 })
      expect(calls).toEqual(there ? ['read'] : ['read', 'send', 'read'])
      expect((await rowOf(target.refundId))?.provider_refund_ref).toBe('re_1')
      expect(await callsOf(target.refundId)).toEqual(
        there ? [] : [{ outcome: 'attempting', key: target.refundId }],
      )
    })

    it('puts a call on record once, and none of a refund that failed or was sent', async () => {
      const attempt = (refundId: string) =>
        command({ type: 'payment.refund_sent', refundId, outcome: 'attempting' })
      const waits = await asked()
      expect((await attempt(waits.refundId)).result).toMatchObject({ status: 'accepted' })
      expect((await attempt(waits.refundId)).result).toMatchObject({ status: 'accepted' })
      expect(await callsOf(waits.refundId)).toHaveLength(1)

      const ended = await asked()
      await query('update restro.payment_refunds set failed_at = now() where id = $1', [
        ended.refundId,
      ])
      expect((await attempt(ended.refundId)).result).toMatchObject({
        status: 'refused',
        code: 'refund_failed',
      })
      const gone = await asked()
      await query(`update restro.payment_refunds set provider_refund_ref = 're_g' where id = $1`, [
        gone.refundId,
      ])
      expect((await attempt(gone.refundId)).result).toMatchObject({
        status: 'refused',
        code: 'refund_sent',
      })
      expect(await callsOf(ended.refundId)).toEqual([])
      expect(await callsOf(gone.refundId)).toEqual([])
    })

    it.each([
      ['tells nothing', () => (unread = true)],
      ['breaks', () => (readThrows = true)],
    ])(
      'sends nothing while the list can’t be read (it %s), and tells the team once',
      async (_, breaks) => {
        const target = await asked()
        answers = [unanswered, made(target.refundId)]
        await run()
        breaks()
        await older(target.paymentId, 29)
        expect(await run()).toMatchObject({ sent: 0, failed: 0, waiting: 1 })
        expect(await toldTeam(target.paymentId)).toEqual([])
        await older(target.paymentId, 2)
        expect(await run()).toMatchObject({ sent: 0, failed: 0, waiting: 1 })
        expect(await toldTeam(target.paymentId)).toMatchObject([
          {
            kind: 'payment_stuck',
            details: { step: 'refund', providerKind: KIND, waitsFor: 'answer' },
          },
        ])
        // Once: not again after somebody marked it done.
        await markDone(target.paymentId)
        await run()
        expect(await toldTeam(target.paymentId)).toHaveLength(1)
        expect(requests).toHaveLength(1)
        unread = false
        readThrows = false
        expect(await run()).toMatchObject({ sent: 1 })
        expect(requests[1]?.idempotencyKey).toBe(target.refundId)
      },
    )

    it('runs the clock for a worker that died in the first call, while the list can’t be read', async () => {
      const target = await asked()
      answers = [unanswered]
      await run()
      await query(
        `delete from restro.payment_steps where payment_id = $1 and outcome <> 'attempting'`,
        [target.paymentId],
      )
      unread = true
      await run()
      await older(target.paymentId, 31)
      await run()
      expect(await toldTeam(target.paymentId)).toMatchObject([
        {
          kind: 'payment_stuck',
          details: { step: 'refund', providerKind: KIND, waitsFor: 'answer' },
        },
      ])
      expect(requests).toHaveLength(1)
    })

    it.each([
      ['a refusal of access', noAccess(), 'payment_access_waiting'],
      ['an answer that too little is left', tooMuch, 'payment_stuck'],
    ])('runs the clock while the reading after %s breaks', async (_, answer, kind) => {
      const target = await asked()
      answers = [answer]
      readThrows = true
      await run()
      await run()
      await older(target.paymentId, 31)
      expect(await run()).toMatchObject({ sent: 0, failed: 0, waiting: 1 })
      expect((await toldTeam(target.paymentId)).map((alert) => alert.kind)).toEqual([kind])
      expect(requests).toHaveLength(1)
    })

    it.each([
      ['no answer', unanswered],
      ['too little is left', tooMuch],
    ])(
      'runs the clock where the refund is listed and recording it is refused: %s',
      async (_, answer) => {
        const target = await asked()
        if (answer === tooMuch) landed(target, 1_200, unreadable)
        answers = [answer, made(target.refundId, 're_2')]
        await run()
        landed(target, 1_200, unreadable)
        expect(await run()).toMatchObject({ sent: 0, failed: 0, waiting: 1 })
        await older(target.paymentId, 31)
        expect(await run()).toMatchObject({ sent: 0, failed: 0, waiting: 1 })
        expect(await toldTeam(target.paymentId)).toMatchObject([
          {
            kind: 'payment_stuck',
            details: { step: 'refund', providerKind: KIND, waitsFor: 'record' },
          },
        ])
        expect(requests).toHaveLength(1)
        expect((await rowOf(target.refundId))?.failed_at).toBeNull()
        // "Restro keeps trying": every run reads the list again, and none sends the refund again.
        calls.length = 0
        await run()
        await run()
        expect(calls).toEqual(['read', 'read'])
        landed(target)
        expect(await run()).toMatchObject({ failed: 0, waiting: 0 })
        expect((await rowOf(target.refundId))?.provider_refund_ref).toBe('re_1')
        expect(requests).toHaveLength(1)
      },
    )

    it('says that the refund is listed where a call finds too little left and saving it is refused', async () => {
      const target = await asked()
      answers = [unanswered, tooMuch]
      await run()
      await older(target.paymentId, 31)
      // On the list only by the time that call is answered.
      onAnswer = () => landed(target, 1_200, unreadable)
      expect(await run()).toMatchObject({ sent: 0, failed: 0, waiting: 1 })
      expect(requests).toHaveLength(2)
      expect(await toldTeam(target.paymentId)).toMatchObject([
        { kind: 'payment_stuck', details: { step: 'refund', waitsFor: 'record' } },
      ])
    })

    it('keeps the open alert on the refund’s latest case, and raises no second one', async () => {
      const target = await asked()
      answers = [unanswered]
      await run()
      unread = true
      await older(target.paymentId, 31)
      const told = async (by: Record<string, unknown>) => {
        await run()
        expect(await toldTeam(target.paymentId)).toMatchObject([
          { kind: 'payment_stuck', details: { step: 'refund', refundId: target.refundId, ...by } },
        ])
      }
      await told({ waitsFor: 'answer' })
      unread = false
      landed(target, 1_200, unreadable)
      await told({ waitsFor: 'record', providerKind: KIND, paymentId: target.paymentId })
      unread = true
      await told({ waitsFor: 'answer' })
      // Done: what it said stays.
      await markDone(target.paymentId)
      unread = false
      await told({ waitsFor: 'answer' })
      expect(requests).toHaveLength(1)
    })

    it('leaves the open alert as it is for another refund of the payment', async () => {
      const first = await askedOfCard()
      const second = await askedOfCard(1_100, first.paymentId)
      answers = [unanswered, unanswered]
      await run()
      unread = true
      await older(first.paymentId, 31)
      await run()
      const before = await toldTeam(first.paymentId)
      expect(before).toHaveLength(1)
      const [told, other] =
        before[0]?.details.refundId === first.refundId ? [first, second] : [second, first]
      expect(before[0]?.details).toMatchObject({ refundId: told.refundId, waitsFor: 'answer' })
      // Only the other card's refund is on its list now, and can't be saved.
      const { result } = await command({
        type: 'payment.refund_sent',
        refundId: other.refundId,
        outcome: 'listed',
      })
      expect(result).toMatchObject({ status: 'accepted' })
      expect(await toldTeam(first.paymentId)).toEqual(before)
    })

    it.each([
      ['done', true],
      ['open', false],
    ])(
      'tells of the refund although the payment’s own alert was raised before (%s)',
      async (_, done) => {
        const target = await asked()
        await paymentToldStuck(target.paymentId, done)
        answers = [unanswered]
        await run()
        await older(target.paymentId, 31)
        await run()
        await run()
        expect((await toldTeam(target.paymentId)).map(({ details }) => details.step)).toEqual([
          undefined,
          'refund',
        ])
      },
    )

    it.each([
      ['payment.stuck', () => asked()],
      ['payment.charge_refused', () => askedOfCard()],
      ['prepayment.stuck', askedOfBooking],
    ])(
      'tells of the payment although its refund’s alert was raised before (%s)',
      async (type, seed) => {
        const target: { paymentId: string; refundId: string; holdId?: string } = await seed()
        answers = [unanswered]
        await run()
        await older(target.paymentId, 31)
        await run()
        await markDone(target.paymentId)
        await query(
          `update restro.payments
            set state = 'cancelling',
                settled_at = null
          where id = $1`,
          [target.paymentId],
        )
        const { paymentId, holdId } = target
        const stuck = () =>
          command({ type, paymentId, ...(holdId === undefined ? {} : { holdId }) })
        expect((await stuck()).result).toMatchObject({ status: 'accepted' })
        await older(paymentId, 31)
        await stuck()
        await stuck()
        expect((await toldTeam(target.paymentId)).map(({ details }) => details.step)).toEqual([
          'refund',
          undefined,
        ])
      },
    )

    it('leaves one card’s refund standing, and sends it once access is back', async () => {
      const target = await asked()
      answers = [noAccess()]
      for (let tick = 0; tick < 5; tick += 1) {
        expect(await run()).toMatchObject({ sent: 0, failed: 0, waiting: 1 })
      }
      expect(await rowOf(target.refundId)).toMatchObject({ failed_at: null })
      // The refused call keeps the provider's own id, and the call before its answer has none.
      expect(
        await query(
          `select distinct outcome, request_id from restro.payment_steps
            where payment_id = $1 and step = 'refundLine' order by outcome`,
          [target.paymentId],
        ),
      ).toEqual([
        { outcome: 'attempting', request_id: null },
        { outcome: 'refused', request_id: REQUEST },
      ])
      answers = [made(target.refundId)]
      expect(await run()).toMatchObject({ sent: 1, failed: 0 })
      const row = await rowOf(target.refundId)
      expect(row?.provider_refund_ref).toBe('re_1')
      expect(row?.confirmed_at).not.toBeNull()
      expect(await rowsOf(target.paymentId)).toHaveLength(1)
    })

    /** The alerts about Restro's refund key at the venue, oldest first. */
    const keyAlerts = () =>
      query<{ open: boolean; audience: string; quietly: boolean; details: object }>(
        `select done_at is null as open, audience, details,
                coalesce((details->>'closedQuietly')::boolean, false) as quietly
           from restro.alerts
          where venue_id = $1 and kind = 'payment_refund_key_refused' order by raised_at, id`,
        [venueId],
      )
    const forgetKeyAlerts = () =>
      query(
        `delete from restro.alerts where venue_id = $1 and kind = 'payment_refund_key_refused'`,
        [venueId],
      )

    it('the refund key refused: Restro is told once, no paying is paused, and the refunds go on waiting', async () => {
      await forgetKeyAlerts()
      const targets = [await asked(), await askedOfCard()]
      answers = [noAccess()]
      refundAccess = KEY_REFUSED
      expect(await run()).toMatchObject({ sent: 0, failed: 0, waiting: 2 })
      const told = {
        open: true,
        audience: 'restro',
        quietly: false,
        details: { providerKind: KIND, requestId: 'req_key' },
      }
      expect(await keyAlerts()).toEqual([told])
      // One reading a run, however many refunds were refused.
      expect(refundAccessReads).toBe(1)
      await run()
      expect(await keyAlerts()).toEqual([told])
      expect(
        await query(
          `select state, paying_paused_at, breaker from restro.payment_accounts where venue_id = $1`,
          [venueId],
        ),
      ).toEqual([{ state: 'connected', paying_paused_at: null, breaker: null }])

      // The key is taken again: every refund that waited is sent, and the alert says so once.
      answers = [
        made(targets[0]?.refundId ?? '', 're_a'),
        made(targets[1]?.refundId ?? '', 're_b', 2_200),
      ]
      requests.length = 0
      refundAccess = KEY_TAKEN
      expect(await run()).toMatchObject({ sent: 2, failed: 0 })
      expect(await keyAlerts()).toEqual([{ ...told, open: false }])
      await run()
      expect(await keyAlerts()).toHaveLength(1)
    })

    /** The alert, standing at another club of another organisation; and where it is open. */
    async function alertAtAnotherClub() {
      await forgetKeyAlerts()
      const first = newId('tn')
      await prepareTenant(pool, { tenantId: first, name: 'First club' })
      await query(
        `insert into restro.auth_organization (id, name, slug) values ($1, 'First club', $2)`,
        [first, `refund-${newId('tn').slice(3, 11)}`],
      )
      const { id: firstVenue } = await prepareVenue(pool, first, {
        name: 'First club',
        slug: testSlug('refund'),
      })
      await applyService(
        pool,
        { type: 'paying.refund_key', action: 'raise', providerKind: KIND, requestId: 'req_first' },
        {
          tenantId: first,
          venueId: firstVenue,
          origin: 'worker',
          actor: { kind: 'system' },
          jobId: `refund-test-${randomUUID()}`,
        },
      )
      const open = () =>
        query<{ venue_id: string }>(
          `select venue_id from restro.alerts
            where kind = 'payment_refund_key_refused' and done_at is null`,
        )
      return { firstVenue, open }
    }

    it('the refund key is refused at a second club while its alert stands at the first: no second alert', async () => {
      const { firstVenue, open } = await alertAtAnotherClub()
      const target = await asked()
      answers = [noAccess()]
      refundAccess = KEY_REFUSED
      expect(await run()).toMatchObject({ waiting: 1 })
      expect(await open()).toEqual([{ venue_id: firstVenue }])

      // Taken again: the alert closes where it stands, though no refund of that club waited.
      answers = [made(target.refundId)]
      requests.length = 0
      refundAccess = KEY_TAKEN
      expect(await run()).toMatchObject({ sent: 1 })
      expect(await open()).toEqual([])
    })

    it('a deleted club’s alert about the refund key silences no other club’s (#1290)', async () => {
      const { firstVenue, open } = await alertAtAnotherClub()
      await query('update restro.venues set archived_at = now() where id = $1', [firstVenue])
      await asked()
      answers = [noAccess()]
      refundAccess = KEY_REFUSED
      expect(await run()).toMatchObject({ waiting: 1 })
      const venues = (await open()).map((alert) => alert.venue_id)
      expect(venues.filter((venue) => venue !== firstVenue)).toEqual([venueId])
      // Leaves neither alert to the tests that follow.
      await forgetKeyAlerts()
      await query('delete from restro.alerts where venue_id = $1', [firstVenue])
    })

    const KEY_LACKS: PlatformAccess = { ...KEY_REFUSED, why: 'permission' }
    /** The alert open since an earlier run; the refund that showed it waits, or not. */
    async function keyAlertOpen() {
      await forgetKeyAlerts()
      const target = await asked()
      answers = [noAccess()]
      refundAccess = KEY_REFUSED
      await run()
      expect(await keyAlerts()).toMatchObject([{ open: true }])
      requests.length = 0
      return target
    }
    const noLongerWaits = (refundId: string) =>
      query('update restro.payment_refunds set failed_at = now() where id = $1', [refundId])

    it.each([
      ['good', KEY_TAKEN],
      ['a missing permission', KEY_LACKS],
      ['no answer', KEY_UNREAD],
    ])(
      'a refund is still refused while the reading says %s: the alert stays open',
      async (_, read) => {
        await keyAlertOpen()
        refundAccess = read
        expect(await run()).toMatchObject({ waiting: 1 })
        expect(requests).toHaveLength(1)
        expect(await keyAlerts()).toMatchObject([{ open: true }])
      },
    )

    it('one refund is accepted and another refused in one run: the key is taken, and the alert closes', async () => {
      await keyAlertOpen()
      await askedOfCard()
      // Whichever is asked first is refused, and the other one accepted.
      onAsk = async () => {
        const { refundId, amountMinor } = requests.at(-1) as RefundLineRequest
        answers = [noAccess(), made(refundId, 're_one', amountMinor)]
      }
      expect(await run()).toMatchObject({ sent: 1 })
      expect(requests).toHaveLength(2)
      expect(await keyAlerts()).toMatchObject([{ open: false, quietly: false }])
    })

    it.each([
      ['good', KEY_TAKEN],
      ['a missing permission', KEY_LACKS],
    ])(
      'no refund waits and the reading says %s: the alert closes, and says so',
      async (_, read) => {
        const target = await keyAlertOpen()
        await noLongerWaits(target.refundId)
        refundAccess = read
        await run()
        expect(await keyAlerts()).toMatchObject([{ open: false, quietly: false }])
      },
    )

    /** The refund was refused 31 times in all, the last just now: it rests. */
    const refusedOften = (refundId: string, paymentId: string) =>
      query(
        `insert into restro.payment_steps
           (tenant_id, venue_id, payment_id, step, outcome, answer, idempotency_key,
            source, actor, job_id)
         select $1, $2, $3, 'refundLine', 'refused', 'access_lost', $4 || ':' || n,
                'worker', 'system', 'test-seed'
           from generate_series(2, 31) n`,
        [tenantId, venueId, paymentId, refundId],
      )

    it.each([
      ['good', KEY_TAKEN],
      ['a missing permission', KEY_LACKS],
    ])(
      'a refund rests after 31 refusals while the reading says %s: the alert stays open until one is accepted',
      async (_, read) => {
        const target = await keyAlertOpen()
        await refusedOften(target.refundId, target.paymentId)
        refundAccess = read
        await run()
        await run()
        expect(requests).toEqual([])
        expect(await keyAlerts()).toMatchObject([{ open: true }])
        await older(target.paymentId, 16)
        answers = [made(target.refundId)]
        expect(await run()).toMatchObject({ sent: 1 })
        expect(await keyAlerts()).toMatchObject([{ open: false, quietly: false }])
      },
    )

    it('a refund that only rests raises no alert about the key', async () => {
      const target = await keyAlertOpen()
      await refusedOften(target.refundId, target.paymentId)
      await forgetKeyAlerts()
      refundAccess = KEY_REFUSED
      await run()
      expect(requests).toEqual([])
      expect(await keyAlerts()).toEqual([])
    })

    it('a refund refused at a venue deleted since doesn’t keep the alert open: nothing asks for it any more', async () => {
      const { firstVenue, open } = await alertAtAnotherClub()
      await asked()
      answers = [noAccess()]
      refundAccess = KEY_REFUSED
      await run()
      expect(await open()).toEqual([{ venue_id: firstVenue }])
      requests.length = 0
      await query('update restro.venues set archived_at = now() where id = $1', [venueId])
      try {
        refundAccess = KEY_TAKEN
        await run()
        expect(requests).toEqual([])
        expect(await open()).toEqual([])
      } finally {
        await query('update restro.venues set archived_at = null where id = $1', [venueId])
      }
    })

    it('a run whose time is up before it reaches the refused refund leaves the alert open', async () => {
      const target = await keyAlertOpen()
      const other = await asked()
      await query(
        `update restro.payment_refunds set provider_refund_ref = 're_unread',
                seen_at = now() - interval '1 hour' where id = $1`,
        [other.refundId],
      )
      refundAccess = KEY_TAKEN
      const progress: RefundProgress = { after: null }
      await runPaymentRefunds(
        { pool, log, jobId: `refund-test-${randomUUID()}` },
        { providers: new Map([[KIND, provider()]]) },
        progress,
        0,
      )
      expect(progress.after?.refundId).toBe(other.refundId)
      expect(await keyAlerts()).toMatchObject([{ open: true }])
      // The refund ends without the key: nothing waits for it any more, and the reading is enough.
      await noLongerWaits(target.refundId)
      await run()
      expect(await keyAlerts()).toMatchObject([{ open: false }])
    })

    it('no refund waits and the reading is not answered: the alert stays open', async () => {
      const target = await keyAlertOpen()
      await noLongerWaits(target.refundId)
      refundAccess = KEY_UNREAD
      await run()
      expect(await keyAlerts()).toMatchObject([{ open: true }])
    })

    it('a new refund key without the refund right: no alert about the key, and Restro hears of the refund after 30 minutes', async () => {
      await forgetKeyAlerts()
      const target = await asked()
      answers = [noAccess()]
      refundAccess = KEY_LACKS
      await run()
      expect(await alertsOf(target.paymentId)).toEqual([])
      await older(target.paymentId, 31)
      await run()
      await run()
      expect(await keyAlerts()).toEqual([])
      expect(await alertsOf(target.paymentId)).toMatchObject([
        { kind: 'payment_access_waiting', audience: 'restro' },
      ])
    })

    /** One run, and what it logged. */
    async function runLogged() {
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
      return { result, lines: lines.map((line) => JSON.parse(line) as Record<string, unknown>) }
    }

    it('the alert about the key cannot be written: the run finishes all the same', async () => {
      await forgetKeyAlerts()
      await asked()
      answers = [noAccess()]
      refundAccess = KEY_REFUSED
      await query(
        `alter table restro.alerts add constraint no_key_alert
           check (kind <> 'payment_refund_key_refused') not valid`,
      )
      try {
        const { result, lines } = await runLogged()
        expect(result).toMatchObject({ sent: 0, failed: 0, waiting: 1 })
        expect(lines).toContainEqual(
          expect.objectContaining({ msg: 'the refund key’s alert could not be settled' }),
        )
      } finally {
        await query('alter table restro.alerts drop constraint no_key_alert')
      }
      expect(await keyAlerts()).toEqual([])
    })

    it('the alert about the key is refused: the run finishes, and the log says which command was', async () => {
      await forgetKeyAlerts()
      await asked()
      answers = [noAccess()]
      refundAccess = { ...KEY_REFUSED, requestId: 'not a request id' }
      const { result, lines } = await runLogged()
      expect(result).toMatchObject({ sent: 0, failed: 0, waiting: 1 })
      expect(await keyAlerts()).toEqual([])
      expect(lines).toContainEqual(
        expect.objectContaining({
          venueId,
          provider: KIND,
          command: 'paying.refund_key',
          action: 'raise',
          code: expect.any(String),
        }),
      )
    })

    it('the refund key is taken again while no refund waits: the alert closes by its reading', async () => {
      await forgetKeyAlerts()
      const target = await asked()
      answers = [noAccess()]
      refundAccess = KEY_REFUSED
      await run()
      await query('update restro.payment_refunds set failed_at = now() where id = $1', [
        target.refundId,
      ])
      await run()
      expect(await keyAlerts()).toMatchObject([{ open: true }])
      refundAccess = KEY_TAKEN
      await run()
      expect(await keyAlerts()).toMatchObject([{ open: false, quietly: false }])
      // Nothing waits and nothing is open: the provider is asked nothing.
      const before = refundAccessReads
      await run()
      expect(refundAccessReads).toBe(before)
    })

    it.each([
      ['is taken: the venue refused the refund, not the key', () => KEY_TAKEN],
      ['may not make that reading', () => ({ ...KEY_REFUSED, why: 'permission' as const })],
      ['is not answered about', () => KEY_UNREAD],
    ])('a refund refused while the refund key %s: no alert about the key', async (_, answer) => {
      await forgetKeyAlerts()
      await asked()
      answers = [noAccess()]
      refundAccess = answer()
      expect(await run()).toMatchObject({ waiting: 1 })
      expect(refundAccessReads).toBe(1)
      expect(await keyAlerts()).toEqual([])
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
      await run()
      expect(requests).toHaveLength(2)
      // The call with no answer had landed at the provider, whose list shows it only now.
      landed(target)
      expect(await run()).toMatchObject({ sent: 0, failed: 0, readBack: 1 })
      expect(requests).toHaveLength(2)
      const row = await rowOf(target.refundId)
      expect(row).toMatchObject({ provider_refund_ref: 're_1', failed_at: null })
      expect(row?.confirmed_at).not.toBeNull()
    })

    it('never sends again a refund that landed and was never recorded', async () => {
      const target = await asked()
      answers = [made(target.refundId), made(target.refundId, 're_2')]
      onAnswer = () => {
        throw new Error('the worker died before the record')
      }
      expect(await run()).toMatchObject({ sent: 0, waiting: 1 })
      expect(await rowOf(target.refundId)).toMatchObject({ provider_refund_ref: null })
      onAnswer = () => {}
      expect(await run()).toMatchObject({ sent: 0, failed: 0, readBack: 1 })
      expect(listed.get(target.ref)?.map((refund) => refund.ref.provider)).toEqual(['re_1'])
      expect(requests).toHaveLength(1)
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

    /** A refund whose last call got no answer, and the venue's removal of Restro recorded since. */
    async function removedAfterNoAnswer() {
      const target = await asked()
      answers = [unanswered, made(target.refundId)]
      await run()
      expect(requests).toHaveLength(1)
      unread = true
      await lost('access_removed')
      return target
    }

    it('says that it isn’t known, never that it failed, where a call had no answer and Restro was removed before any reading (#1290)', async () => {
      const target = await removedAfterNoAnswer()
      try {
        expect(await run()).toMatchObject({ sent: 0, failed: 0, unknown: 1 })
        const [row] = await query<Record<string, unknown>>(
          'select failed_at, confirmed_at, unknown_at, answer from restro.payment_refunds where id = $1',
          [target.refundId],
        )
        expect(row).toMatchObject({ failed_at: null, confirmed_at: null, answer: null })
        expect(row?.unknown_at).not.toBeNull()
        // No row in its place, no question of the money chat left open, and nothing more is sent.
        expect(await rowsOf(target.paymentId)).toHaveLength(1)
        expect(await alertsOf(target.paymentId)).toEqual([])
        expect(await run()).toMatchObject({ sent: 0, failed: 0, unknown: 0, waiting: 0 })
      } finally {
        await lost(null)
      }
      // Connected again, it is still never sent by itself.
      unread = false
      expect(await run()).toMatchObject({ sent: 0, waiting: 0 })
      expect(requests).toHaveLength(1)
    })

    it('waits, and is not "not known", while the account is only unreadable (#1290)', async () => {
      const target = await asked()
      answers = [unanswered]
      await run()
      unread = true
      expect(await run()).toMatchObject({ failed: 0, unknown: 0, waiting: 1 })
      expect(await rowOf(target.refundId)).toMatchObject({ failed_at: null })
    })

    it('stays not known where the process died during the call, before its answer was written (#1290)', async () => {
      const target = await asked()
      answers = [made(target.refundId)]
      onAnswer = () => {
        throw new Error('the worker died before the record')
      }
      await run()
      onAnswer = () => {}
      unread = true
      await lost('access_removed')
      try {
        expect(await run()).toMatchObject({ failed: 0, unknown: 1 })
      } finally {
        await lost(null)
      }
    })

    // No way through Restro leads here today: an account whose removal is recorded never comes back,
    // the next link makes another. "No double refund" rests on the provider's own list all the same.
    describe.each(['line', 'share_ended'] as const)(
      'money asked back again after nobody knew the first refund (%s, #1290)',
      (origin) => {
        /** "It wasn't refunded" recorded of a refund nobody knew, and the same money asked back again. */
        async function askedTwice() {
          const target = origin === 'line' ? await asked() : await askedOfCard()
          const amountMinor = origin === 'line' ? 1_200 : 2_200
          await query(
            `update restro.payment_refunds
                set unknown_at = now(), answer = 'not_refunded', answered_at = now(),
                    answered_by = 'user:manager1', failed_at = now()
              where id = $1`,
            [target.refundId],
          )
          const again = newId('rf')
          await query(
            `insert into restro.payment_refunds
               (id, tenant_id, venue_id, payment_id, hold_id, origin, line_position, amount_minor,
                service_date, source, actor, job_id)
             select $2, tenant_id, venue_id, payment_id, hold_id, origin, line_position, amount_minor,
                    service_date, source, actor, job_id
               from restro.payment_refunds where id = $1`,
            [target.refundId, again],
          )
          const first: ProviderRefund = {
            ref: providerRef('re_first'),
            amountMinor,
            failed: false,
            pending: false,
            restroRefundId: target.refundId as RefundLineRequest['refundId'],
          }
          answers = [made(again, 're_again', amountMinor)]
          return { ...target, again, first, amountMinor }
        }
        const refundedOf = async (paymentId: string) =>
          Number(
            (
              await query<{ minor: string }>(
                'select refunded_minor as minor from restro.payments where id = $1',
                [paymentId],
              )
            )[0]?.minor,
          )
        /** The first refund stands by the provider's word, the second ended, and nothing was sent. */
        async function firstStands(scene: Awaited<ReturnType<typeof askedTwice>>) {
          expect(requests).toHaveLength(0)
          const earlier = await rowOf(scene.refundId)
          expect(earlier).toMatchObject({ provider_refund_ref: 're_first', failed_at: null })
          expect(earlier?.confirmed_at).not.toBeNull()
          const again = await rowOf(scene.again)
          expect(again).toMatchObject({ provider_refund_ref: null, confirmed_at: null })
          expect(again?.failed_at).not.toBeNull()
          expect(await rowsOf(scene.paymentId)).toHaveLength(2)
        }

        it('the provider lists the first: nothing is sent, and the first stands', async () => {
          const scene = await askedTwice()
          listed.set(scene.ref, [scene.first])
          expect(await run()).toMatchObject({ sent: 0, failed: 1, waiting: 0 })
          await firstStands(scene)
          expect(await refundedOf(scene.paymentId)).toBe(scene.amountMinor)
          expect(await run()).toMatchObject({ sent: 0, failed: 0, waiting: 0 })
          await firstStands(scene)
          expect(await refundedOf(scene.paymentId)).toBe(scene.amountMinor)
        })

        it('the list can’t be read: it waits and Restro is told; once it is read, nothing is sent', async () => {
          const scene = await askedTwice()
          listed.set(scene.ref, [scene.first])
          unread = true
          expect(await run()).toMatchObject({ sent: 0, failed: 0, waiting: 1 })
          await older(scene.paymentId, 31)
          expect(await run()).toMatchObject({ sent: 0, failed: 0, waiting: 1 })
          expect(await alertsOf(scene.paymentId)).toMatchObject([{ kind: 'payment_stuck' }])
          expect(requests).toHaveLength(0)
          unread = false
          expect(await run()).toMatchObject({ sent: 0, failed: 1, waiting: 0 })
          await firstStands(scene)
        })

        it.each(['doesn’t hold the first', 'holds the first as failed'])(
          'the list %s: the second is sent, once, under its own key',
          async (list) => {
            const scene = await askedTwice()
            if (list.includes('failed')) listed.set(scene.ref, [{ ...scene.first, failed: true }])
            expect(await run()).toMatchObject({ sent: 1, failed: 0 })
            expect(calls.slice(0, 2)).toEqual(['read', 'send'])
            expect(requests.map((request) => request.idempotencyKey)).toEqual([scene.again])
            expect(await rowOf(scene.again)).toMatchObject({
              provider_refund_ref: 're_again',
              failed_at: null,
            })
            expect((await rowOf(scene.refundId))?.failed_at).not.toBeNull()
          },
        )

        it('another worker reads the first in the list between this one’s reading and its call', async () => {
          const scene = await askedTwice()
          onRead = async () => {
            // This worker's list, already taken, is empty. The other's holds the first refund.
            onRead = async () => {}
            listed.set(scene.ref, [scene.first])
            expect(await run()).toMatchObject({ sent: 0, failed: 1 })
          }
          expect(await run()).toMatchObject({ sent: 0 })
          // Not the total: this worker recorded its older list last, and the next reading puts it right.
          await firstStands(scene)
        })

        it('the second was called without an answer: it is not called again, and both rows stay', async () => {
          const scene = await askedTwice()
          answers = [{ kind: 'unknown', reason: 'timed out' }]
          expect(await run()).toMatchObject({ sent: 0, waiting: 1 })
          expect(requests).toHaveLength(1)
          listed.set(scene.ref, [scene.first])
          expect(await run()).toMatchObject({ sent: 0, failed: 0, waiting: 1 })
          expect(requests).toHaveLength(1)
          expect(await rowOf(scene.again)).toMatchObject({ failed_at: null, confirmed_at: null })
          expect((await rowOf(scene.refundId))?.failed_at).not.toBeNull()
        })
      },
    )

    describe('another refund of the payment, whose end nobody knew, holds back only its own money (#1290)', () => {
      const nobodyKnew = (refundId: string) =>
        query('update restro.payment_refunds set unknown_at = now() where id = $1', [refundId])

      it('another line of the same amount: sent, although the provider lists the first', async () => {
        const first = await asked(1_000)
        await nobodyKnew(first.refundId)
        await query(
          `insert into restro.payment_lines
             (tenant_id, venue_id, payment_id, table_id, position, quantity, pos_amount_minor,
              display_name, closed_minor, closed_quantity, open, source, actor, job_id)
           select tenant_id, venue_id, payment_id, table_id, 2, 1, 1000, 'Tonic', 1000, 1, false,
                  source, actor, job_id
             from restro.payment_lines where payment_id = $1`,
          [first.paymentId],
        )
        const other = newId('rf')
        await query(
          `insert into restro.payment_refunds
             (id, tenant_id, venue_id, payment_id, origin, line_position, amount_minor,
              service_date, source, actor, job_id)
           select $2, tenant_id, venue_id, payment_id, origin, 2, amount_minor, service_date,
                  source, actor, job_id
             from restro.payment_refunds where id = $1`,
          [first.refundId, other],
        )
        listed.set(first.ref, [
          (made(first.refundId, 're_first', 1_000) as { result: ProviderRefund }).result,
        ])
        answers = [made(other, 're_other', 1_000)]
        expect(await run()).toMatchObject({ sent: 1, failed: 0, waiting: 0 })
        expect(requests.map((request) => request.refundId)).toEqual([other])
        expect(await rowOf(other)).toMatchObject({
          provider_refund_ref: 're_other',
          failed_at: null,
        })
      })

      // Each card has its own list at the provider, so another card's refund is never found on it: what
      // it must not do is make this one wait for a reading it doesn't need.
      it('another card: sent at once, although no list can be read', async () => {
        const first = await askedOfCard()
        await nobodyKnew(first.refundId)
        const other = await askedOfCard(2_200, first.paymentId)
        unread = true
        answers = [made(other.refundId, 're_other', 2_200)]
        expect(await run()).toMatchObject({ sent: 1, failed: 0 })
        expect(requests.map((request) => request.refundId)).toEqual([other.refundId])
        expect(await rowOf(other.refundId)).toMatchObject({
          provider_refund_ref: 're_other',
          failed_at: null,
        })
      })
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
      // Not known what is left, nor what the first call did: nothing more was asked.
      expect(requests).toHaveLength(1)
      unread = false
      expect(await run()).toMatchObject({ failed: 1 })
      expect(requests.map((request) => request.idempotencyKey)).toEqual([
        target.refundId,
        target.refundId,
      ])
      expect(
        (await rowsOf(target.paymentId)).map(({ amount, failed }) => [amount, failed]),
      ).toEqual([
        [2_200, true],
        [1_500, false],
      ])
      expect(await toldTeam(target.paymentId)).toHaveLength(1)
    })

    describe.each([
      ['access is refused', noAccess(), 'payment_access_waiting'],
      ['no answer comes', unanswered, 'payment_stuck'],
    ])('Restro’s team, while %s', (_, answer, kind) => {
      const told = async (paymentId: string) =>
        (await toldTeam(paymentId)).map((alert) => [alert.kind, alert.details.step])

      it('is told once for two cards of one payment that wait together', async () => {
        const first = await askedOfCard()
        await askedOfCard(2_200, first.paymentId)
        answers = [answer]
        expect(await run()).toMatchObject({ waiting: 2 })
        await older(first.paymentId, 31)
        expect(await run()).toMatchObject({ waiting: 2 })
        expect(await told(first.paymentId)).toEqual([[kind, 'refund']])
      })

      it('is told again of a wait that began after the earlier alert, and not again in the same wait', async () => {
        const first = await askedOfCard()
        answers = [answer]
        await run()
        await older(first.paymentId, 31)
        await run()
        await markDone(first.paymentId)
        // The same wait goes on: somebody has dealt with it.
        await run()
        expect(await told(first.paymentId)).toHaveLength(1)
        landed(first, 2_200)
        await run()
        expect((await rowOf(first.refundId))?.provider_refund_ref).toBe('re_1')

        await olderAlerts(first.paymentId, 120)
        await askedOfCard(2_200, first.paymentId)
        await run()
        await older(first.paymentId, 31)
        await run()
        expect(await told(first.paymentId)).toEqual([
          [kind, 'refund'],
          [kind, 'refund'],
        ])
        await markDone(first.paymentId)
        await run()
        expect(await told(first.paymentId)).toHaveLength(2)
      })

      it('is not told twice while the earlier alert is open, however old', async () => {
        const first = await askedOfCard()
        answers = [answer]
        await run()
        await older(first.paymentId, 31)
        await run()
        landed(first, 2_200)
        await run()
        await olderAlerts(first.paymentId, 120)
        await askedOfCard(2_200, first.paymentId)
        await run()
        await older(first.paymentId, 31)
        await run()
        expect(await told(first.paymentId)).toHaveLength(1)
      })
    })

    it.each([
      ['a capture’s, done', 'capture', true],
      ['a capture’s, open', 'capture', false],
      ['a release’s, done', 'release', true],
      ['one that names no step', null, true],
    ])('tells of a refund’s wait for access although the payment has %s', async (_, step, done) => {
      const target = await asked()
      answers = [noAccess()]
      await run()
      await accessToldOf(target.paymentId, step, done)
      await older(target.paymentId, 31)
      await run()
      await run()
      expect((await toldTeam(target.paymentId)).map(({ details }) => details.step ?? null)).toEqual(
        [step, 'refund'],
      )
    })

    it('tells of a release’s wait for access although the refund’s alert is there, and once', async () => {
      const both = await askedOfCard()
      answers = [noAccess()]
      await run()
      await releaseRefused(both.paymentId)
      await older(both.paymentId, 31)
      await run()
      await releaseWaits(both.paymentId)
      await releaseWaits(both.paymentId)
      const steps = async () =>
        (await toldTeam(both.paymentId)).map(({ details }) => details.step ?? null)
      expect(await steps()).toEqual(['refund', 'release'])
      await markDone(both.paymentId)
      await releaseWaits(both.paymentId)
      expect(await steps()).toEqual(['refund', 'release'])
    })

    it.each([
      ['done before this wait began: told', true, 120, 2],
      ['done during this wait: not again', true, 0, 1],
      ['still open: not again', false, 120, 1],
    ])(
      'a release’s wait, with an earlier alert that names no step, %s',
      async (_, done, age, count) => {
        const target = await askedOfCard()
        await releaseRefused(target.paymentId)
        await older(target.paymentId, 31)
        await accessToldOf(target.paymentId, null, done)
        await olderAlerts(target.paymentId, age)
        await releaseWaits(target.paymentId)
        expect(await toldTeam(target.paymentId)).toHaveLength(count)
      },
    )

    it('tells of a card’s charge that can’t be recorded where the payment’s earlier alert is done', async () => {
      const target = await askedOfCard()
      await paymentToldStuck(target.paymentId, true)
      await olderAlerts(target.paymentId, 120)
      const refusedCharge = () =>
        command({
          type: 'payment.charge_refused',
          paymentId: target.paymentId,
          holdId: target.holdId,
        })
      await refusedCharge()
      await older(target.paymentId, 31)
      await refusedCharge()
      expect(await toldTeam(target.paymentId)).toHaveLength(2)
      await markDone(target.paymentId)
      await refusedCharge()
      expect(await toldTeam(target.paymentId)).toHaveLength(2)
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
          // Its words name the refund and the provider.
          details: expect.objectContaining({
            paymentId: target.paymentId,
            state: 'captured',
            step: 'refund',
            providerKind: KIND,
          }),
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

    describe('until it is on record (#1290)', () => {
      /** The refund as the provider lists it. */
      const theRefund = (refundId: string, ref: string, amountMinor: number): ProviderRefund => {
        const answer = made(refundId, ref, amountMinor)
        if (answer.kind !== 'done') throw new Error('not made')
        return answer.result
      }
      /** The provider makes the refund, and its list never shows it. */
      const sentAndNeverListed = async (target: { refundId: string }, amountMinor: number) => {
        answers = [made(target.refundId, `re_${target.refundId}`, amountMinor)]
        const original = listed.set.bind(listed)
        listed.set = () => listed
        try {
          await run()
        } finally {
          listed.set = original
        }
        expect((await rowOf(target.refundId))?.provider_refund_ref).toBe(`re_${target.refundId}`)
      }
      /** The refund was sent `hours` earlier than it was. */
      const sentEarlier = async (paymentId: string, hours: number) => {
        await query(
          `update restro.log_entries set at = at - make_interval(hours => $2) where payment_id = $1`,
          [paymentId, hours],
        )
        await older(paymentId, hours * 60)
      }
      const unreadAlertsOf = async (paymentId: string) =>
        (await alertsOf(paymentId)).filter(({ details }) => details.step === 'refundRead')
      const logOf = (paymentId: string) =>
        query<{ reason: string | null; details: Record<string, unknown> }>(
          `select reason, details from restro.log_entries
            where payment_id = $1 and kind = 'alert.raised' order by seq`,
          [paymentId],
        )
      /** What a run logs. */
      const logged = async (
        providers = new Map([[KIND, provider()]]),
        progress: RefundProgress = { after: null },
        budgetMs?: number,
      ) => {
        const lines: string[] = []
        const capture = await createLogger({
          level: 'debug',
          pretty: false,
          destination: { write: (line: string) => void lines.push(line) },
        })
        const result = await runPaymentRefunds(
          { pool, log: capture, jobId: `refund-test-${randomUUID()}` },
          { providers },
          progress,
          budgetMs,
        )
        return { result, entries: lines.map((line) => JSON.parse(line) as Record<string, unknown>) }
      }

      it('confirms a card’s whole refund once the provider lists it, and asks nothing after', async () => {
        const target = await askedOfCard()
        answers = [made(target.refundId, 're_whole', 2_200)]
        expect(await run()).toMatchObject({ sent: 1, readBack: 1, waiting: 0 })
        const row = await rowOf(target.refundId)
        expect(row?.provider_refund_ref).toBe('re_whole')
        expect(row?.confirmed_at).not.toBeNull()
        calls.length = 0
        expect(await run()).toEqual({ sent: 0, failed: 0, unknown: 0, readBack: 0, waiting: 0 })
        expect(calls).toEqual([])
      })

      it('ends a card’s whole refund that was stored as sent before, by the ordinary reading', async () => {
        const target = await askedOfCard()
        await query(`update restro.payment_refunds set provider_refund_ref = $2 where id = $1`, [
          target.refundId,
          `re_old_${target.refundId}`,
        ])
        listed.set(target.ref, [theRefund(target.refundId, `re_old_${target.refundId}`, 2_200)])
        expect(await run()).toMatchObject({ sent: 0, readBack: 1, waiting: 0 })
        expect((await rowOf(target.refundId))?.confirmed_at).not.toBeNull()
        expect(requests).toEqual([])
      })

      it('sends a new refund although 250 older ones can’t be read back', async () => {
        await query(
          `insert into restro.payments
             (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, handle_hash,
              amount_minor, captured_minor, currency, provider_kind, provider_payment_ref, settled_at,
              source, actor, job_id)
           select 'py_fill' || n, $1, $2, $3, $4, $5::date, 'on_bill', 'captured',
                  encode(sha256(convert_to('py_fill' || n, 'UTF8')), 'hex'), 2200, 2200, 'EUR', $6,
                  'pay_fill' || n, now(), 'restro', 'system', 'test-seed'
             from generate_series(1, 250) n`,
          [tenantId, venueId, tableId, sittingId, serviceDay, KIND],
        )
        await query(
          `insert into restro.payment_refunds
             (id, tenant_id, venue_id, payment_id, origin, line_position, amount_minor, service_date,
              provider_refund_ref, seen_at, source, actor, job_id)
           select 'rf_fill' || n, $1, $2, 'py_fill' || n, 'line', 1, 1200, $3::date, 're_fill' || n,
                  now() - make_interval(hours => 2, secs => n), 'staff', 'user:waiter1', 'test-tap'
             from generate_series(1, 250) n`,
          [tenantId, venueId, serviceDay],
        )
        const target = await asked()
        answers = [made(target.refundId)]
        // As many runs as the older ones could ever need.
        await run()
        await run()
        expect(requests.map(({ refundId }) => refundId)).toEqual([target.refundId])
        expect((await rowOf(target.refundId))?.confirmed_at).not.toBeNull()
      })

      it.each([
        ['a line of a card', 1_200, () => asked()],
        ['a whole card of a group payment', 2_200, () => askedOfCard()],
      ] as const)(
        'tells Restro’s team once that a sent refund was not read back for a day, %s',
        async (_, amount, seed) => {
          const target = await seed()
          await sentAndNeverListed(target, amount)
          await sentEarlier(target.paymentId, 23)
          await run()
          expect(await alertsOf(target.paymentId)).toEqual([])
          await sentEarlier(target.paymentId, 2)
          const before = await rowOf(target.refundId)
          await run()
          await run()
          expect(await alertsOf(target.paymentId)).toEqual([
            {
              kind: 'payment_stuck',
              audience: 'restro',
              details: expect.objectContaining({
                paymentId: target.paymentId,
                step: 'refundRead',
                refundId: target.refundId,
                providerKind: KIND,
              }) as unknown,
            },
          ])
          expect(JSON.stringify(await alertsOf(target.paymentId))).not.toContain(String(amount))
          const [told] = await unreadAlertsOf(target.paymentId)
          const hours = (Date.now() - Date.parse(String(told?.details.sentAt))) / 3_600_000
          expect(Math.round(hours)).toBe(25)
          expect(await logOf(target.paymentId)).toEqual([
            {
              reason: 'payment_stuck',
              details: expect.objectContaining({
                step: 'refundRead',
                providerKind: KIND,
              }) as unknown,
            },
          ])
          // Nothing about the money changed, and once the alert is done no second one is raised.
          expect(await rowOf(target.refundId)).toEqual(before)
          await markDone(target.paymentId)
          await run()
          expect(await unreadAlertsOf(target.paymentId)).toHaveLength(1)
          // It goes on being read, and ends once it is listed.
          listed.set(target.ref, [theRefund(target.refundId, `re_${target.refundId}`, amount)])
          expect(await run()).toMatchObject({ sent: 0, readBack: 1 })
          expect((await rowOf(target.refundId))?.confirmed_at).not.toBeNull()
        },
      )

      it.each([
        [
          'the payment can’t be read',
          () => {
            unread = true
          },
        ],
        [
          'reading the refunds breaks',
          () => {
            readThrows = true
          },
        ],
      ])('tells of it where %s', async (_, broken) => {
        const target = await asked()
        await sentAndNeverListed(target, 1_200)
        await sentEarlier(target.paymentId, 25)
        broken()
        await run()
        await run()
        expect(await unreadAlertsOf(target.paymentId)).toHaveLength(1)
      })

      it('counts the day from when the refund was sent, not from when it was asked for', async () => {
        const target = await asked()
        await query(
          `update restro.payment_refunds set seen_at = now() - interval '3 days' where id = $1`,
          [target.refundId],
        )
        await sentAndNeverListed(target, 1_200)
        await run()
        expect(await unreadAlertsOf(target.paymentId)).toEqual([])
        await sentEarlier(target.paymentId, 25)
        await run()
        expect(await unreadAlertsOf(target.paymentId)).toHaveLength(1)
      })

      it('stops when its time is up, and the next run goes on with the next refund', async () => {
        const first = await asked()
        const second = await asked()
        const third = await asked()
        answers = [noAccess(), noAccess(), noAccess(), noAccess()]
        const progress: RefundProgress = { after: null }
        const oneAtATime = () =>
          runPaymentRefunds(
            { pool, log, jobId: `refund-test-${randomUUID()}` },
            { providers: new Map([[KIND, provider()]]) },
            progress,
            0,
          )
        const after: (string | undefined)[] = []
        for (let runs = 0; runs < 4; runs += 1) {
          await oneAtATime()
          after.push(progress.after?.refundId)
        }
        const inTurn = [first.refundId, second.refundId, third.refundId, first.refundId]
        expect(requests.map(({ refundId }) => refundId)).toEqual(inTurn)
        expect(after).toEqual(inTurn)
        // With time enough a run goes through all of them, and the one after it begins at the oldest.
        answers = [noAccess(), noAccess(), noAccess()]
        requests.length = 0
        await runPaymentRefunds(
          { pool, log, jobId: `refund-test-${randomUUID()}` },
          { providers: new Map([[KIND, provider()]]) },
          progress,
        )
        expect(requests.map(({ refundId }) => refundId)).toEqual([
          second.refundId,
          third.refundId,
          first.refundId,
        ])
        expect(progress.after).toBeNull()
      })

      it('tells of a refund whose own provider has no adapter here', async () => {
        const target = await asked()
        await sentAndNeverListed(target, 1_200)
        await sentEarlier(target.paymentId, 25)
        await logged(new Map())
        await logged(new Map())
        expect(await unreadAlertsOf(target.paymentId)).toHaveLength(1)
      })

      it('tells of a sent refund at an account Restro was removed from, once, and calls it neither made nor failed', async () => {
        const target = await asked()
        await sentAndNeverListed(target, 1_200)
        await sentEarlier(target.paymentId, 25)
        await lost('access_removed')
        try {
          await run()
          await run()
        } finally {
          await lost(null)
        }
        expect(await unreadAlertsOf(target.paymentId)).toHaveLength(1)
        expect(await rowOf(target.refundId)).toMatchObject({ failed_at: null, confirmed_at: null })
      })

      describe('the warning about refunds nothing can be asked about', () => {
        /** The counts a run warns of; no provider has an adapter here. */
        const warned = async (progress: RefundProgress, budgetMs?: number) =>
          (await logged(new Map(), progress, budgetMs)).entries
            .filter(({ msg }) => msg === 'refunds that can’t be sent or read')
            .map(({ count }) => count)

        it('comes once after a start, then only when their number changes', async () => {
          const progress: RefundProgress = { after: null }
          const first = await asked()
          expect(await warned(progress)).toEqual([1])
          expect(await warned(progress)).toEqual([])
          const second = await asked()
          expect(await warned(progress)).toEqual([2])
          expect(await warned(progress)).toEqual([])
          await noLongerWaits(first.refundId)
          expect(await warned(progress)).toEqual([1])
          // None left, then one again: that is a change too.
          await noLongerWaits(second.refundId)
          expect(await warned(progress)).toEqual([])
          await asked()
          expect(await warned(progress)).toEqual([1])
          expect(await warned({ after: null })).toEqual([1])
        })

        it('is not repeated because a run’s time was up before it had seen them all', async () => {
          const progress: RefundProgress = { after: null }
          await asked()
          await asked()
          // The first run after a start sees one of the two, and says so.
          expect(await warned(progress, 0)).toEqual([1])
          expect(await warned(progress, 0)).toEqual([])
          expect(await warned(progress)).toEqual([2])
          expect(await warned(progress, 0)).toEqual([])
          expect(await warned(progress)).toEqual([])
        })
      })

      it('says which refunds it can’t send because their payment names no provider payment', async () => {
        const target = await asked()
        await query('update restro.payments set provider_payment_ref = null where id = $1', [
          target.paymentId,
        ])
        const other = await asked()
        answers = [made(other.refundId)]
        const { result, entries } = await logged()
        expect(result).toMatchObject({ sent: 1, readBack: 1, waiting: 1 })
        expect(requests.map(({ refundId }) => refundId)).toEqual([other.refundId])
        expect(entries.filter(({ msg }) => msg === 'refunds that can’t be sent or read')).toEqual([
          expect.objectContaining({
            level: 40,
            reason: 'no_account_or_payment',
            count: 1,
            refundIds: [target.refundId],
          }),
        ])
      })

      it('asks nothing for a refund of a deleted venue, and says so', async () => {
        const target = await asked()
        await query('update restro.venues set archived_at = now() where id = $1', [venueId])
        try {
          const { result, entries } = await logged()
          expect(result).toMatchObject({ sent: 0, waiting: 1 })
          expect(calls).toEqual([])
          expect(entries.filter(({ msg }) => msg === 'refunds that can’t be sent or read')).toEqual(
            [
              expect.objectContaining({
                level: 40,
                reason: 'venue_deleted',
                count: 1,
                refundIds: [target.refundId],
              }),
            ],
          )
        } finally {
          await query('update restro.venues set archived_at = null where id = $1', [venueId])
        }
      })

      it('asks a refund that access refuses for long every 15 minutes, not every minute', async () => {
        const target = await asked()
        await query(
          `insert into restro.payment_steps
             (tenant_id, venue_id, payment_id, step, outcome, answer, idempotency_key,
              source, actor, job_id)
           select $1, $2, $3, 'refundLine', 'refused', 'access_lost',
                  $4 || case when n = 1 then '' else ':' || n end, 'worker', 'system', 'test-seed'
             from generate_series(1, 31) n`,
          [tenantId, venueId, target.paymentId, target.refundId],
        )
        answers = [noAccess()]
        const before = await callsOf(target.refundId)
        for (let runs = 0; runs < 3; runs += 1) await run()
        expect(requests).toEqual([])
        expect(await callsOf(target.refundId)).toEqual(before)
        // A quarter of an hour on it is asked again, once, under the next key and on record first.
        await older(target.paymentId, 16)
        await run()
        await run()
        expect(requests.map(({ idempotencyKey }) => idempotencyKey)).toEqual([
          `${target.refundId}:32`,
        ])
        expect((await callsOf(target.refundId)).slice(before.length)).toContainEqual({
          outcome: 'refused',
          key: `${target.refundId}:32`,
        })
      })
    })
  })
})
