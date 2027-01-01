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
// 9. **A hold an earlier call may have made is looked for before it is written `released`** (#1261),
//    whatever the venue's account and the amount say by then. A payment that keeps no account is not
//    looked for at another provider.
// 10. **Money that is due and is not taken is told to Restro's team** (#1261): once, not before its
//    bound, by a code of its own, and the worker goes on trying to take it.
// 11. **A hold is asked about at the account it was made at** (#1287), after the venue has connected
//    another one too: never written `released` on another account's word, and never taken there. A
//    payment that keeps no account is not settled on a "not found".
// 12. **A card form that is over and cannot be read is told to Restro's team** (#1294): once, by the
//    check, not before its bound, and the check goes on trying. One that reads is told to nobody.
import { randomUUID } from 'node:crypto'

import {
  DEFAULT_ORDERING_SETTINGS,
  newId,
  type PaymentJob,
  type PaymentProvider,
  type PaymentRefusalCode,
  providerRef,
  type VenueId,
} from '@restro/core'
import {
  prepareModules,
  prepareOpenedModules,
  prepareTenant,
  prepareVenue,
} from '@restro/core/prepare-venue'
import {
  applyService,
  PAYMENT_STUCK_MS,
  type ServiceCommand,
  type ServiceContext,
  SONG_RECONCILE_BEFORE_MS,
  SONG_TAKE_AFTER_MS,
} from '@restro/core/service'
import { createPool, type DbPool } from '@restro/db'
import {
  createSimPayProvider,
  SIM_PAY_KIND,
  ManualClock as SimPayClock,
  SimPayEngine,
} from '@restro/sim-pay'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { openHoursAround } from '../../../packages/core/src/testing/open-hours'
import { deliverAlerts } from '../src/alerts/deliver'
import type { TelegramClient } from '../src/alerts/telegram'
import { PaymentBreakers } from '../src/jobs/payment-breaker'
import { RELEASE_READ_BACK_SECONDS, recoverPayments } from '../src/jobs/payment-recovery'
import {
  checkPayment,
  type PaymentJobDeps,
  PaymentStepRetry,
  preparePayment,
} from '../src/jobs/payments'
import { releaseExpiredSongs, unsweptSongNights } from '../src/jobs/song-nights'
import type { JobQueue } from '../src/jobs/types'
import { createLogger } from '../src/logger'
import { accessWatch } from './access-watch'
import { captureStops, duringTheHold } from './capture-stopped'
import {
  allowSlowSetup,
  createTestDatabase,
  hasDatabase,
  roleRowsBy,
  type TestDatabase,
  testSlug,
  withOwnerClient,
} from './database'
import { namingCalls, notEndedOf, requestIdsOf } from './payment-trace'
import { removedAccess } from './removed-access'
import { STOPPED_BY, stopCauses } from './stop-cause'
import { watchedProvider } from './watched-provider'

allowSlowSetup()

/**
 * The day end of the file's venues, chosen once: well away from the clock the file starts at, so a
 * night does not end under a test (#1495).
 */
const DAY_ENDS_AT = openHoursAround(new Date(), 'Europe/Sofia').serviceDayEndsAt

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
  const watch = accessWatch(
    (sql, values) => query(sql, values),
    () => venueId,
  )
  const deps = (): PaymentJobDeps => ({
    ...watch.deps(),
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
  const causesOf = stopCauses(query)
  const notEnded = notEndedOf(query)
  const requestIds = requestIdsOf(query)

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

  const worker = (): ServiceContext => ({
    tenantId,
    venueId,
    origin: 'worker',
    actor: { kind: 'system' },
    jobId: `worker-${randomUUID()}`,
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
        seenMinor: PRICE_MINOR,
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

  afterEach(async () => {
    engine.clearFaults()
    sent.length = 0
    await watch.fresh()
  })

  /** Connects the venue `venueId` names to the provider, and opens its evening for requests. */
  async function openEvening() {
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
    await query('update restro.venues set service_day_ends_at = $2 where id = $1', [
      venueId,
      DAY_ENDS_AT,
    ])
    // A venue starts with no access to song requests (D155, D210): it is given, then switched on.
    await prepareOpenedModules(pool, tenantId, { venueId, opened: { song_requests: true } })
    await prepareModules(pool, tenantId, { venueId, modules: { song_requests: true } })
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
  }

  beforeAll(async () => {
    db = await createTestDatabase()
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-song-tests', max: 4 })
    await prepareTenant(pool, { tenantId, name: 'Song club' })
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
      [`mb-${ownerId}`, tenantId, ownerId, 'member'],
    )
    await roleRowsBy(query, tenantId).holdEverywhere(ownerId, 'owner')
    log = await createLogger({
      level: 'debug',
      pretty: false,
      destination: { write: (line: string) => void logged.push(line) },
    })
    const venue = await prepareVenue(pool, tenantId, {
      name: 'Клуб Нощ',
      slug: testSlug('songs'),
    })
    venueId = venue.id as VenueId
    await openEvening()
    const [opened] = await query<{ day: string }>(
      'select service_date::text as day from restro.song_nights',
    )
    night = opened?.day as string
    expect(night).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })

  afterAll(async () => {
    if (pool !== undefined) {
      await query('delete from restro.payment_accounts where tenant_id = $1', [tenantId])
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
        seenMinor: PRICE_MINOR,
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

  describe('a song’s hold Restro will never charge: its capture stopped (#1290)', () => {
    const {
      asWorker,
      stop,
      attempt,
      records,
      pausePaying,
      liftPaying,
      readAccount,
      atTheSameMoment,
    } = captureStops({
      pool: () => pool,
      venue: () => ({ tenantId, venueId }),
      ownerUrl: () => db.ownerUrl,
    })

    it('played: nothing is captured, and the hold is let go as after a refused capture', async () => {
      const { requestId, paymentId, ref } = await held('Capture stopped')
      expect(await stop(paymentId)).toMatchObject({
        status: 'accepted',
        details: { changed: true },
      })
      await markedPlayed(requestId)
      const { provider: watched, captured } = watchedProvider(provider, {})
      expect(
        await preparePayment(env(), target(paymentId), {
          ...deps(),
          providers: new Map([[SIM_PAY_KIND, watched]]),
        }),
      ).toEqual({ kind: 'at', state: 'released' })
      expect(captured).toEqual([])
      expect(await stored(paymentId)).toMatchObject({
        state: 'released',
        reason: 'paying_unavailable',
        captured_minor: null,
      })
      const after = await steps(paymentId)
      expect(after.filter((step) => step.startsWith('capture:'))).toEqual([])
      expect(after.slice(-2)).toEqual(['release:attempting', 'release:done'])
      expect(engine.paymentsOf(providerRef(accountRef), paymentId as never)).toEqual([
        expect.objectContaining({ ref, status: 'released' }),
      ])
      expect(await alertsOf(paymentId)).toEqual([])
    })

    it('is refused while the capture has no answer', async () => {
      const { paymentId } = await held('Capture asked')
      expect(await attempt(paymentId)).toMatchObject({ status: 'accepted' })
      expect(await stop(paymentId)).toMatchObject({
        status: 'refused',
        code: 'capture_unanswered',
      })
      expect(await records(paymentId)).toBe(0)
    })

    // Paying stops at the venue: an outage's pause, or the provider restricting the account.
    describe('paying stops while a song’s card is held', () => {
      const STOPS = [
        ['an outage’s pause', pausePaying, liftPaying, STOPPED_BY.outage],
        [
          'the account restricted',
          () => readAccount(accountRef, false),
          () => readAccount(accountRef, true),
          STOPPED_BY.restriction,
        ],
      ] as const
      const accountIs = (paused: boolean) =>
        query(
          `update restro.payment_accounts
              set state = 'connected', paying_paused_at = case when $2 then now() end,
                  checks = jsonb_set(checks - 'lostReason', '{cardPayments}', 'true'),
                  breaker = '{}'::jsonb
            where venue_id = $1`,
          [venueId, paused],
        )
      afterEach(() => accountIs(false))
      const captureSteps = async (paymentId: string) =>
        (await steps(paymentId)).filter((step) => step.startsWith('capture:'))
      /** The recovery's pass long after, then whatever jobs it queued for the payment. */
      async function everyJob(paymentId: string) {
        const { provider: watched, captured } = watchedProvider(provider, {})
        const watching = { ...deps(), providers: new Map([[SIM_PAY_KIND, watched]]) }
        const run = async (job: typeof preparePayment) => {
          try {
            await job(env(), target(paymentId), watching)
          } catch (error) {
            if (!(error instanceof PaymentStepRetry)) throw error
          }
        }
        for (let pass = 0; pass < 3; pass += 1) {
          await untouchedFor(paymentId, 3)
          sent.length = 0
          await recover()
          const names = sent
            .filter((job) => (job.data as { paymentId?: string }).paymentId === paymentId)
            .map((job) => job.name)
          if (names.includes('payment-check')) await run(checkPayment)
          if (names.includes('payment-prepare')) await run(preparePayment)
        }
        return captured
      }
      /** The hold let go with nothing taken; the guest's request follows the money that left it. */
      async function letGo(paymentId: string) {
        expect(await stored(paymentId)).toMatchObject({
          state: 'released',
          reason: 'paying_unavailable',
          captured_minor: null,
        })
        expect(await captureSteps(paymentId)).toEqual([])
        expect(engine.paymentsOf(providerRef(accountRef), paymentId as never)).toEqual([
          expect.objectContaining({ status: 'released' }),
        ])
        expect(await alertsOf(paymentId)).toEqual([])
      }

      // A song still waiting ends with its money; one the DJ has stays with them (D207).
      it.each(
        STOPS.flatMap(([stop, stopPaying]) => [
          [stop, 'still waiting', 'waiting', 'released', stopPaying] as const,
          [stop, 'with the DJ', 'with_dj', 'with_dj', stopPaying] as const,
        ]),
      )(
        '%s, %s, not played yet: recorded, and let go by the recovery with paying still stopped',
        async (stop, _, before, after, stopPaying) => {
          const { requestId, paymentId } = await held(`${before} ${stop}`)
          // Which of the two a song is depends on the room in the DJ's set, so it is said here.
          await query('update restro.song_requests set status = $2 where id = $1', [
            requestId,
            before,
          ])
          expect(await stopPaying()).toMatchObject({ status: 'accepted' })
          expect(await records(paymentId)).toBe(1)
          expect(await everyJob(paymentId)).toEqual([])
          await letGo(paymentId)
          expect(await request(requestId)).toMatchObject({ status: after })
        },
      )

      it.each(STOPS)(
        '%s, not played yet, then lifted and played: never captured',
        async (_, stopPaying, back, cause) => {
          const { requestId, paymentId } = await held(`Lifted ${_}`)
          await stopPaying()
          expect(await records(paymentId)).toBe(1)
          expect(await back()).toMatchObject({ status: 'accepted' })
          await markedPlayed(requestId)
          expect(await everyJob(paymentId)).toEqual([])
          await letGo(paymentId)
          expect(await causesOf(paymentId)).toEqual([`song_request.money > ${cause}`])
        },
      )

      it.each(STOPS)(
        '%s with the capture due: never captured, before it lifts or after',
        async (_, stopPaying, back) => {
          const { requestId, paymentId } = await held(`Due ${_}`)
          await markedPlayed(requestId)
          await stopPaying()
          expect(await records(paymentId)).toBe(1)
          expect(await back()).toMatchObject({ status: 'accepted' })
          expect(await everyJob(paymentId)).toEqual([])
          await letGo(paymentId)
        },
      )

      it('its capture unanswered: nothing is recorded, and the song is charged once', async () => {
        const { requestId, paymentId } = await held('Paused unanswered')
        await markedPlayed(requestId)
        const moved = engine.movedMinor(providerRef(accountRef))
        engine.fault('capture', { kind: 'land_then_timeout' })
        const { provider: unread } = watchedProvider(provider, { before: () => engine.failReads() })
        await preparePayment(env(), target(paymentId), {
          ...deps(),
          providers: new Map([[SIM_PAY_KIND, unread]]),
        }).catch((error) => {
          if (!(error instanceof PaymentStepRetry)) throw error
        })
        await pausePaying()
        expect(await records(paymentId)).toBe(0)
        engine.clearFaults()
        expect(await everyJob(paymentId)).toEqual([])
        await liftPaying()
        expect(await everyJob(paymentId)).toEqual([])
        expect(await stored(paymentId)).toMatchObject({ state: 'captured', captured_minor: '500' })
        expect(engine.movedMinor(providerRef(accountRef)) - moved).toBe(500)
        expect(await request(requestId)).toMatchObject({ status: 'played' })
        expect(await records(paymentId)).toBe(0)
        expect(await alertsOf(paymentId)).toEqual([])
      })

      const releaseSteps = async (paymentId: string) =>
        (await steps(paymentId)).filter((step) => step.startsWith('release:'))
      /** A played song whose capture never reached the provider, and paying stopped after it. */
      async function captureLost(title: string) {
        const { requestId, paymentId } = await held(title)
        await markedPlayed(requestId)
        engine.fault('capture', { kind: 'timeout_before' })
        const { provider: unread } = watchedProvider(provider, { before: () => engine.failReads() })
        await runOnce(paymentId, unread)
        await pausePaying()
        expect(await records(paymentId)).toBe(0)
        engine.clearFaults()
        return { requestId, paymentId }
      }
      async function runOnce(paymentId: string, paidWith: PaymentProvider = provider) {
        await preparePayment(env(), target(paymentId), {
          ...deps(),
          providers: new Map([[SIM_PAY_KIND, paidWith]]),
        }).catch((error) => {
          if (!(error instanceof PaymentStepRetry)) throw error
        })
      }

      it('its capture never landed: let go at the provider first, recorded after, never charged', async () => {
        const moved = engine.movedMinor(providerRef(accountRef))
        const { requestId, paymentId } = await captureLost('Paused and lost')
        const before = await request(requestId)
        expect(await everyJob(paymentId)).toEqual([])
        expect(await records(paymentId)).toBe(1)
        expect(await liftPaying()).toMatchObject({ status: 'accepted' })
        expect(await everyJob(paymentId)).toEqual([])
        expect(await stored(paymentId)).toMatchObject({
          state: 'released',
          reason: 'paying_unavailable',
          captured_minor: null,
        })
        expect(engine.paymentsOf(providerRef(accountRef), paymentId as never)).toEqual([
          expect.objectContaining({ status: 'released' }),
        ])
        expect(engine.movedMinor(providerRef(accountRef)) - moved).toBe(0)
        // Played already: the request keeps its place, and nobody is told of money that never moved.
        expect(await request(requestId)).toMatchObject({ status: before?.status })
        expect(await alertsOf(paymentId)).toEqual([])
      })

      it.each([
        ['refused for access', { kind: 'refuse', code: 'access_lost' }],
        ['not answered', { kind: 'timeout_before' }],
      ] as const)(
        'its capture never landed and the release is %s: nothing is recorded, and it is tried again later',
        async (_, fault) => {
          const { paymentId } = await captureLost(`Paused, release ${_}`)
          engine.fault('release', fault)
          await runOnce(paymentId)
          const tried = await releaseSteps(paymentId)
          expect(tried.filter((step) => step === 'release:attempting')).toHaveLength(1)
          // Another run right after sends nothing more.
          await runOnce(paymentId)
          expect(await releaseSteps(paymentId)).toEqual(tried)
          expect(await records(paymentId)).toBe(0)
          expect(await stored(paymentId)).toMatchObject({ state: 'held', captured_minor: null })
          expect(await alertsOf(paymentId)).toEqual([])
          expect(await everyJob(paymentId)).toEqual([])
          expect(await records(paymentId)).toBe(1)
          expect(await stored(paymentId)).toMatchObject({
            state: 'released',
            reason: 'paying_unavailable',
            captured_minor: null,
          })
        },
      )

      it('its capture never landed and the hold cannot be released: read back until it is gone', async () => {
        const moved = engine.movedMinor(providerRef(accountRef))
        const { paymentId } = await captureLost('Paused, not releasable')
        engine.fault('release', { kind: 'refuse', code: 'not_supported' })
        await runOnce(paymentId)
        // The card's own refusal: not sent again, as for a table's payment. Nothing is said yet.
        const tried = await releaseSteps(paymentId)
        expect(await everyJob(paymentId)).toEqual([])
        expect(await releaseSteps(paymentId)).toEqual(tried)
        expect(await records(paymentId)).toBe(0)
        expect(await stored(paymentId)).toMatchObject({ state: 'held', captured_minor: null })
        payClock.advance(8 * 24 * 60 * 60_000)
        expect(await everyJob(paymentId)).toEqual([])
        expect(await records(paymentId)).toBe(1)
        expect(await stored(paymentId)).toMatchObject({ state: 'released', captured_minor: null })
        expect(engine.movedMinor(providerRef(accountRef)) - moved).toBe(0)
      })

      it('between the worker’s last look and its attempt: the record instead of a charge', async () => {
        const { requestId, paymentId } = await held('Paused at the attempt')
        await markedPlayed(requestId)
        // Paying stopped with nothing recorded, as when the pause met another payment's command.
        await accountIs(true)
        expect(await records(paymentId)).toBe(0)
        expect(await attempt(paymentId)).toMatchObject({
          status: 'refused',
          code: 'paying_stopped',
        })
        expect(await everyJob(paymentId)).toEqual([])
        expect(await records(paymentId)).toBe(1)
        await letGo(paymentId)
      })

      it.each(['the attempt first', 'the pause first'])(
        'the attempt and the pause at the same moment, %s: one of them stands',
        async (order) => {
          const { paymentId } = await held(`Same moment ${order}`)
          const attemptFirst = order === 'the attempt first'
          const answers = await atTheSameMoment(
            paymentId,
            attemptFirst ? attempt : pausePaying,
            attemptFirst ? pausePaying : attempt,
          )
          expect(answers.map((answer) => answer.status)).toEqual(
            attemptFirst ? ['accepted', 'accepted'] : ['accepted', 'refused'],
          )
          expect(await records(paymentId)).toBe(attemptFirst ? 0 : 1)
          expect(await captureSteps(paymentId)).toEqual(attemptFirst ? ['capture:attempting'] : [])
        },
      )

      // The ending for a removed account locks the payment, then reads the account; the pause locks
      // the account, then the payment. (A table's two meet at the table's order before that.)
      it('the ending for a removed account and the pause at the same moment: neither blocks the other', async () => {
        const { paymentId } = await held('Ending and pause')
        const [ending, pause] = await atTheSameMoment(
          paymentId,
          (id) => asWorker({ type: 'songs.account_gone', paymentId: id }),
          pausePaying,
        )
        expect(ending).toMatchObject({
          status: 'accepted',
          details: { changed: false, notEnded: 'account_not_removed' },
        })
        expect(pause).toMatchObject({ status: 'accepted' })
        expect(await records(paymentId)).toBe(1)
      })

      it('the card held after paying stopped: recorded with the hold, and let go', async () => {
        const { paymentId } = await asked('Held while stopped')
        await preparePayment(env(), target(paymentId), deps())
        engine.guest.pay(providerRef((await stored(paymentId))?.provider_payment_ref ?? ''))
        await accountIs(true)
        sent.length = 0
        await checkPayment(env(), target(paymentId), deps())
        expect(await stored(paymentId)).toMatchObject({ state: 'held' })
        expect(await records(paymentId)).toBe(1)
        // Let go now, not at the recovery's pass.
        expect(sent.map((job) => job.name)).toContain('payment-prepare')
        await accountIs(false)
        expect(await everyJob(paymentId)).toEqual([])
        await letGo(paymentId)
      })

      it('between the hold’s call and its answer: no card form, and the hold is let go', async () => {
        const { paymentId } = await asked('Hold on its way')
        const answers: unknown[] = []
        await preparePayment(env(), target(paymentId), {
          ...deps(),
          providers: new Map([
            [
              SIM_PAY_KIND,
              duringTheHold(provider, async (made) => {
                await pausePaying()
                // What the worker records next: core opens no form, not even for a moment.
                answers.push(await asWorker({ type: 'songs.hold_created', paymentId, ...made }))
              }),
            ],
          ]),
        })
        expect(answers).toMatchObject([{ status: 'accepted', details: { state: 'cancelling' } }])
        expect(await records(paymentId)).toBe(1)
        expect((await stored(paymentId))?.form_values).toBeNull()
        expect(await everyJob(paymentId)).toEqual([])
        expect((await stored(paymentId))?.form_values).toBeNull()
        await letGo(paymentId)
      })

      it('recorded before its form was made: no card form opens once paying is back', async () => {
        const { paymentId } = await asked('Recorded before the form')
        await pausePaying()
        expect(await records(paymentId)).toBe(1)
        await liftPaying()
        await preparePayment(env(), target(paymentId), deps())
        expect(await stored(paymentId)).toMatchObject({
          state: 'released',
          reason: 'paying_unavailable',
          form_values: null,
        })
        expect(engine.paymentsOf(providerRef(accountRef), paymentId as never)).toEqual([])
      })

      it('the card form open when paying stopped: closed, and a card paid into it let go', async () => {
        const { paymentId } = await asked('Form open')
        await preparePayment(env(), target(paymentId), deps())
        await pausePaying()
        expect(await records(paymentId)).toBe(1)
        await liftPaying()
        engine.guest.pay(providerRef((await stored(paymentId))?.provider_payment_ref ?? ''))
        expect(await everyJob(paymentId)).toEqual([])
        await letGo(paymentId)
      })
    })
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

    // The venue is closed today: its one open weekday is three days after today in UTC, which no
    // time zone is within a day of. The team is told all the same, once the five minutes that make
    // a burst one message are over (#1332).
    const openDay = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][
      (new Date().getUTCDay() + 3) % 7
    ] as string
    const setOrdering = (ordering: unknown) =>
      query(
        `update restro.venues set settings = settings || jsonb_build_object('ordering', $2::jsonb)
          where id = $1`,
        [venueId, JSON.stringify(ordering)],
      )
    await setOrdering({
      ...DEFAULT_ORDERING_SETTINGS,
      serviceHours: {
        ...DEFAULT_ORDERING_SETTINGS.serviceHours,
        [openDay]: { opens: '20:00', lastOrders: '04:00', closes: '05:00' },
      },
    })
    const toTeam: string[] = []
    const passAfter = (minutes: number) =>
      deliverAlerts({
        pool,
        log: { warn: () => undefined, error: () => undefined },
        now: () => new Date(Date.now() + minutes * 60_000),
        push: null,
        telegram: {
          sendMessage: async (chatId: string, text: string) => {
            toTeam.push(text)
            return { chatId, messageId: toTeam.length }
          },
        } as unknown as TelegramClient,
        teamChatId: '-100999',
        retryAfter: new Map(),
      })
    const lost = /a song request was lost|музикална заявка се загуби/
    await passAfter(4)
    expect(toTeam.filter((text) => lost.test(text))).toEqual([])
    await passAfter(6)
    await passAfter(70)
    await setOrdering(DEFAULT_ORDERING_SETTINGS)
    expect(toTeam.filter((text) => lost.test(text))).toHaveLength(1)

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
  /** One recovery pass, and what it did. */
  const recover = async () =>
    await recoverPayments({ pool, log, now: () => new Date(), queue }, deps())
  /** What the team was told about one payment, open or done, by code. */
  const codesOf = async (paymentId: string) =>
    (await alertsOf(paymentId)).map((alert) => (alert.details as { code: string }).code).sort()
  const closeAlerts = (paymentId: string) =>
    query(
      `update restro.alerts set done_at = now(), done_by = 'system'
        where subject_id = $1 and done_at is null`,
      [paymentId],
    )
  const mark = (requestId: string) =>
    apply({ type: 'songs.mark_played', songRequestId: requestId } as ServiceCommand)
  /** Puts the mark this long ago, on the database's own clock. */
  const markedAgo = (requestId: string, ms: number) =>
    query(
      `update restro.song_requests
          set marked_at = clock_timestamp() - make_interval(secs => $2::float8 / 1000)
        where id = $1`,
      [requestId, ms],
    )

  /** The payments one recovery pass queued a prepare for, with when. */
  const preparedBy = async () => {
    sent.length = 0
    await recover()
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
        seenMinor: PRICE_MINOR,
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

  it('tells Restro’s team once when a release has waited 30 minutes for access (#1290)', async () => {
    const { paymentId } = await atTheForm('Access refused')
    await formTimeOver(paymentId)
    await checkPayment(env(), target(paymentId), deps())
    const waited = async (minutes: number) => {
      await query(
        `update restro.payment_steps set at = at - make_interval(mins => $2) where payment_id = $1`,
        [paymentId, minutes],
      )
      engine.fault('release', { kind: 'refuse', code: 'access_lost' })
      expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
        kind: 'at',
        state: 'cancelling',
      })
      return query<{ kind: string; details: Record<string, unknown> }>(
        `select kind, details from restro.alerts where subject_id = $1 and audience = 'restro'`,
        [paymentId],
      )
    }
    expect(await waited(0)).toEqual([])
    expect(await waited(29)).toEqual([])
    const told = [
      {
        kind: 'payment_access_waiting',
        details: expect.objectContaining({
          paymentId,
          providerKind: SIM_PAY_KIND,
          step: 'release',
        }),
      },
    ]
    expect(await waited(2)).toEqual(told)
    expect(await waited(2)).toEqual(told)

    engine.clearFaults()
    expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'released',
    })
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
    const other = await prepareVenue(pool, tenantId, {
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

  // --- A payment no guest's row names any more (#1233) ------------------------------------------
  //
  // A guest has one row behind a request, so asking again puts the new payment on it, and nothing
  // names the first one but the payment's own request. Nobody wants that money: it is let go at the
  // provider before anything says so, and never taken.
  describe('a payment its guest asked again over (#1233)', () => {
    const settle = async (paymentId: string) =>
      await preparePayment(env(), target(paymentId), deps())
    const captureSteps = async (paymentId: string) =>
      (await steps(paymentId)).filter((step) => step.startsWith('capture'))

    /** A song that waits behind the DJ's set, asked for and paid by one guest. */
    async function waitingSong(title: string) {
      await held(`Ahead of ${title}`)
      const first = await held(title)
      expect(await request(first.requestId), title).toMatchObject({ status: 'waiting' })
      return first
    }
    /** Another guest at the same song: their own taps, and the payment each one opened. */
    function guestAt(requestId: string) {
      const sessionHash = randomUUID().replaceAll('-', '').padEnd(64, 'b')
      const joins = async () => {
        const { result } = await applyService(
          pool,
          {
            type: 'song_request.support',
            seenMinor: PRICE_MINOR,
            actionId: randomUUID(),
            sessionHash,
            songRequestId: requestId,
            handleHash: randomUUID().replaceAll('-', '').padEnd(64, 'c'),
          } as unknown as ServiceCommand,
          guest(),
        )
        return result
      }
      return {
        joins,
        async asks(): Promise<string> {
          const result = await joins()
          expect(result.status, JSON.stringify(result)).toBe('accepted')
          const [row] = await query<{ payment_id: string }>(
            `select payment_id from restro.song_supports
              where song_request_id = $1 and guest_session_hash = $2`,
            [requestId, sessionHash],
          )
          return row?.payment_id as string
        },
        takesBack: () =>
          apply(
            {
              type: 'song_request.withdraw',
              sessionHash,
              songRequestId: requestId,
            } as unknown as ServiceCommand,
            guest(),
          ),
      }
    }
    /** The card form of this payment is open at the provider. */
    async function formOpen(paymentId: string) {
      expect(await settle(paymentId)).toEqual({ kind: 'at', state: 'awaiting_guest' })
      return providerRef((await stored(paymentId))?.provider_payment_ref ?? '')
    }
    async function holdStands(paymentId: string) {
      const ref = await formOpen(paymentId)
      engine.guest.pay(ref)
      expect(await checkPayment(env(), target(paymentId), deps())).toEqual({
        kind: 'at',
        state: 'held',
      })
      return ref
    }
    /** Let go at the provider, and only then written down; nothing taken and no refund. */
    async function letGo(paymentId: string, ref: ReturnType<typeof providerRef>) {
      expect(await atProvider(ref)).toMatchObject({
        status: 'released',
        heldMinor: 0,
        capturedMinor: 0,
      })
      expect(await stored(paymentId)).toMatchObject({ state: 'released', captured_minor: null })
      expect((await releaseSteps(paymentId)).at(-1)).toBe('release:done')
      expect(await captureSteps(paymentId)).toEqual([])
    }

    it('cancels the first payment at the provider when its card form was still open', async () => {
      const { requestId } = await waitingSong('Asked again, form open')
      const ana = guestAt(requestId)
      const first = await ana.asks()
      const ref = await formOpen(first)
      await ana.takesBack()
      sent.length = 0
      const second = await ana.asks()
      expect(second).not.toBe(first)

      expect(await settle(first)).toEqual({ kind: 'at', state: 'released' })
      await letGo(first, ref)
      expect(await stored(first)).toMatchObject({ reason: 'guest_withdrew', form_values: null })
      // The bank can no longer freeze anything on it, and the second ask stands as any other does.
      await holdStands(second)
      expect(await request(requestId)).toMatchObject({ status: 'waiting' })
    })

    it('lets go of money already held when its release was still to come', async () => {
      const { requestId } = await waitingSong('Asked again, held')
      const ana = guestAt(requestId)
      const first = await ana.asks()
      const ref = await holdStands(first)
      await ana.takesBack()
      const second = await ana.asks()

      expect(await settle(first)).toEqual({ kind: 'at', state: 'released' })
      await letGo(first, ref)
      expect(await stored(first)).toMatchObject({ reason: 'guest_withdrew' })
      expect(await stored(second)).toMatchObject({ state: 'priced' })
    })

    it('lets go of a bank approval that arrives after the second ask, and never holds it', async () => {
      const { requestId } = await waitingSong('Approved after the second ask')
      const ana = guestAt(requestId)
      const first = await ana.asks()
      const ref = await formOpen(first)
      await ana.takesBack()
      await ana.asks()
      engine.guest.pay(ref)

      // What the provider's notice queues: a look at the payment.
      expect(await checkPayment(env(), target(first), deps())).toEqual({
        kind: 'at',
        state: 'cancelling',
      })
      expect((await moneyLog(first)).map((entry) => entry.to_state)).not.toContain('held')
      expect(await settle(first)).toEqual({ kind: 'at', state: 'released' })
      await letGo(first, ref)
    })

    it('lets each of several earlier payments go when the guest asks again and again', async () => {
      const { requestId } = await waitingSong('Asked four times')
      const ana = guestAt(requestId)
      const earlier: { id: string; ref: ReturnType<typeof providerRef> }[] = []
      for (let turn = 0; turn < 3; turn += 1) {
        const id = await ana.asks()
        earlier.push({ id, ref: turn === 1 ? await holdStands(id) : await formOpen(id) })
        await ana.takesBack()
      }
      const last = await ana.asks()
      for (const { id, ref } of earlier) {
        expect(await settle(id)).toEqual({ kind: 'at', state: 'released' })
        await letGo(id, ref)
      }
      await holdStands(last)
    })

    // Neither the ask nor the hold's own call had reached the provider: nothing may be made for it.
    it('asks the provider for no hold where the guest had already asked again', async () => {
      const { requestId } = await waitingSong('Asked again before the hold')
      const ana = guestAt(requestId)
      const first = await ana.asks()
      await ana.takesBack()
      await ana.asks()
      expect(await settle(first)).toEqual({ kind: 'at', state: 'released' })
      expect(await steps(first)).toEqual([])
      expect(engine.paymentsOf(providerRef(accountRef), first as never)).toEqual([])
    })

    it('finds and lets go a hold whose own call had no answer', async () => {
      const { requestId } = await waitingSong('Asked again, unanswered')
      const ana = guestAt(requestId)
      const first = await ana.asks()
      engine.fault('createHold', { kind: 'land_then_timeout' })
      engine.failReads()
      await expect(settle(first)).rejects.toThrow()
      engine.clearFaults()
      await ana.takesBack()
      await ana.asks()
      expect(await settle(first)).toEqual({ kind: 'at', state: 'released' })
      const [made] = engine.paymentsOf(providerRef(accountRef), first as never)
      expect(made).toMatchObject({ status: 'released', heldMinor: 0 })
      expect(await stored(first)).toMatchObject({ state: 'released' })
    })

    // The guest reads that their payment was not completed, so the song is theirs to ask for again
    // at once; the first payment is let go all the same.
    it('takes a new ask while the first payment is being cancelled, and still cancels it', async () => {
      const { requestId } = await waitingSong('Asked again, cancelling')
      const ana = guestAt(requestId)
      const first = await ana.asks()
      const ref = await formOpen(first)
      expect(await ana.joins()).toMatchObject({ status: 'refused', code: 'already_supporting' })
      await formTimeOver(first)
      await checkPayment(env(), target(first), deps())
      expect(await stored(first)).toMatchObject({ state: 'cancelling' })

      const second = await ana.asks()
      expect(second).not.toBe(first)
      expect(await settle(first)).toEqual({ kind: 'at', state: 'released' })
      await letGo(first, ref)
      expect(await stored(first)).toMatchObject({ reason: 'card_not_completed' })
      await holdStands(second)
      // One guest, one place: they are counted once, whatever they paid with.
      const [row] = await query<{ supporters: number }>(
        'select supporters from restro.song_requests where id = $1',
        [requestId],
      )
      expect(row?.supporters).toBe(2)
    })

    it('never takes it when the song is played, and takes the second ask’s money', async () => {
      const { requestId, paymentId: borisId } = await waitingSong('Asked again, then played')
      const ana = guestAt(requestId)
      const first = await ana.asks()
      const ref = await holdStands(first)
      await ana.takesBack()
      const second = await ana.asks()
      await holdStands(second)
      await markedPlayed(requestId)

      for (const id of [first, second, borisId]) await settle(id)
      await letGo(first, ref)
      expect(await stored(second)).toMatchObject({ state: 'captured' })
      expect(await stored(borisId)).toMatchObject({ state: 'captured' })
    })

    it('writes down no capture of it, and tells Restro’s team where the provider shows one', async () => {
      const { requestId } = await waitingSong('Asked again, taken elsewhere')
      const ana = guestAt(requestId)
      const first = await ana.asks()
      const ref = await holdStands(first)
      await ana.takesBack()
      await ana.asks()
      await provider.capture({
        accountRef: providerRef(accountRef),
        paymentRef: ref,
        amountMinor: PRICE_MINOR,
        idempotencyKey: `dashboard:${first}`,
      })
      await checkPayment(env(), target(first), deps())
      expect(await stored(first)).toMatchObject({ state: 'held', captured_minor: null })
      expect(await alertsOf(first)).toEqual([
        expect.objectContaining({ kind: 'payment_stuck', audience: 'restro' }),
      ])
    })

    it.each(['form open', 'held'])(
      'is taken on by the recovery when its own job was lost (%s)',
      async (at) => {
        const { requestId } = await waitingSong(`Asked again, job lost, ${at}`)
        const ana = guestAt(requestId)
        const first = await ana.asks()
        const ref = at === 'held' ? await holdStands(first) : await formOpen(first)
        await ana.takesBack()
        await ana.asks()
        await untouchedFor(first, 2)
        sent.length = 0
        await recoverPayments({ pool, log, now: () => new Date(), queue }, deps())
        const queued = sent
          .filter((job) => (job.data as { paymentId?: string }).paymentId === first)
          .map((job) => job.name)
        expect(queued).toEqual([at === 'held' ? 'payment-prepare' : 'payment-check'])
        if (at !== 'held') await checkPayment(env(), target(first), deps())
        await settle(first)
        await letGo(first, ref)
      },
    )
  })

  // A bank's approval for another amount or in another currency is no hold of ours, but it freezes
  // money all the same (#1213, #1233): when the form's time is over it is cancelled like any other.
  it.each([
    ['amount', { amountMinor: PRICE_MINOR + 100, heldMinor: PRICE_MINOR + 100 }],
    ['currency', { currency: 'USD' }],
  ])(
    'cancels a hold with the wrong %s at the provider before it is written released',
    async (_what, wrong) => {
      const { requestId, paymentId, ref } = await atTheForm(`Wrong hold, ${_what}`)
      engine.guest.pay(ref)
      const reading = await atProvider(ref)
      const misread: PaymentJobDeps = {
        ...deps(),
        providers: new Map<string, PaymentProvider>([
          [
            SIM_PAY_KIND,
            {
              ...provider,
              readPayment: async () => ({
                complete: true,
                value: { ...reading, ...wrong } as typeof reading,
              }),
            },
          ],
        ]),
      }
      // While the form has time it is no hold of this request's, and nothing is written down.
      expect(await checkPayment(env(), target(paymentId), misread)).toEqual({
        kind: 'at',
        state: 'awaiting_guest',
      })
      await formTimeOver(paymentId)
      expect(await checkPayment(env(), target(paymentId), misread)).toEqual({
        kind: 'at',
        state: 'cancelling',
      })
      expect(await atProvider(ref)).toMatchObject({ status: 'held' })
      expect((await moneyLog(paymentId)).map((entry) => entry.to_state)).not.toContain('held')
      await cancelledAndClosed(requestId, paymentId, ref)
    },
  )

  // --- A cancel that never succeeds (#1233) -----------------------------------------------------

  describe('a cancel the provider goes on refusing (#1233)', () => {
    const refusedAgain = async (paymentId: string) => {
      engine.fault('release', { kind: 'refuse' })
      await preparePayment(env(), target(paymentId), deps())
    }

    it('tells Restro’s team once when a card form’s payment stays open, and goes on trying', async () => {
      const { requestId, paymentId, ref } = await atTheForm('Cancel never lands')
      await formTimeOver(paymentId)
      await checkPayment(env(), target(paymentId), deps())
      await refusedAgain(paymentId)
      await untouchedFor(paymentId, 9)
      await recover()
      expect(await alertsOf(paymentId)).toEqual([])

      await untouchedFor(paymentId, 11)
      expect((await recover()).stuck).toBeGreaterThanOrEqual(1)
      const raised = await alertsOf(paymentId)
      expect(raised).toEqual([
        expect.objectContaining({ kind: 'payment_stuck', audience: 'restro', done_at: null }),
      ])
      // Codes and our own ids only (D189 point 8): no amount, nothing of the guest.
      expect(raised[0]?.details).toEqual({
        paymentId,
        songRequestId: requestId,
        state: 'cancelling',
        code: 'not_released',
        lastCall: 'release',
        lastAnswer: 'access_lost',
      })

      // Once per payment, a closed alert included, while the recovery goes on asking.
      expect(await preparedBy()).toContainEqual({ paymentId, after: RELEASE_READ_BACK_SECONDS })
      await query(
        `update restro.alerts set done_at = now(), done_by = 'system' where subject_id = $1`,
        [paymentId],
      )
      await refusedAgain(paymentId)
      await untouchedFor(paymentId, 30)
      await recover()
      expect(await alertsOf(paymentId)).toHaveLength(1)

      expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
        kind: 'at',
        state: 'released',
      })
      expect(await atProvider(ref)).toMatchObject({ status: 'released' })
    })

    it('tells them of a standing hold too, counted from when it was to be let go', async () => {
      const { requestId, paymentId } = await held('Release never lands')
      await untouchedFor(paymentId, 60)
      await apply({
        type: 'songs.mark_not_played',
        songRequestId: requestId,
        reason: 'not_my_set',
      } as unknown as ServiceCommand)
      await refusedAgain(paymentId)
      // An hour old, but only just to be let go.
      await recover()
      expect(await alertsOf(paymentId)).toEqual([])

      await query(
        `update restro.song_requests set settled_at = now() - interval '11 minutes' where id = $1`,
        [requestId],
      )
      await untouchedFor(paymentId, 60)
      await recover()
      await recover()
      expect(await alertsOf(paymentId)).toEqual([
        expect.objectContaining({
          kind: 'payment_stuck',
          audience: 'restro',
          details: {
            paymentId,
            songRequestId: requestId,
            state: 'held',
            code: 'not_released',
            lastCall: 'release',
            lastAnswer: 'access_lost',
          },
        }),
      ])
      expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
        kind: 'at',
        state: 'released',
      })
    })

    // The time is counted from the guest's own withdrawal, which the Log keeps for this very payment
    // whatever their row names by now.
    it.each(['took their ask back', 'asked again over it'])(
      'tells them of a hold still standing after its guest %s',
      async (what) => {
        // A song below the DJ's set, with somebody else behind it: it goes on without this guest.
        await held(`Ahead, ${what}`)
        const { requestId } = await held(`Release never lands, ${what}`)
        const session = randomUUID().replaceAll('-', '').padEnd(64, 'd')
        const joins = async () => {
          await apply(
            {
              type: 'song_request.support',
              seenMinor: PRICE_MINOR,
              actionId: randomUUID(),
              sessionHash: session,
              songRequestId: requestId,
              handleHash: randomUUID().replaceAll('-', '').padEnd(64, 'e'),
            } as unknown as ServiceCommand,
            guest(),
          )
          const [row] = await query<{ payment_id: string }>(
            `select payment_id from restro.song_supports
              where song_request_id = $1 and guest_session_hash = $2`,
            [requestId, session],
          )
          return row?.payment_id as string
        }
        const paymentId = await joins()
        await preparePayment(env(), target(paymentId), deps())
        engine.guest.pay(providerRef((await stored(paymentId))?.provider_payment_ref ?? ''))
        await checkPayment(env(), target(paymentId), deps())
        expect(await stored(paymentId)).toMatchObject({ state: 'held' })
        // It stood for an hour before that, which counts for nothing.
        await untouchedFor(paymentId, 60)
        await apply(
          {
            type: 'song_request.withdraw',
            sessionHash: session,
            songRequestId: requestId,
          } as unknown as ServiceCommand,
          guest(),
        )
        if (what === 'asked again over it') expect(await joins()).not.toBe(paymentId)
        await refusedAgain(paymentId)
        await untouchedFor(paymentId, 60)
        await recover()
        expect(await alertsOf(paymentId)).toEqual([])

        await query(
          `update restro.log_entries set at = now() - interval '11 minutes'
            where payment_id = $1 and song_request_id = $2 and reason = 'guest_withdrew'
              and kind = 'song_request.status'`,
          [paymentId, requestId],
        )
        await recover()
        await recover()
        expect((await alertsOf(paymentId)).map((alert) => alert.details)).toEqual([
          {
            paymentId,
            songRequestId: requestId,
            state: 'held',
            code: 'not_released',
            lastCall: 'release',
            lastAnswer: 'access_lost',
          },
        ])
        expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
          kind: 'at',
          state: 'released',
        })
      },
    )

    // Two different things may be wrong with one payment, and each is told (#1233): money that is not
    // let go, and money the provider took that no play-mark allows.
    it('tells them of money taken with no play-mark although the cancel’s alarm is open', async () => {
      const { paymentId, ref } = await atTheForm('Stuck, then taken')
      engine.guest.pay(ref)
      await formTimeOver(paymentId)
      await apply({ type: 'songs.hold_unknown', paymentId } as ServiceCommand, worker())
      await refusedAgain(paymentId)
      await untouchedFor(paymentId, 11)
      await recover()
      expect(await codesOf(paymentId)).toEqual(['not_released'])

      await provider.capture({
        accountRef: providerRef(accountRef),
        paymentRef: ref,
        amountMinor: PRICE_MINOR,
        idempotencyKey: `dashboard:${paymentId}`,
      })
      for (let pass = 0; pass < 2; pass += 1) {
        await preparePayment(env(), target(paymentId), deps()).catch(() => undefined)
      }
      expect(await codesOf(paymentId)).toEqual(['capture_not_due', 'not_released'])
    })

    it.each(['open', 'closed'])(
      'tells them a cancel never lands although another alarm on the payment is %s',
      async (earlier) => {
        const { requestId, paymentId } = await held(`Taken, then stuck, ${earlier}`)
        const taken = {
          type: 'songs.capture_hold',
          paymentId,
          capturedMinor: PRICE_MINOR,
        } as ServiceCommand
        const takes = async () => (await applyService(pool, taken, worker())).result
        expect(await takes()).toMatchObject({ status: 'refused', code: 'capture_not_due' })
        // One while it is open, as before.
        await takes()
        expect(await codesOf(paymentId)).toEqual(['capture_not_due'])
        if (earlier === 'closed') await closeAlerts(paymentId)

        await apply({
          type: 'songs.mark_not_played',
          songRequestId: requestId,
          reason: 'not_my_set',
        } as unknown as ServiceCommand)
        await refusedAgain(paymentId)
        await query(
          `update restro.song_requests set settled_at = now() - interval '11 minutes' where id = $1`,
          [requestId],
        )
        await untouchedFor(paymentId, 60)
        await recover()
        expect(await codesOf(paymentId)).toEqual(['capture_not_due', 'not_released'])

        // Its own code is told once per payment, closed or not; the other one again once closed.
        await closeAlerts(paymentId)
        await recover()
        expect(await codesOf(paymentId)).toEqual(['capture_not_due', 'not_released'])
        await takes()
        expect(await codesOf(paymentId)).toEqual([
          'capture_not_due',
          'capture_not_due',
          'not_released',
        ])
        await preparePayment(env(), target(paymentId), deps())
      },
    )

    it('says nothing of a hold that waits for the DJ, however long', async () => {
      const { requestId, paymentId } = await held('Waits for hours')
      await untouchedFor(paymentId, 60)
      await recover()
      expect(await alertsOf(paymentId)).toEqual([])
      await apply({
        type: 'songs.mark_not_played',
        songRequestId: requestId,
        reason: 'not_my_set',
      } as unknown as ServiceCommand)
      await preparePayment(env(), target(paymentId), deps())
    })
  })

  // --- The end of the DJ's undo minute (#1241) --------------------------------------------------

  describe('the money and the undo at the end of the minute (#1241)', () => {
    const undo = async (requestId: string) =>
      (
        await applyService(
          pool,
          { type: 'songs.undo_mark', songRequestId: requestId } as ServiceCommand,
          staff(),
        )
      ).result
    /** Holds the night's row, as another command of the night would, until `release`. */
    async function nightHeld() {
      const client = new pg.Client(db.ownerUrl)
      await client.connect()
      await client.query('begin')
      await client.query('select 1 from restro.song_nights where venue_id = $1 for update', [
        venueId,
      ])
      let open = true
      return async () => {
        if (!open) return
        open = false
        await client.query('commit')
        await client.end()
      }
    }
    /** Until this many commands stand waiting for a lock another one holds. */
    async function untilBlocked(commands: number) {
      const deadline = Date.now() + 10_000
      for (;;) {
        const [row] = await query<{ n: number }>(
          `select count(*)::int as n from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'`,
        )
        if ((row?.n ?? 0) >= commands) return
        if (Date.now() > deadline) throw new Error(`${commands} never waited for the night`)
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }

    it('takes nothing while an undo tapped inside the minute waits for the night', async () => {
      const { requestId, paymentId, ref } = await held('Undone at the last instant')
      await mark(requestId)
      const release = await nightHeld()
      try {
        const undoing = undo(requestId)
        undoing.catch(() => undefined)
        await untilBlocked(1)
        // The minute ends between the undo's beginning and the worker's look.
        await query(
          `update restro.song_requests
              set marked_at = (select min(xact_start) from pg_stat_activity
                                where datname = current_database() and wait_event_type = 'Lock')
                              - interval '59.95 seconds'
            where id = $1`,
          [requestId],
        )
        await new Promise((resolve) => setTimeout(resolve, 60))
        const taking = preparePayment(env(), target(paymentId), deps()).catch(() => null)
        // The worker's own look waits behind the undo for the same night, so the two do meet.
        await untilBlocked(2)
        await release()
        expect(await undoing).toMatchObject({ status: 'accepted' })
        await taking
      } finally {
        await release()
      }
      expect(await atProvider(ref)).toMatchObject({ status: 'held', capturedMinor: 0 })
      expect(await stored(paymentId)).toMatchObject({ state: 'held', captured_minor: null })
      expect((await steps(paymentId)).filter((step) => step.startsWith('capture'))).toEqual([])
      expect(await alertsOf(paymentId)).toEqual([])
    })

    it('goes by the database’s clock: a worker clock that runs ahead takes nothing', async () => {
      const { requestId, paymentId, ref } = await held('Worker clock ahead')
      await mark(requestId)
      const ahead = env(() => new Date(Date.now() + 5 * 60_000))
      expect(await preparePayment(ahead, target(paymentId), deps())).toEqual({
        kind: 'at',
        state: 'held',
      })
      expect(await atProvider(ref)).toMatchObject({ status: 'held', capturedMinor: 0 })
      expect(await undo(requestId)).toMatchObject({ status: 'accepted' })
    })

    it('takes the money some seconds after the minute, and not before', async () => {
      const { requestId, paymentId, ref } = await held('Taken a little later')
      await mark(requestId)
      await markedAgo(requestId, UNDO_MS + 2_000)
      sent.length = 0
      expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
        kind: 'at',
        state: 'held',
      })
      expect(await atProvider(ref)).toMatchObject({ status: 'held' })
      // Looked at again for the moment it may be taken, not left to the recovery.
      const [next] = sent.filter((job) => job.name === 'payment-prepare')
      expect(Number(next?.options.startAfter)).toBeGreaterThan(0)
      expect(Number(next?.options.startAfter)).toBeLessThanOrEqual(10)

      await markedAgo(requestId, SONG_TAKE_AFTER_MS)
      expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
        kind: 'at',
        state: 'captured',
      })
      expect(await atProvider(ref)).toMatchObject({
        status: 'captured',
        capturedMinor: PRICE_MINOR,
      })
    })

    // The last look is taken under the night's lock, so an undo that has the night is always seen.
    it('asks the provider for nothing while another command has the night', async () => {
      const { requestId, paymentId, ref } = await held('Night held at the end')
      await mark(requestId)
      await markedAgo(requestId, SONG_TAKE_AFTER_MS + 1_000)
      const release = await nightHeld()
      try {
        await expect(preparePayment(env(), target(paymentId), deps())).rejects.toThrow()
      } finally {
        await release()
      }
      expect(await atProvider(ref)).toMatchObject({ status: 'held' })
      expect((await steps(paymentId)).filter((step) => step.startsWith('capture'))).toEqual([])
      expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
        kind: 'at',
        state: 'captured',
      })
    })

    it('is taken on by the recovery only once the money may be taken', async () => {
      const { requestId, paymentId } = await held('Recovered at the end')
      await mark(requestId)
      await untouchedFor(paymentId, 2)
      await markedAgo(requestId, UNDO_MS + 2_000)
      expect((await preparedBy()).map((job) => job.paymentId)).not.toContain(paymentId)
      await markedAgo(requestId, SONG_TAKE_AFTER_MS)
      expect(await preparedBy()).toContainEqual({ paymentId, after: 0 })
      await preparePayment(env(), target(paymentId), deps())
    })
  })

  interface AccountNow {
    readonly provider_kind: string
    readonly account_ref: string | null
    readonly state: string
    readonly paying_paused_at: Date | null
  }
  /** Runs `during` with the venue's account changed, and puts the account back. */
  async function withAccount(change: Partial<AccountNow>, during: () => Promise<void>) {
    const put = (account: AccountNow) =>
      query(
        `update restro.payment_accounts
            set provider_kind = $2, account_ref = $3, state = $4, paying_paused_at = $5
          where venue_id = $1`,
        [
          venueId,
          account.provider_kind,
          account.account_ref,
          account.state,
          account.paying_paused_at,
        ],
      )
    const [before] = await query<AccountNow>(
      `select provider_kind, account_ref, state, paying_paused_at
         from restro.payment_accounts where venue_id = $1`,
      [venueId],
    )
    if (before === undefined) throw new Error('the venue has no account')
    await put({ ...before, ...change })
    try {
      await during()
    } finally {
      await put(before)
    }
  }

  // --- A hold's call that may have landed, at a venue that stopped taking payments (#1261) -------

  describe('an earlier hold call with no known answer (#1261)', () => {
    /** What the worker wrote down of an earlier run's call for the hold. */
    const recorded = (paymentId: string, outcome: string, answer: string | null = null) =>
      apply(
        {
          type: 'payment.step',
          paymentId,
          step: 'createHold',
          outcome,
          answer,
          idempotencyKey: `${paymentId}:hold`,
        } as unknown as ServiceCommand,
        worker(),
      )
    /** A payment still `priced` whose hold was made, by a run that ended before it could say so. */
    async function madeUnsaid(title: string, outcome = 'attempting') {
      const { requestId, paymentId } = await asked(title)
      await recorded(paymentId, 'attempting')
      const made = await provider.createHold({
        paymentId: paymentId as never,
        accountRef: providerRef(accountRef),
        amountMinor: PRICE_MINOR,
        currency: 'EUR',
        idempotencyKey: `${paymentId}:hold`,
        description: 'A song',
      })
      if (made.kind !== 'done') throw new Error('the hold was not made')
      if (outcome !== 'attempting') await recorded(paymentId, outcome)
      expect(await stored(paymentId)).toMatchObject({ state: 'priced', provider_payment_ref: null })
      return { requestId, paymentId, ref: made.result.paymentRef }
    }
    const noAmount = (paymentId: string) =>
      query('update restro.payments set amount_minor = 0 where id = $1', [paymentId])

    const PAUSED = { paying_paused_at: new Date() }
    const DISCONNECTED = { state: 'disconnected' }

    it.each([
      ['paying is paused', 'attempting', PAUSED],
      ['paying is paused', 'unknown', PAUSED],
      ['the account is disconnected', 'attempting', DISCONNECTED],
      ['the payment has no amount', 'attempting', null],
    ])('asks the provider before it writes released: %s, %s', async (what, outcome, change) => {
      const { requestId, paymentId, ref } = await madeUnsaid(`Unsaid, ${what}, ${outcome}`, outcome)
      if (change === null) await noAmount(paymentId)
      await withAccount(change ?? {}, async () => {
        // The provider cannot be read: nobody knows, so nothing is written as let go.
        engine.failReads()
        await expect(preparePayment(env(), target(paymentId), deps())).rejects.toThrow()
        expect(await stored(paymentId)).toMatchObject({
          state: 'cancelling',
          reason: 'hold_unknown',
        })
        engine.clearFaults()
        expect(await atProvider(ref)).toMatchObject({ status: 'awaiting_guest' })

        expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
          kind: 'at',
          state: 'released',
        })
      })
      expect(await atProvider(ref)).toMatchObject({ status: 'released', capturedMinor: 0 })
      expect(await steps(paymentId)).toContain('findByPaymentId:done')
      expect(await releaseSteps(paymentId)).toEqual(['release:attempting', 'release:done'])
      expect(await request(requestId)).toMatchObject({ status: 'released' })
      expect(await alertsOf(paymentId)).toEqual([])
    })

    it.each([
      ['paying is paused', PAUSED, 'amount_too_small', 'hold_refused'],
      ['the payment has no amount', null, 'access_lost', 'paying_unavailable'],
    ])(
      'lets a refused hold go with the refusal’s own reason although %s',
      async (what, change, answer, reason) => {
        const { paymentId } = await asked(`Refused before, ${what}`)
        await recorded(paymentId, 'refused', answer)
        if (change === null) await noAmount(paymentId)
        await withAccount(change ?? {}, async () => {
          expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
            kind: 'at',
            state: 'released',
          })
        })
        expect(await stored(paymentId)).toMatchObject({ state: 'released', reason })
        expect(await steps(paymentId)).toEqual(['createHold:refused'])
      },
    )

    it.each([
      ['paying is paused', PAUSED, 'paying_unavailable'],
      ['the account is disconnected', DISCONNECTED, 'paying_unavailable'],
      ['the payment has no amount', null, 'hold_refused'],
    ])('never calls the provider where no call was made and %s', async (what, change, reason) => {
      const { paymentId } = await asked(`Never asked, ${what}`)
      if (change === null) await noAmount(paymentId)
      await withAccount(change ?? {}, async () => {
        expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
          kind: 'at',
          state: 'released',
        })
      })
      expect(await stored(paymentId)).toMatchObject({ state: 'released', reason })
      expect(await steps(paymentId)).toEqual([])
      expect(engine.paymentsOf(providerRef(accountRef), paymentId as never)).toEqual([])
    })

    // The hold is at an account Restro cannot ask: the venue's row names none, or one of another
    // provider, which would answer that it knows no such payment.
    it.each(['names no account', 'names another provider’s account'])(
      'never writes it released while the venue %s, and tells Restro’s team',
      async (what) => {
        const { requestId, paymentId, ref } = await madeUnsaid(`Unsaid, the venue ${what}`)
        const elsewhere = engine.addAccount()
        engine.finishConnecting(elsewhere)
        const change =
          what === 'names no account'
            ? { state: 'connecting', account_ref: null }
            : { provider_kind: 'other-pay', account_ref: elsewhere.provider }
        await withAccount(change, async () => {
          await expect(preparePayment(env(), target(paymentId), deps())).rejects.toThrow()
          expect(await stored(paymentId)).toMatchObject({ state: 'cancelling' })
          expect(await steps(paymentId)).toEqual(['createHold:attempting'])
          expect(await atProvider(ref)).toMatchObject({ status: 'awaiting_guest' })

          await untouchedFor(paymentId, 11)
          await recover()
          expect((await alertsOf(paymentId)).map((alert) => alert.details)).toEqual([
            {
              paymentId,
              songRequestId: requestId,
              state: 'cancelling',
              code: 'not_released',
              lastCall: 'createHold',
              lastAnswer: 'attempting',
            },
          ])
        })
        // The account is back: it is found and let go.
        expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
          kind: 'at',
          state: 'released',
        })
        expect(await atProvider(ref)).toMatchObject({ status: 'released' })
      },
    )

    // A payment that keeps its account is let go there, whatever provider the venue is with now.
    it.each([
      ['asks its own account', true],
      ['asks none where the payment keeps no account', false],
    ])('never lets a standing hold go at another provider’s account: %s', async (what, keeps) => {
      const { requestId, paymentId, ref } = await held(`Held, then another provider, ${what}`)
      if (!keeps) {
        await query('update restro.payments set provider_account_ref = null where id = $1', [
          paymentId,
        ])
      }
      await apply({
        type: 'songs.mark_not_played',
        songRequestId: requestId,
        reason: 'not_my_set',
      } as unknown as ServiceCommand)
      const elsewhere = engine.addAccount()
      engine.finishConnecting(elsewhere)
      await withAccount(
        { provider_kind: 'other-pay', account_ref: elsewhere.provider },
        async () => {
          if (keeps) {
            await preparePayment(env(), target(paymentId), deps())
            expect(await stored(paymentId)).toMatchObject({ state: 'released' })
            expect(await atProvider(ref)).toMatchObject({ status: 'released' })
            return
          }
          await expect(preparePayment(env(), target(paymentId), deps())).rejects.toThrow()
          expect(await stored(paymentId)).toMatchObject({ state: 'held' })
          expect(await releaseSteps(paymentId)).toEqual([])
        },
      )
      if (keeps) return
      expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
        kind: 'at',
        state: 'released',
      })
      expect(await atProvider(ref)).toMatchObject({ status: 'released' })
    })
  })

  // --- The venue's account changed under a hold (#1287) ------------------------------------------

  it("a paid ask is refused while the provider refuses Restro's access to the account (#1290)", async () => {
    const { paymentId } = await asked('Access refused under a song')
    try {
      engine.refuseAccess(providerRef(accountRef))
      await preparePayment(env(), target(paymentId), deps()).catch(() => undefined)
      await watch.settled()
      expect(
        await query(
          `select state, paying_paused_at is not null as paused,
                  breaker->'open'->>'cause' as cause
             from restro.payment_accounts where venue_id = $1`,
          [venueId],
        ),
      ).toEqual([{ state: 'connected', paused: true, cause: 'access_refused' }])
      await expect(asked('Asked while paused')).rejects.toThrow('paying_unavailable')
    } finally {
      engine.allowAccess(providerRef(accountRef))
      await watch.fresh()
    }
    await expect(asked('Asked after')).resolves.toMatchObject({ paymentId: expect.any(String) })
  })

  it('keeps the provider’s own id of the hold, the capture and the release (#1290)', async () => {
    const naming = namingCalls(provider)
    const paid = { ...deps(), providers: new Map([[SIM_PAY_KIND, naming.provider]]) }
    const { requestId, paymentId } = await asked('Named calls')
    await preparePayment(env(), target(paymentId), paid)
    engine.guest.pay(providerRef((await stored(paymentId))?.provider_payment_ref ?? ''))
    await checkPayment(env(), target(paymentId), paid)
    await markedPlayed(requestId)
    engine.fault('capture', { kind: 'refuse', code: 'access_lost' })
    await preparePayment(env(), target(paymentId), paid).catch(() => undefined)
    await preparePayment(env(), target(paymentId), paid).catch(() => undefined)
    expect(naming.named.slice(0, 2)).toEqual([
      'createHold:done:req_Call1',
      'capture:refused:req_Call2',
    ])
    expect(await requestIds(paymentId)).toEqual(naming.named)
  })

  describe('the venue removed Restro at the provider (D213, #1290)', () => {
    const access = removedAccess({
      pool: () => pool,
      query,
      engine,
      providerKind: SIM_PAY_KIND,
      venue: () => ({ tenantId, venueId }),
    })
    const removed = () => access.remove(accountRef)
    // Every test starts at an account that works, as does whatever comes after this block.
    afterEach(async () => {
      engine.clearFaults()
      await access.noticeOfRemoval(accountRef)
      accountRef = await access.reconnect()
    })
    const run = (paymentId: string) =>
      preparePayment(env(), target(paymentId), deps()).catch(() => undefined)
    const gone = async (paymentId: string) =>
      (await access.asWorker({ type: 'songs.account_gone', paymentId })).result
    const settled = async (paymentId: string) =>
      (
        await query<{ settled: boolean; kept: boolean; form: boolean }>(
          `select settled_at is not null as settled, retain_until is not null as kept,
                  form_values is not null as form
             from restro.payments where id = $1`,
          [paymentId],
        )
      )[0]
    const receiptEmail = async (paymentId: string) =>
      (
        await query<{ receipt_email: string | null }>(
          'select receipt_email from restro.song_supports where payment_id = $1',
          [paymentId],
        )
      )[0]?.receipt_email
    /** A played song whose capture went out and got no answer. */
    async function unanswered(title: string) {
      const hold = await held(title)
      await query('update restro.song_supports set receipt_email = $2 where payment_id = $1', [
        hold.paymentId,
        'guest@example.test',
      ])
      await markedPlayed(hold.requestId)
      engine.fault('capture', { kind: 'timeout_before' })
      engine.failReads()
      await run(hold.paymentId)
      engine.clearFaults()
      expect(await steps(hold.paymentId)).toContain('capture:attempting')
      expect(await stored(hold.paymentId)).toMatchObject({ captured_minor: null })
      return hold
    }

    it('a card form still open: not charged, and the request ends with it', async () => {
      const { requestId, paymentId } = await atTheForm('Removed at the form')
      await removed()
      await checkPayment(env(), target(paymentId), deps())
      expect(await stored(paymentId)).toMatchObject({
        state: 'not_charged',
        reason: 'access_removed',
        captured_minor: null,
      })
      expect(await settled(paymentId)).toEqual({ settled: true, kept: true, form: false })
      expect((await request(requestId))?.status).not.toBe('waiting')
      expect(await causesOf(paymentId)).toEqual([`song_request.money > ${STOPPED_BY.removal}`])
      expect(await alertsOf(paymentId)).toEqual([])
      expect((await moneyLog(paymentId)).at(-1)).toEqual({
        kind: 'song_request.money',
        from_state: 'awaiting_guest',
        to_state: 'not_charged',
        reason: 'access_removed',
      })
    })

    it('a hold on a song still waiting for the DJ counts as not charged', async () => {
      await held('Ahead of the removed one')
      const { requestId, paymentId } = await held('Waiting when removed')
      await query('update restro.song_supports set receipt_email = $2 where payment_id = $1', [
        paymentId,
        'guest@example.test',
      ])
      await removed()
      await run(paymentId)
      expect(await stored(paymentId)).toMatchObject({ state: 'not_charged' })
      expect((await request(requestId))?.status).not.toBe('waiting')
      expect(await receiptEmail(paymentId)).toBeNull()
      expect(await alertsOf(paymentId)).toEqual([])
    })

    it('a played song with an unanswered capture: outcome unknown, told once by two jobs at once', async () => {
      const { requestId, paymentId } = await unanswered('Played, no answer')
      await removed()
      const both = await Promise.all([gone(paymentId), gone(paymentId)])
      expect(both.map((result) => result.details?.changed).sort()).toEqual([false, true])
      expect(await stored(paymentId)).toMatchObject({
        state: 'outcome_unknown',
        reason: 'access_removed',
        captured_minor: null,
      })
      expect(await settled(paymentId)).toEqual({ settled: true, kept: true, form: false })
      expect(await receiptEmail(paymentId)).toBeNull()
      expect((await request(requestId))?.status).toBe('played')
      expect(await alertsOf(paymentId)).toMatchObject([
        { kind: 'payment_outcome_unknown', audience: 'restro', done_at: null },
      ])
    })

    it('the same through the job itself', async () => {
      const { paymentId } = await unanswered('Played, no answer, by the job')
      await removed()
      await run(paymentId)
      expect(await stored(paymentId)).toMatchObject({ state: 'outcome_unknown' })
    })

    it('an unanswered capture on a song that is not played ends nothing, its request left as it was', async () => {
      const { requestId, paymentId } = await unanswered('Not played after all')
      // No road leads here (the undo closes before the capture goes out), so the row is written.
      await query(
        `update restro.song_requests set status = 'waiting', settled_at = null, reason = null,
                marked_at = null, marked_by = null where id = $1`,
        [requestId],
      )
      const before = [await stored(paymentId), await request(requestId)]
      expect(before[1]).toMatchObject({ status: 'waiting' })
      await removed()
      await run(paymentId).catch(() => undefined)
      expect(await notEnded(paymentId)).toEqual(['request_not_played'])
      expect(await gone(paymentId)).toMatchObject({
        status: 'accepted',
        details: { changed: false, notEnded: 'request_not_played' },
      })
      expect(await notEnded(paymentId)).toHaveLength(1)
      expect([await stored(paymentId), await request(requestId)]).toEqual(before)
      expect(await settled(paymentId)).toMatchObject({ settled: false })
    })

    it('a second hold on the same card keeps its reason; the Log says why it ended', async () => {
      const { requestId, paymentId } = await held('Same card twice')
      await apply({
        type: 'songs.mark_not_played',
        songRequestId: requestId,
        reason: 'not_my_set',
      } as unknown as ServiceCommand)
      await query(
        `update restro.payments set state = 'cancelling', reason = 'same_card' where id = $1`,
        [paymentId],
      )
      expect(await stored(paymentId)).toMatchObject({ state: 'cancelling', reason: 'same_card' })
      await removed()
      await run(paymentId)
      expect(await stored(paymentId)).toMatchObject({ state: 'not_charged', reason: 'same_card' })
      expect((await moneyLog(paymentId)).at(-1)).toMatchObject({
        to_state: 'not_charged',
        reason: 'access_removed',
      })
    })

    it('refused access with no removal notice, or no recorded account: the payment stays open', async () => {
      const { paymentId } = await unanswered('Stays open')
      engine.revokeAccess(providerRef(accountRef))
      await run(paymentId)
      expect(await notEnded(paymentId)).toEqual([])
      expect(await gone(paymentId)).toMatchObject({
        details: { changed: false, notEnded: 'account_not_removed' },
      })
      await query('update restro.payments set provider_account_ref = null where id = $1', [
        paymentId,
      ])
      await access.noticeOfRemoval(accountRef)
      sent.length = 0
      await run(paymentId)
      // The job itself said so.
      expect(await notEnded(paymentId)).toEqual(['account_not_removed', 'account_unrecorded'])
      // Nothing moved in the song queue, so its file is not written again.
      expect(sent.map((job) => job.name)).not.toContain('publish-song-queue')
      expect(await gone(paymentId)).toMatchObject({
        details: { changed: false, notEnded: 'account_unrecorded' },
      })
      expect(await settled(paymentId)).toMatchObject({ settled: false })
    })
  })

  describe('a hold at an account that is not the venue’s any more (#1287)', () => {
    type Asked = { call: string; account: string }
    /** The worker's dependencies, with every call to the provider and the account it named. */
    function watching(breakers?: PaymentBreakers) {
      const calls: Asked[] = []
      const noting =
        <Request extends { readonly accountRef: { readonly provider: string } }, Answer>(
          call: string,
          ask: (request: Request) => Answer,
        ) =>
        (request: Request) => {
          calls.push({ call, account: request.accountRef.provider })
          return ask(request)
        }
      const noted: PaymentProvider = {
        ...provider,
        createHold: noting('createHold', provider.createHold),
        capture: noting('capture', provider.capture),
        release: noting('release', provider.release),
        findByPaymentId: (account, ...rest) => {
          calls.push({ call: 'findByPaymentId', account: account.provider })
          return provider.findByPaymentId(account, ...rest)
        },
        readPayment: (account, ref) => {
          calls.push({ call: 'readPayment', account: account.provider })
          return provider.readPayment(account, ref)
        },
      }
      return {
        calls,
        deps: {
          ...deps(),
          providers: new Map([[SIM_PAY_KIND, noted]]),
          ...(breakers === undefined ? {} : { breakers }),
        } as PaymentJobDeps,
      }
    }
    /** An account ready to take payments at the same provider. */
    const connected = () => {
      const account = engine.addAccount()
      engine.finishConnecting(account)
      return account
    }
    /** What stands at the provider for this payment on this account, whoever may still read it. */
    const standingAt = (account: ReturnType<typeof connected>, paymentId: string) =>
      engine.paymentsOf(account, paymentId as never).map((payment) => payment.status)
    /** Runs `during` at a venue whose account was `first` when `begin` ran and is `second` now. */
    async function movedOn<Hold>(
      begin: () => Promise<Hold>,
      during: (
        hold: Hold,
        first: ReturnType<typeof connected>,
        second: ReturnType<typeof connected>,
      ) => Promise<void>,
    ) {
      const first = connected()
      const second = connected()
      let hold: Hold | undefined
      await withAccount({ account_ref: first.provider }, async () => {
        hold = await begin()
      })
      await withAccount({ account_ref: second.provider }, () => during(hold as Hold, first, second))
    }
    const letGo = (requestId: string) =>
      apply({
        type: 'songs.mark_not_played',
        songRequestId: requestId,
        reason: 'not_my_set',
      } as unknown as ServiceCommand)
    /** One run of the job, whatever it answers: the tests look at what it left behind. */
    const run = (paymentId: string, withDeps: PaymentJobDeps) =>
      preparePayment(env(), target(paymentId), withDeps).catch(() => undefined)

    /** A hold that stands and is to be let go. */
    async function toLetGo(title: string) {
      const hold = await held(title)
      await letGo(hold.requestId)
      return hold
    }
    /** A hold that was made with no answer, and could not be looked for: nobody knows its ref. */
    async function unanswered(title: string) {
      const { requestId, paymentId } = await asked(title)
      engine.fault('createHold', { kind: 'land_then_timeout' })
      engine.failReads()
      await expect(preparePayment(env(), target(paymentId), deps())).rejects.toThrow()
      engine.clearFaults()
      expect(await stored(paymentId)).toMatchObject({
        state: 'cancelling',
        provider_payment_ref: null,
      })
      return { requestId, paymentId }
    }
    /** The same, by a run that ended before it could cancel: the payment is still `priced`. */
    async function unansweredAndPriced(title: string) {
      const { requestId, paymentId } = await asked(title)
      engine.fault('createHold', { kind: 'land_then_timeout' })
      const ends = {
        ...env(),
        onStep: async ({ outcome }: { outcome: string }) => {
          if (outcome === 'unknown') throw new Error('the worker ended here')
        },
      }
      await expect(preparePayment(ends, target(paymentId), deps())).rejects.toThrow()
      engine.clearFaults()
      expect(await stored(paymentId)).toMatchObject({ state: 'priced', provider_payment_ref: null })
      return { requestId, paymentId }
    }

    it.each([
      ['a hold that stands', toLetGo, 'held', ['release', 'access_lost']],
      [
        'a hold whose call had no answer',
        unanswered,
        'awaiting_guest',
        ['findByPaymentId', 'incomplete'],
      ],
      [
        'an unanswered hold the worker had not cancelled',
        unansweredAndPriced,
        'awaiting_guest',
        ['findByPaymentId', 'incomplete'],
      ],
    ])(
      'never writes %s released when Restro’s access to its account is gone, and tells the team',
      async (what, begin, status, [lastCall, lastAnswer]) => {
        await movedOn(
          () => begin(`Access gone, ${what}`),
          async ({ requestId, paymentId }, first, second) => {
            engine.revokeAccess(first)
            const { calls, deps: watched } = watching()
            for (let pass = 0; pass < 3; pass += 1) await run(paymentId, watched)

            const now = await stored(paymentId)
            expect(now?.state).not.toBe('released')
            expect(now?.captured_minor).toBeNull()
            expect(standingAt(first, paymentId)).toEqual([status])
            // The venue's new account is asked nothing, and no second hold is made there.
            expect(calls.filter((call) => call.account !== first.provider)).toEqual([])
            expect(calls.length).toBeGreaterThan(0)
            expect(standingAt(second, paymentId)).toEqual([])

            await recover()
            expect(await alertsOf(paymentId)).toEqual([])
            await untouchedFor(paymentId, 11)
            await query(
              `update restro.song_requests set settled_at = settled_at - interval '11 minutes'
                where id = $1`,
              [requestId],
            )
            await recover()
            await recover()
            expect(await alertsOf(paymentId)).toEqual([
              expect.objectContaining({
                kind: 'payment_stuck',
                audience: 'restro',
                details: {
                  paymentId,
                  songRequestId: requestId,
                  state: now?.state,
                  code: 'not_released',
                  lastCall,
                  lastAnswer,
                },
              }),
            ])
          },
        )
      },
    )

    it.each([
      ['a hold that stands', toLetGo],
      ['a hold whose call had no answer', unanswered],
      ['an unanswered hold the worker had not cancelled', unansweredAndPriced],
    ])('lets %s go at its own account while that still answers', async (what, begin) => {
      await movedOn(
        () => begin(`Access kept, ${what}`),
        async ({ requestId, paymentId }, first, second) => {
          const { calls, deps: watched } = watching()
          await run(paymentId, watched)
          await run(paymentId, watched)
          expect(await stored(paymentId)).toMatchObject({ state: 'released', captured_minor: null })
          expect(standingAt(first, paymentId)).toEqual(['released'])
          expect(standingAt(second, paymentId)).toEqual([])
          expect(new Set(calls.map((call) => call.account))).toEqual(new Set([first.provider]))
          expect((await request(requestId))?.status).not.toBe('waiting')
          expect(await alertsOf(paymentId)).toEqual([])
        },
      )
    })

    it('lets a hold go at its own account although the venue has none now', async () => {
      const { paymentId, ref } = await toLetGo('Let go with no account')
      await withAccount({ state: 'connecting', account_ref: null }, async () => {
        await run(paymentId, deps())
        expect(await stored(paymentId)).toMatchObject({ state: 'released' })
      })
      expect(await atProvider(ref)).toMatchObject({ status: 'released' })
    })

    const due = async (title: string) => {
      const hold = await held(title)
      await mark(hold.requestId)
      await markedAgo(hold.requestId, SONG_TAKE_AFTER_MS + PAYMENT_STUCK_MS + 30_000)
      return hold
    }

    it('takes nothing when the access to the hold’s account is gone, and tells the team', async () => {
      await movedOn(
        () => due('Due, access gone'),
        async ({ requestId, paymentId }, first) => {
          engine.revokeAccess(first)
          const { calls, deps: watched } = watching()
          for (let pass = 0; pass < 3; pass += 1) await run(paymentId, watched)
          const now = await stored(paymentId)
          expect(now?.captured_minor).toBeNull()
          expect(['captured', 'released']).not.toContain(now?.state)
          expect(standingAt(first, paymentId)).toEqual(['held'])
          expect(calls.map((call) => call.call)).toContain('capture')
          expect(calls.filter((call) => call.account !== first.provider)).toEqual([])

          await untouchedFor(paymentId, 11)
          await recover()
          expect((await alertsOf(paymentId)).map((alert) => alert.details)).toEqual([
            expect.objectContaining({ paymentId, songRequestId: requestId, state: now?.state }),
          ])
        },
      )
    })

    it('takes the money at the hold’s own account while that still answers', async () => {
      await movedOn(
        () => due('Due, access kept'),
        async ({ paymentId }, first) => {
          const { calls, deps: watched } = watching()
          await run(paymentId, watched)
          expect(await stored(paymentId)).toMatchObject({
            state: 'captured',
            captured_minor: String(PRICE_MINOR),
          })
          expect(standingAt(first, paymentId)).toEqual(['captured'])
          expect(calls.filter((call) => call.account !== first.provider)).toEqual([])
        },
      )
    })

    it.each([true, false])(
      'checks a card form at its own account only (access kept: %s)',
      async (kept) => {
        await movedOn(
          () => atTheForm(`Checked, ${kept}`),
          async ({ paymentId, ref }, first) => {
            engine.guest.pay(ref)
            if (!kept) engine.revokeAccess(first)
            const { calls, deps: watched } = watching()
            await checkPayment(env(), target(paymentId), watched).catch(() => undefined)
            expect(calls).toEqual([{ call: 'readPayment', account: first.provider }])
            expect(await stored(paymentId)).toMatchObject({
              state: kept ? 'held' : 'awaiting_guest',
              captured_minor: null,
            })
          },
        )
      },
    )

    describe('a card form that is over and cannot be read (#1294)', () => {
      const SLACK_MS = 30_000
      /** The form's time ended this long ago, on the database's own clock. */
      const formOverFor = (paymentId: string, ms: number) =>
        query(
          `update restro.payments
              set session_ends_at = clock_timestamp() - make_interval(secs => $2::float8 / 1000)
            where id = $1`,
          [paymentId, ms],
        )
      const check = (paymentId: string) => checkPayment(env(), target(paymentId), deps())
      /** The payment is to be let go, as a step of its own would have written it. */
      const letGo = (paymentId: string) =>
        query(`update restro.payments set state = 'cancelling', form_values = null where id = $1`, [
          paymentId,
        ])
      const isStuck = async (paymentId: string) =>
        (await apply(
          { type: 'songs.hold_stuck', paymentId, unreadForm: true } as ServiceCommand,
          worker(),
        )) as { details: Record<string, unknown> }

      it('tells Restro’s team once, not before the bound, and goes on trying', async () => {
        await movedOn(
          () => atTheForm('Card entered, then access lost'),
          async ({ requestId, paymentId, ref }, first) => {
            engine.guest.pay(ref)
            engine.revokeAccess(first)
            for (const ms of [-60_000, 1_000, PAYMENT_STUCK_MS - SLACK_MS]) {
              await formOverFor(paymentId, ms)
              await expect(check(paymentId)).rejects.toThrow(PaymentStepRetry)
              expect(await alertsOf(paymentId)).toEqual([])
            }

            await formOverFor(paymentId, PAYMENT_STUCK_MS)
            await expect(check(paymentId)).rejects.toThrow(PaymentStepRetry)
            await expect(check(paymentId)).rejects.toThrow(PaymentStepRetry)
            expect(await alertsOf(paymentId)).toEqual([
              {
                kind: 'payment_stuck',
                audience: 'restro',
                done_at: null,
                details: {
                  paymentId,
                  songRequestId: requestId,
                  state: 'awaiting_guest',
                  code: 'not_released',
                  lastCall: 'createHold',
                  lastAnswer: 'done',
                },
              },
            ])
            expect(await stored(paymentId)).toMatchObject({ state: 'awaiting_guest' })

            // Closed by a person, then cancelled and never let go: the team was told already.
            await closeAlerts(paymentId)
            await expect(check(paymentId)).rejects.toThrow(PaymentStepRetry)
            await letGo(paymentId)
            await untouchedFor(paymentId, 11)
            await recover()
            expect(await codesOf(paymentId)).toEqual(['not_released'])
          },
        )
      })

      // The provider answers, and Restro refuses the answer: the payment stays where it was all the same.
      it('tells the team of a reading Restro refuses to record, and queues no check at once', async () => {
        const { paymentId, ref } = await atTheForm('Taken while the form stood open')
        engine.guest.pay(ref)
        const taken: PaymentProvider = {
          ...provider,
          readPayment: async (...args) => {
            const read = await provider.readPayment(...args)
            if (!read.complete) throw new Error('the double could not read the payment')
            const capturedMinor = read.value.amountMinor
            return { ...read, value: { ...read.value, status: 'captured', capturedMinor } }
          },
        }
        const refused = { ...deps(), providers: new Map([[SIM_PAY_KIND, taken]]) }
        const checkRefused = () => checkPayment(env(), target(paymentId), refused)
        sent.length = 0
        const before = logged.length
        for (const ms of [-60_000, 1_000, PAYMENT_STUCK_MS - SLACK_MS]) {
          await formOverFor(paymentId, ms)
          expect(await checkRefused()).toEqual({ kind: 'at', state: 'awaiting_guest' })
          expect(await alertsOf(paymentId)).toEqual([])
        }
        await formOverFor(paymentId, PAYMENT_STUCK_MS)
        await checkRefused()
        await checkRefused()
        expect(await codesOf(paymentId)).toEqual(['not_released'])
        expect(await stored(paymentId)).toMatchObject({ state: 'awaiting_guest' })
        expect(sent.filter((job) => job.name === 'payment-check')).toEqual([])
        const refusals = logged
          .slice(before)
          .filter((line) => line.includes('a payment step was refused'))
        expect(refusals).toHaveLength(5)
        expect(refusals.every((line) => line.includes('"code":"hold_settled"'))).toBe(true)
      })

      it('says nothing of a form that reads as not completed, however late', async () => {
        const { requestId, paymentId } = await atTheForm('Never completed, read late')
        await formOverFor(paymentId, PAYMENT_STUCK_MS + 60 * 60_000)
        await owedACancel(requestId, paymentId)
        expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
          kind: 'at',
          state: 'released',
        })
        expect(await alertsOf(paymentId)).toEqual([])
      })

      it('says nothing of a payment that moved on while the form was read', async () => {
        const { paymentId } = await atTheForm('Let go during the read')
        await formOverFor(paymentId, PAYMENT_STUCK_MS)
        const lost: PaymentProvider = {
          ...provider,
          readPayment: async () => {
            await letGo(paymentId)
            return { complete: false, reason: 'no access to this account' }
          },
        }
        const during = { ...deps(), providers: new Map([[SIM_PAY_KIND, lost]]) }
        await expect(checkPayment(env(), target(paymentId), during)).rejects.toThrow(
          PaymentStepRetry,
        )
        expect(await alertsOf(paymentId)).toEqual([])
      })

      it('decides under the locks: early, or moved on, it raises nothing', async () => {
        const early = await atTheForm('Asked early')
        await formOverFor(early.paymentId, PAYMENT_STUCK_MS - SLACK_MS)
        expect(await isStuck(early.paymentId)).toMatchObject({ details: { changed: false } })
        await letGo(early.paymentId)
        await formOverFor(early.paymentId, PAYMENT_STUCK_MS)
        expect(await isStuck(early.paymentId)).toMatchObject({ details: { changed: false } })
        const { paymentId } = await held('Held, asked about its form')
        await formOverFor(paymentId, PAYMENT_STUCK_MS)
        expect(await isStuck(paymentId)).toMatchObject({ details: { changed: false } })
        expect(await alertsOf(early.paymentId)).toEqual([])
        expect(await alertsOf(paymentId)).toEqual([])
      })
    })

    // From before the account was kept: nobody can say at which account the hold was asked.
    describe('a payment that keeps no account', () => {
      const forgets = (paymentId: string) =>
        query('update restro.payments set provider_account_ref = null where id = $1', [paymentId])

      it.each([
        ['a hold that stands', toLetGo, 'held', 'held', ['release', 'not_found']],
        [
          'a hold whose call had no answer',
          unanswered,
          'cancelling',
          'awaiting_guest',
          ['findByPaymentId', 'done'],
        ],
      ])(
        'takes “not found” at the venue’s account as no proof for %s',
        async (what, begin, state, status, [lastCall, lastAnswer]) => {
          await movedOn(
            () => begin(`No account kept, ${what}`),
            async ({ requestId, paymentId }, first, second) => {
              await forgets(paymentId)
              const { calls, deps: watched } = watching()
              for (let pass = 0; pass < 2; pass += 1) await run(paymentId, watched)
              expect(await stored(paymentId)).toMatchObject({ state })
              expect(standingAt(first, paymentId)).toEqual([status])
              expect(new Set(calls.map((call) => call.account))).toEqual(new Set([second.provider]))

              await untouchedFor(paymentId, 11)
              await query(
                `update restro.song_requests set settled_at = settled_at - interval '11 minutes'
                  where id = $1`,
                [requestId],
              )
              await recover()
              expect((await alertsOf(paymentId)).map((alert) => alert.details)).toEqual([
                {
                  paymentId,
                  songRequestId: requestId,
                  state,
                  code: 'not_released',
                  lastCall,
                  lastAnswer,
                },
              ])
            },
          )
        },
      )

      it('takes “not found” at the venue’s account as no answer for money that is due', async () => {
        await movedOn(
          () => due('No account kept, due'),
          async ({ requestId, paymentId }, first, second) => {
            await forgets(paymentId)
            const { calls, deps: watched } = watching()
            for (let pass = 0; pass < 3; pass += 1) await run(paymentId, watched)
            expect(await stored(paymentId)).toMatchObject({ state: 'held', captured_minor: null })
            expect(standingAt(first, paymentId)).toEqual(['held'])
            expect(calls.map((call) => call.call)).toContain('capture')
            expect(new Set(calls.map((call) => call.account))).toEqual(new Set([second.provider]))

            await untouchedFor(paymentId, 11)
            for (let pass = 0; pass < 2; pass += 1) await recover()
            expect(await alertsOf(paymentId)).toEqual([
              expect.objectContaining({
                kind: 'payment_stuck',
                details: expect.objectContaining({
                  paymentId,
                  songRequestId: requestId,
                  state: 'held',
                }),
              }),
            ])
          },
        )
      })

      it('acts on one found at the venue’s account', async () => {
        const { paymentId, ref } = await toLetGo('No account kept, found')
        await forgets(paymentId)
        await run(paymentId, deps())
        expect(await stored(paymentId)).toMatchObject({ state: 'released' })
        expect(await atProvider(ref)).toMatchObject({ status: 'released' })
      })

      it('is settled without a call where no hold was ever asked for', async () => {
        const { paymentId } = await asked('No account kept, never asked')
        await apply({ type: 'songs.hold_unknown', paymentId } as ServiceCommand, worker())
        expect(await stored(paymentId)).toMatchObject({ state: 'cancelling' })
        const { calls, deps: watched } = watching()
        await run(paymentId, watched)
        expect(await stored(paymentId)).toMatchObject({
          state: 'released',
          provider_payment_ref: null,
        })
        expect(calls).toEqual([])
      })
    })

    // The breaker is the venue's: what another account answers says nothing about the one it has now.
    describe('the venue’s breaker', () => {
      class NotingBreakers extends PaymentBreakers {
        readonly fed: boolean[] = []
        override async record(...args: Parameters<PaymentBreakers['record']>) {
          const [, , event] = args
          if (event.kind === 'call') this.fed.push(event.ok)
          return null
        }
      }

      it.each(['times out', 'refuses'])(
        'is fed nothing when a hold’s earlier account %s',
        async (how) => {
          await movedOn(
            () => toLetGo(`Breaker, ${how}`),
            async ({ paymentId }, first) => {
              if (how === 'refuses') engine.revokeAccess(first)
              else engine.fault('release', { kind: 'timeout_before' })
              const breakers = new NotingBreakers()
              const { calls, deps: watched } = watching(breakers)
              await run(paymentId, watched)
              expect(calls).toContainEqual({ call: 'release', account: first.provider })
              expect(breakers.fed).toEqual([])
            },
          )
        },
      )

      it('is fed what the venue’s own account answers', async () => {
        const { paymentId } = await toLetGo('Breaker, own account')
        const breakers = new NotingBreakers()
        engine.fault('release', { kind: 'timeout_before' })
        await run(paymentId, watching(breakers).deps)
        expect(breakers.fed).toContain(false)
        breakers.fed.length = 0
        engine.clearFaults()
        await run(paymentId, watching(breakers).deps)
        expect(breakers.fed).toContain(true)
        expect(breakers.fed).not.toContain(false)
      })
    })
  })

  // --- Money that is due and is never taken (#1261) ---------------------------------------------

  describe('money that is due and is not taken (#1261)', () => {
    /** From the mark to the alert: the moment the money may be taken, and the stuck bound. */
    const TOLD_AFTER_MS = SONG_TAKE_AFTER_MS + PAYMENT_STUCK_MS
    /** Room for a slow machine; the last seconds are held in core's `undo-minute.test.ts`. */
    const SLACK_MS = 30_000

    /** A hold that stood for an hour before its song was marked played, `ms` ago. */
    async function playedAgo(title: string, ms: number) {
      const hold = await held(title)
      await mark(hold.requestId)
      await markedAgo(hold.requestId, ms)
      await untouchedFor(hold.paymentId, 60)
      return hold
    }
    /** One try at the money that the provider does not answer, and that did not land. */
    const notLanded = async (paymentId: string) => {
      engine.fault('capture', { kind: 'timeout_before' })
      await expect(preparePayment(env(), target(paymentId), deps())).rejects.toThrow()
      expect(await stored(paymentId)).toMatchObject({ state: 'held' })
    }
    const taken = async (paymentId: string) =>
      expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
        kind: 'at',
        state: 'captured',
      })
    const isStuck = async (paymentId: string) =>
      await apply({ type: 'songs.hold_stuck', paymentId } as ServiceCommand, worker())

    it('tells Restro’s team once, and goes on trying until the money is taken', async () => {
      const { requestId, paymentId, ref } = await playedAgo('Never taken', TOLD_AFTER_MS - SLACK_MS)
      await notLanded(paymentId)
      await recover()
      expect(await alertsOf(paymentId)).toEqual([])

      await markedAgo(requestId, TOLD_AFTER_MS)
      expect((await recover()).stuck).toBe(1)
      const raised = await alertsOf(paymentId)
      expect(raised).toEqual([
        expect.objectContaining({ kind: 'payment_stuck', audience: 'restro', done_at: null }),
      ])
      // Codes and our own ids only (D189 point 8): no amount, nothing of the guest.
      expect(raised[0]?.details).toEqual({
        paymentId,
        songRequestId: requestId,
        state: 'held',
        code: 'not_taken',
        lastCall: 'capture',
        lastAnswer: 'not_landed',
      })

      // Once per payment, a closed alert included, while the recovery goes on asking.
      expect((await recover()).stuck).toBe(0)
      await closeAlerts(paymentId)
      await notLanded(paymentId)
      await untouchedFor(paymentId, 60)
      expect(await preparedBy()).toContainEqual({ paymentId, after: 0 })
      expect(await codesOf(paymentId)).toEqual(['not_taken'])

      await taken(paymentId)
      expect(await atProvider(ref)).toMatchObject({
        status: 'captured',
        capturedMinor: PRICE_MINOR,
      })
      await recover()
      expect(await codesOf(paymentId)).toEqual(['not_taken'])
    })

    it('leaves an open alert for a person to close once the money is taken', async () => {
      const { paymentId } = await playedAgo('Taken after the alert', TOLD_AFTER_MS)
      await recover()
      await taken(paymentId)
      await recover()
      expect(await alertsOf(paymentId)).toEqual([
        expect.objectContaining({
          done_at: null,
          details: expect.objectContaining({ code: 'not_taken' }),
        }),
      ])
    })

    it('counts from the payment’s own last change where that came after the mark', async () => {
      const { paymentId } = await playedAgo('Held after the mark', TOLD_AFTER_MS + 60 * 60_000)
      await untouchedFor(paymentId, 9)
      await recover()
      expect(await alertsOf(paymentId)).toEqual([])
      await untouchedFor(paymentId, 10)
      await recover()
      expect(await codesOf(paymentId)).toEqual(['not_taken'])
      await taken(paymentId)
    })

    it('starts over where the mark was undone and set again', async () => {
      const { requestId, paymentId } = await playedAgo('Undone and marked again', TOLD_AFTER_MS)
      // The recovery read the first mark; the DJ's undo and new mark come before its command.
      await markedAgo(requestId, 0)
      await apply({ type: 'songs.undo_mark', songRequestId: requestId } as ServiceCommand)
      expect(await isStuck(paymentId)).toMatchObject({ details: { changed: false } })
      await mark(requestId)
      expect(await isStuck(paymentId)).toMatchObject({ details: { changed: false } })
      await markedAgo(requestId, SONG_TAKE_AFTER_MS)
      expect(await isStuck(paymentId)).toMatchObject({ details: { changed: false } })
      await recover()
      expect(await alertsOf(paymentId)).toEqual([])
      await markedAgo(requestId, TOLD_AFTER_MS)
      expect(await isStuck(paymentId)).toMatchObject({ details: { changed: true } })
      expect(await codesOf(paymentId)).toEqual(['not_taken'])
      await taken(paymentId)
    })

    it.each([
      // Its mark is left as it was, so only its status says so.
      [
        'is not played',
        "update restro.song_requests set status = 'with_dj', settled_at = null where id = $1",
      ],
      [
        'was taken back by its guest',
        'update restro.song_supports set withdrawn_at = now() where song_request_id = $1',
      ],
      [
        'names another payment',
        `update restro.song_supports set payment_id = '${newId('py')}' where song_request_id = $1`,
      ],
      [
        'is free now',
        `update restro.song_supports set is_free = true, payment_id = null, amount_minor = 0
          where song_request_id = $1`,
      ],
    ])('never says so of a request that %s', async (what, change) => {
      const { requestId, paymentId } = await playedAgo(`Not due: ${what}`, TOLD_AFTER_MS)
      await withOwnerClient(db.ownerUrl, async (client) => {
        await client.query('begin')
        await client.query('set local session_replication_role = replica')
        await client.query(change, [requestId])
        await client.query('commit')
      })
      await recover()
      await isStuck(paymentId)
      expect(await codesOf(paymentId)).not.toContain('not_taken')
      // Let go, so the cases after this one start without it.
      await query(
        `update restro.song_requests set status = 'released', settled_at = now() where id = $1`,
        [requestId],
      )
      expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
        kind: 'at',
        state: 'released',
      })
    })

    it('says it although a cancel’s alarm was raised for the same payment', async () => {
      const { requestId, paymentId } = await held('Not let go, then not taken')
      await untouchedFor(paymentId, 60)
      await query(
        `update restro.song_requests
            set status = 'released', settled_at = now() - interval '11 minutes' where id = $1`,
        [requestId],
      )
      await recover()
      expect(await codesOf(paymentId)).toEqual(['not_released'])
      await query(
        `update restro.song_requests
            set status = 'played', marked_at = now(), marked_by = 'system' where id = $1`,
        [requestId],
      )
      await markedAgo(requestId, TOLD_AFTER_MS)
      await recover()
      expect(await codesOf(paymentId)).toEqual(['not_released', 'not_taken'])
      await taken(paymentId)
    })

    it.each(['open', 'closed'])(
      'does not hide a cancel that never lands, its own alert %s',
      async (earlier) => {
        const { paymentId } = await playedAgo(
          `Not taken, then not let go, ${earlier}`,
          TOLD_AFTER_MS,
        )
        await recover()
        expect(await codesOf(paymentId)).toEqual(['not_taken'])
        if (earlier === 'closed') await closeAlerts(paymentId)
        // The provider says no to the capture and to letting the hold go.
        engine.fault('capture', { kind: 'refuse' })
        engine.fault('release', { kind: 'refuse' })
        expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
          kind: 'at',
          state: 'cancelling',
        })
        await untouchedFor(paymentId, 11)
        await recover()
        expect(await codesOf(paymentId)).toEqual(['not_released', 'not_taken'])
        expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
          kind: 'at',
          state: 'released',
        })
      },
    )

    // The money was taken, only not as it should have been: "not taken" would mislead.
    it.each(['open', 'closed'])(
      'says nothing where more than the price was taken, that alert %s',
      async (earlier) => {
        const { paymentId } = await playedAgo(`Taken above the price, ${earlier}`, TOLD_AFTER_MS)
        const { result } = await applyService(
          pool,
          {
            type: 'songs.capture_hold',
            paymentId,
            capturedMinor: PRICE_MINOR + 1,
          } as ServiceCommand,
          worker(),
        )
        expect(result).toMatchObject({ status: 'refused', code: 'payment_mismatch' })
        expect(await codesOf(paymentId)).toEqual(['captured_above_due'])
        if (earlier === 'closed') await closeAlerts(paymentId)
        await recover()
        expect(await codesOf(paymentId)).toEqual(['captured_above_due'])
        await taken(paymentId)
      },
    )

    it('goes by each venue’s own request', async () => {
      const here = await playedAgo('Due at one venue', TOLD_AFTER_MS)
      const home = { venueId, accountRef }
      const other = await prepareVenue(pool, tenantId, {
        name: 'Трети клуб',
        slug: testSlug('songs-third'),
      })
      venueId = other.id as VenueId
      let there: Awaited<ReturnType<typeof playedAgo>>
      try {
        await openEvening()
        there = await playedAgo('Just played at the other', SONG_TAKE_AFTER_MS)
        await recover()
        expect(await codesOf(here.paymentId)).toEqual(['not_taken'])
        expect(await codesOf(there.paymentId)).toEqual([])
        await markedAgo(there.requestId, TOLD_AFTER_MS)
        await recover()
        expect(await codesOf(here.paymentId)).toEqual(['not_taken'])
        expect(await codesOf(there.paymentId)).toEqual(['not_taken'])
        expect(
          await query('select subject_id, venue_id from restro.alerts where subject_id = any($1)', [
            [here.paymentId, there.paymentId],
          ]),
        ).toEqual(
          expect.arrayContaining([
            { subject_id: here.paymentId, venue_id: home.venueId },
            { subject_id: there.paymentId, venue_id: other.id },
          ]),
        )
        await taken(there.paymentId)
        // Its night is over, so the cases after this one find only the first venue's.
        await apply({ type: 'song_night.sweep', serviceDate: night } as ServiceCommand, worker())
      } finally {
        venueId = home.venueId
        accountRef = home.accountRef
      }
      await taken(here.paymentId)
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

  it("lets a hold go at the night's end though the venue switched song requests off (#523, D210)", async () => {
    // A venue of its own: the first venue's night is already over here.
    const home = { venueId, accountRef }
    const other = await prepareVenue(pool, tenantId, {
      name: 'Клуб с изключен модул',
      slug: testSlug('songs-off'),
    })
    venueId = other.id as VenueId
    try {
      await openEvening()
      const { requestId, paymentId } = await held('Switched off mid-night')
      await prepareModules(pool, tenantId, { venueId, modules: { song_requests: false } })

      const tomorrow = new Date(Date.now() + 2 * 24 * 3_600_000)
      expect(await unsweptSongNights(pool, tomorrow, log)).toContainEqual({
        tenantId,
        venueId,
        serviceDate: night,
      })
      await apply({ type: 'song_night.sweep', serviceDate: night } as ServiceCommand, worker())
      expect(await request(requestId)).toMatchObject({ status: 'swept', reason: 'night_ended' })
      expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
        kind: 'at',
        state: 'released',
      })
      expect(await stored(paymentId)).toMatchObject({ state: 'released', captured_minor: null })
    } finally {
      venueId = home.venueId
      accountRef = home.accountRef
    }
  })
})
