// Alerts reach people (#83; D120, D122 §7) on Postgres, with Web Push and Telegram replaced by
// fakes: an Unconfirmed order goes once to the ticked devices, the venue group (with Done) and the
// Restro team; nothing goes while the venue is closed; a pause is announced, reminded to the owners
// and the team, and announced as over once it has stayed over; a Done in Tonight edits the group's
// message; a Done from the group works for a linked account whose role may press it and for no one
// else, and the Log says "via Telegram".
//
// The clock is the real one plus an offset, because the database stamps what it records with its
// own clock (the alerts' raised and done times, and when each message was sent). So the clock
// cannot be pinned to a fixed date. Instead the venue's time zone is set, once, to the whole-hour
// zone in which it is about noon when the file starts (`middayZone`): the hours (ALL_DAYS end at
// 07:00) are then hours away at whatever time of day the file runs, offsets of an hour included.

import { randomUUID } from 'node:crypto'
import { DEFAULT_ORDERING_SETTINGS, newId } from '@restro/core'
import {
  changeVenueLanguages,
  createArea,
  createIntegration,
  createTable,
} from '@restro/core/apply'
import { prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { newPermissionsOfRole } from '@restro/core/role-rows-testing'
import { seedAuthority } from '@restro/core/seed-authority'
import { applyService, type ServiceContext } from '@restro/core/service'
import { createPool, type DbPool } from '@restro/db'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { deliverAlerts, doneByName } from '../src/alerts/deliver'
import { sendNightReport } from '../src/alerts/night-report'
import type { DeviceSubscription, PushOutcome, PushPayload, PushSender } from '../src/alerts/push'
import type { MessageRef, TelegramClient } from '../src/alerts/telegram'
import { handlePress } from '../src/alerts/telegram-poller'
import {
  allowSlowSetup,
  createTestDatabase,
  hasDatabase,
  roleRowsBy,
  type TestDatabase,
  testSlug,
  withOwnerClient,
} from './database'
import { middayZone } from './midday-zone'

allowSlowSetup()

const VENUE_CHAT = '-100500'
const TEAM_CHAT = '-100999'
const ALL_DAYS = { opens: '07:00', lastOrders: '06:00', closes: '06:59' }
const OPEN_ALL_WEEK = Object.fromEntries(
  ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((day) => [day, ALL_DAYS]),
)
const NO_WEEKDAY = DEFAULT_ORDERING_SETTINGS.serviceHours
/**
 * Closed on the test's day, at a venue that has hours: open only on the weekday three days after
 * today in UTC, which no time zone is within a day of. A venue with no weekday opened isn't closed
 * (#1336).
 */
const CLOSED_TODAY = {
  ...NO_WEEKDAY,
  [['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][(new Date().getUTCDay() + 3) % 7] as string]:
    ALL_DAYS,
}
const quiet = {
  warn: () => undefined,
  error: (...args: unknown[]) => console.error(...args),
  info: () => undefined,
}

describe.skipIf(!hasDatabase)('alerts reach people', () => {
  let db: TestDatabase
  let pool: DbPool
  const tenantId = newId('tn')
  let venueId: string
  let tableId: string
  let ownerId: string
  let answererId: string
  let plainId: string
  let offsetMs = 0
  const now = () => new Date(Date.now() + offsetMs)

  const pushed: { device: DeviceSubscription; payload: PushPayload }[] = []
  const outcomes = new Map<string, PushOutcome>()
  /** Runs once, while the first push of a pass is on its way. */
  let whileSending: (() => Promise<unknown>) | null = null
  const push: PushSender = {
    async send(device, payload) {
      pushed.push({ device, payload })
      const meanwhile = whileSending
      whileSending = null
      await meanwhile?.()
      return outcomes.get(device.endpoint) ?? 'sent'
    },
  }
  const sent: {
    chatId: string
    text: string
    doneFor: string | undefined
    doneLabel: string | undefined
  }[] = []
  const edits: { ref: MessageRef; text: string }[] = []
  const answers: string[] = []
  let nextMessage = 100
  const telegram: TelegramClient = {
    async sendMessage(chatId, text, options) {
      sent.push({
        chatId,
        text,
        doneFor: options?.doneFor,
        doneLabel: options?.doneLabel,
      })
      return { chatId, messageId: nextMessage++ }
    },
    async editMessage(ref, text) {
      edits.push({ ref, text })
    },
    async answerCallback(_id, text) {
      answers.push(text)
    },
    async getMe() {
      return { username: 'restro_bot' }
    },
    async getUpdates() {
      return []
    },
  }
  const retryAfter = new Map<string, number>()
  const pass = () =>
    deliverAlerts({ pool, log: quiet, now, push, telegram, teamChatId: TEAM_CHAT, retryAfter })

  const query = (sql: string, values: unknown[] = []) =>
    withOwnerClient(db.ownerUrl, async (client) => (await client.query(sql, values)).rows)
  const setOrdering = (patch: Record<string, unknown>) =>
    query(
      `update restro.venues set settings = settings || jsonb_build_object('ordering', $2::jsonb) where id = $1`,
      [
        venueId,
        JSON.stringify({
          ...DEFAULT_ORDERING_SETTINGS,
          serviceHours: OPEN_ALL_WEEK,
          alertRecipientUserIds: [ownerId, answererId],
          telegramChatId: VENUE_CHAT,
          ...patch,
        }),
      ],
    )
  const user = (userId: string, via?: 'telegram'): ServiceContext => ({
    tenantId,
    venueId,
    origin: 'staff',
    actor: { kind: 'user', userId, sessionId: 'session-1' },
    jobId: `alerts-${randomUUID()}`,
    ...(via === undefined ? {} : { via }),
  })
  async function addUser(role?: string): Promise<string> {
    const id = `alerts-${newId('us').slice(3)}`
    const name = role === 'owner' ? 'Olga Owner' : 'A person'
    await query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
      id,
      name,
      `${id}@example.test`,
    ])
    if (role !== undefined) {
      await query(
        'insert into restro.auth_member (id, organization_id, user_id, role) values ($1, $2, $3, $4)',
        [`mb-${id}`, tenantId, id, 'member'],
      )
      if (role === 'owner' || role === 'admin')
        await roleRowsBy(query, tenantId).holdEverywhere(id, role, name)
    }
    return id
  }
  async function addStaff(
    name: string,
    permissions: string[],
    userId: string,
    telegramUserId: string | null,
  ): Promise<void> {
    const roles = roleRowsBy(query, tenantId)
    const staffMemberId = await roles.personOf(userId, name)
    await query('update restro.staff_members set telegram_user_id = $2 where id = $1', [
      staffMemberId,
      telegramUserId,
    ])
    const roleId = await roles.venueRole({ venueId, name: `Role of ${name}`, permissions })
    await roles.holdAtVenue(staffMemberId, venueId, roleId)
  }
  async function seedAlert(
    kind: string,
    options: {
      secondsAgo?: number
      audience?: string
      permission?: string
      details?: Record<string, unknown>
    } = {},
  ): Promise<string> {
    const id = newId('al')
    await query(
      `insert into restro.alerts
         (id, tenant_id, venue_id, service_date, kind, audience, subject_id, permission, details,
          raised_at, source, actor, job_id)
       values ($1, $2, $3, current_date, $4, $5, $6, $7, $8::jsonb,
               now() + ($9 || ' milliseconds')::interval - ($10 || ' seconds')::interval,
               'restro', 'system', 'test-seed')`,
      [
        id,
        tenantId,
        venueId,
        kind,
        options.audience ?? 'venue',
        tableId,
        options.audience === 'restro' ? null : (options.permission ?? 'alerts.answer'),
        JSON.stringify({
          reference: 'K7Q',
          tableId,
          items: [{ name: 'Gin tonic', options: [], qty: 2 }],
          ...options.details,
        }),
        String(offsetMs),
        String(options.secondsAgo ?? 60),
      ],
    )
    return id
  }
  const rowOf = async (id: string) =>
    (
      (await query(
        'select done_at, done_by, via, details, telegram_message_ref from restro.alerts where id = $1',
        [id],
      )) as {
        done_at: Date | null
        done_by: string | null
        via: string | null
        details: { delivery?: Record<string, unknown> }
        telegram_message_ref: string | null
      }[]
    )[0]
  /** Each ticked account has one installed device (again: a test may have ended one). */
  async function subscribeDevices(): Promise<void> {
    for (const [userId, n] of [
      [ownerId, 1],
      [answererId, 2],
    ] as const) {
      const { result } = await applyService(
        pool,
        {
          type: 'push.subscribe',
          endpoint: `https://fcm.googleapis.com/fcm/send/${n}-${'x'.repeat(30)}`,
          p256dh: 'B'.repeat(87),
          auth: 'a'.repeat(22),
        },
        user(userId),
      )
      if (result.status !== 'accepted') throw new Error(`subscribe refused: ${result.code}`)
    }
  }
  /** The venue's default language: the texts follow it (bg_BG is Bulgarian, anything else English). */
  const setLocale = (locale: 'bg_BG' | 'en_US') =>
    query('update restro.venues set default_locale = $2 where id = $1', [venueId, locale])
  const wipe = async () => {
    await query('delete from restro.alerts where venue_id = $1', [venueId])
    await query('delete from restro.pauses where venue_id = $1', [venueId])
    pushed.length = 0
    sent.length = 0
    edits.length = 0
    answers.length = 0
    outcomes.clear()
    retryAfter.clear()
    nextMessage = 100
    offsetMs = 0
    if (ownerId !== undefined) {
      await subscribeDevices()
      await setLocale('en_US')
    }
  }

  beforeAll(async () => {
    db = await createTestDatabase()
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-alerts-tests', max: 4 })
    await prepareTenant(pool, { tenantId, name: 'Alerts club' })
    await query(
      `insert into restro.auth_organization (id, name, slug) values ($1, 'Alerts club', $2)`,
      [tenantId, `alerts-${newId('tn').slice(3, 11)}`],
    )
    const venue = await prepareVenue(pool, tenantId, {
      name: 'Club Nova',
      slug: testSlug('alerts'),
    })
    venueId = venue.id
    const area = await createArea(pool, seedAuthority(tenantId), venue.id, 'Hall')
    if (!area.ok) throw new Error(area.reason)
    const table = await createTable(pool, seedAuthority(tenantId), {
      areaId: area.area.id,
      name: null,
      number: '7',
    })
    if (!table.ok) throw new Error(table.reason)
    tableId = table.table.id

    ownerId = await addUser('owner')
    answererId = await addUser('member')
    plainId = await addUser('member')
    await addStaff('Maria', ['alerts.answer'], answererId, '555')
    await addStaff('Pavel', ['tables.open_close'], plainId, '777')
    await setOrdering({})
    // The test's clock runs up to 70 minutes past the start: the venue is open for the whole file.
    await query('update restro.venues set timezone = $2 where id = $1', [
      venueId,
      middayZone(new Date()),
    ])
    await subscribeDevices()
    await setLocale('en_US')
  }, 240_000)

  afterAll(async () => {
    await pool?.end()
    await db?.drop()
  })

  beforeEach(wipe)

  describe('a person who left (#1252)', () => {
    it('is still the name after "Done by", unless somebody else has the account now', async () => {
      const userId = await addUser('member')
      const name = () => doneByName(pool, tenantId, `user:${userId}`, 'en')
      expect(await name()).toBe('A person')
      const left = (who: string, daysAgo: number) =>
        query(
          `update restro.staff_members set archived_at = now() - make_interval(days => $3)
            where user_id = $1 and display_name = $2`,
          [userId, who, daysAgo],
        )
      await addStaff('Ana', [], userId, null)
      await left('Ana', 2)
      expect(await name()).toBe('Ana')
      await addStaff('Boris', [], userId, null)
      expect(await name()).toBe('Boris')
      await left('Boris', 1)
      expect(await name()).toBe('Boris')
    })

    /** Somebody with a phone, ticked for alerts, whose role holds the money alerts too. */
    async function joins(): Promise<{ userId: string; staffMemberId: string; endpoint: string }> {
      const userId = await addUser('member')
      await addStaff('Leaver', ['alerts.answer', 'money.follow_up'], userId, null)
      const rows = (await query('select id from restro.staff_members where user_id = $1', [
        userId,
      ])) as { id: string }[]
      const endpoint = `https://fcm.googleapis.com/fcm/send/${userId}`
      await applyService(
        pool,
        { type: 'push.subscribe', endpoint, p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) },
        user(userId),
      )
      await setOrdering({ alertRecipientUserIds: [userId, ownerId] })
      return { userId, staffMemberId: rows[0]?.id ?? '', endpoint }
    }
    const leaves = async (type: 'staff.archive' | 'staff.unassign', staffMemberId: string) => {
      const { result } = await applyService(
        pool,
        { type, staffMemberId },
        { ...user(ownerId), signedInAt: new Date() },
      )
      if (result.status !== 'accepted') throw new Error(`refused: ${result.code}`)
    }
    const rang = (endpoint: string) =>
      pushed.filter((push) => push.device.endpoint === endpoint).length

    afterEach(async () => {
      whileSending = null
      await setOrdering({})
      await query('delete from restro.push_subscriptions where not (user_id = any($1))', [
        [ownerId, answererId],
      ])
    })

    it('gets no alert, on the list or by the permission their role held', async () => {
      const { staffMemberId, endpoint } = await joins()
      await leaves('staff.archive', staffMemberId)
      await seedAlert('order_unconfirmed')
      await seedAlert('payment_unconfirmed', { permission: 'money.follow_up' })
      await pass()
      expect(pushed.length).toBeGreaterThan(0)
      expect(rang(endpoint)).toBe(0)
    })

    it('gets none either when they left before their phone and their tick ended with them', async () => {
      const { userId, staffMemberId, endpoint } = await joins()
      await leaves('staff.archive', staffMemberId)
      // As rows from before #1252 are: the phone live and the tick still on.
      await query('update restro.push_subscriptions set revoked_at = null where user_id = $1', [
        userId,
      ])
      await setOrdering({ alertRecipientUserIds: [userId, ownerId] })
      await seedAlert('order_unconfirmed')
      await pass()
      expect(pushed.length).toBeGreaterThan(0)
      expect(rang(endpoint)).toBe(0)
    })

    it.each(['staff.archive', 'staff.unassign'] as const)(
      'is not rung by an alert already on its way when they leave (%s)',
      async (type) => {
        const { staffMemberId, endpoint } = await joins()
        await seedAlert('order_unconfirmed', { secondsAgo: 90 })
        await seedAlert('payment_unconfirmed', { permission: 'money.follow_up' })
        // Both are planned with them on the list; they leave while the first is being sent.
        whileSending = () => leaves(type, staffMemberId)
        await pass()
        expect(rang(endpoint)).toBe(1)
        // The rest of the list still hears both.
        expect(pushed).toHaveLength(3)
      },
    )
  })

  describe('an Unconfirmed order', () => {
    it('goes once to the ticked devices, the venue group with Done, and the Restro team', async () => {
      const id = await seedAlert('order_unconfirmed')
      expect(await pass()).toBe(3)

      expect(pushed.map((p) => p.device.endpoint.split('/').at(-1)?.slice(0, 1)).sort()).toEqual([
        '1',
        '2',
      ])
      expect(pushed[0]?.payload).toMatchObject({
        title: 'Table 7: an order couldn’t be confirmed',
        body: '2 × Gin tonic, ref K7Q. Check the bill in the POS.',
      })
      expect(JSON.stringify(pushed[0]?.payload)).not.toMatch(/so_|nd_|barsy/)

      const group = sent.filter((m) => m.chatId === VENUE_CHAT)
      expect(group).toHaveLength(1)
      expect(group[0]).toMatchObject({ doneFor: id })
      const team = sent.filter((m) => m.chatId === TEAM_CHAT)
      expect(team).toHaveLength(1)
      expect(team[0]?.text).toContain('Club Nova')
      expect(team[0]?.doneFor).toBeUndefined()

      const row = await rowOf(id)
      expect(row?.telegram_message_ref).toBe(`${VENUE_CHAT}:100`)
      expect(Object.keys(row?.details.delivery ?? {}).sort()).toEqual([
        'push',
        'team',
        'venueTelegram',
      ])
      expect(await pass()).toBe(0)
    })

    it('waits the first 10 seconds so a burst goes as one push', async () => {
      await seedAlert('order_unconfirmed', { secondsAgo: 2 })
      await pass()
      expect(pushed).toHaveLength(0)
      expect(sent.filter((m) => m.chatId === VENUE_CHAT)).toHaveLength(0)
    })

    it('is still waiting at 8 seconds', async () => {
      await seedAlert('order_unconfirmed', { secondsAgo: 8 })
      await pass()
      expect(pushed).toHaveLength(0)
      expect(sent.filter((m) => m.chatId === VENUE_CHAT)).toHaveLength(0)
    })

    it('reminds once after 10 minutes if nobody acted', async () => {
      await seedAlert('order_unconfirmed')
      await pass()
      pushed.length = 0
      offsetMs = 11 * 60_000
      await pass()
      expect(pushed.length).toBe(2)
      expect(pushed[0]?.payload.title).toBe('Reminder: Table 7: an order couldn’t be confirmed')
      pushed.length = 0
      offsetMs = 25 * 60_000
      await pass()
      expect(pushed).toHaveLength(0)
    })

    it('says Done by whom in the group when it is answered in Tonight', async () => {
      const id = await seedAlert('order_unconfirmed')
      await pass()
      const done = await applyService(pool, { type: 'alert.done', alertId: id }, user(ownerId))
      expect(done.result.status).toBe('accepted')
      await pass()
      expect(edits).toHaveLength(1)
      expect(edits[0]?.ref).toEqual({ chatId: VENUE_CHAT, messageId: 100 })
      expect(edits[0]?.text).toMatch(/\n\nDone by Olga Owner, \d\d:\d\d$/)
      await pass()
      expect(edits).toHaveLength(1)
    })

    it('says Restro’s team when a person of it answered, never their name (D211)', async () => {
      const id = await seedAlert('order_unconfirmed')
      await pass()
      await query('update restro.alerts set done_at = now(), done_by = $2 where id = $1', [
        id,
        `operator:${ownerId}`,
      ])
      await pass()
      expect(edits).toHaveLength(1)
      expect(edits[0]?.text).toMatch(/\n\nDone by Restro’s team, \d\d:\d\d$/)
    })

    it('says it was cleared at the end of the night when the day closed on it (#162)', async () => {
      const id = await seedAlert('order_unconfirmed')
      await pass()
      await query(`update restro.alerts set service_date = '2026-01-05' where id = $1`, [id])
      const closed = await applyService(
        pool,
        { type: 'service_day.close', serviceDate: '2026-01-05' },
        {
          tenantId,
          venueId,
          origin: 'worker',
          actor: { kind: 'system' },
          jobId: `day-close-${randomUUID()}`,
        },
      )
      expect(closed.result.status).toBe('accepted')
      await pass()
      expect(edits).toHaveLength(1)
      expect(edits[0]?.text).toMatch(/\n\nCleared at the end of the night$/)
      await pass()
      expect(edits).toHaveLength(1)
    })

    it('is never sent when it was raised while the venue was closed', async () => {
      await setOrdering({ serviceHours: CLOSED_TODAY })
      const id = await seedAlert('order_unconfirmed')
      expect(await pass()).toBe(0)
      expect((await rowOf(id))?.details.delivery).toEqual({ suppressed: true })
      await setOrdering({})
      expect(await pass()).toBe(0)
    })

    it('is sent on a closed day while a table staff opened outside the hours is open (#1338)', async () => {
      await setOrdering({ serviceHours: CLOSED_TODAY })
      // An open table without the mark changes nothing: the alert is held as before.
      const sittingId = newId('st')
      await query(
        `insert into restro.sittings (id, tenant_id, venue_id, table_id, service_date, opened_how, source, actor, job_id)
         values ($1, $2, $3, $4, '2026-10-23', 'one', 'staff', 'user:test', 'jb_marked')`,
        [sittingId, tenantId, venueId, tableId],
      )
      const held = await seedAlert('order_unconfirmed')
      expect(await pass()).toBe(0)
      expect((await rowOf(held))?.details.delivery).toEqual({ suppressed: true })

      await query('update restro.sittings set opened_outside_hours = true where id = $1', [
        sittingId,
      ])
      await seedAlert('order_unconfirmed')
      const told = await pass()

      // Closed again: the next one is held again.
      await query(
        `update restro.sittings set ended_at = now(), end_reason = 'staff_closed' where id = $1`,
        [sittingId],
      )
      const after = await seedAlert('order_unconfirmed')
      const toldAfter = await pass()
      await setOrdering({})
      await query('delete from restro.sittings where id = $1', [sittingId])

      expect(told).toBe(3)
      expect(toldAfter).toBe(0)
      expect((await rowOf(after))?.details.delivery).toEqual({ suppressed: true })
    })

    it('is sent at a venue that has opened no weekday (#1336)', async () => {
      await setOrdering({ serviceHours: NO_WEEKDAY })
      const id = await seedAlert('order_unconfirmed')
      const told = await pass()
      await setOrdering({})

      expect(told).toBe(3)
      expect(pushed.map((p) => p.payload.title)).toEqual([
        'Table 7: an order couldn’t be confirmed',
        'Table 7: an order couldn’t be confirmed',
      ])
      expect(sent.map((m) => m.chatId).sort()).toEqual([TEAM_CHAT, VENUE_CHAT].sort())
      expect(Object.keys((await rowOf(id))?.details.delivery ?? {}).sort()).toEqual([
        'push',
        'team',
        'venueTelegram',
      ])
    })

    it('ends a device the push service no longer knows', async () => {
      outcomes.set(`https://fcm.googleapis.com/fcm/send/2-${'x'.repeat(30)}`, 'gone')
      await seedAlert('order_unconfirmed')
      await pass()
      const live = (await query(
        `select count(*)::int as n from restro.push_subscriptions where revoked_at is null and tenant_id = $1`,
        [tenantId],
      )) as { n: number }[]
      expect(live[0]?.n).toBe(1)
    })

    it('tries again later when every send failed, and does not record it', async () => {
      outcomes.set(`https://fcm.googleapis.com/fcm/send/1-${'x'.repeat(30)}`, 'failed')
      outcomes.set(`https://fcm.googleapis.com/fcm/send/2-${'x'.repeat(30)}`, 'failed')
      const id = await seedAlert('order_unconfirmed')
      await pass()
      expect((await rowOf(id))?.details.delivery).not.toHaveProperty('push')
      const attempts = pushed.length
      await pass()
      expect(pushed.length).toBe(attempts)
      outcomes.clear()
      offsetMs = 60_000
      await pass()
      expect((await rowOf(id))?.details.delivery).toHaveProperty('push')
    })
  })

  describe('a payment alert (raised with money.follow_up, #87)', () => {
    let managerId: string
    const endpointsPushed = () =>
      pushed.map((p) => p.device.endpoint.split('/').at(-1)?.slice(0, 1)).sort()

    async function subscribeManager(): Promise<void> {
      const { result } = await applyService(
        pool,
        {
          type: 'push.subscribe',
          endpoint: `https://fcm.googleapis.com/fcm/send/3-${'x'.repeat(30)}`,
          p256dh: 'B'.repeat(87),
          auth: 'a'.repeat(22),
        },
        user(managerId),
      )
      if (result.status !== 'accepted') throw new Error(`subscribe refused: ${result.code}`)
    }

    beforeEach(async () => {
      if (managerId === undefined) {
        managerId = await addUser('member')
        await addStaff('Boris', ['money.follow_up', 'alerts.answer'], managerId, null)
      }
      await subscribeManager()
      await setOrdering({})
    })

    afterAll(() => setOrdering({}))

    it('rings only the switched-on people who hold the permission; an owner always does', async () => {
      await seedAlert('payment_unconfirmed', { permission: 'money.follow_up' })
      await pass()
      // The owner (ticked) rings; Maria (ticked, may only answer alerts) does not; Boris is not ticked.
      expect(endpointsPushed()).toEqual(['1'])
    })

    it('rings every holder who has a device when none of them is switched on', async () => {
      await setOrdering({ alertRecipientUserIds: [answererId] })
      await seedAlert('payment_unconfirmed', { permission: 'money.follow_up' })
      await pass()
      expect(endpointsPushed()).toEqual(['1', '3'])
    })

    it('rings only the holder who is switched on, not the owner who is not', async () => {
      await setOrdering({ alertRecipientUserIds: [answererId, managerId] })
      await seedAlert('payment_unconfirmed', { permission: 'money.follow_up' })
      await pass()
      expect(endpointsPushed()).toEqual(['3'])
    })

    it('counts a delivery with no device to ring as finished, not a retry every 30 seconds (RR-O31)', async () => {
      // Only Maria is switched on, and she may not follow up money; the owner and Boris have no
      // device left, so the push has nobody to go to.
      await setOrdering({ alertRecipientUserIds: [answererId] })
      await query(
        'update restro.push_subscriptions set revoked_at = now() where tenant_id = $1 and user_id = any($2)',
        [tenantId, [ownerId, managerId]],
      )
      try {
        const id = await seedAlert('payment_unconfirmed', { permission: 'money.follow_up' })
        await pass()
        expect(pushed).toEqual([])
        expect([...retryAfter.keys()].filter((key) => key.includes(':push:'))).toEqual([])
        expect((await rowOf(id))?.details.delivery).toHaveProperty('push')
      } finally {
        await query(
          'update restro.push_subscriptions set revoked_at = null where tenant_id = $1 and user_id = any($2)',
          [tenantId, [ownerId, managerId]],
        )
      }
    })

    // The phones a money alert rings ask `payments.alerts`, whatever kind a role is (#1275).
    describe('that rings the phones of whoever gets money alerts', () => {
      const refund = () =>
        seedAlert('payment_refunded', {
          permission: 'money.follow_up',
          details: {
            refundId: `rf_${randomUUID()}`,
            providerKind: 'sim-pay',
            outsideRestro: true,
            amountMinor: 4000,
            currency: 'EUR',
            seenAt: new Date().toISOString(),
          },
        })
      const keysOfBoris = (keys: readonly string[]) =>
        query(
          `update restro.roles set permissions = $2 where tenant_id = $1 and name = 'Role of Boris'`,
          [tenantId, keys],
        )
      const SEES = ['tonight.see', 'calls.see', 'calls.answer', 'calls.push', 'payments.todo_see']

      afterAll(() => keysOfBoris(newPermissionsOfRole(['money.follow_up', 'alerts.answer'])))

      it('rings somebody whose role a club made, once it has the permission', async () => {
        await setOrdering({ alertRecipientUserIds: [ownerId, managerId] })
        await keysOfBoris(SEES)
        await refund()
        await pass()
        expect(endpointsPushed()).toEqual(['1'])
        pushed.length = 0
        await keysOfBoris([...SEES, 'payments.alerts'])
        await refund()
        await pass()
        expect(endpointsPushed()).toEqual(['1', '3'])
      })

      it('rings nobody whose role Admin has lost it', async () => {
        const adminId = await addUser('admin')
        const endpoint = `https://fcm.googleapis.com/fcm/send/4-${'x'.repeat(30)}`
        const { result } = await applyService(
          pool,
          { type: 'push.subscribe', endpoint, p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) },
          user(adminId),
        )
        expect(result.status).toBe('accepted')
        await setOrdering({ alertRecipientUserIds: [ownerId, adminId] })
        const tick = (sql: string) =>
          query(
            `update restro.roles set permissions = ${sql} where tenant_id = $1 and kind = 'admin'`,
            [tenantId],
          )
        try {
          await refund()
          await pass()
          expect(endpointsPushed()).toEqual(['1', '4'])
          pushed.length = 0
          await tick(`array_remove(permissions, 'payments.alerts')`)
          await refund()
          await pass()
          expect(endpointsPushed()).toEqual(['1'])
        } finally {
          await tick(`permissions || array['payments.alerts']`)
          await query('delete from restro.push_subscriptions where user_id = $1', [adminId])
        }
      })
    })

    it('leaves an alert with another permission to the switched-on people as before', async () => {
      await seedAlert('order_unconfirmed')
      await pass()
      expect(endpointsPushed()).toEqual(['1', '2'])
    })
  })

  describe('a money alert (D122 §7)', () => {
    const markDone = async (id: string) => {
      const { result } = await applyService(
        pool,
        { type: 'alert.done', alertId: id },
        user(ownerId),
      )
      if (result.status !== 'accepted') throw new Error(`done refused: ${result.code}`)
    }

    afterAll(() => setOrdering({}))

    it('is told after closing and repeats at 5 minutes, with Done, until Done', async () => {
      await setOrdering({ serviceHours: CLOSED_TODAY })
      const id = await seedAlert('payment_stranded', { permission: 'money.follow_up' })
      await pass()
      const toGroup = () => sent.filter((m) => m.chatId === VENUE_CHAT)
      expect(toGroup()).toHaveLength(1)
      expect(pushed.length).toBeGreaterThan(0)
      expect((await rowOf(id))?.details.delivery).not.toHaveProperty('suppressed')

      offsetMs = 4 * 60_000
      await pass()
      expect(toGroup()).toHaveLength(1)

      offsetMs = 5 * 60_000 + 1_000
      const pushesBefore = pushed.length
      await pass()
      expect(toGroup()).toHaveLength(2)
      expect(toGroup()[1]).toMatchObject({ doneFor: id })
      expect(pushed.length).toBeGreaterThan(pushesBefore)

      offsetMs = 10 * 60_000 + 2_000
      await pass()
      expect(toGroup()).toHaveLength(3)

      await markDone(id)
      offsetMs = 20 * 60_000
      const pushesAtDone = pushed.length
      await pass()
      expect(toGroup()).toHaveLength(3)
      expect(pushed.length).toBe(pushesAtDone)
    })

    it('a non-money alert after closing is still not delivered', async () => {
      await setOrdering({ serviceHours: CLOSED_TODAY })
      const id = await seedAlert('payment_disputed')
      expect(await pass()).toBe(0)
      expect((await rowOf(id))?.details.delivery).toEqual({ suppressed: true })
    })

    it('a refund outside Restro reaches the owners after closing, with its amount (#503)', async () => {
      await setOrdering({ serviceHours: CLOSED_TODAY })
      await seedAlert('payment_refunded', {
        permission: 'money.follow_up',
        details: {
          refundId: 'rf_1',
          providerKind: 'sim-pay',
          outsideRestro: true,
          amountMinor: 4000,
          currency: 'EUR',
          seenAt: new Date().toISOString(),
        },
      })
      await pass()
      // The owner's device alone, with the amount; the group keeps its words with none.
      expect(pushed.map((p) => p.device.endpoint.split('/').at(-1)?.slice(0, 1))).toEqual(['1'])
      expect(pushed[0]?.payload.title).toContain('€40.00')
      expect(pushed[0]?.payload.body).toBe('If nobody at the venue made it, tell Restro.')
      const group = sent.filter((m) => m.chatId === VENUE_CHAT)
      expect(group).toHaveLength(1)
      expect(group[0]?.text).not.toMatch(/40|€/)
    })

    it('Restro’s own refund pushes nobody: the group alone is told (#503)', async () => {
      await seedAlert('payment_refunded', {
        permission: 'money.follow_up',
        details: { refundId: 'rf_2', providerKind: 'sim-pay' },
      })
      await pass()
      expect(pushed).toHaveLength(0)
      expect(sent.filter((m) => m.chatId === VENUE_CHAT)).toHaveLength(1)
    })
  })

  describe('a menu that changed a lot (D191)', () => {
    it('tells the ticked devices, the venue group and the team once, naming the menu’s source', async () => {
      const created = await createIntegration(pool, seedAuthority(tenantId), {
        kind: 'sim',
        host: `alerts-${randomUUID().slice(0, 8)}.test`,
      })
      await seedAlert('menu_changed_a_lot', {
        details: { tableId: undefined, hidden: 8, added: 2, integrationId: created.id },
      })
      expect(await pass()).toBe(3)
      expect(pushed[0]?.payload).toMatchObject({
        title: 'Club Nova: the menu from test POS changed a lot (8 items gone, 2 new)',
        body: 'Restro took the new menu and kept the venue’s own changes on the items still in it. Check it in the Studio.',
      })
      expect(sent.map((m) => m.chatId).sort()).toEqual([TEAM_CHAT, VENUE_CHAT].sort())
      // Once: no reminder follows, however long nobody presses Done.
      offsetMs = 3 * 60 * 60_000
      expect(await pass()).toBe(0)
    })
  })

  describe('a tap on a push', () => {
    it('opens the venue’s Log (D120)', async () => {
      await seedAlert('order_unconfirmed')
      await pass()
      expect(pushed[0]?.payload.url).toBe(`/venues/${venueId}/tonight?view=log`)
    })
  })

  describe('the Restro team’s own alerts', () => {
    it('go to the team’s chat only, grouped', async () => {
      await seedAlert('order_pace', { audience: 'restro' })
      await seedAlert('order_pace', { audience: 'restro' })
      await pass()
      expect(pushed).toHaveLength(0)
      expect(sent.map((m) => m.chatId)).toEqual([TEAM_CHAT])
      expect(sent[0]?.text.split('\n\n')).toHaveLength(2)
    })
  })

  describe('the team’s alerts raised while the venue is closed (#1332)', () => {
    let integrationId: string
    const worker = (): ServiceContext => ({
      tenantId,
      venueId,
      origin: 'worker',
      actor: { kind: 'system' },
      jobId: `alerts-${randomUUID()}`,
      now: now(),
    })
    const run = async (command: Record<string, unknown>) => {
      const { result } = await applyService(pool, command, worker())
      if (result.status !== 'accepted') throw new Error(`refused: ${result.code}`)
    }

    beforeAll(async () => {
      integrationId = (
        await createIntegration(pool, seedAuthority(tenantId), {
          kind: 'sim',
          host: '127.0.0.1:9432',
        })
      ).id
      await query(
        `insert into restro.payment_accounts
           (tenant_id, venue_id, provider_kind, account_ref, state, connected_at, source, actor, job_id)
         values ($1, $2, 'sim-pay', $3, 'connected', now(), 'restro', 'system', 'test-seed')`,
        [tenantId, venueId, `acct_${randomUUID().replaceAll('-', '')}`],
      )
    })
    afterEach(async () => {
      await query(
        'update restro.payment_accounts set paying_paused_at = null where venue_id = $1',
        [venueId],
      )
      await setOrdering({})
    })

    it.each([
      {
        kind: 'connection_unstable',
        text: 'Club Nova: the connection to the POS is unstable',
        happens: () =>
          run({
            type: 'connection.pause',
            integrationId,
            cause: 'pos_unreachable',
            unstable: true,
            nextProbeAt: new Date(now().getTime() + 15_000).toISOString(),
            breaker: { open: { since: 1 } },
          }),
        over: () => query('update restro.pauses set lifted_at = now() where lifted_at is null'),
      },
      {
        kind: 'paying_unstable',
        text: 'Club Nova: card payments in the app are unstable',
        happens: () =>
          run({
            type: 'paying.breaker',
            action: 'pause',
            cause: null,
            breaker: {},
            unstable: true,
          }),
        over: () =>
          query('update restro.payment_accounts set paying_paused_at = null where venue_id = $1', [
            venueId,
          ]),
      },
    ])('tells of $kind while closed, and not again the same evening', async (of) => {
      const told = () => sent.filter((m) => m.text.startsWith(of.text))
      await setOrdering({ serviceHours: CLOSED_TODAY })
      await of.happens()
      await pass()
      const whileClosed = told().map((m) => m.chatId)

      // The venue has opened, on the same service day, and it happens again.
      await of.over()
      await setOrdering({})
      offsetMs = 20 * 60_000 // past the ten minutes that group the team's messages
      await of.happens()
      await pass()
      const raised = await query(
        'select audience from restro.alerts where venue_id = $1 and kind = $2',
        [venueId, of.kind],
      )
      expect(raised).toEqual([{ audience: 'restro' }])
      expect({ whileClosed, inAll: told().map((m) => m.chatId) }).toEqual({
        whileClosed: [TEAM_CHAT],
        inAll: [TEAM_CHAT],
      })
    })

    it('stays quiet for an ordering phone’s trips and for the code block', async () => {
      await setOrdering({ serviceHours: CLOSED_TODAY })
      const ids = []
      for (const kind of ['order_rate', 'order_pace', 'table_code_block']) {
        ids.push(await seedAlert(kind, { audience: 'restro' }))
      }
      expect(await pass()).toBe(0)
      for (const id of ids) {
        expect((await rowOf(id))?.details.delivery).toEqual({ suppressed: true })
      }
    })
  })

  describe('a pause', () => {
    const lift = async () => {
      const [row] = (await query(
        'select id from restro.pauses where venue_id = $1 and lifted_at is null',
        [venueId],
      )) as { id: string }[]
      return applyService(
        pool,
        { type: 'ordering.lift', pauseId: row?.id as string },
        user(ownerId),
      )
    }

    it('is announced once, reminded to owners and the team, and announced as over', async () => {
      await applyService(pool, { type: 'ordering.pause', barId: null }, user(ownerId))
      await pass()
      expect(pushed.map((p) => p.payload.title)).toEqual([
        'Ordering is paused at Club Nova',
        'Ordering is paused at Club Nova',
      ])
      const toGroup = sent.filter((m) => m.chatId === VENUE_CHAT)
      expect(toGroup).toHaveLength(1)
      expect(toGroup[0]?.doneFor).toBeUndefined()
      expect(sent.filter((m) => m.chatId === TEAM_CHAT)).toHaveLength(1)
      pushed.length = 0
      sent.length = 0

      // An hour on: the owners, and the Restro team, are reminded; the staff are not.
      offsetMs = 61 * 60_000
      await pass()
      expect(pushed).toHaveLength(1)
      expect(pushed[0]?.payload.title).toBe('Ordering is still paused at Club Nova')
      expect(sent.map((m) => m.chatId)).toEqual([TEAM_CHAT])

      // Lifted: told it is back only after it has stayed over for 10 minutes.
      pushed.length = 0
      sent.length = 0
      // (The database stamps the lift with its own clock, so the test's clock goes back to it.)
      offsetMs = 0
      await lift()
      await pass()
      expect([pushed.length, sent.length]).toEqual([0, 0])
      offsetMs = 11 * 60_000
      await pass()
      expect(pushed.map((p) => p.payload.title)).toEqual([
        'Ordering is back at Club Nova',
        'Ordering is back at Club Nova',
      ])
      expect(sent.map((m) => m.text)).toEqual([
        'Ordering is back at Club Nova',
        'Ordering is back at Club Nova',
      ])
      await pass()
      expect(sent).toHaveLength(2)
    })

    it('stays one pause when it comes back within 10 minutes', async () => {
      await applyService(pool, { type: 'ordering.pause', barId: null }, user(ownerId))
      await pass()
      sent.length = 0
      pushed.length = 0
      await lift()
      await pass()
      await applyService(pool, { type: 'ordering.pause', barId: null }, user(ownerId))
      offsetMs = 12 * 60_000
      await pass()
      expect([sent.length, pushed.length]).toEqual([0, 0])
      const rows = (await query(
        `select count(*)::int as n from restro.alerts where venue_id = $1 and kind = 'ordering_paused'`,
        [venueId],
      )) as { n: number }[]
      expect(rows[0]?.n).toBe(1)
    })
  })

  describe('a paused connection two venues share (#1339)', () => {
    const OTHER_CHAT = '-100600'
    const PAUSED_SECOND = 'Ordering is paused at Second Bar'
    let otherId: string
    let integrationId: string

    beforeAll(async () => {
      otherId = (
        await prepareVenue(pool, tenantId, { name: 'Second Bar', slug: testSlug('alerts-two') })
      ).id
      integrationId = (
        await createIntegration(pool, seedAuthority(tenantId), {
          kind: 'sim',
          host: '127.0.0.1:9433',
        })
      ).id
      // Hours, group and people like the first venue's, so only Ordering tells them apart.
      await query(
        `update restro.venues v
         set timezone = first.timezone, default_locale = 'en_US',
             settings = v.settings || jsonb_build_object('ordering',
               (first.settings -> 'ordering') || jsonb_build_object('telegramChatId', $3::text))
         from restro.venues first where first.id = $1 and v.id = $2`,
        [venueId, otherId, OTHER_CHAT],
      )
      const roles = roleRowsBy(query, tenantId)
      const roleId = await roles.venueRole({
        venueId: otherId,
        name: 'Answers there too',
        permissions: ['alerts.answer'],
      })
      await roles.holdAtVenue(await roles.personOf(answererId), otherId, roleId)
    })
    const clear = async () => {
      await query('delete from restro.alerts where venue_id = $1', [otherId])
      await query('delete from restro.pauses where tenant_id = $1', [tenantId])
    }
    beforeEach(async () => {
      await clear()
      await ordering(venueId, true)
      await ordering(otherId, false)
    })
    afterAll(async () => {
      await clear()
      await query(`update restro.venues set settings = settings - 'modules' where id = $1`, [
        venueId,
      ])
    })

    const ordering = (id: string, on: boolean) =>
      query(
        `update restro.venues set settings = settings || jsonb_build_object('modules', $2::jsonb) where id = $1`,
        [id, JSON.stringify({ ordering: on, reservations: true, song_requests: false })],
      )
    /** The breaker pauses the connection: one pause that covers both venues. */
    const pauseConnection = async () => {
      for (const id of [venueId, otherId]) {
        const { result } = await applyService(
          pool,
          {
            type: 'connection.pause',
            integrationId,
            cause: 'pos_unreachable',
            unstable: false,
            nextProbeAt: new Date(now().getTime() + 15_000).toISOString(),
            breaker: { open: { since: 1 } },
          },
          {
            tenantId,
            venueId: id,
            origin: 'worker',
            actor: { kind: 'system' },
            jobId: `breaker-${randomUUID()}`,
          },
        )
        if (result.status !== 'accepted') throw new Error(`refused: ${result.code}`)
      }
    }
    const liftConnection = () =>
      query('update restro.pauses set lifted_at = now() where target_id = $1', [integrationId])
    /** What one pass sends: the pushes' titles, and each chat's first lines. */
    const told = async () => {
      pushed.length = 0
      sent.length = 0
      await pass()
      const lines = (chatId: string) =>
        sent.filter((m) => m.chatId === chatId).map((m) => m.text.split('\n')[0])
      return {
        push: pushed.map((p) => p.payload.title),
        first: lines(VENUE_CHAT),
        other: lines(OTHER_CHAT),
        team: lines(TEAM_CHAT).toSorted(),
      }
    }
    const NOTHING = { push: [], first: [], other: [], team: [] }
    const twice = (title: string) => [title, title]

    it('tells the venue that takes orders as before, and the people of the other nothing at all', async () => {
      await pauseConnection()
      expect(await told()).toEqual({
        push: twice('Ordering is paused at Club Nova'),
        first: ['Ordering is paused at Club Nova'],
        other: [],
        team: ['Ordering is paused at Club Nova', PAUSED_SECOND],
      })
      const [pause] = (await query(
        `select details -> 'venueIds' as venues from restro.pauses where target_id = $1 and lifted_at is null`,
        [integrationId],
      )) as { venues: string[] }[]
      expect(pause?.venues).toEqual([venueId, otherId])

      offsetMs = 61 * 60_000
      expect(await told()).toMatchObject({
        push: ['Ordering is still paused at Club Nova'],
        first: [],
        other: [],
      })

      offsetMs = 0
      await liftConnection()
      expect(await told()).toEqual(NOTHING)
      offsetMs = 11 * 60_000
      expect(await told()).toEqual({
        push: twice('Ordering is back at Club Nova'),
        first: ['Ordering is back at Club Nova'],
        other: [],
        team: ['Ordering is back at Club Nova', 'Ordering is back at Second Bar'],
      })
    })

    it('still tells Restro’s team when no venue on the connection takes orders', async () => {
      await ordering(venueId, false)
      await pauseConnection()
      expect(await told()).toEqual({
        ...NOTHING,
        team: ['Ordering is paused at Club Nova', PAUSED_SECOND],
      })
      offsetMs = 61 * 60_000
      const hourOn = await told()
      expect(hourOn).toEqual({ ...NOTHING, team: hourOn.team })
      expect(hourOn.team).toHaveLength(2)
      offsetMs = 0
      await liftConnection()
      await told()
      offsetMs = 11 * 60_000
      expect(await told()).toEqual({
        ...NOTHING,
        team: ['Ordering is back at Club Nova', 'Ordering is back at Second Bar'],
      })
    })

    it('tells the venue once Ordering is switched on during the pause, and that it is back', async () => {
      await pauseConnection()
      await told()
      await ordering(otherId, true)
      // The team heard of it already.
      expect(await told()).toEqual({
        ...NOTHING,
        push: twice(PAUSED_SECOND),
        other: [PAUSED_SECOND],
      })
      expect(await told()).toEqual(NOTHING)
      await liftConnection()
      await told()
      offsetMs = 11 * 60_000
      expect(await told()).toMatchObject({ other: ['Ordering is back at Second Bar'] })
    })

    it('never says ordering is back when Ordering was switched off during the pause', async () => {
      await pauseConnection()
      await told()
      await ordering(venueId, false)
      offsetMs = 61 * 60_000
      expect(await told()).toMatchObject({ push: [], first: [], other: [] })
      offsetMs = 0
      await liftConnection()
      expect(await told()).toEqual(NOTHING)
      offsetMs = 11 * 60_000
      expect(await told()).toMatchObject({ push: [], first: [], other: [] })
    })

    it('nor when it was switched off between the lift and the message that it is back', async () => {
      await pauseConnection()
      await told()
      await liftConnection()
      expect(await told()).toEqual(NOTHING)
      await ordering(venueId, false)
      offsetMs = 11 * 60_000
      expect(await told()).toMatchObject({ push: [], first: [], other: [] })
    })

    it('goes on as the same pause when Ordering is off and on again', async () => {
      await pauseConnection()
      await told()
      await ordering(venueId, false)
      expect(await told()).toEqual(NOTHING)
      await ordering(venueId, true)
      expect(await told()).toEqual(NOTHING)
      await liftConnection()
      await told()
      offsetMs = 11 * 60_000
      expect(await told()).toMatchObject({
        push: twice('Ordering is back at Club Nova'),
        first: ['Ordering is back at Club Nova'],
      })
    })
  })

  describe('an alert that closes by itself (#1060)', () => {
    const worker = (): ServiceContext => ({
      tenantId,
      venueId,
      origin: 'worker',
      actor: { kind: 'system' },
      jobId: `payment-recovery-${randomUUID()}`,
    })
    const closeAs = (id: string, doneBy: string) =>
      query(`update restro.alerts set done_at = now(), done_by = $2 where id = $1`, [id, doneBy])

    it('tells Restro’s team once that the payment recovery works again', async () => {
      const failing = {
        type: 'payment_recovery.failing',
        phase: 'song_payments',
        types: ['DatabaseError'],
        codes: ['42702'],
      } as const
      expect((await applyService(pool, failing, worker())).result.status).toBe('accepted')
      await pass()
      expect(sent.map((m) => m.chatId)).toEqual([TEAM_CHAT])
      expect(sent[0]?.text).toMatch(/^Card holds are not being taken or released/)
      sent.length = 0

      const recovered = { type: 'payment_recovery.recovered', phase: 'song_payments' } as const
      expect((await applyService(pool, recovered, worker())).result.status).toBe('accepted')
      expect(await pass()).toBe(1)
      expect(sent).toEqual([
        {
          chatId: TEAM_CHAT,
          // The phase, as the failing line named it.
          text: 'Card holds are being taken and released again for Club Nova’s organisation: paid song requests',
          doneFor: undefined,
          doneLabel: undefined,
        },
      ])
      expect([pushed.length, edits.length]).toEqual([0, 0])
      const [row] = (await query(
        `select details from restro.alerts where venue_id = $1 and kind = 'payment_recovery_failing'`,
        [venueId],
      )) as { details: { delivery: { team: { resolvedAt?: string } } } }[]
      expect(row?.details.delivery.team.resolvedAt).toEqual(expect.any(String))

      // Once only.
      expect(await pass()).toBe(0)
      expect(sent).toHaveLength(1)
    })

    it('tells nobody of a recovery that closed before anyone was told it failed', async () => {
      const failing = {
        type: 'payment_recovery.failing',
        phase: 'probes',
        types: ['DatabaseError'],
        codes: [],
      } as const
      await applyService(pool, failing, worker())
      await applyService(pool, { type: 'payment_recovery.recovered', phase: 'probes' }, worker())
      expect(await pass()).toBe(0)
      expect(sent).toHaveLength(0)
    })

    it('tells the devices, the venue group and the team, as new messages, that paying is back', async () => {
      const id = await seedAlert('payment_account_lost', {
        permission: 'money.follow_up',
        details: { reason: 'access_removed' },
      })
      await pass()
      const opened = pushed.length
      expect(opened).toBeGreaterThan(0)
      expect(sent.map((m) => m.chatId)).toEqual([VENUE_CHAT, TEAM_CHAT])
      pushed.length = 0
      sent.length = 0

      // A reading of the provider's account found it working (`payment_account.observed`).
      await closeAs(id, 'system')
      expect(await pass()).toBe(3)
      expect(pushed).toHaveLength(opened)
      expect(pushed[0]?.payload).toMatchObject({
        title: 'Club Nova: card payments are back on',
        body: '',
      })
      expect(sent).toEqual([
        {
          chatId: VENUE_CHAT,
          text: 'Club Nova: card payments are back on',
          doneFor: undefined,
          doneLabel: undefined,
        },
        {
          chatId: TEAM_CHAT,
          text: 'Club Nova: card payments are back on',
          doneFor: undefined,
          doneLabel: undefined,
        },
      ])
      // A new message, not an edit of the first.
      expect(edits).toHaveLength(0)
      expect(await pass()).toBe(0)
    })

    it('tells the owners and the team once when the bank dropped a refused hold after all', async () => {
      const id = await seedAlert('payment_release_refused', {
        permission: 'money.follow_up',
        details: { code: 'key_reused' },
      })
      await pass()
      const owners = pushed.map((p) => p.device.endpoint)
      expect(owners.length).toBeGreaterThan(0)
      expect(sent.map((m) => m.chatId)).toEqual([TEAM_CHAT])
      pushed.length = 0
      sent.length = 0

      // The worker's `payment.expired` closed it: the provider shows the hold gone.
      await closeAs(id, 'system')
      expect(await pass()).toBe(2)
      expect(pushed.map((p) => p.device.endpoint)).toEqual(owners)
      expect(pushed[0]?.payload).toMatchObject({
        title:
          'Club Nova: the card payment cancelled in Restro is now cancelled at the payment provider too (Table 7)',
        body: '',
      })
      expect(sent.map((m) => [m.chatId, m.text, m.doneFor])).toEqual([
        [
          TEAM_CHAT,
          'Club Nova: the card payment cancelled in Restro is now cancelled at the payment provider too (Table 7)',
          undefined,
        ],
      ])
      expect(await pass()).toBe(0)
    })

    it('tells nothing new when an owner marked a refused hold release Done', async () => {
      const id = await seedAlert('payment_release_refused', {
        permission: 'money.follow_up',
        details: { code: 'key_reused' },
      })
      await pass()
      pushed.length = 0
      sent.length = 0

      const { result } = await applyService(
        pool,
        { type: 'alert.done', alertId: id },
        user(ownerId),
      )
      expect(result.status).toBe('accepted')
      expect(await pass()).toBe(0)
      expect([pushed.length, sent.length, edits.length]).toEqual([0, 0, 0])
    })

    it('tells each receiver told refunds were off, once, that Restro’s team switched them back on (#1081)', async () => {
      const id = await seedAlert('payment_refund_route_off', { permission: 'money.follow_up' })
      await pass()
      const told = pushed.map((p) => p.device.endpoint)
      expect(told.length).toBeGreaterThan(0)
      expect(sent.map((m) => m.chatId)).toEqual([TEAM_CHAT])
      pushed.length = 0
      sent.length = 0

      // `payment_account.refund_route_on`, which only an operator may run, closed it.
      await closeAs(id, 'operator:us_team')
      expect(await pass()).toBe(2)
      expect(pushed.map((p) => p.device.endpoint)).toEqual(told)
      expect(pushed[0]?.payload).toMatchObject({
        title: 'Club Nova: refunds from Restro are back on',
        body: '',
      })
      expect(sent.map((m) => [m.chatId, m.text, m.doneFor])).toEqual([
        [TEAM_CHAT, 'Club Nova: refunds from Restro are back on', undefined],
      ])
      expect(await pass()).toBe(0)
    })

    it('tells nothing new when a venue person, not Restro’s team, closed the refunds stop', async () => {
      const id = await seedAlert('payment_refund_route_off', { permission: 'money.follow_up' })
      await pass()
      pushed.length = 0
      sent.length = 0
      // Not Restro's team: never counted as the trouble ending.
      await closeAs(id, `user:${ownerId}`)
      expect(await pass()).toBe(0)
      expect([pushed.length, sent.length]).toEqual([0, 0])
    })

    it('tells nothing new when a person closed it: the group’s message says who', async () => {
      const id = await seedAlert('payment_account_lost', {
        permission: 'money.follow_up',
        details: { reason: 'access_removed' },
      })
      await pass()
      pushed.length = 0
      sent.length = 0

      // The owner disconnected the account on purpose (`payment_account.disconnect`).
      await closeAs(id, `user:${ownerId}`)
      expect(await pass()).toBe(1)
      expect([pushed.length, sent.length]).toEqual([0, 0])
      expect(edits).toHaveLength(1)
      expect(edits[0]?.text).toMatch(/\n\nDone by Olga Owner, \d{2}:\d{2}$/)
    })
  })

  describe('in Bulgarian, for a venue whose default language is bg_BG', () => {
    beforeEach(() => setLocale('bg_BG'))

    it('words an Unconfirmed order for the push, the venue group and the Restro team', async () => {
      await seedAlert('order_unconfirmed')
      await pass()
      expect(pushed[0]?.payload).toMatchObject({
        title: 'Маса 7: изпратена поръчка без потвърждение',
        body: '2 × Gin tonic, номер K7Q. Проверете сметката в POS системата.',
      })
      expect(sent[0]?.doneLabel).toBe('Готово')
      expect(sent.map((m) => m.text.split('\n')[0])).toEqual([
        'Маса 7: изпратена поръчка без потвърждение',
        'Club Nova: Маса 7: изпратена поръчка без потвърждение',
      ])
    })

    it('words a pause, a reminder to the owners and "back"', async () => {
      await applyService(pool, { type: 'ordering.pause', barId: null }, user(ownerId))
      await pass()
      expect(pushed[0]?.payload.title).toBe('Поръчките в Club Nova са спрени')
      pushed.length = 0
      offsetMs = 61 * 60_000
      await pass()
      expect(pushed[0]?.payload.title).toBe('Поръчките в Club Nova все още са спрени')
      offsetMs = 0
      const [row] = (await query(
        'select id from restro.pauses where venue_id = $1 and lifted_at is null',
        [venueId],
      )) as { id: string }[]
      await applyService(pool, { type: 'ordering.lift', pauseId: row?.id as string }, user(ownerId))
      await pass()
      sent.length = 0
      offsetMs = 11 * 60_000
      await pass()
      expect(sent.map((m) => m.text)).toEqual([
        'Поръчките в Club Nova са пуснати отново',
        'Поръчките в Club Nova са пуснати отново',
      ])
    })

    it('words the edit to Done and the bot’s answers', async () => {
      const id = await seedAlert('order_unconfirmed')
      await pass()
      edits.length = 0
      const press = (userId: string) => ({
        callbackId: `cb-${randomUUID()}`,
        userId,
        chatId: VENUE_CHAT,
        messageId: 100,
        text: 'Маса 7: изпратена поръчка без потвърждение',
        data: id,
      })
      const deps = { pool, telegram, log: quiet, now }
      await handlePress(deps, press('999'))
      await handlePress(deps, press('777'))
      await handlePress(deps, press('555'))
      await handlePress(deps, press('555'))
      expect(answers).toEqual([
        'Вашият Telegram не е свързан с акаунт в Restro.',
        'Ролята ви не може да отговаря на сигнали тук.',
        'Готово.',
        'Вече е готово.',
      ])
      expect(edits[0]?.text).toMatch(/\n\nГотово от Maria, \d\d:\d\d$/)
    })
  })

  describe('for a venue made in Bulgarian whose menu now opens in English (#1373, D218)', () => {
    beforeEach(async () => {
      await setLocale('bg_BG')
      await changeVenueLanguages(pool, seedAuthority(tenantId), {
        venueId,
        change: { kind: 'main', language: 'en_US' },
      })
      expect(
        await query('select default_locale from restro.venues where id = $1', [venueId]),
      ).toEqual([{ default_locale: 'en_US' }])
    })
    // The other tests set the main language by hand: nothing of this one's may stay behind.
    afterEach(() =>
      query(
        `update restro.venues set settings = settings - 'home_language' - 'menu_languages' where id = $1`,
        [venueId],
      ),
    )

    it('words an alert, its reminder and the bot’s answer in Bulgarian', async () => {
      const id = await seedAlert('order_unconfirmed')
      await pass()
      expect(pushed[0]?.payload).toMatchObject({
        title: 'Маса 7: изпратена поръчка без потвърждение',
        body: '2 × Gin tonic, номер K7Q. Проверете сметката в POS системата.',
      })
      expect(sent[0]?.doneLabel).toBe('Готово')
      expect(sent.map((m) => m.text.split('\n')[0])).toEqual([
        'Маса 7: изпратена поръчка без потвърждение',
        'Club Nova: Маса 7: изпратена поръчка без потвърждение',
      ])
      pushed.length = 0
      offsetMs = 11 * 60_000
      await pass()
      expect(pushed[0]?.payload.title).toBe('Напомняне: Маса 7: изпратена поръчка без потвърждение')
      await handlePress(
        { pool, telegram, log: quiet, now },
        {
          callbackId: `cb-${randomUUID()}`,
          userId: '555',
          chatId: VENUE_CHAT,
          messageId: 100,
          text: 'Маса 7: изпратена поръчка без потвърждение',
          data: id,
        },
      )
      expect(answers).toEqual(['Готово.'])
    })

    it('words the end-of-night message in Bulgarian', async () => {
      const day = { tenantId, venueId, serviceDate: '2026-10-26' }
      await query(
        `insert into restro.service_days (tenant_id, venue_id, service_date, source, actor, job_id)
         values ($1, $2, $3, 'restro', 'system', 'test-seed')`,
        [tenantId, venueId, day.serviceDate],
      )
      expect(await sendNightReport({ pool, telegram, log: quiet }, day)).toBe(true)
      expect(sent.map((m) => m.text)).toEqual([
        [
          'Club Nova · вечерта на 26 октомври',
          'Поръчки: 0 (добавени 0, неизпратени 0, непотвърдени 0)',
          'Няма нищо за оправяне.',
        ].join('\n'),
      ])
    })
  })

  describe('Done from the venue group', () => {
    const press = (userId: string, data: string, chatId = VENUE_CHAT) => ({
      callbackId: `cb-${randomUUID()}`,
      userId,
      chatId,
      messageId: 100,
      text: 'Table 7: an order couldn’t be confirmed',
      data,
    })
    const deps = () => ({ pool, telegram, log: quiet, now })

    it('marks the alert Done for a linked account whose role may, edits the message and says via Telegram', async () => {
      const id = await seedAlert('order_unconfirmed')
      await pass()
      edits.length = 0
      await handlePress(deps(), press('555', id))

      const row = await rowOf(id)
      expect(row?.done_at).not.toBeNull()
      expect(row?.via).toBe('telegram')
      expect(edits).toHaveLength(1)
      expect(edits[0]?.text).toMatch(/\n\nDone by Maria, \d\d:\d\d$/)
      expect(answers.at(-1)).toBe('Done.')
      const log = (await query(
        `select via from restro.log_entries where kind = 'alert.done' and details ->> 'alertId' = $1`,
        [id],
      )) as { via: string }[]
      expect(log).toEqual([{ via: 'telegram' }])

      // The sweep does not edit it a second time.
      await pass()
      expect(edits).toHaveLength(1)
    })

    it('answers “already done” the second time', async () => {
      const id = await seedAlert('order_unconfirmed')
      await handlePress(deps(), press('555', id))
      await handlePress(deps(), press('555', id))
      expect(answers).toEqual(['Done.', 'Already done.'])
    })

    it('does nothing for a Telegram user who is not linked', async () => {
      const id = await seedAlert('order_unconfirmed')
      await handlePress(deps(), press('999', id))
      expect((await rowOf(id))?.done_at).toBeNull()
      expect(answers).toEqual(['Your Telegram is not linked to a Restro account.'])
    })

    it('does nothing for a linked person whose role may not answer alerts', async () => {
      const id = await seedAlert('order_unconfirmed')
      await handlePress(deps(), press('777', id))
      expect((await rowOf(id))?.done_at).toBeNull()
      expect(answers).toEqual(['Your role cannot answer alerts here.'])
    })

    it('does nothing in a group that is not a venue’s, nor for a pause or the team’s alert', async () => {
      const id = await seedAlert('order_unconfirmed')
      await handlePress(deps(), press('555', id, '-100777'))
      expect((await rowOf(id))?.done_at).toBeNull()
      expect(answers.at(-1)).toBe('This group is not linked to a venue in Restro.')

      const pause = await seedAlert('ordering_paused')
      await handlePress(deps(), press('555', pause))
      expect((await rowOf(pause))?.done_at).toBeNull()
      const team = await seedAlert('order_pace', { audience: 'restro' })
      await handlePress(deps(), press('555', team))
      expect((await rowOf(team))?.done_at).toBeNull()
      await handlePress(deps(), press('555', 'not-an-alert'))
      expect(answers.at(-1)).toBe('That button is not for an alert.')
    })
  })
})
