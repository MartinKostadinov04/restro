// The guest's own link to his booking (#579; spec #322 stories 8 and 34), on a real Postgres as the
// restro_app role: a request stores only its token's hash and owes the "We got your request" email;
// a token opens its own booking and no other; a link past its days, a tampered or a malformed token
// opens nothing; the Cancel calls the booking off with the guest as the Log's actor and owes the
// cancellation's email, once; and a Cancel once the night has started is refused. Skipped without a
// database.
import { randomBytes, randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase } from '../../apply/test-database'
import type { Id } from '../../ids'
import { DEFAULT_ORDERING_SETTINGS, type ServiceHours } from '../../ordering-settings'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { applyService } from '../apply-service'
import {
  cancelGuestBooking,
  readBookingPrepayment,
  readGuestBooking,
  requestBooking,
} from '../booking'
import { GUEST_LINK_HASH_PATTERN, guestLinkToken, guestLinkTokenHash } from '../booking-link'
import type { ServiceActor, ServiceContext } from '../context'
import { type HumanCheck, hashPaymentHandle } from '../guest'
import type { ServiceCommand } from '../index'
import type { ServiceResult } from '../results'
import { guestEmailJobOf } from './guest-email'

// Friday nights only: open 22:00, closes 05:30 (Sofia, service day 07:00).
const HOURS: ServiceHours = {
  ...DEFAULT_ORDERING_SETTINGS.serviceHours,
  fri: { opens: '22:00', lastOrders: '04:30', closes: '05:30' },
}
/** Tuesday 20 October 2026, 13:00 in Sofia. */
const NOW = new Date('2026-10-20T10:00:00Z')
/** That week's Friday. */
const FRIDAY = '2026-10-23'
/** The Friday after. */
const NEXT_FRIDAY = '2026-10-30'
/** 23:00 in Sofia on FRIDAY: its night has started. */
const DURING_FRIDAY = new Date('2026-10-23T20:00:00Z')
/** Seven days after FRIDAY, 13:00 in Sofia: the link's last day. */
const LAST_DAY = new Date('2026-10-30T10:00:00Z')
/** Eight days after FRIDAY: the link has passed. */
const PASSED = new Date('2026-10-31T10:00:00Z')

const KEY = `test-guest-link-key-${'x'.repeat(32)}`
/** A booking that was never made. */
const NEVER_MADE = 'rv_0123456789ABCDEFGHIJKL'
const passes: HumanCheck = async () => 'passed'

describe.skipIf(!hasDatabase)("a guest's own link to his booking (as the restro_app role)", () => {
  let world: ServiceWorld
  let ownerId: string
  let t1: Id<'sp'>
  const queued: ServiceResult[] = []

  const staff = (): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'staff',
    actor: {
      kind: 'user',
      userId: ownerId,
      sessionId: `sess-${randomUUID()}`,
    } satisfies ServiceActor,
    jobId: `req-${randomUUID()}`,
    signedInAt: NOW,
    now: NOW,
  })
  async function accept(command: ServiceCommand) {
    const { result } = await applyService(world.app, command, staff())
    if (result.status !== 'accepted') {
      throw new Error(`${command.type} refused: ${result.code} ${JSON.stringify(result.details)}`)
    }
    return result.details
  }
  const queueJobs = async (result: ServiceResult) => {
    queued.push(result)
  }
  const scope = () => ({ tenantId: world.tenantId, venueId: world.venueId })

  /** A guest's request through the booking page, made with the link's key. */
  async function ask(over: { serviceDate?: string; partySize?: number } = {}) {
    const result = await requestBooking(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actionId: randomUUID(),
      serviceDate: over.serviceDate ?? FRIDAY,
      partySize: over.partySize ?? 4,
      guestName: 'Maria',
      phone: `+35988${Math.floor(1_000_000 + Math.random() * 8_999_999)}`,
      email: 'maria@example.com',
      note: 'By the window',
      seenPrepaymentMinor: 0,
      humanToken: 'token',
      humanCheck: passes,
      now: NOW,
      guestLinkKey: KEY,
      queueJobs,
    })
    if (result.status !== 'accepted') throw new Error(`request refused: ${result.code}`)
    const id = result.details.reservationId as Id<'rv'>
    return { id, token: guestLinkToken(KEY, id), result }
  }
  const open = (
    token: string,
    now: Date = NOW,
    venueId: string = world.venueId,
    tenantId: string = world.tenantId,
    guestLinkKey: string = KEY,
  ) => readGuestBooking(world.app, { tenantId, venueId, token, guestLinkKey, now })
  const cancel = (
    token: string,
    now: Date = NOW,
    withTurnstile = true,
    guestLinkKey: string = KEY,
  ) =>
    cancelGuestBooking(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      token,
      guestLinkKey,
      actionId: randomUUID(),
      ...(withTurnstile ? { humanToken: 'token' } : {}),
      humanCheck: passes,
      queueJobs,
      now,
    })
  const statusOf = async (id: string) =>
    (
      await world.owner.query<{ status: string }>(
        'select status from restro.reservations where id = $1',
        [id],
      )
    ).rows[0]?.status

  beforeAll(async () => {
    world = await openServiceWorld('guest-link')
    ownerId = await world.addUser('owner')
    await world.owner.query(
      `update restro.venues set settings = jsonb_set(settings, '{ordering}', $2::jsonb) where id = $1`,
      [world.venueId, JSON.stringify({ ...DEFAULT_ORDERING_SETTINGS, serviceHours: HOURS })],
    )
    await accept({ type: 'reservation_settings.set', turnMinutes: 120 } as ServiceCommand)
    await accept({ type: 'reservation_online.set', bookingPage: true })
    const planId = (await accept({ type: 'plan.save', name: 'Hall', makeCurrent: true }))
      .planId as string
    await accept({ type: 'spot_kind.save', key: 'table', label: 'Table', defaultSeats: 4 })
    const spot = await accept({
      type: 'spot.save',
      planId,
      name: 'T1',
      kind: 'table',
      shape: 'rect',
      x: 0,
      y: 0,
      width: 80,
      height: 80,
    } as ServiceCommand)
    t1 = spot.spotId as Id<'sp'>
  }, 60_000)

  afterAll(async () => {
    await world?.close()
  })

  it('stores only the hash of the token, made at booking, and owes the request email', async () => {
    queued.length = 0
    const { id, token, result } = await ask()
    const stored = (
      await world.owner.query<{ guest_token_hash: string | null }>(
        'select guest_token_hash from restro.reservations where id = $1',
        [id],
      )
    ).rows[0]?.guest_token_hash
    expect(stored).toMatch(GUEST_LINK_HASH_PATTERN)
    expect(stored).toBe(guestLinkTokenHash(token))
    expect(stored).not.toContain(token)
    // Neither the answer nor the Log carries the token or its hash.
    const log = await world.owner.query<{ details: unknown }>(
      'select details from restro.log_entries where reservation_id = $1',
      [id],
    )
    const text = JSON.stringify([result, log.rows])
    expect(text).not.toContain(token)
    expect(text).not.toContain(stored)
    expect(queued.map((one) => guestEmailJobOf(one, scope())?.kind)).toEqual([
      'reservation_requested',
    ])
  })

  it('opens its own booking and no other, and says nothing of the others', async () => {
    const first = await ask({ partySize: 4 })
    const second = await ask({ serviceDate: NEXT_FRIDAY, partySize: 2 })
    await accept({ type: 'reservation.confirm', reservationId: second.id, spotIds: [t1] })

    expect(await open(first.token)).toEqual({
      venueName: expect.any(String),
      night: FRIDAY,
      time: '22:00',
      partySize: 4,
      spots: [],
      state: 'requested',
      canCancel: true,
      nightStarted: false,
      prepayment: null,
    })
    expect(await open(second.token)).toMatchObject({
      night: NEXT_FRIDAY,
      partySize: 2,
      spots: ['T1'],
      state: 'confirmed',
    })
    const text = JSON.stringify(await open(first.token))
    for (const hidden of [first.id, second.id, 'Maria', 'maria@example.com', 'By the window']) {
      expect(text).not.toContain(hidden)
    }
    // A tampered token, a malformed one, another key's token and another venue open nothing.
    const tampered = `${first.token.slice(0, -1)}${first.token.endsWith('A') ? 'B' : 'A'}`
    expect(await open(tampered)).toBeNull()
    expect(await open('not a token')).toBeNull()
    expect(await open('')).toBeNull()
    expect(await open(guestLinkToken(`another-key-${'y'.repeat(32)}`, first.id))).toBeNull()
    expect(await open(first.token, NOW, 'vn_0123456789ABCDEFGHIJKL')).toBeNull()
  })

  describe('once Restro lost access to the payment account (D213)', () => {
    /** A booking whose card was held, its prepayment since ended `ending`; and that page's handle. */
    const ended = async (ending: string, due: 'ahead' | 'past' = 'ahead') => {
      const { id, token } = await ask()
      const paymentId = `py_${randomUUID().replaceAll('-', '').slice(0, 22)}`
      const handle = randomBytes(16).toString('base64url')
      await world.owner.query(
        `insert into restro.payments
           (id, tenant_id, venue_id, reservation_id, service_date, kind, state, handle_hash,
            currency, amount_minor, provider_kind, capture_before, settled_at, retain_until,
            source, actor, job_id)
         values ($1, $2, $3, $4, $5, 'prepayment', $6, $7, 'EUR', 2000, 'sim-pay', $8, $9, $9,
                 'restro', 'system', 'test-seed')`,
        [
          paymentId,
          world.tenantId,
          world.venueId,
          id,
          FRIDAY,
          ending,
          hashPaymentHandle(handle),
          new Date(NOW.getTime() + (due === 'ahead' ? 1 : -1) * 3_600_000),
          NOW,
        ],
      )
      await world.owner.query(
        `update restro.reservations
            set prepay_state = 'held', prepay_minor = 2000, prepay_currency = 'EUR',
                prepay_payment_id = $2
          where id = $1`,
        [id, paymentId],
      )
      return { id, token, handle }
    }
    const NAMED = { not_charged: 'not_charged', outcome_unknown: 'checking' } as const

    it('names each ending on the link and on the booking page, before and after the deadline', async () => {
      for (const [ending, reads] of Object.entries(NAMED)) {
        for (const due of ['ahead', 'past'] as const) {
          const { token, handle } = await ended(ending, due)
          expect(await open(token), `${ending}, ${due}`).toMatchObject({
            prepayment: null,
            prepaymentEnded: reads,
          })
          const page = await readBookingPrepayment(world.app, { ...scope(), handle })
          expect(page, `${ending}, ${due}`).toMatchObject({ state: reads, form: null })
        }
      }
    })

    it('says one closed as unresolved is not confirmed either, never let go (D214)', async () => {
      const { id, token } = await ended('outcome_unknown')
      await world.owner.query(
        `update restro.payments set state = 'unconfirmed', reason = 'closed_unresolved'
          where reservation_id = $1`,
        [id],
      )
      // `released` is what a booking closed before D214 was left with.
      for (const prepayState of ['held', 'released']) {
        await world.owner.query('update restro.reservations set prepay_state = $2 where id = $1', [
          id,
          prepayState,
        ])
        expect(await open(token), prepayState).toMatchObject({
          prepayment: null,
          prepaymentEnded: 'checking',
        })
      }
    })

    it('says nothing of it on the link once a person recorded the money', async () => {
      for (const ending of Object.keys(NAMED)) {
        const { id, token } = await ended(ending)
        await accept({
          type: 'reservation.record_money',
          reservationId: id,
          amountMinor: 2000,
          method: 'card',
        } as ServiceCommand)
        expect(await open(token), ending).not.toHaveProperty('prepaymentEnded')
      }
    })

    describe('and the provider said later that the card was charged (#1290)', () => {
      const worker = async (command: Record<string, unknown>) =>
        (
          await applyService(world.app, command as unknown as ServiceCommand, {
            tenantId: world.tenantId,
            venueId: world.venueId,
            origin: 'worker',
            actor: { kind: 'system' },
            jobId: `late-${randomUUID()}`,
            now: NOW,
          })
        ).result
      const paymentOf = async (id: string) =>
        (
          await world.owner.query<{ id: string }>(
            'select prepay_payment_id as id from restro.reservations where id = $1',
            [id],
          )
        ).rows[0]?.id as string
      const chargedLate = async (ending: string) => {
        const booking = await ended(ending)
        const paymentId = await paymentOf(booking.id)
        expect(
          await worker({
            type: 'payment.step',
            paymentId,
            step: 'capture',
            outcome: 'done',
            answer: null,
            idempotencyKey: `restro:${paymentId}:capture`,
          }),
        ).toMatchObject({ status: 'accepted' })
        return { ...booking, paymentId }
      }
      const setBooking = (id: string, values: string) =>
        world.owner.query(`update restro.reservations set ${values} where id = $1`, [id])
      const readsRefund = async (paymentId: string, over: object) => {
        await world.owner.query(
          'update restro.payments set provider_payment_ref = $2 where id = $1',
          [paymentId, `simpay_${paymentId}`],
        )
        await worker({
          type: 'payment.observe',
          paymentId,
          providerKind: 'sim-pay',
          providerPaymentRef: `simpay_${paymentId}`,
          capturedMinor: 2000,
          refunds: [
            { ref: `re_${paymentId}`, amountMinor: 2000, failed: false, pending: false, ...over },
          ],
          dispute: null,
        })
      }

      it.each([
        ['not_charged', "prepay_state = 'held'"],
        // Staff sent a payment link since: the guest is asked for nothing all the same.
        ['not_charged', "prepay_state = 'asked'"],
        ['outcome_unknown', "prepay_state = 'held'"],
        ['not_charged', "status = 'cancelled'"],
        ['outcome_unknown', "status = 'declined'"],
      ])(
        'ended %s, with %s: says only that, on both pages, with nothing to pay',
        async (ending, now) => {
          const { id, token, handle } = await chargedLate(ending)
          await setBooking(id, now)
          const link = await open(token)
          expect(link).toMatchObject({ prepayment: null, prepaymentEnded: 'charged' })
          expect(link).not.toHaveProperty('prepaymentStopped')
          expect(link).not.toHaveProperty('prepaymentRefunded')
          const page = await readBookingPrepayment(world.app, { ...scope(), handle })
          expect(page).toMatchObject({ state: 'charged', form: null })
          expect(page).not.toHaveProperty('stopped')
        },
      )

      it('ends with the money recorded by hand', async () => {
        const { id, token } = await chargedLate('not_charged')
        await accept({
          type: 'reservation.record_money',
          reservationId: id,
          amountMinor: 2000,
          method: 'card',
        } as ServiceCommand)
        expect(await open(token)).not.toHaveProperty('prepaymentEnded')
      })

      it('ends with a refund of the whole charge, not with one that is held, failed or of a part', async () => {
        const { token, handle, paymentId } = await chargedLate('not_charged')
        for (const over of [{ amountMinor: 1999 }, { pending: true }, { failed: true }]) {
          await readsRefund(paymentId, over)
          expect(await open(token), JSON.stringify(over)).toMatchObject({
            prepaymentEnded: 'charged',
          })
        }
        await readsRefund(paymentId, {})
        const link = await open(token)
        expect(link).toMatchObject({ prepaymentRefunded: { amountMinor: 2000, currency: 'EUR' } })
        expect(link).not.toHaveProperty('prepaymentEnded')
        expect(await readBookingPrepayment(world.app, { ...scope(), handle })).toMatchObject({
          state: 'taken',
          refundedInFull: true,
        })
        // That refund failed after all: the guest has paid again.
        await readsRefund(paymentId, { failed: true })
        expect(await open(token)).toMatchObject({ prepaymentEnded: 'charged' })
      })
    })
  })

  it("opens nothing with another organisation's or another venue's address", async () => {
    const { token } = await ask()
    const other = await openServiceWorld('guest-link-other')
    try {
      // Another organisation with this venue, with its own venue, and this one with the other's.
      expect(await open(token, NOW, world.venueId, other.tenantId)).toBeNull()
      expect(await open(token, NOW, other.venueId, other.tenantId)).toBeNull()
      expect(await open(token, NOW, other.venueId, world.tenantId)).toBeNull()
      expect(await open(token)).toMatchObject({ state: 'requested' })
    } finally {
      await other.close()
    }
  })

  it('stops every link made under a key once the key is changed', async () => {
    const { id, token } = await ask()
    const NEW_KEY = `the-changed-guest-link-key-${'n'.repeat(32)}`
    // The old key's token still hashes to the stored hash, and is refused like an unknown one.
    expect(await open(token, NOW, world.venueId, world.tenantId, NEW_KEY)).toBeNull()
    expect(await cancel(token, NOW, true, NEW_KEY)).toMatchObject({
      status: 'refused',
      code: 'link_unknown',
    })
    // The changed key's token for the same booking is no link either: its hash was never stored.
    const minted = guestLinkToken(NEW_KEY, id)
    expect(await open(minted, NOW, world.venueId, world.tenantId, NEW_KEY)).toBeNull()
    // Without a key no link opens at all (passed straight in: a default would fill `undefined`).
    expect(
      await readGuestBooking(world.app, {
        tenantId: world.tenantId,
        venueId: world.venueId,
        token,
        guestLinkKey: undefined,
        now: NOW,
      }),
    ).toBeNull()
    expect(await statusOf(id)).toBe('requested')
    expect(await open(token)).toMatchObject({ state: 'requested' })
  })

  it('opens the booking up to seven days after its night, and nothing after', async () => {
    const { token } = await ask()
    expect(await open(token, DURING_FRIDAY)).toMatchObject({
      canCancel: false,
      nightStarted: true,
    })
    expect(await open(token, LAST_DAY)).toMatchObject({ night: FRIDAY, nightStarted: true })
    expect(await open(token, PASSED)).toBeNull()
    expect(await cancel(token, PASSED)).toMatchObject({ status: 'refused', code: 'link_unknown' })
  })

  it('cancels the booking with the guest as the actor, owes the email, and only once', async () => {
    const { id, token } = await ask()
    queued.length = 0
    expect(await cancel(token)).toMatchObject({ status: 'accepted' })
    expect(await statusOf(id)).toBe('cancelled')
    const lines = await world.owner.query<{
      to_state: string
      source: string
      actor: string
      via: string | null
    }>(
      `select to_state, source, actor, via from restro.log_entries
        where reservation_id = $1 and kind = 'reservation.status' order by seq`,
      [id],
    )
    expect(lines.rows).toEqual([
      { to_state: 'cancelled', source: 'guest', actor: 'guest', via: 'guest_page' },
    ])
    expect(queued.map((one) => guestEmailJobOf(one, scope())?.kind)).toEqual([
      'reservation_cancelled',
    ])
    expect(await open(token)).toMatchObject({ state: 'cancelled', canCancel: false })

    // A second tap: answered as done, nothing new written or owed.
    queued.length = 0
    expect(await cancel(token)).toMatchObject({ status: 'accepted', details: { repeated: true } })
    expect(queued.map((one) => guestEmailJobOf(one, scope())).filter(Boolean)).toEqual([])
    const after = await world.owner.query(
      `select 1 from restro.log_entries where reservation_id = $1 and kind = 'reservation.status'`,
      [id],
    )
    expect(after.rowCount).toBe(1)
  })

  it('refuses a cancel once the night has started, and one without Turnstile', async () => {
    const { id, token } = await ask()
    expect(await cancel(token, NOW, false)).toMatchObject({
      status: 'refused',
      code: 'human_check',
    })
    expect(await cancel(token, DURING_FRIDAY)).toMatchObject({
      status: 'refused',
      code: 'night_started',
    })
    expect(await statusOf(id)).toBe('requested')
  })

  it('refuses a token that opens nothing, whatever it is, with the same code', async () => {
    for (const token of ['', 'abc', 'A'.repeat(43), guestLinkToken(KEY, NEVER_MADE)]) {
      expect(await cancel(token), token).toMatchObject({ status: 'refused', code: 'link_unknown' })
    }
  })
})
