// The lifecycle of alerts (#83; D120, D122 §7) on a real Postgres, as the restro_app role: Done in
// Tonight and from Telegram, what the worker records it sent, the pauses kept as alerts, and the
// staff devices for Web Push. Skipped without a database.

import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { seedAuthority } from '../access/seed-authority'

import { createIntegration } from '../apply/sources'
import { hasDatabase, testSlug } from '../apply/test-database'
import { newId } from '../ids'
import { prepareVenue } from '../testing/prepare-venue'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { readDelivery } from './alert-delivery'
import { endpointHashOf, PushSubscribeSchema } from './alerts'
import { applyOrganization, applyService, type ServiceContext } from './index'
import { readTonight } from './read'

describe('the push services a device may name (RR-86)', () => {
  const BACKSLASH = String.fromCharCode(92)
  const accepted = (endpoint: string) =>
    PushSubscribeSchema.safeParse({
      type: 'push.subscribe',
      endpoint,
      p256dh: 'B'.repeat(87),
      auth: 'a'.repeat(22),
    }).success

  it.each([
    'https://fcm.googleapis.com/fcm/send/abc',
    'https://jmt17.google.com/fcm/send/abc',
    'https://updates.push.services.mozilla.com/wpush/v2/abc',
    'https://web.push.apple.com/abc',
    'https://wns2-par02p.notify.windows.com/w/?token=abc',
  ])('accepts %s', (endpoint) => {
    expect(accepted(endpoint)).toBe(true)
  })

  it.each([
    // Lookalikes.
    'https://evilpush.apple.com.example.org/abc',
    'https://web.push.apple.com.example.org/abc',
    'https://xnotify.windows.com/abc',
    'https://evilfcm.googleapis.com/abc',
    'https://google.com/abc',
    'https://mail.google.com/abc',
    'https://evil.jmt17.google.com/abc',
    'https://notjmt17.google.com/abc',
    'https://jmt1700.google.com/abc',
    'https://jmt17.google.com.example.org/abc',
    'https://sub.fcm.googleapis.com/abc',
    'https://fcm.googleapis.com.example.org/abc',
    'https://push.apple.com/abc',
    // Not https.
    'http://fcm.googleapis.com/fcm/send/abc',
    // A port, even the default one.
    'https://fcm.googleapis.com:8443/fcm/send/abc',
    'https://fcm.googleapis.com:443/fcm/send/abc',
    // A user or password in the address.
    'https://user@fcm.googleapis.com/fcm/send/abc',
    'https://user:secret@fcm.googleapis.com/fcm/send/abc',
    'https://fcm.googleapis.com@example.org/abc',
    // Internal addresses.
    'https://localhost/abc',
    'https://127.0.0.1/abc',
    'https://10.0.0.5/abc',
    'https://169.254.169.254/latest/meta-data',
    'https://[::1]/abc',
    // What parsers read differently.
    `https://fcm.googleapis.com${BACKSLASH}@example.org/abc`,
    'https://FCM.GOOGLEAPIS.COM/fcm/send/abc',
    'https://fcm.googleapis.com./fcm/send/abc',
    // Not an address.
    'https://fcm.googleapis.com',
    'not an address',
    '',
  ])('refuses %s', (endpoint) => {
    expect(accepted(endpoint)).toBe(false)
  })
})

describe.skipIf(!hasDatabase)('alerts (as the restro_app role)', () => {
  let world: ServiceWorld
  let ownerId: string
  let answererId: string
  let plainId: string
  let operatorId: string

  beforeAll(async () => {
    world = await openServiceWorld('alerts')
    ownerId = await world.addUser('owner')
    answererId = await world.addUser('member')
    await world.addStaff(['alerts.answer'], answererId)
    plainId = await world.addUser('member')
    await world.addStaff(['tables.open_close'], plainId)
    operatorId = await world.addUser()
    await world.addOperator(operatorId)
  })

  afterAll(async () => {
    await world?.close()
  })

  const user = (userId: string, via?: 'tonight' | 'telegram'): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'staff',
    actor: { kind: 'user', userId, sessionId: via === 'telegram' ? 'telegram:-100' : 'session-1' },
    jobId: `alerts-${randomUUID()}`,
    ...(via === undefined ? {} : { via }),
  })
  const worker = (): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'worker',
    actor: { kind: 'system' },
    jobId: `alerts-worker-${randomUUID()}`,
  })

  async function seed(
    kind: string,
    options: { audience?: 'venue' | 'restro'; permission?: string | null; subject?: string } = {},
  ): Promise<string> {
    const id = newId('al')
    await world.owner.query(
      `insert into restro.alerts
         (id, tenant_id, venue_id, service_date, kind, audience, subject_id, permission, details,
          source, actor, job_id)
       values ($1, $2, $3, current_date, $4, $5, $6, $7, '{"reference":"K7Q"}'::jsonb,
               'restro', 'system', 'test-seed')`,
      [
        id,
        world.tenantId,
        world.venueId,
        kind,
        options.audience ?? 'venue',
        options.subject ?? newId('so'),
        options.permission === undefined ? 'alerts.answer' : options.permission,
      ],
    )
    return id
  }
  const alertRow = async (id: string) =>
    (
      await world.owner.query<{
        done_at: Date | null
        done_by: string | null
        via: string | null
        details: Record<string, unknown>
        telegram_message_ref: string | null
      }>(
        'select done_at, done_by, via, details, telegram_message_ref from restro.alerts where id = $1',
        [id],
      )
    ).rows[0]
  const done = (alertId: string, context: ServiceContext) =>
    applyService(world.app, { type: 'alert.done', alertId }, context)

  describe('Done', () => {
    it('marks an Unconfirmed order’s alert done and writes the Log entry', async () => {
      const id = await seed('order_unconfirmed')
      const { result } = await done(id, user(answererId, 'tonight'))
      expect(result).toMatchObject({ status: 'accepted', details: { changed: true } })
      const row = await alertRow(id)
      expect(row?.done_at).not.toBeNull()
      expect(row?.done_by).toBe(`user:${answererId}`)
      expect(row?.via).toBe('tonight')
      const log = await world.owner.query<{ via: string; reason: string }>(
        `select via, reason from restro.log_entries where kind = 'alert.done' and details ->> 'alertId' = $1`,
        [id],
      )
      expect(log.rows).toEqual([{ via: 'tonight', reason: 'order_unconfirmed' }])
    })

    it('records "via Telegram" when the venue group’s button was pressed', async () => {
      const id = await seed('order_unconfirmed')
      const { result } = await done(id, user(answererId, 'telegram'))
      expect(result.status).toBe('accepted')
      expect((await alertRow(id))?.via).toBe('telegram')
      const log = await world.owner.query<{ via: string }>(
        `select via from restro.log_entries where kind = 'alert.done' and details ->> 'alertId' = $1`,
        [id],
      )
      expect(log.rows).toEqual([{ via: 'telegram' }])
    })

    it('changes nothing the second time', async () => {
      const id = await seed('order_unconfirmed')
      await done(id, user(answererId))
      const first = await alertRow(id)
      const { result } = await done(id, user(answererId, 'telegram'))
      expect(result).toMatchObject({ status: 'accepted', details: { changed: false } })
      expect(await alertRow(id)).toEqual(first)
    })

    it('refuses an account whose role may not answer alerts', async () => {
      const id = await seed('order_unconfirmed')
      const { result } = await done(id, user(plainId))
      expect(result).toMatchObject({ status: 'refused', code: 'permission_denied' })
      expect((await alertRow(id))?.done_at).toBeNull()
    })

    it('lets an organisation owner answer, who holds every permission', async () => {
      const id = await seed('order_unconfirmed')
      const { result } = await done(id, user(ownerId))
      expect(result.status).toBe('accepted')
    })

    it('refuses an alert whose own permission the person lacks', async () => {
      const id = await seed('payment_refund_alarm')
      const { result } = await done(id, user(answererId))
      expect(result).toMatchObject({ status: 'refused', code: 'permission_denied' })
      // Whatever its row was raised with: only its kind says whose it is.
      const calls = await seed('order_unconfirmed', { permission: 'money.follow_up' })
      expect((await done(calls, user(answererId))).result.status).toBe('accepted')
    })

    it('keeps the Restro team’s alerts for an operator', async () => {
      const id = await seed('order_pace', { audience: 'restro', permission: null })
      const refused = await done(id, user(answererId))
      expect(refused.result).toMatchObject({ status: 'refused', code: 'alert_missing' })
      const { result } = await applyService(
        world.app,
        { type: 'alert.done', alertId: id },
        {
          ...user(operatorId),
          actor: { kind: 'operator', userId: operatorId, sessionId: 'sess-operator' },
        },
      )
      expect(result).toMatchObject({ status: 'accepted' })
    })

    it('has no Done for a pause, which closes when it lifts', async () => {
      const id = await seed('ordering_paused', { permission: null })
      const { result } = await done(id, user(ownerId))
      expect(result).toMatchObject({ status: 'refused', code: 'alert_closes_itself' })
    })

    it("has no Done for a card payment's question, which only its answer closes (#112)", async () => {
      for (const kind of ['payment_unconfirmed', 'payment_lines_not_back']) {
        const id = await seed(kind, { permission: 'money.follow_up' })
        const { result } = await done(id, user(ownerId))
        expect(result).toMatchObject({ status: 'refused', code: 'alert_needs_answer' })
      }
    })

    it('does not know an alert of another venue or one that is not there', async () => {
      const { result } = await done(newId('al'), user(ownerId))
      expect(result).toMatchObject({ status: 'refused', code: 'alert_missing' })
    })

    it('is refused from a guest or the worker', async () => {
      const id = await seed('order_unconfirmed')
      const { result } = await applyService(
        world.app,
        { type: 'alert.done', alertId: id },
        worker(),
      )
      expect(result).toMatchObject({ status: 'refused', code: 'origin_not_allowed' })
    })
  })

  describe('what the worker records', () => {
    it('keeps what each receiver was told, and the Telegram message to edit', async () => {
      const id = await seed('order_unconfirmed')
      const sent = await applyService(
        world.app,
        {
          type: 'alert.delivered',
          alertIds: [id],
          receiver: 'venueTelegram',
          step: 'new',
          telegramRef: '-100123:42',
        },
        worker(),
      )
      expect(sent.result).toMatchObject({ status: 'accepted', details: { recorded: 1 } })
      await applyService(
        world.app,
        { type: 'alert.delivered', alertIds: [id], receiver: 'push', step: 'new' },
        worker(),
      )
      const row = await alertRow(id)
      expect(row?.telegram_message_ref).toBe('-100123:42')
      const delivery = readDelivery(row?.details ?? {})
      expect(delivery.venueTelegram?.count).toBe(1)
      expect(delivery.push?.count).toBe(1)
      expect(row?.details.reference).toBe('K7Q')
    })

    it('marks alerts raised while the venue was closed as never to be sent', async () => {
      const id = await seed('order_unconfirmed')
      await applyService(world.app, { type: 'alert.suppressed', alertIds: [id] }, worker())
      expect(readDelivery((await alertRow(id))?.details ?? {}).suppressed).toBe(true)
    })

    it('is the worker’s alone', async () => {
      const id = await seed('order_unconfirmed')
      const { result } = await applyService(
        world.app,
        { type: 'alert.suppressed', alertIds: [id] },
        user(ownerId),
      )
      expect(result).toMatchObject({ status: 'refused', code: 'origin_not_allowed' })
    })
  })

  describe('a pause kept as an alert', () => {
    const pausedAlerts = async () =>
      (
        await world.owner.query<{ id: string; done_at: Date | null; subject_id: string }>(
          `select id, done_at, subject_id from restro.alerts where venue_id = $1 and kind = 'ordering_paused' order by raised_at`,
          [world.venueId],
        )
      ).rows
    // The Done test above seeded a pause alert of its own; this block starts from none.
    beforeAll(async () => {
      await world.owner.query(
        `delete from restro.alerts where venue_id = $1 and kind = 'ordering_paused'`,
        [world.venueId],
      )
    })
    const sync = () => applyService(world.app, { type: 'alerts.sync_pauses' }, worker())
    const pause = async () => {
      const { result } = await applyService(
        world.app,
        { type: 'ordering.pause', barId: null },
        user(ownerId),
      )
      if (result.status !== 'accepted') throw new Error(`pause refused: ${result.code}`)
      return String(result.details.pauseId)
    }
    const lift = (pauseId: string) =>
      applyService(world.app, { type: 'ordering.lift', pauseId }, user(ownerId))

    it('raises one alert per pause, closes it when the pause lifts, and reopens it when the pause returns', async () => {
      expect((await sync()).result).toMatchObject({
        details: { raised: 0, reopened: 0, closed: 0 },
      })

      const first = await pause()
      expect((await sync()).result).toMatchObject({ details: { raised: 1 } })
      expect((await sync()).result).toMatchObject({ details: { raised: 0, closed: 0 } })
      const [open] = await pausedAlerts()
      expect(open).toMatchObject({ done_at: null, subject_id: world.venueId })

      await lift(first)
      expect((await sync()).result).toMatchObject({ details: { closed: 1 } })
      expect((await pausedAlerts())[0]?.done_at).not.toBeNull()

      // Back within 10 minutes and before anyone heard "back": the same pause.
      await pause()
      expect((await sync()).result).toMatchObject({ details: { raised: 0, reopened: 1 } })
      const after = await pausedAlerts()
      expect(after).toHaveLength(1)
      expect(after[0]).toMatchObject({ id: open?.id, done_at: null })
    })

    it('starts a new alert once "back" was told', async () => {
      const [existing] = await pausedAlerts()
      const id = existing?.id as string
      const current = await world.owner.query<{ id: string }>(
        `select id from restro.pauses where venue_id = $1 and lifted_at is null`,
        [world.venueId],
      )
      await lift(String(current.rows[0]?.id))
      await sync()
      await applyService(
        world.app,
        { type: 'alert.delivered', alertIds: [id], receiver: 'team', step: 'back' },
        worker(),
      )
      await pause()
      expect((await sync()).result).toMatchObject({ details: { raised: 1, reopened: 0 } })
      expect(await pausedAlerts()).toHaveLength(2)
    })
  })

  describe('a paused connection that a venue with Ordering off shares (#1339)', () => {
    let other: string
    let integrationId: string

    beforeAll(async () => {
      other = (
        await prepareVenue(world.app, world.tenantId, {
          name: 'No ordering here',
          slug: testSlug('alerts-off'),
        })
      ).id
      integrationId = (
        await createIntegration(world.app, seedAuthority(world.tenantId), {
          kind: 'sim',
          host: '127.0.0.1:9432',
        })
      ).id
    })
    beforeEach(async () => {
      await world.owner.query('delete from restro.alerts where tenant_id = $1 and kind = $2', [
        world.tenantId,
        'ordering_paused',
      ])
      await world.owner.query('delete from restro.pauses where tenant_id = $1', [world.tenantId])
      await setOrdering(world.venueId, true)
      await setOrdering(other, false)
      for (const venueId of [world.venueId, other]) {
        await run(venueId, {
          type: 'connection.pause',
          integrationId,
          cause: 'pos_unreachable',
          unstable: false,
          nextProbeAt: new Date(Date.now() + 15_000).toISOString(),
          breaker: { open: { since: 1 } },
        })
      }
    })

    const setOrdering = (venueId: string, ordering: boolean) =>
      world.owner.query(
        `update restro.venues set settings = settings || jsonb_build_object('modules', $2::jsonb) where id = $1`,
        [venueId, JSON.stringify({ ordering, reservations: true, song_requests: false })],
      )
    const run = async (venueId: string, command: Record<string, unknown>) => {
      const { result } = await applyService(world.app, command, { ...worker(), venueId })
      if (result.status !== 'accepted') throw new Error(`refused: ${result.code}`)
      return result.details
    }
    const sync = (venueId: string) => run(venueId, { type: 'alerts.sync_pauses' })
    const endPause = () =>
      world.owner.query('update restro.pauses set lifted_at = now() where tenant_id = $1', [
        world.tenantId,
      ])
    const alertsOf = async (venueId: string) =>
      (
        await world.owner.query<{ id: string; audience: string; done_at: Date | null }>(
          `select id, audience, done_at from restro.alerts
           where venue_id = $1 and kind = 'ordering_paused' order by raised_at`,
          [venueId],
        )
      ).rows
    /** The Log's lines about these alerts, oldest first. */
    const logOf = async (venueId: string) => {
      const ids = (await alertsOf(venueId)).map((row) => row.id)
      const { rows } = await world.owner.query<{ kind: string; lifted: boolean | null }>(
        `select kind, (details ->> 'lifted')::boolean as lifted from restro.log_entries
         where venue_id = $1 and details ->> 'alertId' = any($2) order by seq`,
        [venueId, ids],
      )
      return rows
    }

    it('is an alert at the venue that takes orders, and Restro’s team’s alone at the other', async () => {
      await sync(world.venueId)
      await sync(other)
      expect(await alertsOf(world.venueId)).toMatchObject([{ audience: 'venue', done_at: null }])
      expect(await alertsOf(other)).toMatchObject([{ audience: 'restro', done_at: null }])
      expect(await logOf(world.venueId)).toEqual([{ kind: 'alert.raised', lifted: null }])
      expect(await logOf(other)).toEqual([])
      // The connection stays paused for both.
      const { rows } = await world.owner.query<{ venues: string[] }>(
        `select details -> 'venueIds' as venues from restro.pauses where target_id = $1`,
        [integrationId],
      )
      expect(rows).toEqual([{ venues: [world.venueId, other] }])

      await endPause()
      await sync(world.venueId)
      await sync(other)
      expect((await alertsOf(other))[0]?.done_at).not.toBeNull()
      expect(await logOf(world.venueId)).toEqual([
        { kind: 'alert.raised', lifted: null },
        { kind: 'alert.done', lifted: true },
      ])
      expect(await logOf(other)).toEqual([])
    })

    it('becomes the venue’s when Ordering is switched on during the pause', async () => {
      await sync(other)
      await setOrdering(other, true)
      expect(await sync(other)).toMatchObject({ raised: 0, reopened: 0, closed: 0, moved: 1 })
      expect(await alertsOf(other)).toMatchObject([{ audience: 'venue', done_at: null }])
      expect(await logOf(other)).toEqual([{ kind: 'alert.raised', lifted: null }])
      // Once only.
      expect(await sync(other)).toMatchObject({ moved: 0 })
    })

    it('leaves the venue when Ordering is switched off during the pause, and never says it lifted', async () => {
      await sync(world.venueId)
      await setOrdering(world.venueId, false)
      expect(await sync(world.venueId)).toMatchObject({ closed: 0, moved: 1 })
      expect(await alertsOf(world.venueId)).toMatchObject([{ audience: 'restro', done_at: null }])
      expect(await logOf(world.venueId)).toEqual([
        { kind: 'alert.raised', lifted: null },
        { kind: 'alert.done', lifted: null },
      ])
    })

    it('reopens the same alert for whoever it is for now, when the pause returns within 10 minutes', async () => {
      await sync(other)
      const [before] = await alertsOf(other)
      await endPause()
      await sync(other)
      await setOrdering(other, true)
      await world.owner.query('update restro.pauses set lifted_at = null where tenant_id = $1', [
        world.tenantId,
      ])
      expect(await sync(other)).toMatchObject({ raised: 0, reopened: 1 })
      expect(await alertsOf(other)).toMatchObject([
        { id: before?.id, audience: 'venue', done_at: null },
      ])
      expect(await logOf(other)).toEqual([{ kind: 'alert.raised', lifted: null }])
    })

    it('is not on Tonight for the venue’s people, only for Restro’s team', async () => {
      await sync(other)
      const seen = async (actor: ServiceContext['actor']) => {
        const read = await readTonight(world.app, {
          tenantId: world.tenantId,
          venueId: other,
          actor,
        })
        if (!read.ok) throw new Error('Tonight was refused')
        return read.tonight.alerts.map((alert) => alert.kind)
      }
      expect(await seen({ kind: 'user', userId: ownerId, sessionId: 'session-1' })).toEqual([])
      expect(await seen({ kind: 'operator', userId: operatorId, sessionId: 'session-1' })).toEqual([
        'ordering_paused',
      ])
    })
  })

  describe('devices for Web Push', () => {
    const subscription = (n: number) => ({
      endpoint: `https://fcm.googleapis.com/fcm/send/${n}-${'x'.repeat(30)}`,
      p256dh: 'B'.repeat(87),
      auth: 'a'.repeat(22),
    })
    const stored = async (endpoint: string) =>
      (
        await world.owner.query<{ user_id: string; revoked_at: Date | null }>(
          'select user_id, revoked_at from restro.push_subscriptions where endpoint_hash = $1',
          [endpointHashOf(endpoint)],
        )
      ).rows[0]

    it('stores a signed-in account’s device, and moves it to the next account that signs in', async () => {
      const device = subscription(1)
      const first = await applyService(
        world.app,
        { type: 'push.subscribe', ...device },
        user(answererId),
      )
      expect(first.result.status).toBe('accepted')
      expect((await stored(device.endpoint))?.user_id).toBe(answererId)
      await applyService(world.app, { type: 'push.subscribe', ...device }, user(ownerId))
      expect((await stored(device.endpoint))?.user_id).toBe(ownerId)
    })

    it('is for accounts that may answer alerts', async () => {
      const { result } = await applyService(
        world.app,
        { type: 'push.subscribe', ...subscription(4) },
        user(plainId),
      )
      expect(result).toMatchObject({ status: 'refused', code: 'permission_denied' })
    })

    it('refuses a PIN on a shared device, which has no account of its own', async () => {
      const device = subscription(2)
      const sessionId = `shared-${randomUUID()}`
      await world.addSharedDevice(sessionId)
      const staffMemberId = await world.addStaff(['alerts.answer'])
      const { result } = await applyService(
        world.app,
        { type: 'push.subscribe', ...subscription(2) },
        {
          ...user(ownerId),
          actor: { kind: 'staff', staffMemberId, sessionId },
        },
      )
      expect(result).toMatchObject({ status: 'refused', code: 'account_required' })
      expect(await stored(device.endpoint)).toBeUndefined()
    })

    describe('on the bar tablet (D120, RR-86)', () => {
      const onTablet = (userId: string, sessionId: string): ServiceContext => ({
        ...user(userId),
        actor: { kind: 'user', userId, sessionId },
      })

      it('lets the tablet’s account subscribe with no PIN: the row lands on that account', async () => {
        const device = subscription(5)
        const sessionId = `shared-${randomUUID()}`
        await world.addSharedDevice(sessionId)
        const { result } = await applyService(
          world.app,
          { type: 'push.subscribe', ...device },
          onTablet(plainId, sessionId),
        )
        expect(result.status).toBe('accepted')
        expect((await stored(device.endpoint))?.user_id).toBe(plainId)
      })

      it('still asks a PIN to end it: no silent, nameless Off (D122 §7)', async () => {
        const device = subscription(6)
        const sessionId = `shared-${randomUUID()}`
        await world.addSharedDevice(sessionId)
        await applyService(
          world.app,
          { type: 'push.subscribe', ...device },
          onTablet(ownerId, sessionId),
        )
        const { result } = await applyService(
          world.app,
          { type: 'push.revoke', endpointHash: endpointHashOf(device.endpoint) },
          onTablet(ownerId, sessionId),
        )
        expect(result).toMatchObject({ status: 'refused', code: 'pin_required' })
        expect((await stored(device.endpoint))?.revoked_at).toBeNull()
      })

      it('refuses the tablet of another venue, and stores nothing (RR-84)', async () => {
        const other = await prepareVenue(world.app, world.tenantId, {
          name: 'Second club',
          slug: testSlug('alerts-second'),
        })
        const sessionId = `shared-${randomUUID()}`
        await world.addSharedDevice(sessionId)
        const device = subscription(7)
        const { result } = await applyService(
          world.app,
          { type: 'push.subscribe', ...device },
          { ...onTablet(ownerId, sessionId), venueId: other.id },
        )
        expect(result).toMatchObject({ status: 'refused', code: 'actor_unknown' })
        expect(await stored(device.endpoint)).toBeUndefined()
      })
    })

    it('ends one account’s alerts on a device it signed out on, and nobody else’s', async () => {
      const device = subscription(8)
      await applyService(world.app, { type: 'push.subscribe', ...device }, user(answererId))
      const end = (userId: string) =>
        applyOrganization(
          world.app,
          { type: 'push.end', userId, endpointHash: endpointHashOf(device.endpoint) },
          {
            tenantId: world.tenantId,
            origin: 'worker',
            actor: { kind: 'system' },
            jobId: newId('jb'),
          },
        )
      expect(await end(ownerId)).toMatchObject({ status: 'accepted' })
      expect((await stored(device.endpoint))?.revoked_at).toBeNull()
      expect(await end(answererId)).toMatchObject({ status: 'accepted' })
      const ended = (await stored(device.endpoint))?.revoked_at
      expect(ended).not.toBeNull()
      // Asked again it changes nothing.
      expect(await end(answererId)).toMatchObject({ status: 'accepted' })
      expect((await stored(device.endpoint))?.revoked_at).toEqual(ended)
    })

    it('ends a device for its own account, never for another, and for the worker', async () => {
      const device = subscription(3)
      await applyService(world.app, { type: 'push.subscribe', ...device }, user(answererId))
      const endpointHash = endpointHashOf(device.endpoint)

      await applyService(world.app, { type: 'push.revoke', endpointHash }, user(ownerId))
      expect((await stored(device.endpoint))?.revoked_at).toBeNull()

      await applyService(world.app, { type: 'push.revoke', endpointHash }, user(answererId))
      expect((await stored(device.endpoint))?.revoked_at).not.toBeNull()

      await applyService(world.app, { type: 'push.subscribe', ...device }, user(answererId))
      expect((await stored(device.endpoint))?.revoked_at).toBeNull()
      await applyService(world.app, { type: 'push.expire', endpointHash }, worker())
      expect((await stored(device.endpoint))?.revoked_at).not.toBeNull()
    })
  })
})
