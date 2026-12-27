// Connecting a venue's payment account on the service write path (#109; D125 2.2–2.4) on a real
// Postgres, as the restro_app role: the permission "connect payments" (a role without it is refused,
// the organisation's owner and Restro's admin team hold it) and the sign-in of the last 15 minutes;
// the account's way from `connecting` to `connected` as the worker records the provider's readings;
// the four checks of D125 2.3, two of them the owner's own tick; lost access pausing paying at once
// with one alert for owners and managers that closes when paying is back; and a disconnect that is
// refused while a payment is not final. Skipped without a database.
import { randomUUID } from 'node:crypto'

import { withTenant } from '@restro/db'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { hasDatabase } from '../apply/test-database'
import { accessRemovedAt, readAccountChecks } from '../payment-connection'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { PAYMENT_ACCOUNT_LOST_KIND, ruleOf } from './alert-rules'
import type { ServiceActor, ServiceContext } from './context'
import { applyService, loadPayingConnection, type ServiceCommand } from './index'
import { DEFAULT_ROLE_PERMISSIONS, OPERATOR_PERMISSIONS, PERMISSIONS } from './permissions'

const ACCOUNT = 'acct_pay_connect_1'
const NEW_ACCOUNT = 'acct_pay_connect_2'

describe('the permission to connect payments', () => {
  it('is in the list, in the default Owner role and with Restro’s admin team; not for staff or a manager', () => {
    expect(PERMISSIONS).toContain('settings.connect_payments')
    expect(DEFAULT_ROLE_PERMISSIONS.owner).toContain('settings.connect_payments')
    expect(DEFAULT_ROLE_PERMISSIONS.manager).not.toContain('settings.connect_payments')
    expect(DEFAULT_ROLE_PERMISSIONS.staff).not.toContain('settings.connect_payments')
    expect(OPERATOR_PERMISSIONS).toContain('settings.connect_payments')
  })
})

describe.skipIf(!hasDatabase)('connecting a payment account (as the restro_app role)', () => {
  let world: ServiceWorld
  let ownerId: string
  let operatorId: string
  let holderId: string
  let withoutId: string

  beforeAll(async () => {
    world = await openServiceWorld('pay-connect')
    ownerId = await world.addUser('owner')
    operatorId = await world.addUser('member')
    await world.addOperator(operatorId)
    // A role that was given the permission, and a manager's role that was not.
    holderId = await world.addUser('member')
    await world.addStaff(['tables.open_close', 'settings.connect_payments'], holderId)
    withoutId = await world.addUser('member')
    await world.addStaff(['tables.open_close', 'money.follow_up', 'settings.alerts'], withoutId)
  })

  afterAll(async () => {
    await world?.close()
  })

  const user = (userId: string): ServiceActor => ({
    kind: 'user',
    userId,
    sessionId: `sess-${randomUUID()}`,
  })
  const context = (
    origin: ServiceContext['origin'],
    actor: ServiceActor,
    signedInAt: Date | null,
  ): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin,
    actor,
    jobId: `req-${randomUUID()}`,
    ...(signedInAt === null ? {} : { signedInAt }),
  })
  const run = async (
    command: ServiceCommand,
    actor: ServiceActor = user(ownerId),
    signedInAt: Date | null = new Date(),
  ) => (await applyService(world.app, command, context('staff', actor, signedInAt))).result
  const worker = async (command: ServiceCommand) =>
    (await applyService(world.app, command, context('worker', { kind: 'system' }, null))).result
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000)

  const account = async () => {
    const { rows } = await world.owner.query<{
      state: string
      account_ref: string | null
      account_name: string | null
      checks: Record<string, unknown>
      connected_at: Date | null
    }>(
      'select state, account_ref, account_name, checks, connected_at from restro.payment_accounts where venue_id = $1',
      [world.venueId],
    )
    return rows[0] ?? null
  }
  const reset = () =>
    world.owner.query('delete from restro.payment_accounts where venue_id = $1', [world.venueId])
  const openAlerts = async () => {
    const { rows } = await world.owner.query<{
      id: string
      permission: string | null
      audience: string
      details: Record<string, unknown>
      done_at: Date | null
    }>(
      `select id, permission, audience, details, done_at from restro.alerts
        where venue_id = $1 and kind = 'payment_account_lost' order by raised_at`,
      [world.venueId],
    )
    return rows
  }
  const connection = () =>
    withTenant(world.app, world.tenantId, (tx) => loadPayingConnection(tx, world.venueId))
  const markPaymentTable = (on: boolean) =>
    world.owner.query(
      `update restro.tables set tag = case when $2::boolean then 'payment' else 'guest' end where id = $1`,
      [world.tables[3], on],
    )
  /** The venue's legal details filled in, or taken out (#198). */
  const setLegal = (filled: boolean) =>
    filled
      ? world.owner.query(
          'update restro.venues set settings = settings || $2::jsonb where id = $1',
          [
            world.venueId,
            JSON.stringify({
              legalDetails: {
                name: 'Club EOOD',
                eik: '123456789',
                address: 'Sofia, 1 Vitosha Blvd',
                privacyUrl: 'https://club.example/privacy',
              },
            }),
          ],
        )
      : world.owner.query(
          "update restro.venues set settings = settings - 'legalDetails' where id = $1",
          [world.venueId],
        )
  const tick = (check: 'cardTypeInTill' | 'receiptEmailsOff', done = true) =>
    run({ type: 'payment_account.tick', check, done })

  /** Connects, records the provider's account and the owner's return: `connected`. */
  async function connected(canTakePayments = true) {
    await reset()
    expect(await run({ type: 'payment_account.connect', providerKind: 'sim-pay' })).toMatchObject({
      status: 'accepted',
    })
    expect(
      await worker({ type: 'payment_account.started', accountRef: ACCOUNT, guestHost: null }),
    ).toMatchObject({ status: 'accepted' })
    expect(
      await worker({
        type: 'payment_account.observed',
        accountRef: ACCOUNT,
        canTakePayments,
        missing: canTakePayments ? [] : ['bank account'],
        afterReturn: true,
        guestHost: null,
        displayName: null,
      }),
    ).toMatchObject({ status: 'accepted', details: { state: 'connected' } })
  }

  describe('who may, and when', () => {
    it('refuses a role without the permission, even a manager’s with settings.alerts', async () => {
      await reset()
      for (const command of [
        { type: 'payment_account.connect', providerKind: 'sim-pay' },
        { type: 'payment_account.disconnect' },
        { type: 'payment_account.tick', check: 'cardTypeInTill', done: true },
        { type: 'payment_account.return' },
      ] as const) {
        expect(await run(command, user(withoutId))).toMatchObject({
          status: 'refused',
          code: 'permission_denied',
        })
      }
      expect(await account()).toBeNull()
    })

    it('lets the organisation’s owner, Restro’s admin team and a role given it connect', async () => {
      for (const actor of [
        user(ownerId),
        { kind: 'operator', userId: operatorId, sessionId: 'sess-operator' } as const,
        user(holderId),
      ]) {
        await reset()
        expect(
          await run({ type: 'payment_account.connect', providerKind: 'sim-pay' }, actor),
        ).toMatchObject({ status: 'accepted', details: { state: 'connecting' } })
        expect((await account())?.state).toBe('connecting')
      }
    })

    it('needs a sign-in of the last 15 minutes to connect, disconnect and tick', async () => {
      await reset()
      for (const command of [
        { type: 'payment_account.connect', providerKind: 'sim-pay' },
        { type: 'payment_account.disconnect' },
        { type: 'payment_account.tick', check: 'receiptEmailsOff', done: true },
      ] as const) {
        expect(await run(command, user(ownerId), minutesAgo(16))).toMatchObject({
          status: 'refused',
          code: 'sign_in_again',
        })
      }
      expect(await account()).toBeNull()
      expect(
        await run(
          { type: 'payment_account.connect', providerKind: 'sim-pay' },
          user(ownerId),
          minutesAgo(14),
        ),
      ).toMatchObject({ status: 'accepted' })
    })

    it('reads the account back on the owner’s return without a new sign-in, once there is an account to read', async () => {
      await reset()
      await run({ type: 'payment_account.connect', providerKind: 'sim-pay' })
      expect(await run({ type: 'payment_account.return' }, user(ownerId), minutesAgo(90))).toEqual(
        expect.objectContaining({ status: 'refused', code: 'not_connecting' }),
      )
      await worker({ type: 'payment_account.started', accountRef: ACCOUNT, guestHost: null })
      expect(
        await run({ type: 'payment_account.return' }, user(ownerId), minutesAgo(90)),
      ).toMatchObject({ status: 'accepted' })
    })

    it('refuses the worker’s account commands from a person', async () => {
      expect(
        await run({
          type: 'payment_account.lost',
          accountRef: ACCOUNT,
        }),
      ).toMatchObject({ status: 'refused', code: 'origin_not_allowed' })
    })
  })

  /** A connected account the venue then took Restro's access from: paused, one alert open. */
  async function lostAccess() {
    await connected(true)
    expect(await worker({ type: 'payment_account.lost', accountRef: ACCOUNT })).toMatchObject({
      status: 'accepted',
      details: { state: 'lost_access', changed: true },
    })
  }

  describe('connect, return and refresh', () => {
    it('makes the account connecting, then connected on the return, with the provider’s account backend only', async () => {
      await connected(false)
      const row = await account()
      expect(row).toMatchObject({ state: 'connected', account_ref: ACCOUNT })
      expect(row?.connected_at).not.toBeNull()
      expect(readAccountChecks(row?.checks)).toMatchObject({
        cardPayments: false,
        missing: ['bank account'],
      })
    })

    it('keeps the same account on a refresh and a repeat changes nothing', async () => {
      await reset()
      await run({ type: 'payment_account.connect', providerKind: 'sim-pay' })
      await worker({ type: 'payment_account.started', accountRef: ACCOUNT, guestHost: null })
      expect(await run({ type: 'payment_account.connect', providerKind: 'sim-pay' })).toMatchObject(
        { status: 'accepted', details: { changed: false } },
      )
      expect((await account())?.account_ref).toBe(ACCOUNT)
      // A different account for a venue that is already connecting is refused.
      expect(
        await worker({ type: 'payment_account.started', accountRef: NEW_ACCOUNT, guestHost: null }),
      ).toMatchObject({ status: 'refused', code: 'account_mismatch' })
    })

    it('refuses to connect a venue that already takes card payments', async () => {
      await connected(true)
      expect(await run({ type: 'payment_account.connect', providerKind: 'sim-pay' })).toMatchObject(
        { status: 'refused', code: 'already_connected' },
      )
    })

    it('does not connect on a notice’s reading until card payments are allowed', async () => {
      await reset()
      await run({ type: 'payment_account.connect', providerKind: 'sim-pay' })
      await worker({ type: 'payment_account.started', accountRef: ACCOUNT, guestHost: null })
      const midForm = {
        type: 'payment_account.observed',
        accountRef: ACCOUNT,
        canTakePayments: false,
        missing: ['business details'] as string[],
        afterReturn: false,
        guestHost: null,
        displayName: null,
      } as const
      expect(await worker(midForm)).toMatchObject({ details: { state: 'connecting' } })
      expect(await worker({ ...midForm, canTakePayments: true, missing: [] })).toMatchObject({
        details: { state: 'connected' },
      })
    })

    it('refuses a reading of an account that is not this venue’s', async () => {
      await connected(true)
      expect(
        await worker({
          type: 'payment_account.observed',
          accountRef: NEW_ACCOUNT,
          canTakePayments: true,
          missing: [],
          afterReturn: false,
          guestHost: null,
          displayName: null,
        }),
      ).toMatchObject({ status: 'refused', code: 'account_unknown' })
    })
  })

  describe('paying turns on only when every check passes (D125 2.3)', () => {
    it('lists what is missing, and is on only once the card, the till, the tables and the emails are done', async () => {
      await connected(true)
      await markPaymentTable(false)
      await setLegal(false)
      let paying = await connection()
      expect(paying.readiness.on).toBe(false)
      // The card is read from the provider; the rest is missing: two ticks, the tables and the
      // venue's legal details (#198).
      expect(paying.readiness.missing).toEqual([
        'cardTypeInTill',
        'paymentTables',
        'receiptEmailsOff',
        'legalDetails',
      ])

      await tick('cardTypeInTill')
      await tick('receiptEmailsOff')
      paying = await connection()
      expect(paying.readiness.missing).toEqual(['paymentTables', 'legalDetails'])
      expect(paying.readiness.on).toBe(false)

      await markPaymentTable(true)
      paying = await connection()
      expect(paying.readiness.missing).toEqual(['legalDetails'])
      expect(paying.readiness.on).toBe(false)
      expect(paying.legal).toBeNull()

      await setLegal(true)
      paying = await connection()
      expect(paying.readiness.missing).toEqual([])
      expect(paying.readiness.on).toBe(true)
      expect(paying.legal).toMatchObject({ name: 'Club EOOD', eik: '123456789' })
    })

    it('takes a tick back, and a card the provider does not allow keeps it off', async () => {
      await connected(false)
      await markPaymentTable(true)
      await setLegal(true)
      await tick('cardTypeInTill')
      await tick('receiptEmailsOff')
      let paying = await connection()
      expect(paying.readiness.missing).toEqual(['cardPayments'])
      expect(paying.readiness.providerMissing).toEqual(['bank account'])
      expect(paying.readiness.on).toBe(false)

      await tick('receiptEmailsOff', false)
      paying = await connection()
      expect(paying.readiness.missing).toEqual(['cardPayments', 'receiptEmailsOff'])
    })

    it('stores a tick with who and when, and logs it as a record', async () => {
      await connected(true)
      expect(await tick('cardTypeInTill')).toMatchObject({
        status: 'accepted',
        details: { changed: true },
      })
      expect(await tick('cardTypeInTill')).toMatchObject({ details: { changed: false } })
      const checks = readAccountChecks((await account())?.checks)
      expect(checks.ticks.cardTypeInTill).toMatchObject({ by: `user:${ownerId}` })
      expect(new Date(checks.ticks.cardTypeInTill?.at ?? '').getTime()).toBeGreaterThan(
        Date.now() - 60_000,
      )
      expect(checks.ticks.receiptEmailsOff).toBeNull()
      const { rows } = await world.owner.query<{
        retention: string
        details: Record<string, unknown>
      }>(
        `select retention, details from restro.log_entries
          where venue_id = $1 and kind = 'settings.changed' and reason = 'payments_check'
          order by seq desc limit 1`,
        [world.venueId],
      )
      expect(rows[0]).toMatchObject({
        retention: 'record',
        details: { check: 'cardTypeInTill', done: true },
      })
    })
  })

  describe('lost access (D125 2.4)', () => {
    it('pauses paying at once and alerts owners and managers once, offering a way back', async () => {
      await connected(true)
      expect(await worker({ type: 'payment_account.lost', accountRef: ACCOUNT })).toMatchObject({
        status: 'accepted',
        details: { state: 'lost_access', changed: true },
      })
      expect((await account())?.state).toBe('lost_access')
      expect((await connection()).readiness.on).toBe(false)
      const alerts = await openAlerts()
      expect(alerts).toHaveLength(1)
      expect(alerts[0]).toMatchObject({
        // Owners hold everything; a manager holds this one (it is what `money.follow_up` is).
        permission: 'money.follow_up',
        audience: 'venue',
        details: { reason: 'access_removed' },
        done_at: null,
      })
      // A repeat of the notice changes nothing and raises nothing more.
      expect(await worker({ type: 'payment_account.lost', accountRef: ACCOUNT })).toMatchObject({
        details: { changed: false },
      })
      expect(await openAlerts()).toHaveLength(1)
    })

    it('is a pause that ends by itself: no Done, and the end of the night leaves it open', async () => {
      await lostAccess()
      const { rows } = await world.owner.query<{ id: string; service_date: string }>(
        `select id, service_date::text as service_date from restro.alerts
          where venue_id = $1 and kind = 'payment_account_lost' and done_at is null`,
        [world.venueId],
      )
      const alert = rows[0]
      if (alert === undefined) throw new Error('no open alert')
      expect(ruleOf(PAYMENT_ACCOUNT_LOST_KIND, 'venue').closesItself).toBe(true)
      expect(await run({ type: 'alert.done', alertId: alert.id as `al_${string}` })).toMatchObject({
        status: 'refused',
        code: 'alert_closes_itself',
      })
      await worker({ type: 'service_day.close', serviceDate: alert.service_date })
      expect((await openAlerts()).at(-1)).toMatchObject({ id: alert.id, done_at: null })
    })

    it('carries no amount and no provider id in the alert', async () => {
      await lostAccess()
      const alert = (await openAlerts()).at(-1)
      const text = JSON.stringify(alert?.details)
      expect(text).not.toContain(ACCOUNT)
      expect(text).not.toMatch(/amount|minor|\d{3,}/i)
    })

    it('does not come back by itself after the venue took access away; Reconnect makes a new account', async () => {
      await lostAccess()
      await worker({
        type: 'payment_account.observed',
        accountRef: ACCOUNT,
        canTakePayments: true,
        missing: [],
        afterReturn: false,
        guestHost: null,
        displayName: null,
      })
      expect((await account())?.state).toBe('lost_access')

      expect(await run({ type: 'payment_account.connect', providerKind: 'sim-pay' })).toMatchObject(
        { status: 'accepted', details: { state: 'connecting' } },
      )
      expect(await account()).toMatchObject({ state: 'connecting', account_ref: null })
      await worker({ type: 'payment_account.started', accountRef: NEW_ACCOUNT, guestHost: null })
      await worker({
        type: 'payment_account.observed',
        accountRef: NEW_ACCOUNT,
        canTakePayments: true,
        missing: [],
        afterReturn: true,
        guestHost: null,
        displayName: null,
      })
      expect((await account())?.state).toBe('connected')
      const alerts = await openAlerts()
      expect(alerts.at(-1)?.done_at).not.toBeNull()
      // The old account's removal is on record already: a repeat of its notice changes nothing.
      expect(await worker({ type: 'payment_account.lost', accountRef: ACCOUNT })).toMatchObject({
        status: 'accepted',
        details: { state: 'connected', changed: false, earlier: true },
      })
      expect((await account())?.state).toBe('connected')
    })

    describe('a removal is kept for the account it is about (D213)', () => {
      const EARLIER = { providerKind: 'sim-pay', accountRef: ACCOUNT }
      const CURRENT = { providerKind: 'sim-pay', accountRef: NEW_ACCOUNT }
      const removed = async (which: { providerKind: string; accountRef: string }) => {
        const row = await account()
        if (row === null || row === undefined) throw new Error('the venue has no account')
        return accessRemovedAt(
          { providerKind: 'sim-pay', accountRef: row.account_ref, checks: row.checks },
          which,
        )
      }
      const observed = (accountRef: string) =>
        worker({
          type: 'payment_account.observed',
          accountRef,
          canTakePayments: true,
          missing: [],
          afterReturn: true,
          guestHost: null,
          displayName: null,
        })
      /** Connected again at `NEW_ACCOUNT` after the venue left `ACCOUNT`. */
      const reconnected = async () => {
        await run({ type: 'payment_account.connect', providerKind: 'sim-pay' })
        await worker({ type: 'payment_account.started', accountRef: NEW_ACCOUNT, guestHost: null })
        await observed(NEW_ACCOUNT)
        expect(await account()).toMatchObject({ state: 'connected', account_ref: NEW_ACCOUNT })
      }

      it('the removal stays with the earlier account once the venue uses another', async () => {
        await lostAccess()
        expect(await removed(EARLIER)).toBe(true)
        await reconnected()
        expect(await removed(EARLIER)).toBe(true)
        expect(await removed(CURRENT)).toBe(false)
        // A later reading of the account in use keeps it.
        await observed(NEW_ACCOUNT)
        expect(await removed(EARLIER)).toBe(true)
      })

      it('a late notice about the earlier account neither pauses paying nor alerts', async () => {
        await lostAccess()
        await reconnected()
        const before = await openAlerts()

        await worker({ type: 'payment_account.lost', accountRef: ACCOUNT })
        expect(await account()).toMatchObject({ state: 'connected', account_ref: NEW_ACCOUNT })

        expect(await openAlerts()).toEqual(before)
        expect(await removed(CURRENT)).toBe(false)
      })

      it('an account this venue never had is refused', async () => {
        await lostAccess()
        await reconnected()
        expect(
          await worker({ type: 'payment_account.lost', accountRef: 'acct_someone_else' }),
        ).toMatchObject({ status: 'refused', code: 'account_unknown' })
      })
    })

    it('pauses when an account that took cards can not any more, and lifts when it can again', async () => {
      await connected(true)
      const gone = {
        type: 'payment_account.observed',
        accountRef: ACCOUNT,
        canTakePayments: false,
        missing: ['identity document'] as string[],
        afterReturn: false,
        guestHost: null,
        displayName: null,
      } as const
      expect(await worker(gone)).toMatchObject({ details: { state: 'lost_access' } })
      expect(readAccountChecks((await account())?.checks).lostReason).toBe('account_restricted')
      expect((await openAlerts()).at(-1)).toMatchObject({
        details: { reason: 'account_restricted' },
        done_at: null,
      })
      expect(await worker({ ...gone, canTakePayments: true, missing: [] })).toMatchObject({
        details: { state: 'connected' },
      })
      expect((await openAlerts()).at(-1)?.done_at).not.toBeNull()
    })

    it('does not alert for an account that never took cards', async () => {
      await connected(false)
      const before = (await openAlerts()).length
      await worker({
        type: 'payment_account.observed',
        accountRef: ACCOUNT,
        canTakePayments: false,
        missing: ['bank account'],
        afterReturn: false,
        guestHost: null,
        displayName: null,
      })
      expect((await account())?.state).toBe('connected')
      expect(await openAlerts()).toHaveLength(before)
    })

    const clearAlerts = () =>
      world.owner.query(
        `delete from restro.alerts where venue_id = $1 and kind = 'payment_account_lost'`,
        [world.venueId],
      )

    it('does not say card payments are paused while the account was still being connected', async () => {
      await reset()
      await clearAlerts()
      await run({ type: 'payment_account.connect', providerKind: 'sim-pay' })
      await worker({ type: 'payment_account.started', accountRef: ACCOUNT, guestHost: null })
      // The venue took access away from an account that never took a payment: it is left behind
      // (so the next link makes a new one), but there was no paying to pause.
      expect(await worker({ type: 'payment_account.lost', accountRef: ACCOUNT })).toMatchObject({
        status: 'accepted',
        details: { state: 'lost_access', changed: true },
      })
      expect(readAccountChecks((await account())?.checks).lostReason).toBe('access_removed')
      expect(await openAlerts()).toHaveLength(0)
    })

    it('does not say it either for an account that was connected but never allowed cards', async () => {
      await clearAlerts()
      await connected(false)
      expect(await worker({ type: 'payment_account.lost', accountRef: ACCOUNT })).toMatchObject({
        status: 'accepted',
        details: { state: 'lost_access', changed: true },
      })
      expect(await openAlerts()).toHaveLength(0)
    })

    it('a closed account is over like a removed one, and whichever is recorded first stands (#1290)', async () => {
      const lost = (reason?: 'access_removed' | 'account_closed') =>
        worker({
          type: 'payment_account.lost',
          accountRef: ACCOUNT,
          ...(reason ? { reason } : {}),
        })
      for (const [first, then] of [
        ['account_closed', undefined],
        [undefined, 'account_closed'],
      ] as const) {
        await reset()
        await clearAlerts()
        await connected(true)
        expect(await lost(first)).toMatchObject({
          details: { state: 'lost_access', changed: true },
        })
        expect(await lost(then)).toMatchObject({ details: { changed: false } })
        const stands = first ?? 'access_removed'
        expect(readAccountChecks((await account())?.checks).lostReason).toBe(stands)
        expect(await openAlerts()).toMatchObject([
          { details: { reason: stands, providerKind: 'sim-pay' }, done_at: null },
        ])
      }
    })

    it('a closed account stays closed through a later good reading, and is never used again (#1290)', async () => {
      await reset()
      await clearAlerts()
      await connected(true)
      await worker({ type: 'payment_account.lost', accountRef: ACCOUNT, reason: 'account_closed' })
      const goodReading = () =>
        worker({
          type: 'payment_account.observed',
          accountRef: ACCOUNT,
          canTakePayments: true,
          missing: [],
          afterReturn: false,
          guestHost: null,
          displayName: null,
        })
      await goodReading()
      const after = await account()
      expect(after?.state).toBe('lost_access')
      expect(readAccountChecks(after?.checks).lostReason).toBe('account_closed')
      // The mark outlives a disconnect too, whatever is read after it.
      expect(await run({ type: 'payment_account.disconnect' })).toMatchObject({
        status: 'accepted',
      })
      await goodReading()
      expect(readAccountChecks((await account())?.checks).lostReason).toBe('account_closed')
      await run({ type: 'payment_account.connect', providerKind: 'sim-pay' })
      expect((await account())?.account_ref).toBeNull()
    })

    it("remembers which of Restro's accounts the venue's belongs to, once (#1290)", async () => {
      await reset()
      await clearAlerts()
      await connected(true)
      const remember = (accountRef: string, platformRef: string) =>
        worker({ type: 'payment_account.platform', accountRef, platformRef })
      expect(await remember('another-account', 'restro-1')).toMatchObject({ status: 'refused' })
      expect(await remember(ACCOUNT, 'restro-1')).toMatchObject({ details: { changed: true } })
      expect(await remember(ACCOUNT, 'restro-2')).toMatchObject({ details: { changed: false } })
      expect(readAccountChecks((await account())?.checks).platformRef).toBe('restro-1')
    })

    it('gives the daily look at a quiet account to one worker, and keeps its day (#1290)', async () => {
      await reset()
      await clearAlerts()
      await connected(true)
      const stamp = async () => readAccountChecks((await account())?.checks).accessCheckedAt
      const watched = (previous: string | null, at: string, accountRef = ACCOUNT) =>
        worker({ type: 'payment_account.watched', accountRef, previous, at })
      const [first, second] = ['2026-12-24T20:00:00.000Z', '2026-12-25T20:00:00.000Z']
      expect(await watched(null, first, 'another-account')).toMatchObject({ status: 'refused' })
      expect(await watched(null, first)).toMatchObject({ details: { changed: true } })
      // Another worker that read the account before that stamp.
      expect(await watched(null, second)).toMatchObject({ details: { changed: false } })
      expect(await stamp()).toBe(first)
      // Another write of the account's checks keeps it.
      await worker({ type: 'payment_account.platform', accountRef: ACCOUNT, platformRef: 'r-1' })
      await worker({
        type: 'payment_account.observed',
        accountRef: ACCOUNT,
        canTakePayments: true,
        missing: [],
        afterReturn: false,
        guestHost: null,
        displayName: null,
      })
      expect(await stamp()).toBe(first)
      expect(await watched(first, second)).toMatchObject({ details: { changed: true } })
      // An account that is not connected is not looked at.
      await worker({ type: 'payment_account.lost', accountRef: ACCOUNT })
      expect(await watched(second, second)).toMatchObject({ status: 'refused' })
    })

    it('tells of a refused call once while its alert is open, the days after too (#1290)', async () => {
      await reset()
      await clearAlerts()
      await connected(true)
      const raise = () =>
        worker({
          type: 'paying.call_refused',
          action: 'raise',
          providerKind: 'sim-pay',
          call: 'GET /v1/balance',
          code: null,
          requestId: null,
        })
      expect(await raise()).toMatchObject({ details: { raised: true } })
      await world.owner.query(
        `update restro.alerts set service_date = service_date - 1
         where venue_id = $1 and kind = 'payment_call_refused'`,
        [world.venueId],
      )
      expect(await raise()).toMatchObject({ details: { raised: false } })
    })

    it('makes an open alert say the real reason when access is lost during a reconnect', async () => {
      await clearAlerts()
      await connected(true)
      await worker({
        type: 'payment_account.observed',
        accountRef: ACCOUNT,
        canTakePayments: false,
        missing: ['identity document'],
        afterReturn: false,
        guestHost: null,
        displayName: null,
      })
      expect(await openAlerts()).toMatchObject([
        { details: { reason: 'account_restricted' }, done_at: null },
      ])
      // Reconnect (the same account, restricted) and then the venue takes access away.
      await run({ type: 'payment_account.connect', providerKind: 'sim-pay' })
      expect((await account())?.state).toBe('connecting')
      await worker({ type: 'payment_account.lost', accountRef: ACCOUNT })
      expect(await openAlerts()).toMatchObject([
        { details: { reason: 'access_removed' }, done_at: null },
      ])
    })
  })

  describe('an account the venue took access from is never used again (D125 2.5)', () => {
    const lose = () => worker({ type: 'payment_account.lost', accountRef: ACCOUNT })
    const reading = () =>
      worker({
        type: 'payment_account.observed',
        accountRef: ACCOUNT,
        canTakePayments: true,
        missing: [],
        afterReturn: false,
        guestHost: null,
        displayName: null,
      })
    const disconnect = () => run({ type: 'payment_account.disconnect' })
    const connectsANewAccount = async () => {
      expect(await run({ type: 'payment_account.connect', providerKind: 'sim-pay' })).toMatchObject(
        { status: 'accepted', details: { state: 'connecting' } },
      )
      expect(await account()).toMatchObject({ state: 'connecting', account_ref: null })
    }

    it('revoke, then disconnect, then connect: a new account', async () => {
      await connected(true)
      await lose()
      expect(await disconnect()).toMatchObject({ status: 'accepted' })
      expect(await account()).toMatchObject({ state: 'disconnected', account_ref: ACCOUNT })
      await connectsANewAccount()
    })

    it('disconnect, then revoke, then connect: a new account, with no alert for a venue that left', async () => {
      await connected(true)
      expect(await disconnect()).toMatchObject({ status: 'accepted' })
      const before = (await openAlerts()).length
      expect(await lose()).toMatchObject({
        status: 'accepted',
        details: { state: 'disconnected', changed: true },
      })
      expect((await account())?.state).toBe('disconnected')
      expect(readAccountChecks((await account())?.checks).lostReason).toBe('access_removed')
      expect(await openAlerts()).toHaveLength(before)
      // A repeat of the notice changes nothing.
      expect(await lose()).toMatchObject({ details: { changed: false } })
      await connectsANewAccount()
    })

    it('a reading in between does not clear the mark: revoke, disconnect, reading, connect', async () => {
      await connected(true)
      await lose()
      await disconnect()
      expect(await reading()).toMatchObject({
        status: 'accepted',
        details: { state: 'disconnected' },
      })
      expect(readAccountChecks((await account())?.checks).lostReason).toBe('access_removed')
      await connectsANewAccount()
    })

    it('a reading that says cards work does not bring back an account the venue took away', async () => {
      await connected(true)
      await lose()
      expect(await reading()).toMatchObject({ details: { state: 'lost_access' } })
      expect(readAccountChecks((await account())?.checks).lostReason).toBe('access_removed')
      await connectsANewAccount()
    })
  })

  describe('the account’s name (D125 2.1)', () => {
    const named = (displayName: string | null) =>
      worker({
        type: 'payment_account.observed',
        accountRef: ACCOUNT,
        canTakePayments: true,
        missing: [],
        afterReturn: true,
        guestHost: null,
        displayName,
      })

    it('is written from the reading and kept when a later reading has none', async () => {
      await connected(true)
      expect((await account())?.account_name).toBeNull()
      expect(await named('Club Nova Ltd')).toMatchObject({ status: 'accepted' })
      expect((await account())?.account_name).toBe('Club Nova Ltd')
      await named(null)
      expect((await account())?.account_name).toBe('Club Nova Ltd')
      await named('Club Nova')
      expect((await account())?.account_name).toBe('Club Nova')
    })
  })

  describe('the guest host and the wallet domain through a reconnect (D125 3.6)', () => {
    const HOST = 'guest.example.test'
    const connectedWithDomain = async () => {
      await reset()
      await run({ type: 'payment_account.connect', providerKind: 'sim-pay' })
      await worker({ type: 'payment_account.started', accountRef: ACCOUNT, guestHost: HOST })
      await worker({
        type: 'payment_account.observed',
        accountRef: ACCOUNT,
        canTakePayments: true,
        missing: [],
        afterReturn: true,
        guestHost: null,
        displayName: null,
      })
      await worker({ type: 'payment_account.domain', accountRef: ACCOUNT, host: HOST })
      expect(readAccountChecks((await account())?.checks)).toMatchObject({
        guestHost: HOST,
        domainHost: HOST,
      })
    }

    it('keeps both on Reconnect to the same account', async () => {
      await connectedWithDomain()
      await run({ type: 'payment_account.disconnect' })
      expect(await run({ type: 'payment_account.connect', providerKind: 'sim-pay' })).toMatchObject(
        { status: 'accepted', details: { state: 'connecting' } },
      )
      expect(await account()).toMatchObject({ state: 'connecting', account_ref: ACCOUNT })
      expect(readAccountChecks((await account())?.checks)).toMatchObject({
        guestHost: HOST,
        domainHost: HOST,
      })
    })

    it('keeps the guest host for a new account but not the registration made for the old one', async () => {
      await connectedWithDomain()
      await worker({ type: 'payment_account.lost', accountRef: ACCOUNT })
      await run({ type: 'payment_account.connect', providerKind: 'sim-pay' })
      expect(await account()).toMatchObject({ state: 'connecting', account_ref: null })
      expect(readAccountChecks((await account())?.checks)).toMatchObject({
        guestHost: HOST,
        domainHost: null,
      })
    })
  })

  describe('what is stored beside the checks', () => {
    it('keeps the ticks and the mark through a write when the row holds a key or a value it does not know', async () => {
      await lostAccess()
      const tickedAt = '2026-10-27T10:00:00Z'
      await world.owner.query(
        `update restro.payment_accounts
            set checks = checks || $2::jsonb where venue_id = $1`,
        [
          world.venueId,
          JSON.stringify({
            someFutureKey: { nested: true },
            missing: 'not a list',
            ticks: {
              cardTypeInTill: { at: tickedAt, by: 'user:u1' },
              receiptEmailsOff: null,
              someFutureTick: 1,
            },
          }),
        ],
      )
      expect(await tick('receiptEmailsOff')).toMatchObject({ status: 'accepted' })
      const stored = (await account())?.checks as Record<string, unknown>
      expect(stored.someFutureKey).toEqual({ nested: true })
      expect(stored.lostReason).toBe('access_removed')
      expect(stored.ticks).toMatchObject({
        cardTypeInTill: { at: tickedAt, by: 'user:u1' },
        receiptEmailsOff: expect.objectContaining({ by: expect.any(String) }),
        someFutureTick: 1,
      })
    })
  })

  describe('the first press of Connect', () => {
    it('answers the same to two presses at once, and makes one row', async () => {
      await reset()
      const connect = { type: 'payment_account.connect', providerKind: 'sim-pay' } as const
      const answers = await Promise.all([run(connect), run(connect)])
      for (const answer of answers) {
        expect(answer).toMatchObject({ status: 'accepted', details: { state: 'connecting' } })
      }
      // One of them made the row; the other found it.
      expect(
        answers.filter((a) => a.status === 'accepted' && a.details.changed === true),
      ).toHaveLength(1)
      const { rows } = await world.owner.query(
        'select 1 from restro.payment_accounts where venue_id = $1',
        [world.venueId],
      )
      expect(rows).toHaveLength(1)
      const attempt = readAccountChecks((await account())?.checks).connectAttempt
      expect(attempt).not.toBeNull()
    })
  })

  // Paying stopped: whoever may still be let go without a charge is recorded in the same breath.
  describe('what a stop of paying records (D214)', () => {
    interface Seeded {
      readonly state: string
      readonly reason?: string
      readonly accountRef?: string | null
      readonly providerKind?: string
      readonly capturedMinor?: number
      /** Steps written before the stop, as [step, outcome]. */
      readonly steps?: readonly (readonly [string, string])[]
    }
    const seed = async (payment: Seeded) => {
      const tableId = world.tables[1] as string
      const open = await world.owner.query<{ id: string }>(
        'select id from restro.sittings where table_id = $1 and ended_at is null',
        [tableId],
      )
      const sittingId = open.rows[0]?.id ?? (await world.openSitting(tableId))
      const id = `py_${randomUUID().replaceAll('-', '').slice(0, 20)}`
      const settled = ['unconfirmed', 'released', 'captured'].includes(payment.state)
      await world.owner.query(
        `insert into restro.payments
           (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, reason,
            handle_hash, currency, provider_kind, provider_account_ref, amount_minor, captured_minor, settled_at,
            source, actor, job_id)
         values ($1, $2, $3, $4, $5, current_date, 'on_bill', $6, $7,
                 encode(sha256(convert_to($1, 'UTF8')), 'hex'), 'EUR', $8, $9, 1000, $10,
                 case when $11::boolean then now() end, 'restro', 'system', 'test-seed')`,
        [
          id,
          world.tenantId,
          world.venueId,
          tableId,
          sittingId,
          payment.state,
          payment.reason ?? null,
          payment.providerKind ?? 'sim-pay',
          payment.accountRef === undefined ? ACCOUNT : payment.accountRef,
          payment.capturedMinor ?? null,
          settled,
        ],
      )
      for (const [step, outcome] of payment.steps ?? []) {
        await world.owner.query(
          `insert into restro.payment_steps
             (tenant_id, venue_id, payment_id, step, outcome, source, actor, job_id)
           values ($1, $2, $3, $4, $5, 'restro', 'system', 'test-seed')`,
          [world.tenantId, world.venueId, id, step, outcome],
        )
      }
      return id
    }
    /** The records of these payments: how many each has, and why. */
    const recorded = async (ids: Readonly<Record<string, string>>) => {
      const { rows } = await world.owner.query<{ payment_id: string; answer: string }>(
        `select payment_id, answer from restro.payment_steps
          where payment_id = any($1::text[]) and step = 'stopCapture' order by seq`,
        [Object.values(ids)],
      )
      return Object.fromEntries(
        Object.entries(ids).map(([name, id]) => [
          name,
          rows.filter((row) => row.payment_id === id).map((row) => row.answer),
        ]),
      )
    }
    const breaker = (action: 'pause' | 'lift') =>
      worker({
        type: 'paying.breaker',
        action,
        cause: 'provider_unreachable',
        breaker: { cause: 'provider_unreachable', probes: 1 },
        unstable: false,
      } as ServiceCommand)
    const restricted = () =>
      worker({
        type: 'payment_account.observed',
        accountRef: ACCOUNT,
        canTakePayments: false,
        missing: ['identity document'],
        afterReturn: false,
        guestHost: null,
        displayName: null,
      })
    const removed = () => worker({ type: 'payment_account.lost', accountRef: ACCOUNT })

    /** One payment of every sort: those that may be stopped, and those that never are. */
    const everySort = async () => {
      const may = {
        requested: await seed({ state: 'requested', accountRef: null }),
        atTheForm: await seed({ state: 'awaiting_guest' }),
        held: await seed({ state: 'held' }),
        itemsMoved: await seed({ state: 'isolated', steps: [['isolateLines', 'done']] }),
        captureNotLanded: await seed({
          state: 'checked',
          steps: [
            ['capture', 'attempting'],
            ['capture', 'refused'],
          ],
        }),
        awaitingAPerson: await seed({ state: 'unconfirmed', reason: 'enter_unknown' }),
      }
      const never = {
        captureUnanswered: await seed({
          state: 'checked',
          steps: [
            ['capture', 'attempting'],
            ['capture', 'unknown'],
          ],
        }),
        captured: await seed({ state: 'captured', capturedMinor: 1_000 }),
        closed: await seed({ state: 'closed', steps: [['payAndClose', 'done']] }),
        closeUnknown: await seed({
          state: 'unconfirmed',
          reason: 'close_unknown',
          steps: [['payAndClose', 'attempting']],
        }),
        receiptPrinted: await seed({ state: 'unconfirmed', reason: 'receipt_printed' }),
        over: await seed({ state: 'released', reason: 'test' }),
        earlierAccount: await seed({ state: 'held', accountRef: 'acct_an_earlier_one' }),
        otherProvider: await seed({ state: 'held', providerKind: 'other-pay' }),
      }
      return { may, never }
    }
    const each = (ids: Readonly<Record<string, string>>, answers: readonly string[]) =>
      Object.fromEntries(Object.keys(ids).map((name) => [name, answers]))

    beforeEach(() => connected(true))
    afterEach(async () => {
      await world.owner.query(
        `update restro.payments set state = 'released', reason = 'test', settled_at = now()
          where venue_id = $1 and (settled_at is null or state = 'unconfirmed')`,
        [world.venueId],
      )
    })

    it.each([
      ['the breaker pauses it', () => breaker('pause')],
      ['the provider restricts the account', restricted],
    ])('%s: every payment that may be stopped, and no other', async (_name, stop) => {
      const { may, never } = await everySort()
      expect(await stop()).toMatchObject({ status: 'accepted' })
      expect(await recorded(may)).toEqual(each(may, ['paying_paused']))
      expect(await recorded(never)).toEqual(each(never, []))
    })

    it('once per payment, however often paying stops', async () => {
      const held = await seed({ state: 'held' })
      expect(await breaker('pause')).toMatchObject({ status: 'accepted' })
      expect(await restricted()).toMatchObject({ details: { state: 'lost_access' } })
      expect(await breaker('lift')).toMatchObject({ status: 'accepted' })
      expect(await breaker('pause')).toMatchObject({ status: 'accepted' })
      expect(await recorded({ held })).toEqual({ held: ['paying_paused'] })
    })

    it('a removed account records nothing: its payments end as a removal says', async () => {
      const held = await seed({ state: 'held' })
      expect(await removed()).toMatchObject({ details: { state: 'lost_access' } })
      await breaker('pause')
      expect(await recorded({ held })).toEqual({ held: [] })
    })
  })

  describe('disconnect', () => {
    it('stops using the account, keeps its reference, and closes the lost-access alert', async () => {
      await connected(true)
      await worker({ type: 'payment_account.lost', accountRef: ACCOUNT })
      expect(await run({ type: 'payment_account.disconnect' })).toMatchObject({
        status: 'accepted',
        details: { state: 'disconnected', changed: true },
      })
      expect(await account()).toMatchObject({ state: 'disconnected', account_ref: ACCOUNT })
      expect((await openAlerts()).at(-1)?.done_at).not.toBeNull()
      expect(await run({ type: 'payment_account.disconnect' })).toMatchObject({
        details: { changed: false },
      })
    })

    it('connects the same account again after a disconnect', async () => {
      // A plain disconnect, with no access taken away: the account is still the venue's.
      await connected(true)
      await run({ type: 'payment_account.disconnect' })
      expect(await run({ type: 'payment_account.connect', providerKind: 'sim-pay' })).toMatchObject(
        { status: 'accepted', details: { state: 'connecting' } },
      )
      expect(await account()).toMatchObject({ state: 'connecting', account_ref: ACCOUNT })
    })

    /** The table's open sitting: the seeded payments of these loops share it. */
    const sittingOf = async (tableId: string) =>
      (
        await world.owner.query<{ id: string }>(
          'select id from restro.sittings where table_id = $1 and ended_at is null',
          [tableId],
        )
      ).rows[0]?.id ?? (await world.openSitting(tableId))

    // RR-38: every state in which a guest is mid-payment, not only the first one.
    it.each([
      'requested',
      'priced',
      'awaiting_guest',
      'held',
      'queued',
      'isolated',
      'checked',
      'closed',
      'cancelling',
    ])('refuses Disconnect while a payment is %s', async (state) => {
      await connected(true)
      const tableId = world.tables[2] as string
      const sittingId = await sittingOf(tableId)
      const paymentId = `py_${randomUUID().replaceAll('-', '').slice(0, 20)}`
      await world.owner.query(
        `insert into restro.payments
           (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, handle_hash,
            currency, provider_kind, source, actor, job_id)
         values ($1, $2, $3, $4, $5, current_date, 'on_bill', $6,
                 encode(sha256(convert_to($1, 'UTF8')), 'hex'), 'EUR', 'sim-pay',
                 'restro', 'system', 'test-seed')`,
        [paymentId, world.tenantId, world.venueId, tableId, sittingId, state],
      )
      const answer = await run({ type: 'payment_account.disconnect' })
      const after = (await account())?.state
      await world.owner.query(
        `update restro.payments set state = 'released', settled_at = now() where id = $1`,
        [paymentId],
      )
      expect(answer).toMatchObject({ status: 'refused', code: 'payment_in_flight' })
      expect(after).toBe('connected')
    })

    // D125: "An owner's own "Disconnect" waits until no guest is mid-payment." An unconfirmed
    // payment still has the guest's card held, and "Receipt printed" still captures it.
    it('refuses Disconnect while a card is held on an unconfirmed payment nobody has answered', async () => {
      await connected(true)
      const tableId = world.tables[2] as string
      const sittingId = await sittingOf(tableId)
      const paymentId = `py_${randomUUID().replaceAll('-', '').slice(0, 20)}`
      await world.owner.query(
        `insert into restro.payments
           (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, reason,
            handle_hash, currency, provider_kind, settled_at, source, actor, job_id)
         values ($1, $2, $3, $4, $5, current_date, 'on_bill', 'unconfirmed', 'close_unknown',
                 encode(sha256(convert_to($1, 'UTF8')), 'hex'), 'EUR', 'sim-pay', now(),
                 'restro', 'system', 'test-seed')`,
        [paymentId, world.tenantId, world.venueId, tableId, sittingId],
      )
      const answer = await run({ type: 'payment_account.disconnect' })
      await world.owner.query(
        `update restro.payments set state = 'released', reason = 'test' where id = $1`,
        [paymentId],
      )
      expect(answer).toMatchObject({ status: 'refused', code: 'payment_in_flight' })
    })

    it('is refused while any payment of the venue is not final, and goes through once it is', async () => {
      await connected(true)
      const tableId = world.tables[0] as string
      const sittingId = await world.openSitting(tableId)
      const paymentId = `py_${randomUUID().replaceAll('-', '').slice(0, 20)}`
      await world.owner.query(
        `insert into restro.payments
           (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, handle_hash,
            currency, provider_kind, source, actor, job_id)
         values ($1, $2, $3, $4, $5, current_date, 'on_bill', 'awaiting_guest',
                 encode(sha256(convert_to($1, 'UTF8')), 'hex'), 'EUR', 'sim-pay',
                 'restro', 'system', 'test-seed')`,
        [paymentId, world.tenantId, world.venueId, tableId, sittingId],
      )
      expect(await run({ type: 'payment_account.disconnect' })).toMatchObject({
        status: 'refused',
        code: 'payment_in_flight',
      })
      expect((await account())?.state).toBe('connected')

      await world.owner.query(
        `update restro.payments set state = 'released', settled_at = now() where id = $1`,
        [paymentId],
      )
      expect(await run({ type: 'payment_account.disconnect' })).toMatchObject({
        status: 'accepted',
        details: { state: 'disconnected' },
      })
    })
  })
})
