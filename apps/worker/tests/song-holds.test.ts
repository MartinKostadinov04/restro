// One guest's hold on a song request, through the payment jobs' real code on Postgres as the
// `restro_app` role, against the simulated payment provider (`@restro/sim-pay`): ticket #523, which
// rests on D163's promise that **the guest's money is frozen when he asks and taken only when the
// DJ plays the song**. Nothing real is reached; the provider is the simulator and its clock is ours.
//
// What is proved here, each line of the ticket's acceptance beside its test:
//
// 1. **The hold road**: priced → the hold at the provider → the card form → held, and a capture
//    only once the play-mark's undo window has closed. Each provider call recorded before and after.
// 2. **No path captures without a play-mark**: a hold the provider shows captured behind Restro's
//    back - the venue's own dashboard, a call we lost - is refused rather than written down, and the
//    payment stays held. The property test in `packages/core/src/service/songs/capture-paths.test.ts`
//    proves the same rule over every state in memory; this one proves the money path obeys it.
// 3. **The provider's own deadline, with a stubbed clock**: a held authorisation is read back before
//    it expires, and once the provider has dropped it the record says released - never "still held".
// 4. **Three releases**: the DJ's "didn't play", the ninety minutes (the night tick's own pass) and
//    the night's end. A release is a release and never a refund (row 1.18): the Log says `released`
//    with its own reason, no refund row is written and no refund step is ever taken.
// 5. **A pending release is never a release**: a capture the provider refused while it goes on
//    holding the money gives the hold up (`cancelling`) and is written `released` only once the
//    provider has answered the release. Restro's record never says a card is free while it is not.
// 6. **A hold refused over the guest's own email tells Restro's team and nobody else** (#915; D189
//    points 1a and 8), and neither the address nor the provider's words about it - which quote the
//    address back - reach the alert, the Log or any step. No other refusal code raises it.
// 7. **The room's queue file follows the hold** (D207): a song joins the queue when its hold stands
//    and leaves it when the hold ends, so both send `publish-song-queue` with their own command, and
//    a command that was refused sends nothing.
// 8. **A card form that is over is cancelled at the provider before it is written `released`**
//    (#1213): the provider's payment stays open for a card until then, after a decline too, so a
//    bank that approves late would freeze money on a request that has ended.
import { randomUUID } from 'node:crypto'

import {
  newId,
  type PaymentJob,
  type PaymentProvider,
  type PaymentRefusalCode,
  providerRef,
  type VenueId,
} from '@restro/core'
import { provisionTenant, provisionVenue, setModules } from '@restro/core/apply'
import {
  applyService,
  type ServiceCommand,
  type ServiceContext,
  SONG_RECONCILE_BEFORE_MS,
} from '@restro/core/service'
import { createPool, type DbPool } from '@restro/db'
import {
  createSimPayProvider,
  SIM_PAY_KIND,
  ManualClock as SimPayClock,
  SimPayEngine,
} from '@restro/sim-pay'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { RELEASE_READ_BACK_SECONDS, recoverPayments } from '../src/jobs/payment-recovery'
import { checkPayment, type PaymentJobDeps, preparePayment } from '../src/jobs/payments'
import { releaseExpiredSongs, unsweptSongNights } from '../src/jobs/song-nights'
import type { JobQueue } from '../src/jobs/types'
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

/** What one request costs: 5.00 in the venue's currency, as an integer (rule 8). */
const PRICE_MINOR = 500
/** The DJ's undo window, in milliseconds, as D164 sets it. */
const UNDO_MS = 60_000

describe.skipIf(!hasDatabase)("a song request's hold at the provider (#523)", () => {
  let db: TestDatabase
  let pool: DbPool
  // The provider's clock starts at this process's now, so the hold's deadline (seven days on every
  // card brand) sits in the future of the database's own clock, as it does in a club.
  const payClock = new SimPayClock(new Date())
  const engine = new SimPayEngine({ clock: payClock })
  const provider = createSimPayProvider({ env: 'test', engine })
  const tenantId = newId('tn')
  const ownerId = `svc-${newId('us').slice(3)}`
  let venueId: VenueId
  let accountRef: string
  let night: string
  let log: Awaited<ReturnType<typeof createLogger>>
  /** Every line the worker logged, as written. */
  const logged: string[] = []
  const songIds: string[] = []
  const sent: { name: string; data: object; options: Record<string, unknown> }[] = []
  const queue: JobQueue = {
    async send(name, data, options) {
      sent.push({ name, data, options: (options ?? {}) as Record<string, unknown> })
      return randomUUID()
    },
  }

  const env = (now: () => Date = () => new Date()) => ({
    pool,
    log,
    now,
    queue,
    jobId: `payment-${randomUUID()}`,
  })
  const deps = (): PaymentJobDeps => ({
    sim: { env: 'test', allowHosts: [] },
    providers: new Map([[SIM_PAY_KIND, provider]]),
    prepaymentsAllowed: true,
  })
  const target = (paymentId: string): PaymentJob => ({
    tenantId,
    venueId,
    paymentId: paymentId as PaymentJob['paymentId'],
  })

  const query = <Row extends object = Record<string, unknown>>(
    sql: string,
    values: unknown[] = [],
  ) =>
    withOwnerClient(db.ownerUrl, async (client) => (await client.query(sql, values)).rows as Row[])

  const staff = (): ServiceContext => ({
    tenantId,
    venueId,
    origin: 'staff',
    actor: { kind: 'user', userId: ownerId, sessionId: `sess-${randomUUID()}` },
    jobId: `staff-${randomUUID()}`,
    signedInAt: new Date(),
    via: 'tonight',
  })
  const guest = (): ServiceContext => ({
    tenantId,
    venueId,
    origin: 'guest',
    actor: { kind: 'guest' },
    jobId: `guest-${randomUUID()}`,
  })

  async function apply(command: ServiceCommand, context: ServiceContext = staff()) {
    const { result } = await applyService(pool, command, context)
    if (result.status !== 'accepted') {
      throw new Error(`${command.type} refused: ${result.code} ${JSON.stringify(result.details)}`)
    }
    return result
  }

  const stored = async (id: string) =>
    (
      await query<{
        kind: string
        state: string
        reason: string | null
        amount_minor: string | null
        captured_minor: string | null
        provider_payment_ref: string | null
        capture_before: Date | null
        three_ds_result: string | null
        authorisation_code: string | null
        form_values: unknown
        table_id: string | null
        sitting_id: string | null
        reservation_id: string | null
      }>(
        `select kind, state, reason, amount_minor, captured_minor, provider_payment_ref,
                capture_before, three_ds_result, authorisation_code, form_values,
                table_id, sitting_id, reservation_id
           from restro.payments where id = $1`,
        [id],
      )
    )[0]
  const request = async (id: string) =>
    (
      await query<{ status: string; reason: string | null; release_by: Date | null }>(
        'select status, reason, release_by from restro.song_requests where id = $1',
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
  const moneyLog = async (id: string) =>
    await query<{
      kind: string
      from_state: string | null
      to_state: string | null
      reason: string | null
    }>(
      `select kind, from_state, to_state, reason from restro.log_entries
         where payment_id = $1 order by seq`,
      [id],
    )

  /** The alerts raised about one payment: the team's, with the code that raised them. */
  const alertsOf = async (paymentId: string) =>
    await query<{ kind: string; audience: string; done_at: Date | null; details: object }>(
      'select kind, audience, done_at, details from restro.alerts where subject_id = $1',
      [paymentId],
    )

  /** One song in our own catalogue (SR-2 writes these; here they are seeded). */
  async function addSong(title: string): Promise<string> {
    const id = newId('sg')
    await query(
      `insert into restro.songs (id, provider_kind, provider_ref, title, artist, source, actor, job_id)
       values ($1, 'sim-music', $2, $3, 'A Band', 'restro', 'system', 'test-seed')`,
      [id, `ref-${id}`, title],
    )
    songIds.push(id)
    return id
  }

  /** A guest's ask, paid: the request and its one payment, still `priced`. */
  async function asked(title: string, extra: Record<string, unknown> = {}) {
    const songId = await addSong(title)
    const result = await apply(
      {
        type: 'song_request.ask',
        actionId: randomUUID(),
        sessionHash: randomUUID().replaceAll('-', '').padEnd(64, '0'),
        songId,
        handleHash: randomUUID().replaceAll('-', '').padEnd(64, 'a'),
        ...extra,
      } as unknown as ServiceCommand,
      guest(),
    )
    const requestId = (result as { details: Record<string, unknown> }).details
      .songRequestId as string
    const [payment] = await query<{ id: string }>(
      'select id from restro.payments where song_request_id = $1',
      [requestId],
    )
    expect(payment?.id, title).toEqual(expect.any(String))
    return { requestId, paymentId: payment?.id as string }
  }

  /** The same, carried to a hold standing on the guest's card. */
  async function held(title: string) {
    const { requestId, paymentId } = await asked(title)
    expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'awaiting_guest',
    })
    const ref = providerRef((await stored(paymentId))?.provider_payment_ref ?? '')
    engine.guest.pay(ref)
    expect(await checkPayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'held',
    })
    return { requestId, paymentId, ref }
  }

  /** The DJ's play-mark, with its undo window already behind it (the row's own clock decides). */
  async function markedPlayed(requestId: string) {
    await apply({ type: 'songs.mark_played', songRequestId: requestId } as ServiceCommand)
    await query(
      `update restro.song_requests set marked_at = now() - interval '2 minutes' where id = $1`,
      [requestId],
    )
  }

  afterEach(() => {
    engine.clearFaults()
    sent.length = 0
  })

  beforeAll(async () => {
    db = await createTestDatabase()
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-song-tests', max: 4 })
    await provisionTenant(pool, { tenantId, name: 'Song club' })
    await query(
      `insert into restro.auth_organization (id, name, slug) values ($1, 'Song club', $2)`,
      [tenantId, `songs-${newId('tn').slice(3, 11)}`],
    )
    await query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
      ownerId,
      'Test owner',
      `${ownerId}@example.test`,
    ])
    await query(
      'insert into restro.auth_member (id, organization_id, user_id, role) values ($1, $2, $3, $4)',
      [`mb-${ownerId}`, tenantId, ownerId, 'owner'],
    )
    log = await createLogger({
      level: 'debug',
      pretty: false,
      destination: { write: (line: string) => void logged.push(line) },
    })
    const venue = await provisionVenue(pool, tenantId, {
      name: 'Клуб Нощ',
      slug: testSlug('songs'),
    })
    venueId = venue.id as VenueId
    // A venue starts with song requests off (D155, #461): its one writer switches them on.
    await setModules(pool, tenantId, { venueId, modules: { song_requests: true } })

    const account = engine.addAccount()
    engine.finishConnecting(account)
    accountRef = account.provider
    await query(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, checks, connected_at,
          source, actor, job_id)
       values ($1, $2, $3, $4, 'connected', '{"cardPayments":true}'::jsonb, now(),
               'restro', 'system', 'test-seed')`,
      [tenantId, venueId, SIM_PAY_KIND, accountRef],
    )
    await apply({
      type: 'song_prices.set',
      requestMinor: PRICE_MINOR,
      greetingMinor: null,
    } as unknown as ServiceCommand)
    await apply({
      type: 'song_settings.set',
      requestsOn: true,
      greetingsOn: false,
      releaseMinutes: 90,
      sameSongMinutes: 0,
    } as unknown as ServiceCommand)
    await apply({ type: 'songs.open_door' } as ServiceCommand)
    // A set of one, so one parked request keeps every later one `waiting` - the state a guest may
    // withdraw from, and the one these tests want.
    await apply({
      type: 'songs.set_awaiting_size',
      awaitingSetSize: 1,
    } as unknown as ServiceCommand)
    const [opened] = await query<{ day: string }>(
      'select service_date::text as day from restro.song_nights',
    )
    night = opened?.day as string
    expect(night).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })

  afterAll(async () => {
    if (pool !== undefined) {
      await query('delete from restro.payment_accounts where venue_id = $1', [venueId])
      await pool.end()
    }
    await db?.drop()
  })

  it('holds the money at the ask and takes it only after a play-mark (D163)', async () => {
    const { requestId, paymentId, ref } = await held('Hold and take')
    const atHold = await stored(paymentId)
    // A song's payment is on no table, no sitting and no reservation: it is its own kind.
    expect(atHold).toMatchObject({
      kind: 'song_request',
      state: 'held',
      amount_minor: String(PRICE_MINOR),
      captured_minor: null,
      table_id: null,
      sitting_id: null,
      reservation_id: null,
      form_values: null,
    })
    // The card was authenticated and the provider named its own deadline (D127, the ticket's
    // "the provider's own deadline").
    expect(atHold?.three_ds_result).not.toBeNull()
    const deadline = atHold?.capture_before ?? null
    expect(deadline).not.toBeNull()
    expect((deadline as Date).getTime()).toBeGreaterThan(Date.now())

    // Unmarked, the prepare job waits: it never takes money the DJ has not accounted for.
    expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'held',
    })
    expect(await stored(paymentId)).toMatchObject({ state: 'held', captured_minor: null })

    await markedPlayed(requestId)
    expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'captured',
    })
    expect(await stored(paymentId)).toMatchObject({
      state: 'captured',
      captured_minor: String(PRICE_MINOR),
    })
    expect(engine.paymentsOf(providerRef(accountRef), paymentId as never)).toEqual([
      expect.objectContaining({ ref, status: 'captured' }),
    ])
    expect(await steps(paymentId)).toEqual([
      'createHold:attempting',
      'createHold:done',
      'capture:attempting',
      'capture:done',
    ])
    // Taken once: another run calls the provider no more.
    await preparePayment(env(), target(paymentId), deps())
    expect((await steps(paymentId)).filter((step) => step.startsWith('capture'))).toHaveLength(2)
  })

  /** The queue-file jobs sent so far, for this venue and inside a command's own transaction. */
  const queueFileJobs = () => {
    const jobs = sent.filter((job) => job.name === 'publish-song-queue')
    for (const job of jobs) {
      expect(job.data).toEqual({ tenantId, venueId })
      expect(job.options.db, 'sent in the transaction of the command it follows').toBeDefined()
    }
    return jobs.length
  }

  it("writes the room's queue file when a hold stands and when it is let go, never before (D207)", async () => {
    const { requestId, paymentId } = await asked('Published on the hold')
    await preparePayment(env(), target(paymentId), deps())
    // The card form is open and nothing is held: the room's queue has not changed.
    expect(queueFileJobs()).toBe(0)

    engine.guest.pay(providerRef((await stored(paymentId))?.provider_payment_ref ?? ''))
    await checkPayment(env(), target(paymentId), deps())
    expect(await stored(paymentId)).toMatchObject({ state: 'held' })
    expect(queueFileJobs()).toBe(1)

    // Not played: the DJ's own command writes its own file, and the release that follows another.
    await apply({
      type: 'songs.mark_not_played',
      songRequestId: requestId,
      reason: 'not_my_set',
    } as unknown as ServiceCommand)
    sent.length = 0
    await preparePayment(env(), target(paymentId), deps())
    expect(await stored(paymentId)).toMatchObject({ state: 'released' })
    expect(queueFileJobs()).toBe(1)
  })

  /** What the provider itself says of this payment now: the card's own truth, not our record. */
  const atProvider = async (ref: ReturnType<typeof providerRef>) => {
    const reading = await provider.readPayment(providerRef(accountRef), ref)
    if (!reading.complete) throw new Error(reading.reason)
    return reading.value
  }
  /** An ask whose card form is open at the provider. */
  async function atTheForm(title: string) {
    const { requestId, paymentId } = await asked(title)
    expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'awaiting_guest',
    })
    const ref = providerRef((await stored(paymentId))?.provider_payment_ref ?? '')
    return { requestId, paymentId, ref }
  }
  /** The form's ten minutes are over (the row's own clock decides). */
  const formTimeOver = (paymentId: string) =>
    query(
      `update restro.payments set session_ends_at = now() - interval '1 second' where id = $1`,
      [paymentId],
    )
  const releaseSteps = async (paymentId: string) =>
    (await steps(paymentId)).filter((step) => step.startsWith('release'))

  /** The check that finds the form's time over: the cancel is owed, and nothing says it is done. */
  async function owedACancel(requestId: string, paymentId: string) {
    sent.length = 0
    expect(await checkPayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'cancelling',
    })
    expect(await stored(paymentId)).toMatchObject({
      state: 'cancelling',
      reason: 'card_not_completed',
      form_values: null,
    })
    expect((await moneyLog(paymentId)).at(-1)).toEqual({
      kind: 'song_request.money',
      from_state: 'awaiting_guest',
      to_state: 'cancelling',
      reason: 'card_not_completed',
    })
    // The request ends with the release, never before the provider was asked.
    expect(await request(requestId)).toMatchObject({ status: 'waiting' })
    expect(sent.filter((job) => job.name === 'payment-prepare')).toHaveLength(1)
  }
  /** The prepare that follows: cancelled at the provider, then written down, and nothing taken. */
  async function cancelledAndClosed(
    requestId: string,
    paymentId: string,
    ref: ReturnType<typeof providerRef>,
  ) {
    sent.length = 0
    expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'released',
    })
    expect(await atProvider(ref)).toMatchObject({
      status: 'released',
      heldMinor: 0,
      capturedMinor: 0,
    })
    expect(await releaseSteps(paymentId)).toEqual(['release:attempting', 'release:done'])
    expect(await stored(paymentId)).toMatchObject({
      state: 'released',
      reason: 'card_not_completed',
      captured_minor: null,
    })
    expect(await request(requestId)).toMatchObject({
      status: 'released',
      reason: 'card_not_completed',
      release_by: null,
    })
    expect(queueFileJobs()).toBe(1)
  }

  it('ends a request whose card form ran out, with nothing taken, and writes the queue file (D207)', async () => {
    const { requestId, paymentId, ref } = await atTheForm('Phone put away')
    await formTimeOver(paymentId)
    await owedACancel(requestId, paymentId)
    await cancelledAndClosed(requestId, paymentId, ref)
  })

  // The case #1213 is about: written `released` by the check, this hold would stand on the guest's
  // card until the provider's own authorisation ran out, on a request that has ended.
  it('lets go of a card approved after the form ran out and before the cancel (#1213)', async () => {
    const { requestId, paymentId, ref } = await atTheForm('Approved too late')
    await formTimeOver(paymentId)
    await checkPayment(env(), target(paymentId), deps())
    engine.guest.pay(ref)
    expect(await atProvider(ref)).toMatchObject({ status: 'held', heldMinor: PRICE_MINOR })

    await cancelledAndClosed(requestId, paymentId, ref)
    expect((await steps(paymentId)).some((step) => step.startsWith('capture'))).toBe(false)
  })

  it('keeps the form open after a decline, and a second card reaches the DJ (#1213)', async () => {
    const { requestId, paymentId, ref } = await atTheForm('Second card')
    const before = await stored(paymentId)
    engine.guest.decline(ref)
    expect(await atProvider(ref)).toMatchObject({ status: 'failed' })
    sent.length = 0
    expect(await checkPayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'awaiting_guest',
    })
    // Nothing changed for the guest: the same form, on a request that is still theirs.
    expect(await stored(paymentId)).toEqual(before)
    expect(before?.form_values).not.toBeNull()
    expect(await request(requestId)).toMatchObject({ status: 'waiting' })
    // The next look is at the end of the form's time.
    const checks = sent.filter((job) => job.name === 'payment-check')
    expect(checks).toHaveLength(1)
    expect(Number(checks[0]?.options.startAfter)).toBeGreaterThan(540)
    expect(Number(checks[0]?.options.startAfter)).toBeLessThanOrEqual(600)

    // Room in the DJ's set for this one, whatever the cases before it left there.
    const setSize = (awaitingSetSize: number) =>
      apply({ type: 'songs.set_awaiting_size', awaitingSetSize } as unknown as ServiceCommand)
    await setSize(20)
    engine.guest.pay(ref)
    expect(await checkPayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'held',
    })
    expect(await request(requestId)).toMatchObject({ status: 'with_dj' })
    await setSize(1)
  })

  it('ends a declined card nobody followed with another as a form that ran out (#1213)', async () => {
    const { requestId, paymentId, ref } = await atTheForm('Declined and gone')
    engine.guest.decline(ref)
    await checkPayment(env(), target(paymentId), deps())
    expect(await stored(paymentId)).toMatchObject({ state: 'awaiting_guest' })
    await formTimeOver(paymentId)
    await owedACancel(requestId, paymentId)
    await cancelledAndClosed(requestId, paymentId, ref)
  })

  // The request may close before the cancel is made: another guest leaving in those seconds ends it
  // (D207). The cancel follows the payment and not the request, so it is made all the same.
  it('still lets the card go when another guest leaving closes the request first (#1213)', async () => {
    const { requestId, paymentId, ref } = await atTheForm('Closed while cancelling')
    const sessionHash = randomUUID().replaceAll('-', '').padEnd(64, 'd')
    await apply(
      {
        type: 'song_request.support',
        actionId: randomUUID(),
        sessionHash,
        songRequestId: requestId,
        handleHash: randomUUID().replaceAll('-', '').padEnd(64, 'e'),
      } as unknown as ServiceCommand,
      guest(),
    )
    await formTimeOver(paymentId)
    await checkPayment(env(), target(paymentId), deps())
    engine.guest.pay(ref)
    await apply(
      {
        type: 'song_request.withdraw',
        sessionHash,
        songRequestId: requestId,
      } as unknown as ServiceCommand,
      guest(),
    )
    expect(await stored(paymentId)).toMatchObject({ state: 'cancelling' })
    expect(await request(requestId)).toMatchObject({ status: 'released' })

    await cancelledAndClosed(requestId, paymentId, ref)
  })

  it('writes released at once where the provider has cancelled the payment itself', async () => {
    const { requestId, paymentId, ref } = await atTheForm('Cancelled at the provider')
    await provider.release({
      accountRef: providerRef(accountRef),
      paymentRef: ref,
      idempotencyKey: `dashboard:${paymentId}`,
    })
    expect(await checkPayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'released',
    })
    expect(await request(requestId)).toMatchObject({
      status: 'released',
      reason: 'card_not_completed',
    })
    expect(await releaseSteps(paymentId)).toEqual([])
  })

  it('waits while the DJ can still undo his mark, and queues the moment it may move (D164)', async () => {
    const { requestId, paymentId } = await held('Undo window')
    await apply({ type: 'songs.mark_played', songRequestId: requestId } as ServiceCommand)
    sent.length = 0

    expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'held',
    })
    expect(await stored(paymentId)).toMatchObject({ state: 'held', captured_minor: null })
    const prepares = sent.filter((job) => job.name === 'payment-prepare')
    expect(prepares).toHaveLength(1)
    // Queued for the end of the undo window, not for later and not for now.
    const after = Number(prepares[0]?.options.startAfter ?? 0)
    expect(after).toBeGreaterThan(0)
    expect(after).toBeLessThanOrEqual(UNDO_MS / 1000)
  })

  it('refuses money the provider shows taken with no play-mark behind it', async () => {
    const { paymentId, ref } = await held('Taken behind our back')
    // The venue's own dashboard, or a call we lost: the money moved at the provider.
    await provider.capture({
      accountRef: providerRef(accountRef),
      paymentRef: ref,
      amountMinor: PRICE_MINOR,
      idempotencyKey: `dashboard:${paymentId}`,
    })

    // The check reads it and the one road to a capture refuses: nothing is written down as right.
    sent.length = 0
    expect(await checkPayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'held',
    })
    // And a refused command changed no queue, so it sends no queue file.
    expect(queueFileJobs()).toBe(0)
    const row = await stored(paymentId)
    expect(row).toMatchObject({ state: 'held', captured_minor: null })
    const captures = (await moneyLog(paymentId)).filter((entry) => entry.to_state === 'captured')
    expect(captures).toEqual([])

    // Restro's team is told, once. The payment stays `held`, so every later pass reads the same
    // money again: the alert is raised on the first and suppressed on every one after it.
    const raised = await alertsOf(paymentId)
    expect(raised).toEqual([
      expect.objectContaining({ kind: 'payment_stuck', audience: 'restro', done_at: null }),
    ])
    expect(raised[0]?.details).toMatchObject({ code: 'capture_not_due', paymentId })
    expect(await checkPayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'held',
    })
    expect(await alertsOf(paymentId)).toHaveLength(1)
  })

  it('gives the hold up when the capture is refused, and settles it only on the release', async () => {
    const { requestId, paymentId, ref } = await held('Capture refused')
    await markedPlayed(requestId)
    // The provider says no to the capture and goes on holding the guest's money; its release
    // cannot be reached either, so this run ends where the record truthfully stands.
    engine.fault('capture', { kind: 'refuse' })
    engine.fault('release', { kind: 'timeout_before' })
    await expect(preparePayment(env(), target(paymentId), deps())).rejects.toThrow()

    // Given up, not settled: the card is still held at the provider, so nothing may say released.
    expect(await stored(paymentId)).toMatchObject({
      state: 'cancelling',
      reason: 'capture_refused',
      captured_minor: null,
    })
    expect(engine.paymentsOf(providerRef(accountRef), paymentId as never)).toEqual([
      expect.objectContaining({ ref, status: 'held' }),
    ])
    for (const entry of await moneyLog(paymentId)) {
      expect(entry.to_state).not.toBe('released')
    }
    // The release was asked for and did not land, under its own step rows.
    expect((await steps(paymentId)).filter((step) => step.startsWith('release'))).toEqual([
      'release:attempting',
      'release:unknown',
    ])

    // The provider answers the next release: only now is the money written down as let go.
    engine.clearFaults()
    expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'released',
    })
    expect(await stored(paymentId)).toMatchObject({
      state: 'released',
      reason: 'capture_refused',
      captured_minor: null,
    })
    expect(engine.paymentsOf(providerRef(accountRef), paymentId as never)).toEqual([
      expect.objectContaining({ ref, status: 'released' }),
    ])
    const after = await steps(paymentId)
    expect(after.filter((step) => step.startsWith('release')).at(-1)).toBe('release:done')
    // A release and never a refund (row 1.18), and nothing was captured on the way.
    expect(after.some((step) => step.startsWith('refund'))).toBe(false)
    const entries = await moneyLog(paymentId)
    expect(entries.some((entry) => entry.to_state === 'captured')).toBe(false)
    expect(entries.at(-1)).toMatchObject({ to_state: 'released', reason: 'capture_refused' })
    // Nothing anomalous happened: the capture was refused by the provider, not written wrongly.
    expect(await alertsOf(paymentId)).toEqual([])
  })

  it("reads a held authorisation back before the provider's deadline, with a stubbed clock", async () => {
    const { paymentId } = await held('Deadline')
    const deadline = (await stored(paymentId))?.capture_before as Date
    const dueAt = new Date(deadline.getTime() - SONG_RECONCILE_BEFORE_MS)
    expect(dueAt.getTime()).toBeLessThan(deadline.getTime())

    // A worker clock an hour before the deadline: the read-back is due, and the hold still stands.
    sent.length = 0
    const soon = new Date(dueAt.getTime() + 60_000)
    expect(
      await checkPayment(
        env(() => soon),
        target(paymentId),
        deps(),
      ),
    ).toEqual({
      kind: 'at',
      state: 'held',
    })
    expect(await stored(paymentId)).toMatchObject({ state: 'held' })

    // The deadline passes at the provider: it drops the hold, and the next read says so. The record
    // follows the provider rather than claiming the guest's money is still frozen.
    payClock.set(new Date(deadline.getTime() + 60_000))
    expect(
      await checkPayment(
        env(() => new Date(deadline.getTime() + 60_000)),
        target(paymentId),
        deps(),
      ),
    ).toEqual({
      kind: 'at',
      state: 'released',
    })
    const row = await stored(paymentId)
    expect(row).toMatchObject({ state: 'released', reason: 'hold_expired', captured_minor: null })
    const entries = await moneyLog(paymentId)
    expect(entries.at(-1)).toMatchObject({ to_state: 'released', reason: 'hold_expired' })
    // Never a refund: nothing was taken, so nothing goes back (row 1.18).
    for (const entry of entries) expect(entry.to_state).not.toMatch(/refund/i)
    expect((await steps(paymentId)).some((step) => step.startsWith('refund'))).toBe(false)
    // The provider's clock is left where the rest of the file expects it: at this process's now.
    payClock.set(new Date(Math.max(Date.now(), payClock.now().getTime())))
  })

  it('lets the hold go when the DJ did not play it, as a release and never a refund (D167)', async () => {
    const { requestId, paymentId, ref } = await held('Not played')
    await apply({
      type: 'songs.mark_not_played',
      songRequestId: requestId,
      reason: 'not_my_set',
    } as unknown as ServiceCommand)

    expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'released',
    })
    expect(await stored(paymentId)).toMatchObject({
      state: 'released',
      reason: 'not_my_set',
      captured_minor: null,
    })
    expect(engine.paymentsOf(providerRef(accountRef), paymentId as never)).toEqual([
      expect.objectContaining({ ref, status: 'released' }),
    ])
    expect((await steps(paymentId)).filter((step) => step.startsWith('release'))).toEqual([
      'release:attempting',
      'release:done',
    ])
    // No refund was asked for, no refund row exists, and the Log says released with its reason.
    expect((await steps(paymentId)).some((step) => step.startsWith('refund'))).toBe(false)
    const [refunds] = await query<{ count: string }>(
      'select count(*)::text as count from restro.payment_refunds where payment_id = $1',
      [paymentId],
    )
    expect(refunds?.count).toBe('0')
    expect((await moneyLog(paymentId)).at(-1)).toMatchObject({
      kind: 'song_request.money',
      to_state: 'released',
      reason: 'not_my_set',
    })
  })

  it('releases the ninety minutes through the night tick, with the night still open (row 1.22)', async () => {
    const { requestId, paymentId } = await held('Ninety minutes')
    expect((await request(requestId))?.release_by ?? null).not.toBeNull()
    // The release time runs out (the row's own clock, which is what the command reads).
    await query(
      `update restro.song_requests set release_by = now() - interval '1 minute' where id = $1`,
      [requestId],
    )

    const released = await releaseExpiredSongs(pool, new Date(), log, queue)
    expect(released).toBeGreaterThanOrEqual(1)
    expect(await request(requestId)).toMatchObject({
      status: 'released',
      reason: 'not_played_in_time',
    })
    // The tick settles the request and owes the hold its release, in one transaction.
    expect(sent.filter((job) => job.name === 'payment-prepare').length).toBeGreaterThanOrEqual(1)

    expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'released',
    })
    expect(await stored(paymentId)).toMatchObject({
      state: 'released',
      reason: 'not_played_in_time',
      captured_minor: null,
    })
    expect((await steps(paymentId)).some((step) => step.startsWith('refund'))).toBe(false)
  })

  // --- A hold the provider refused over the guest's own email (#915; D189 points 1a and 8) -----
  //
  // `request_invalid` is the one refusal that says the provider would not take a field of our
  // request, and on this call the only field a guest fills is the address they left for the
  // provider's own confirmation. No address Restro's own boundary accepts was refused when the
  // provider's sandbox was measured (#898), so this should not happen: one occurrence means
  // something changed where nobody would see it, and the alert exists so that nobody has to
  // notice by hand.
  //
  // The refusal's `detail` here is written as the provider's really are - **it quotes the address
  // back** - and the test's last act is to read everything that was written down and find neither
  // the address nor those words in it. That is D189 point 8, and it is the point of these two tests.

  /** What the guest typed, and the provider's own words about it. */
  const REFUSED_ADDRESS = 'guest.left.this@example.com'
  const PROVIDER_WORDS = `invalid_request_error 400 Invalid email address: ${REFUSED_ADDRESS}`

  /** The provider refusing every hold with `code`, its words quoting the address back. */
  const refusingHold = (code: PaymentRefusalCode): PaymentJobDeps => ({
    ...deps(),
    providers: new Map<string, PaymentProvider>([
      [
        SIM_PAY_KIND,
        {
          ...provider,
          createHold: async () => ({
            kind: 'refused',
            refusal: {
              code,
              scope:
                code === 'access_lost' || code === 'account_restricted' ? 'account' : 'payment',
              detail: PROVIDER_WORDS,
              trace: {
                type: 'invalid_request_error',
                status: 400,
                code: null,
                requestId: 'req_Refused1',
              },
            },
          }),
        },
      ],
    ]),
  })

  /** Every alert of the kind at this venue, oldest first. */
  const emailAlerts = async () =>
    await query<{ audience: string; subject_id: string; details: Record<string, unknown> }>(
      `select audience, subject_id, details from restro.alerts
         where venue_id = $1 and kind = 'song_hold_email_refused'
         order by raised_at, id`,
      [venueId],
    )

  it('raises nothing for any other refusal of a hold: only the invalid request is this', async () => {
    for (const code of [
      'not_supported',
      'capture_refused',
      'amount_too_small',
      'not_found',
      'key_reused',
      'account_restricted',
      'access_lost',
    ] as const) {
      const { paymentId } = await asked(`Refused ${code}`, { receiptEmail: REFUSED_ADDRESS })
      expect(await preparePayment(env(), target(paymentId), refusingHold(code)), code).toEqual({
        kind: 'at',
        state: 'released',
      })
      expect(await emailAlerts(), code).toEqual([])
    }
  })

  it("tells Restro's team alone, with nothing of the guest in it, and lets the request go", async () => {
    const { requestId, paymentId } = await asked('Email refused', {
      receiptEmail: REFUSED_ADDRESS,
    })
    expect(await preparePayment(env(), target(paymentId), refusingHold('request_invalid'))).toEqual(
      { kind: 'at', state: 'released' },
    )
    // The request ends exactly as any refused hold ends: nothing was taken and nothing retries it.
    // The alert changes none of that; it only makes a guest's lost request visible to us.
    expect(await stored(paymentId)).toMatchObject({
      state: 'released',
      reason: 'hold_refused',
      captured_minor: null,
    })
    expect((await steps(paymentId)).at(-1)).toBe('createHold:refused')

    const raised = await emailAlerts()
    expect(raised).toHaveLength(1)
    // The venue and the payment are its subject, never the guest: the venue so that one stands
    // open per venue per service day, the payment named by our own id in the details.
    expect(raised[0]).toMatchObject({
      audience: 'restro',
      subject_id: venueId,
      details: { paymentId, songRequestId: requestId },
    })
    expect(Object.keys(raised[0]?.details ?? {}).sort()).toEqual(['paymentId', 'songRequestId'])

    // D189 point 8, absolute: neither the address nor the provider's words about it are anywhere
    // in what was written down - the alert, the whole Log of the venue, the provider's own steps,
    // the payment, or the guest's row the hold's ending clears (point 8b).
    const written = JSON.stringify([
      raised,
      await query('select * from restro.alerts where venue_id = $1', [venueId]),
      await query('select * from restro.log_entries where venue_id = $1', [venueId]),
      await query('select * from restro.payment_steps where payment_id = $1', [paymentId]),
      await query('select * from restro.payments where id = $1', [paymentId]),
      await query('select * from restro.song_supports where song_request_id = $1', [requestId]),
    ])
    expect(written).not.toContain(REFUSED_ADDRESS)
    expect(written).not.toContain('guest.left.this')
    expect(written).not.toContain(PROVIDER_WORDS)
    expect(written).not.toContain('Invalid email address')

    // The worker's log says what the provider answered, in its safe shapes, and none of its words.
    const output = logged.join('')
    const line = logged
      .map((entry) => JSON.parse(entry) as Record<string, unknown>)
      .find((entry) => entry.paymentId === paymentId && entry.trace !== undefined)
    expect(line).toMatchObject({
      code: 'request_invalid',
      scope: 'payment',
      trace: { type: 'invalid_request_error', status: 400, requestId: 'req_Refused1' },
    })
    expect(output).not.toContain('guest.left.this')
    expect(output).not.toContain('Invalid email address')

    // A second refusal the same night is the same signal: one open alert per venue per service day.
    const again = await asked('Email refused again', { receiptEmail: REFUSED_ADDRESS })
    await preparePayment(env(), target(again.paymentId), refusingHold('request_invalid'))
    expect(await emailAlerts()).toHaveLength(1)
  })

  /** Moves a payment's last change and its steps back, past the triggers, as the clock would. */
  const untouchedFor = (paymentId: string, minutes: number) =>
    withOwnerClient(db.ownerUrl, async (client) => {
      await client.query('begin')
      await client.query('set local session_replication_role = replica')
      await client.query(
        `update restro.payments set updated_at = now() - make_interval(mins => $2) where id = $1`,
        [paymentId, minutes],
      )
      await client.query(
        `update restro.payment_steps set at = now() - make_interval(mins => $2)
          where payment_id = $1`,
        [paymentId, minutes],
      )
      await client.query('commit')
    })
  /** The payments one recovery pass queued a prepare for, with when. */
  const preparedBy = async () => {
    sent.length = 0
    await recoverPayments({ pool, log, now: () => new Date(), queue }, deps())
    return sent
      .filter((job) => job.name === 'payment-prepare')
      .map((job) => ({
        paymentId: (job.data as { paymentId: string }).paymentId,
        after: job.options.startAfter ?? 0,
      }))
  }

  // #523's own recovery, live since #1030 made its query legal (#1050): a guest who takes back
  // their backing of a request still waiting leaves their hold with a step to take, and when that
  // step's job is lost the recovery queues it again. The guest who asked first keeps theirs.
  it('queues a prepare for a withdrawn backing’s hold on a recovery pass, and none for a standing one', async () => {
    // A request ahead fills the DJ's set of one, so the backed one stays waiting.
    await held('Parked ahead')
    const asker = await held('Backed, then taken back')
    expect(await request(asker.requestId)).toMatchObject({ status: 'waiting' })
    const sessionHash = randomUUID().replaceAll('-', '').padEnd(64, 'b')
    await apply(
      {
        type: 'song_request.support',
        actionId: randomUUID(),
        sessionHash,
        songRequestId: asker.requestId,
        handleHash: randomUUID().replaceAll('-', '').padEnd(64, 'c'),
      } as unknown as ServiceCommand,
      guest(),
    )
    const [backing] = await query<{ id: string }>(
      'select id from restro.payments where song_request_id = $1 and id <> $2',
      [asker.requestId, asker.paymentId],
    )
    const backingId = backing?.id as string
    expect(await preparePayment(env(), target(backingId), deps())).toEqual({
      kind: 'at',
      state: 'awaiting_guest',
    })
    engine.guest.pay(providerRef((await stored(backingId))?.provider_payment_ref ?? ''))
    expect(await checkPayment(env(), target(backingId), deps())).toEqual({
      kind: 'at',
      state: 'held',
    })

    // The backer takes it back; the job that would release their hold is lost (never run here).
    await apply(
      {
        type: 'song_request.withdraw',
        sessionHash,
        songRequestId: asker.requestId,
      } as unknown as ServiceCommand,
      guest(),
    )
    expect(await request(asker.requestId)).toMatchObject({ status: 'waiting' })
    expect(await stored(backingId)).toMatchObject({ state: 'held' })
    // Nobody touched either hold for two minutes.
    await untouchedFor(backingId, 2)
    await untouchedFor(asker.paymentId, 2)

    const prepared = await preparedBy()
    expect(prepared).toContainEqual({ paymentId: backingId, after: 0 })
    expect(prepared.map((job) => job.paymentId)).not.toContain(asker.paymentId)

    // Let go, so the cases after this one start without it.
    expect(await preparePayment(env(), target(backingId), deps())).toEqual({
      kind: 'at',
      state: 'released',
    })
  })

  // A declined payment is still open for another card at the provider, so `failed` never proves a
  // cancel landed (#1213): only `released` does.
  it('keeps asking when the cancel is refused and the payment reads failed (#1213)', async () => {
    const { requestId, paymentId, ref } = await atTheForm('Cancel refused')
    engine.guest.decline(ref)
    await formTimeOver(paymentId)
    await checkPayment(env(), target(paymentId), deps())
    engine.fault('release', { kind: 'refuse' })
    expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'cancelling',
    })
    expect(await atProvider(ref)).toMatchObject({ status: 'failed' })
    expect(await stored(paymentId)).toMatchObject({
      state: 'cancelling',
      reason: 'card_not_completed',
    })
    expect(await request(requestId)).toMatchObject({ status: 'waiting' })

    // A recovery pass asks again, as it does for any refused release.
    expect(await preparedBy()).toContainEqual({ paymentId, after: RELEASE_READ_BACK_SECONDS })
    expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'released',
    })
    expect(await releaseSteps(paymentId)).toEqual([
      'release:attempting',
      'release:refused',
      'release:unknown',
      'release:attempting',
      'release:done',
    ])
    expect(await atProvider(ref)).toMatchObject({ status: 'released', capturedMinor: 0 })
    expect(await request(requestId)).toMatchObject({ status: 'released' })
  })

  // The provider keeps a server error under its key and answers it again, so a cancel that a
  // reading shows did not land is asked again under a new one.
  it.each(['declined', 'untouched'])(
    'keeps asking when the cancel has no answer and the card was %s (#1213)',
    async (card) => {
      const { requestId, paymentId, ref } = await atTheForm(`Cancel unanswered, ${card}`)
      if (card === 'declined') engine.guest.decline(ref)
      await formTimeOver(paymentId)
      await checkPayment(env(), target(paymentId), deps())
      engine.fault('release', { kind: 'server_error' })
      await expect(preparePayment(env(), target(paymentId), deps())).rejects.toThrow()
      expect(await stored(paymentId)).toMatchObject({ state: 'cancelling' })
      expect(await request(requestId)).toMatchObject({ status: 'waiting' })

      expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
        kind: 'at',
        state: 'released',
      })
      expect(await atProvider(ref)).toMatchObject({ status: 'released', capturedMinor: 0 })
    },
  )

  it('cancels a payment found by our id that reads failed, before it is written released (#1213)', async () => {
    const { requestId, paymentId } = await asked('Found declined')
    // The hold's call landed with its answer lost, and the search for it fails part-way.
    engine.fault('createHold', { kind: 'land_then_timeout' })
    engine.failReads()
    await expect(preparePayment(env(), target(paymentId), deps())).rejects.toThrow()
    expect(await stored(paymentId)).toMatchObject({
      state: 'cancelling',
      reason: 'hold_unknown',
      provider_payment_ref: null,
    })
    engine.clearFaults()
    const [made] = engine.paymentsOf(providerRef(accountRef), paymentId as never)
    if (made === undefined) throw new Error('the hold did not land')
    const { ref } = made
    engine.guest.decline(ref)

    expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'released',
    })
    expect(await atProvider(ref)).toMatchObject({ status: 'released', capturedMinor: 0 })
    expect(await releaseSteps(paymentId)).toEqual(['release:attempting', 'release:done'])
    expect(await request(requestId)).toMatchObject({ status: 'released', reason: 'hold_unknown' })
  })

  // The hold-unread mark is the payment's own venue's (#1050): the sub-select names the payment's
  // `venue_id` in full, so an entry of another venue that carries the same payment id is not
  // counted. Read as a bare name, it bound to the entry's own venue and matched any.
  it('reads the hold-unread mark of the payment’s own venue only', async () => {
    const { paymentId } = await held('Unread elsewhere')
    const other = await provisionVenue(pool, tenantId, {
      name: 'Друг клуб',
      slug: testSlug('songs-other'),
    })
    await withOwnerClient(db.ownerUrl, async (client) => {
      await client.query('begin')
      await client.query('set local session_replication_role = replica')
      // Giving the hold up, with nothing refused: the recovery takes it on again at once.
      await client.query(`update restro.payments set state = 'cancelling' where id = $1`, [
        paymentId,
      ])
      await client.query(
        `insert into restro.log_entries
           (tenant_id, venue_id, service_date, kind, payment_id, details, retention, source, actor, job_id)
         values ($1, $2, current_date, 'payment.hold_unread', $3, '{}'::jsonb, 'night', 'worker', 'system', 'test-seed')`,
        [tenantId, other.id, paymentId],
      )
      await client.query('commit')
    })
    await untouchedFor(paymentId, 2)

    // Unread at its own venue, it would be read back in 10 minutes; here it is prepared now.
    expect(await preparedBy()).toContainEqual({ paymentId, after: 0 })

    // Put back as it was, so the cases after this one see an ordinary hold.
    await withOwnerClient(db.ownerUrl, async (client) => {
      await client.query('begin')
      await client.query('set local session_replication_role = replica')
      await client.query(`update restro.payments set state = 'held' where id = $1`, [paymentId])
      await client.query('commit')
    })
  })

  it("leaves tonight's night alone: only a night whose service day has passed is swept", async () => {
    expect(await unsweptSongNights(pool, new Date(), log)).toEqual([])
    // A night the day has moved past is the sweep's, and nothing else is.
    const tomorrow = new Date(Date.now() + 2 * 24 * 3_600_000)
    expect(await unsweptSongNights(pool, tomorrow, log)).toEqual([
      { tenantId, venueId, serviceDate: night },
    ])
  })

  it("lets a hold go at the night's end, with its own reason and no refund (row 1.13)", async () => {
    const { requestId, paymentId } = await held('Night ended')
    await applyService(pool, { type: 'song_night.sweep', serviceDate: night } as ServiceCommand, {
      tenantId,
      venueId,
      origin: 'worker',
      actor: { kind: 'system' },
      jobId: `worker-${randomUUID()}`,
    })
    expect(await request(requestId)).toMatchObject({ status: 'swept', reason: 'night_ended' })

    expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'released',
    })
    expect(await stored(paymentId)).toMatchObject({
      state: 'released',
      reason: 'night_ended',
      captured_minor: null,
    })
    expect((await moneyLog(paymentId)).at(-1)).toMatchObject({
      to_state: 'released',
      reason: 'night_ended',
    })
    expect((await steps(paymentId)).some((step) => step.startsWith('refund'))).toBe(false)
  })
})
