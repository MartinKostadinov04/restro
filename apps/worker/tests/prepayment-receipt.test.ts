// A booking's prepayment's receipt (#585, D175) through the payment jobs' real code on Postgres as
// the restro_app role, against a real simulator server over HTTP and the simulated card provider.
// Every capture (Confirm, the check job, a provider notice through the check job) owes the
// payment's prepare job, which asks the POS for the receipt as a sale of its own where it declares
// it: issued (printed, sent by the POS, or its file sent by Restro unchanged), or the till to-do
// in Needs you when it is refused, never answered, issued with no number, not offered, or asked by
// email with no address left. The guest's address is read from his record at that moment and is
// never stored in a Log entry or a step.

import { randomUUID } from 'node:crypto'
import {
  DEFAULT_ORDERING_SETTINGS,
  type IntegrationId,
  newId,
  type PaymentJob,
  providerRef,
  SERVICE_TIMINGS,
  type ServiceConnector,
  serviceDate,
  type VenueId,
} from '@restro/core'
import {
  createIntegration,
  mapBarsyVenue,
  setFloorSource,
  upsertBarsyVenues,
} from '@restro/core/apply'
import { prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { seedAuthority } from '@restro/core/seed-authority'
import {
  applyService,
  guestLinkToken,
  guestLinkTokenHash,
  payGuestBooking,
  readGuestBooking,
  requestBooking,
  type ServiceCommand,
  type ServiceContext,
} from '@restro/core/service'
import { recordProviderNotice } from '@restro/core/service/notices'
import { createPool, type DbPool } from '@restro/db'
import {
  createSimPayProvider,
  SIM_PAY_KIND,
  ManualClock as SimPayClock,
  SimPayEngine,
} from '@restro/sim-pay'
import {
  buildEngine,
  createSimPosConnector,
  createSimServer,
  fetchTransport,
  loadScenarioFile,
  readingLogin,
  ManualClock as SimPosClock,
  type SimServer,
  type SimSwitches,
} from '@restro/sim-pos'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { readFloorOf } from '../src/jobs/floor'
import { recoverPayments } from '../src/jobs/payment-recovery'
import { checkPayment, type PaymentJobDeps, preparePayment } from '../src/jobs/payments'
import { handleProviderNotices } from '../src/jobs/provider-notices'
import type { JobQueue } from '../src/jobs/types'
import { createLogger } from '../src/logger'
import type { serviceConnectorFor } from '../src/service-connectors'
import {
  allowSlowSetup,
  createTestDatabase,
  hasDatabase,
  roleRowsBy,
  type TestDatabase,
  testSlug,
  withOwnerClient,
} from './database'
import { createFakeEmailSender } from './fake-email-sender'
import { simBudgets, TEST_WRITE_TIMEOUT_MS } from './sim-pace'

allowSlowSetup()

/** Every night open 22:00 to 05:30, so the booked night is always one the page takes. */
const NIGHT = { opens: '22:00', lastOrders: '04:30', closes: '05:30' }
const HOURS = { mon: NIGHT, tue: NIGHT, wed: NIGHT, thu: NIGHT, fri: NIGHT, sat: NIGHT, sun: NIGHT }
const AMOUNT_MINOR = 2000
const LINK_KEY = `prepayment-receipt-key-${'k'.repeat(32)}`
/** The venue's part-payment article (ЧАСТИЧНИ ПЛАЩАНИЯ), set up by the venue in its POS. */
const PART_PAYMENT = '1098'
/** An address no other text in the database can hold by chance. */
const EMAIL = 'prepaid-guest-58a5c1@example.test'
const TIMINGS = { ...SERVICE_TIMINGS, readTimeoutMs: 2_000, writeTimeoutMs: TEST_WRITE_TIMEOUT_MS }
/** The sale and its receipt number: what a till that issues a prepayment's receipt declares. */
const SALE: Partial<SimSwitches> = { prepaymentSale: true, receiptNumberOnClose: true }

describe.skipIf(!hasDatabase)("a prepayment's receipt (#585, D175)", () => {
  let db: TestDatabase
  let pool: DbPool
  let sim: SimServer
  const simClock = new SimPosClock()
  const payClock = new SimPayClock()
  const engine = new SimPayEngine({ clock: payClock })
  const provider = createSimPayProvider({ env: 'test', engine })
  const tenantId = newId('tn')
  const ownerId = `svc-${newId('us').slice(3)}`
  let demo: { venueId: VenueId; integrationId: IntegrationId }
  let night: string
  let accountRef: string
  let log: Awaited<ReturnType<typeof createLogger>>
  const sender = createFakeEmailSender()
  const sent: { name: string; data: object }[] = []
  const queue: JobQueue = {
    async send(name, data) {
      sent.push({ name, data })
      return randomUUID()
    },
  }
  const policy = { env: 'test', allowHosts: [] } as const

  const query = <Row extends object = Record<string, unknown>>(
    sql: string,
    values: unknown[] = [],
  ) =>
    withOwnerClient(db.ownerUrl, async (client) => (await client.query(sql, values)).rows as Row[])

  // The till's switches: the connector declares from the same ones, the article included.
  let switched: Partial<SimSwitches> = SALE
  const connectorFor: typeof serviceConnectorFor = (integration, simPolicy) => {
    const scenario = loadScenarioFile('demo-bar')
    return createSimPosConnector({
      transport: fetchTransport(`http://${integration.host}`, simPolicy),
      login: readingLogin(scenario),
      switches: { ...scenario.switches, ...switched },
      partPaymentItem: PART_PAYMENT,
    }) as ServiceConnector
  }
  const deps = (overrides: Partial<PaymentJobDeps> = {}): PaymentJobDeps => ({
    sim: policy,
    providers: new Map([[SIM_PAY_KIND, provider]]),
    prepaymentsAllowed: true,
    budgets: simBudgets(simClock),
    connectorFor,
    timings: TIMINGS,
    sleep: async (ms) => {
      simClock.advance(ms)
    },
    receiptSender: sender,
    receiptRetryDelaysMs: [0, 0],
    ...overrides,
  })
  const env = () => ({
    pool,
    log,
    now: () => new Date(),
    queue,
    jobId: `payment-${randomUUID()}`,
  })
  const target = (paymentId: string): PaymentJob => ({
    tenantId,
    venueId: demo.venueId,
    paymentId: paymentId as PaymentJob['paymentId'],
  })
  const staff = (): ServiceContext => ({
    tenantId,
    venueId: demo.venueId,
    origin: 'staff',
    actor: { kind: 'user', userId: ownerId, sessionId: `sess-${randomUUID()}` },
    jobId: `req-${randomUUID()}`,
    signedInAt: new Date(),
  })
  async function apply(command: ServiceCommand) {
    const { result } = await applyService(pool, command, staff())
    if (result.status !== 'accepted') {
      throw new Error(`${command.type} refused: ${result.code} ${JSON.stringify(result.details)}`)
    }
    return result
  }

  /** Reads the till's floor again: the connector's capabilities are recorded from it. */
  async function readFloor() {
    simClock.advance(1100)
    const floor = await readFloorOf(
      { pool, log, now: () => new Date() },
      { tenantId, ...demo },
      {
        sim: policy,
        budgets: simBudgets(simClock),
        connectorFor,
        // Restro's sender is set up: a till that returns its file offers the email.
        receiptSender: true,
      },
    )
    expect(floor.kind).toBe('read')
    // A POS table starts Not assigned (D194 §2); these tests seat guests at its tables: Guest.
    await query(
      `update restro.tables set tag = 'guest' where venue_id = $1 and tag = 'not_assigned'`,
      [demo.venueId],
    )
  }

  /** A fresh till with the venue's part-payment article, `switches` on, its floor read again. */
  async function reset(switches: Partial<SimSwitches> = SALE) {
    switched = switches
    engine.clearFaults()
    sender.sent.length = 0
    sent.length = 0
    const resolved = loadScenarioFile('demo-bar')
    sim.host.engine = buildEngine(
      {
        ...resolved,
        scenario: {
          ...resolved.scenario,
          articles: [
            ...resolved.scenario.articles,
            {
              id: PART_PAYMENT,
              name: 'ЧАСТИЧНИ ПЛАЩАНИЯ',
              priceMinor: 0,
              tip: false,
              partPayment: true,
            },
          ],
        },
        switches: { ...resolved.switches, ...switches },
      },
      { clock: simClock },
    )
    await readFloor()
  }

  const stored = async (id: string) =>
    (
      await query<{
        state: string
        receipt_number: string | null
        receipt_email: string | null
        to_bring: boolean
        entered: boolean
      }>(
        `select state, receipt_number, receipt_email, receipt_to_bring_at is not null as to_bring,
                receipt_brought_at is not null as entered
           from restro.payments where id = $1`,
        [id],
      )
    )[0]
  const steps = async (id: string) =>
    (
      await query<{ step: string; outcome: string }>(
        'select step, outcome from restro.payment_steps where payment_id = $1 order by seq',
        [id],
      )
    ).map((row) => `${row.step}:${row.outcome}`)
  const receiptLog = async (id: string) =>
    await query<{ to_state: string; details: Record<string, unknown> }>(
      `select to_state, details from restro.log_entries
        where payment_id = $1 and kind = 'prepayment.receipt' order by seq`,
      [id],
    )
  /** The sales the till made with no table: a prepayment's receipt each. */
  const sales = () => sim.host.engine.state.bills.filter((bill) => bill.table === '')
  /** Nothing Restro keeps holds the guest's address once the receipt step has run. */
  async function addressKeptNowhere(paymentId: string) {
    const [found] = await query<{ n: string }>(
      `select (select count(*) from restro.log_entries where details::text like $1)
            + (select count(*) from restro.payment_steps where coalesce(answer, '') like $1) as n`,
      [`%${EMAIL}%`],
    )
    expect(found?.n).toBe('0')
    expect((await stored(paymentId))?.receipt_email).toBeNull()
    const [row] = await query<{ n: string }>(
      `select count(*) as n from restro.payments p where p.id = $1 and row_to_json(p)::text like $2`,
      [paymentId, `%${EMAIL}%`],
    )
    expect(row?.n).toBe('0')
  }

  const somePhone = () => `+35988${Math.floor(1_000_000 + Math.random() * 8_999_999)}`
  /** A guest's booking from the booking page, its prepayment held on his card. */
  async function heldBooking(receiptByEmail = false) {
    const asked = await requestBooking(pool, {
      tenantId,
      venueId: demo.venueId,
      actionId: randomUUID(),
      serviceDate: night,
      partySize: 4,
      guestName: 'Мария Петрова',
      phone: somePhone(),
      email: EMAIL,
      note: null,
      seenPrepaymentMinor: AMOUNT_MINOR,
      humanToken: 'token',
      humanCheck: async () => 'passed',
      now: new Date(),
      prepaymentsAllowed: true,
      guestLinkKey: LINK_KEY,
      queueJobs: async () => {},
      ...(receiptByEmail ? { receiptByEmail: true } : {}),
    })
    if (asked.status !== 'accepted') throw new Error(`refused: ${JSON.stringify(asked)}`)
    const reservationId = asked.details.reservationId as string
    const paymentId = asked.details.prepaymentId as string
    expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'awaiting_guest',
    })
    const [row] = await query<{ ref: string }>(
      'select provider_payment_ref as ref from restro.payments where id = $1',
      [paymentId],
    )
    const ref = providerRef(row?.ref ?? '')
    engine.guest.pay(ref)
    expect(await checkPayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'held',
    })
    return { reservationId, paymentId, ref }
  }
  /** A booking confirmed and its prepayment taken by the prepare job, which then asks the receipt. */
  async function takenAtConfirm(receiptByEmail = false) {
    const booking = await heldBooking(receiptByEmail)
    await apply({
      type: 'reservation.confirm',
      reservationId: booking.reservationId,
    } as ServiceCommand)
    expect(await preparePayment(env(), target(booking.paymentId), deps())).toEqual({
      kind: 'at',
      state: 'captured',
    })
    return booking
  }
  /** A prepayment the guest's card paid and the provider's dashboard took: no receipt step yet. */
  async function takenByCheck(receiptByEmail = false) {
    const booking = await heldBooking(receiptByEmail)
    await provider.capture({
      accountRef: providerRef(accountRef),
      paymentRef: booking.ref,
      amountMinor: AMOUNT_MINOR,
      idempotencyKey: `dashboard:${booking.paymentId}`,
    })
    expect(await checkPayment(env(), target(booking.paymentId), deps())).toEqual({
      kind: 'at',
      state: 'captured',
    })
    return booking
  }
  /** A booking staff took by phone, its payment link sent to the address on his record (#583). */
  async function linkSent() {
    const created = await apply({
      type: 'reservation.create',
      serviceDate: night,
      startsAt: new Date(`${night}T22:00:00Z`).toISOString(),
      kind: 'booking',
      status: 'reserved',
      partySize: 3,
      guestName: 'Иван Колев',
      phone: somePhone(),
      spotIds: [],
    } as ServiceCommand)
    const reservationId = created.details.reservationId as string
    const [row] = await query<{ guest_id: string }>(
      'select guest_id from restro.reservations where id = $1',
      [reservationId],
    )
    await apply({ type: 'guest.save', guestId: row?.guest_id, email: EMAIL } as ServiceCommand)
    await apply({
      type: 'reservation.send_payment_link',
      reservationId,
      tokenHash: guestLinkTokenHash(guestLinkToken(LINK_KEY, reservationId)),
      email: null,
    } as ServiceCommand)
    return { reservationId, token: guestLinkToken(LINK_KEY, reservationId) }
  }
  /** What the guest's own link shows of its prepayment, as the page reads it. */
  const linkPrepayment = async (token: string) =>
    (
      await readGuestBooking(pool, {
        tenantId,
        venueId: demo.venueId,
        token,
        guestLinkKey: LINK_KEY,
        now: new Date(),
        prepaymentsAllowed: true,
      })
    )?.prepayment
  /** The pay step of the guest's own link, ticked or not: the prepayment it asked. */
  async function linkPay(token: string, receiptByEmail: boolean) {
    const paid = await payGuestBooking(pool, {
      tenantId,
      venueId: demo.venueId,
      token,
      guestLinkKey: LINK_KEY,
      actionId: randomUUID(),
      humanToken: 'token',
      humanCheck: async () => 'passed',
      prepaymentsAllowed: true,
      receiptByEmail,
      queueJobs: async () => {},
    })
    if (paid.status !== 'accepted') throw new Error(`refused: ${JSON.stringify(paid)}`)
    return paid.details.prepaymentId as string
  }
  /** The `asked` entry's details of a prepayment: where the guest's wish is kept. */
  const askedDetails = async (paymentId: string) =>
    (
      await query<{ details: Record<string, unknown> }>(
        `select details from restro.log_entries
          where payment_id = $1 and kind = 'reservation.prepayment' and to_state = 'asked'`,
        [paymentId],
      )
    )[0]?.details
  /** Moves the capture back by `minutes`, as if the receipt had been pending that long. */
  const capturedAgo = (paymentId: string, minutes: number) =>
    query(
      `update restro.payments set settled_at = now() - make_interval(mins => $2) where id = $1`,
      [paymentId, minutes],
    )
  /** A POS nobody can reach: its connector cannot be built, so no sale is ever asked. */
  const unreachable = (): Partial<PaymentJobDeps> => ({
    connectorFor: () => {
      throw new Error('the POS is out of reach')
    },
  })
  /** How many payment-check jobs were queued for this payment. */
  const checksOf = (paymentId: string) =>
    sent.filter(
      (job) =>
        job.name === 'payment-check' &&
        (job.data as { paymentId?: string }).paymentId === paymentId,
    ).length
  /** The payment-prepare jobs a capture owed this payment. */
  const owedPrepare = (paymentId: string) =>
    sent.filter(
      (job) =>
        job.name === 'payment-prepare' &&
        (job.data as { paymentId?: string }).paymentId === paymentId,
    )

  beforeAll(async () => {
    db = await createTestDatabase()
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-prepay-receipt-tests', max: 4 })
    await prepareTenant(pool, { tenantId, name: 'Receipt club' })
    await query(
      `insert into restro.auth_organization (id, name, slug) values ($1, 'Receipt club', $2)`,
      [tenantId, `prepay-receipt-${newId('tn').slice(3, 11)}`],
    )
    await query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
      ownerId,
      'Test owner',
      `${ownerId}@example.test`,
    ])
    await query(
      'insert into restro.auth_member (id, organization_id, user_id, role) values ($1, $2, $3, $4)',
      [`mb-${ownerId}`, tenantId, ownerId, 'member'],
    )
    await roleRowsBy(query, tenantId).holdEverywhere(ownerId, 'owner')
    log = await createLogger({ level: 'debug', pretty: false, destination: { write: () => {} } })
    sim = createSimServer({ scenario: 'demo-bar', print: () => {}, clock: simClock })
    const host = `127.0.0.1:${await sim.listen(0)}`
    const integrationId = (
      await createIntegration(pool, seedAuthority(tenantId), { kind: 'sim', host })
    ).id
    const venue = await prepareVenue(pool, tenantId, {
      name: 'Demo Bar',
      slug: testSlug('prepay-receipt'),
    })
    await upsertBarsyVenues(pool, seedAuthority(tenantId), integrationId, [
      { bid: 1, name: 'Demo Bar' },
    ])
    expect(
      (await mapBarsyVenue(pool, seedAuthority(tenantId), integrationId, 1, venue.id)).ok,
    ).toBe(true)
    demo = { venueId: venue.id as VenueId, integrationId: integrationId as IntegrationId }
    await setFloorSource(pool, seedAuthority(tenantId), {
      venueId: demo.venueId,
      source: { halls: null, bars: null, paymentTables: ['PM1', 'PM2'] },
    })
    await reset()
    await query(
      `update restro.venues set settings = jsonb_set(settings, '{ordering}', $2::jsonb) where id = $1`,
      [demo.venueId, JSON.stringify({ ...DEFAULT_ORDERING_SETTINGS, serviceHours: HOURS })],
    )
    const [venueRow] = await query<{ timezone: string; ends_at: string }>(
      'select timezone, service_day_ends_at::text as ends_at from restro.venues where id = $1',
      [demo.venueId],
    )
    night = serviceDate(
      new Date(Date.now() + 3 * 24 * 3_600_000),
      venueRow?.timezone ?? 'UTC',
      venueRow?.ends_at ?? '07:00:00',
    )
    const account = engine.addAccount()
    engine.finishConnecting(account)
    accountRef = account.provider
    await query(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, checks, connected_at, source, actor, job_id)
       values ($1, $2, $3, $4, 'connected', '{"cardPayments":true}'::jsonb, now(), 'restro', 'system', 'test-seed')`,
      [tenantId, demo.venueId, SIM_PAY_KIND, accountRef],
    )
    await apply({ type: 'reservation_settings.set', turnMinutes: 120 } as ServiceCommand)
    await apply({ type: 'reservation_online.set', bookingPage: true } as ServiceCommand)
    await apply({
      type: 'reservation_online_prepayment.set',
      prepayment: true,
      prepaymentMinor: AMOUNT_MINOR,
      providerMinimumMinor: 50,
    } as ServiceCommand)
  })

  afterAll(async () => {
    await sim?.close()
    await pool?.end()
    await db?.drop()
  })

  beforeEach(() => reset())

  it('issued at Confirm, printed: one sale with no table, its number on the prepayment, once', async () => {
    const { paymentId } = await takenAtConfirm()
    expect(await stored(paymentId)).toMatchObject({
      state: 'captured',
      to_bring: false,
      receipt_number: expect.stringMatching(/^\d+$/),
    })
    expect(await steps(paymentId)).toEqual([
      'createHold:attempting',
      'createHold:done',
      'capture:attempting',
      'capture:done',
      'issueReceipt:attempting',
      'issueReceipt:done',
    ])
    const [sale] = sales()
    expect(sales()).toHaveLength(1)
    expect(sale?.rows.map((row) => [row.article, row.amountMinor])).toEqual([
      [PART_PAYMENT, AMOUNT_MINOR],
    ])
    expect(sale?.receipt?.number).toBe((await stored(paymentId))?.receipt_number)
    expect(await receiptLog(paymentId)).toEqual([
      {
        to_state: 'issued',
        details: { method: 'printed', receiptNumber: (await stored(paymentId))?.receipt_number },
      },
    ])
    // The owed prepare job runs it again: a second sale is a second receipt, never asked.
    expect(owedPrepare(paymentId).length).toBeGreaterThan(0)
    await preparePayment(env(), target(paymentId), deps())
    expect(sales()).toHaveLength(1)
    expect((await steps(paymentId)).filter((step) => step.startsWith('issueReceipt'))).toHaveLength(
      2,
    )
  })

  it('the POS sends the electronic receipt: its method recorded, the address kept nowhere', async () => {
    await reset({ ...SALE, electronicReceipt: true })
    const { paymentId } = await takenAtConfirm(true)
    expect(sales()[0]?.receipt).toMatchObject({ email: EMAIL, delivery: 'sent' })
    expect(await receiptLog(paymentId)).toEqual([
      expect.objectContaining({
        to_state: 'issued',
        details: expect.objectContaining({ method: 'pos_sent' }),
      }),
    ])
    expect(await steps(paymentId)).toContain('receiptEmail:done')
    expect(sender.sent).toEqual([])
    await addressKeptNowhere(paymentId)
  })

  it("the POS returns its file: Restro's sender sends it unchanged", async () => {
    await reset({ ...SALE, electronicReceipt: true, electronicReceiptFile: true })
    const { paymentId } = await takenAtConfirm(true)
    expect(sender.sent).toHaveLength(1)
    expect(sender.sent[0]).toMatchObject({ to: EMAIL })
    expect(await receiptLog(paymentId)).toEqual([
      expect.objectContaining({
        to_state: 'issued',
        details: expect.objectContaining({ method: 'file_sent' }),
      }),
    ])
    await addressKeptNowhere(paymentId)
  })

  it('refused by the POS (its fiscal printer): the till to-do is raised at once', async () => {
    await reset({ ...SALE, closeSucceedsWithoutPrinter: false })
    sim.host.engine.state.printerDown = true
    const { paymentId } = await takenAtConfirm()
    expect(await stored(paymentId)).toMatchObject({ to_bring: true, receipt_number: null })
    expect(await receiptLog(paymentId)).toEqual([
      { to_state: 'due', details: { reason: 'refused' } },
    ])
    expect(sales()).toEqual([])
  })

  it('the POS never answers: the to-do, and the sale is never asked again', async () => {
    sim.host.engine.faults.add({ on: 'sale', times: 1, fault: { kind: 'hang' } })
    const { paymentId } = await takenAtConfirm()
    expect(await stored(paymentId)).toMatchObject({ to_bring: true })
    expect(await receiptLog(paymentId)).toEqual([
      { to_state: 'due', details: { reason: 'unknown' } },
    ])
    await preparePayment(env(), target(paymentId), deps())
    expect(sim.host.engine.calls().filter((call) => call.method === 'sale')).toHaveLength(1)
  })

  it('issued with no receipt number: the to-do, staff type it from the till', async () => {
    sim.host.engine.state.printerDown = true
    const { paymentId } = await takenAtConfirm()
    expect(await receiptLog(paymentId)).toEqual([
      { to_state: 'due', details: { reason: 'no_receipt' } },
    ])
    // Staff type the number back: the to-do closes and the number is on the prepayment.
    await apply({
      type: 'prepayment.receipt_number',
      paymentId,
      receiptNumber: '0000123',
    } as ServiceCommand)
    expect(await stored(paymentId)).toMatchObject({ receipt_number: '0000123', entered: true })
    // The same number again changes nothing; another one is refused, never overwritten.
    await apply({
      type: 'prepayment.receipt_number',
      paymentId,
      receiptNumber: '0000123',
    } as ServiceCommand)
    const { result } = await applyService(
      pool,
      { type: 'prepayment.receipt_number', paymentId, receiptNumber: '999' } as ServiceCommand,
      staff(),
    )
    expect(result).toMatchObject({ status: 'refused', code: 'receipt_entered' })
    // A table payment's "Brought" never closes a prepayment's to-do.
    const brought = await applyService(
      pool,
      { type: 'receipt.brought', paymentId } as ServiceCommand,
      staff(),
    )
    expect(brought.result).toMatchObject({ status: 'refused', code: 'payment_missing' })
  })

  it('a till that offers no such sale: the to-do, and no POS write', async () => {
    await reset({})
    const { paymentId } = await takenAtConfirm()
    expect(await receiptLog(paymentId)).toEqual([
      { to_state: 'due', details: { reason: 'not_offered' } },
    ])
    expect((await steps(paymentId)).some((step) => step.startsWith('issueReceipt'))).toBe(false)
  })

  it('asked by email and his record has no address left: paper at the till', async () => {
    await reset({ ...SALE, electronicReceipt: true })
    const booking = await heldBooking(true)
    await apply({
      type: 'reservation.confirm',
      reservationId: booking.reservationId,
    } as ServiceCommand)
    await query(
      `update restro.guests set email = null
        where id = (select guest_id from restro.reservations where id = $1)`,
      [booking.reservationId],
    )
    await preparePayment(env(), target(booking.paymentId), deps())
    expect(await receiptLog(booking.paymentId)).toEqual([
      { to_state: 'due', details: { reason: 'no_email' } },
    ])
    expect(sales()).toEqual([])
  })

  it('a capture found by the check job owes the prepare job, which issues the receipt', async () => {
    const { paymentId, ref } = await heldBooking()
    await provider.capture({
      accountRef: providerRef(accountRef),
      paymentRef: ref,
      amountMinor: AMOUNT_MINOR,
      idempotencyKey: `dashboard:${paymentId}`,
    })
    expect(await checkPayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'captured',
    })
    expect(owedPrepare(paymentId)).toHaveLength(1)
    expect(await stored(paymentId)).toMatchObject({ receipt_number: null, to_bring: false })
    await preparePayment(env(), target(paymentId), deps())
    expect(await receiptLog(paymentId)).toEqual([expect.objectContaining({ to_state: 'issued' })])
  })

  it("a provider's notice of the capture reaches the same step through the check job", async () => {
    const { paymentId, ref } = await heldBooking()
    await provider.capture({
      accountRef: providerRef(accountRef),
      paymentRef: ref,
      amountMinor: AMOUNT_MINOR,
      idempotencyKey: `dashboard:${paymentId}`,
    })
    await recordProviderNotice(pool, {
      providerKind: SIM_PAY_KIND,
      live: false,
      notice: {
        id: `evt_${randomUUID()}`,
        type: 'payment.event',
        kind: 'payment',
        accountRef: providerRef(accountRef),
        objectRef: ref,
        providerAt: null,
      },
      jobId: `rq-${randomUUID()}`,
    })
    const checksBefore = checksOf(paymentId)
    await handleProviderNotices(
      { pool, log, now: () => new Date(), jobId: 'jb-test', queue },
      { providers: new Map([[SIM_PAY_KIND, provider]]) },
    )
    expect(checksOf(paymentId)).toBe(checksBefore + 1)
    expect(await checkPayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'captured',
    })
    expect(owedPrepare(paymentId)).toHaveLength(1)
    await preparePayment(env(), target(paymentId), deps())
    expect(await receiptLog(paymentId)).toEqual([expect.objectContaining({ to_state: 'issued' })])
  })

  it('asked by email, the guest erased during the hold: no email, his address nowhere, paper at the till', async () => {
    await reset({ ...SALE, electronicReceipt: true })
    const booking = await heldBooking(true)
    // During the hold the wish is a yes/no in the Log, and his address is on his record alone.
    expect(await receiptLog(booking.paymentId)).toEqual([])
    const [asked] = await query<{ details: Record<string, unknown> }>(
      `select details from restro.log_entries
        where payment_id = $1 and kind = 'reservation.prepayment' and to_state = 'asked'`,
      [booking.paymentId],
    )
    expect(asked?.details).toMatchObject({ receiptEmail: true })
    await addressKeptNowhere(booking.paymentId)
    const [guest] = await query<{ id: string }>(
      'select guest_id as id from restro.reservations where id = $1',
      [booking.reservationId],
    )
    await apply({ type: 'guest.erase', guestId: guest?.id } as ServiceCommand)
    await apply({
      type: 'reservation.confirm',
      reservationId: booking.reservationId,
    } as ServiceCommand)
    await preparePayment(env(), target(booking.paymentId), deps())
    expect(await receiptLog(booking.paymentId)).toEqual([
      { to_state: 'due', details: { reason: 'no_email' } },
    ])
    expect(await stored(booking.paymentId)).toMatchObject({ to_bring: true, receipt_number: null })
    expect(sales()).toEqual([])
    expect(sender.sent).toEqual([])
    await addressKeptNowhere(booking.paymentId)
    // His record and his booking hold nothing of him either (the other tests' guests share it).
    const [left] = await query<{ n: string }>(
      `select (select count(*) from restro.guests g where g.id = $1 and row_to_json(g)::text like $3)
            + (select count(*) from restro.reservations r
                where r.id = $2 and row_to_json(r)::text like $3) as n`,
      [guest?.id, booking.reservationId, `%${EMAIL}%`],
    )
    expect(left?.n).toBe('0')
  })

  it("the guest's own link asks as the booking page does: yes and no kept in the Log only (#668)", async () => {
    await reset({ ...SALE, electronicReceipt: true })
    for (const receiptByEmail of [true, false]) {
      const { token } = await linkSent()
      expect(await linkPrepayment(token)).toMatchObject({ canPay: true, receiptEmail: true })
      const paymentId = await linkPay(token, receiptByEmail)
      expect(await askedDetails(paymentId)).toMatchObject({ receiptEmail: receiptByEmail })
      await addressKeptNowhere(paymentId)
    }
    // A till that cannot send it: the link offers no tick, and a yes sent anyway is not kept.
    await reset(SALE)
    const { token } = await linkSent()
    expect(await linkPrepayment(token)).toMatchObject({ canPay: true, receiptEmail: false })
    expect(await askedDetails(await linkPay(token, true))).toMatchObject({ receiptEmail: false })
  })

  it('the POS out of reach: tried again within the limit, then the till to-do, `not_reached`', async () => {
    const { paymentId } = await takenByCheck()
    await capturedAgo(paymentId, 1)
    // Within the limit a run that reached nothing throws, and the job is tried again.
    await expect(preparePayment(env(), target(paymentId), deps(unreachable()))).rejects.toThrow()
    expect(await receiptLog(paymentId)).toEqual([])
    expect(await stored(paymentId)).toMatchObject({ to_bring: false, receipt_number: null })
    // Past it, the till owes the receipt: the to-do is in Needs you, and no sale was asked.
    await capturedAgo(paymentId, 3)
    await preparePayment(env(), target(paymentId), deps(unreachable()))
    expect(await receiptLog(paymentId)).toEqual([
      { to_state: 'due', details: { reason: 'not_reached' } },
    ])
    expect(await stored(paymentId)).toMatchObject({ to_bring: true })
    expect((await steps(paymentId)).some((step) => step.startsWith('issueReceipt'))).toBe(false)
    expect(sales()).toEqual([])
  })

  it('the payment recovery prepares a receipt still pending past the limit, and nothing else', async () => {
    const pending = await takenByCheck()
    const fresh = await takenByCheck()
    const issued = await takenAtConfirm()
    await capturedAgo(pending.paymentId, 3)
    await capturedAgo(issued.paymentId, 3)
    sent.length = 0
    await recoverPayments({ pool, log, now: () => new Date(), queue }, deps())
    expect(owedPrepare(pending.paymentId)).toHaveLength(1)
    expect(owedPrepare(fresh.paymentId)).toEqual([])
    expect(owedPrepare(issued.paymentId)).toEqual([])
    // The job it queued issues the receipt.
    await preparePayment(env(), target(pending.paymentId), deps())
    expect(await receiptLog(pending.paymentId)).toEqual([
      expect.objectContaining({ to_state: 'issued' }),
    ])
  })
})
