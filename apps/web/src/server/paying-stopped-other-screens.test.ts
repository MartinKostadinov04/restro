// What a song request and a booking read when card payments stop in the middle (#1290, D214 numbers
// 7 and 11), from the rows through the web handlers and the shell's own schemas to the stage and
// the words. The table's payment and the shared bill are `paying-stopped.test.ts`. Needs a real
// Postgres; no provider is called.
import { randomBytes, randomUUID } from 'node:crypto'

import { newId, serviceDate } from '@restro/core'
import { setModules, setOpenedModules } from '@restro/core/apply'
import { prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import {
  applyService,
  guestLinkToken,
  guestLinkTokenHash,
  hashPaymentHandle,
} from '@restro/core/service'
import { createPool, type DbPool } from '@restro/db'
import {
  BookingPaymentReplySchema,
  bookingStringsFor,
  GuestLinkBookingSchema,
  prepaymentStopText,
  SongsStateSchema,
  songStage,
} from '@restro/shell'
import type pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { handleBookingPayment } from './booking-api'
import { handleGuestLinkRead } from './booking-link-api'
import { VolumeLimiter } from './guard/network-volume'
import { handleSongsState, SONG_READ_LIMITS } from './songs/guest-api'
import { songSessionCookieName, songSessionOf } from './songs/guest-session'
import {
  appDatabaseUrl,
  changedDuring,
  hasDatabase,
  openOwnerPool,
  testSlug,
} from './test-database'

const SEED = ['restro', 'system', 'test-seed'] as const
const ACCOUNT = `simacct_${randomUUID().replaceAll('-', '')}`
/** A made-up key of the right length: it only signs this test's own links. */
const LINK_KEY = randomBytes(32).toString('base64url')
/** How a page of this release names itself; one loaded before it sends nothing. */
const NEW_PAGE = { 'X-Restro-Stops': '1' }

const EN = bookingStringsFor('en_US')
const BG = bookingStringsFor('bg_BG')

describe.skipIf(!hasDatabase)('songs and bookings while card payments are stopped (#1290)', () => {
  let owner: pg.Pool
  let app: DbPool
  const tenantId = newId('tn')
  let venueId = ''
  let night = ''
  let priceId = ''

  beforeAll(async () => {
    owner = openOwnerPool()
    app = createPool(appDatabaseUrl(), { max: 4 })
    const slug = testSlug('stopped-screens')
    await prepareTenant(app, { tenantId, name: slug })
    const venue = await prepareVenue(app, tenantId, { name: slug, slug })
    venueId = venue.id
    night = serviceDate(new Date(), venue.timezone, venue.serviceDayEndsAt)
    await setOpenedModules(app, tenantId, { venueId, opened: { song_requests: true } })
    await setModules(app, tenantId, { venueId, modules: { song_requests: true } })
    await owner.query(
      `insert into restro.song_settings
         (tenant_id, venue_id, requests_on, greetings_on, source, actor, job_id)
       values ($1, $2, true, true, $3, $4, $5)`,
      [tenantId, venueId, ...SEED],
    )
    priceId = newId('pl')
    await owner.query(
      `insert into restro.song_prices
         (id, tenant_id, venue_id, request_minor, greeting_minor, currency, source, actor, job_id)
       values ($1, $2, $3, 500, 300, 'EUR', $4, $5, $6)`,
      [priceId, tenantId, venueId, ...SEED],
    )
    await owner.query(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, connected_at, source, actor, job_id)
       values ($1, $2, 'sim-pay', $3, 'connected', now(), $4, $5, $6)`,
      [tenantId, venueId, ACCOUNT, ...SEED],
    )
  })

  afterAll(async () => {
    const client = await owner.connect()
    try {
      await client.query("set session_replication_role = 'replica'")
      const { rows } = await client.query<{ name: string }>(
        `select c.table_name as name from information_schema.columns c
           join information_schema.tables t using (table_schema, table_name)
          where c.table_schema = 'restro' and c.column_name = 'tenant_id'
            and t.table_type = 'BASE TABLE'`,
      )
      for (const { name } of rows) {
        await client.query(`delete from restro."${name}" where tenant_id = $1`, [tenantId])
      }
      await client.query('delete from restro.tenants where id = $1', [tenantId])
    } finally {
      await client.query("set session_replication_role = 'origin'")
      client.release()
    }
    await app.end()
    await owner.end()
  })

  beforeEach(() => paused(null))

  /** The account's pause as the rows hold it, before the worker recorded anything. */
  const paused = (since: string | null) =>
    owner.query('update restro.payment_accounts set paying_paused_at = $2 where venue_id = $1', [
      venueId,
      since,
    ])

  /** Restro was removed from the account the payments were made at, and another is connected. */
  async function accountReplaced() {
    await owner.query(
      `update restro.payment_accounts set account_ref = $2, checks = $3::jsonb where venue_id = $1`,
      [
        venueId,
        `${ACCOUNT}_next`,
        JSON.stringify({
          earlierAccounts: [
            { providerKind: 'sim-pay', accountRef: ACCOUNT, removedAt: new Date().toISOString() },
          ],
        }),
      ],
    )
  }

  const accountBack = () =>
    owner.query(
      "update restro.payment_accounts set account_ref = $2, checks = '{}'::jsonb where venue_id = $1",
      [venueId, ACCOUNT],
    )

  /** The pause as the worker makes it: it records the stop of every live payment it may. */
  async function pause() {
    const made = await applyService(
      app,
      { type: 'paying.breaker', action: 'pause', breaker: {} },
      {
        tenantId,
        venueId,
        origin: 'worker',
        actor: { kind: 'system' },
        jobId: `test-${randomUUID()}`,
      },
    )
    expect(made.result).toMatchObject({ status: 'accepted' })
  }

  /** The capture was asked for and nobody answered. */
  async function unansweredCapture(paymentId: string) {
    for (const outcome of ['attempting', 'unknown']) {
      await owner.query(
        `insert into restro.payment_steps
           (tenant_id, venue_id, payment_id, step, outcome, source, actor, job_id)
         values ($1, $2, $3, 'capture', $4, $5, $6, $7)`,
        [tenantId, venueId, paymentId, outcome, ...SEED],
      )
    }
  }

  async function payment(
    kind: 'song_request' | 'prepayment',
    of: { readonly id: string; readonly state: string; readonly amountMinor: number },
  ) {
    const id = newId('py')
    const handle = randomBytes(16).toString('base64url')
    await owner.query(
      `insert into restro.payments
         (id, tenant_id, venue_id, song_request_id, reservation_id, service_date, kind, state,
          handle_hash, amount_minor, tip_minor, currency, provider_kind, provider_account_ref,
          provider_payment_ref, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0, 'EUR', 'sim-pay', $11, $12,
               $13, $14, $15)`,
      [
        id,
        tenantId,
        venueId,
        kind === 'song_request' ? of.id : null,
        kind === 'prepayment' ? of.id : null,
        night,
        kind,
        of.state,
        hashPaymentHandle(handle),
        of.amountMinor,
        ACCOUNT,
        `simpay_${id}`,
        ...SEED,
      ],
    )
    return { id, handle }
  }

  describe('a song request', () => {
    /** A greeting this guest ordered, with their card held for it. */
    async function greeting(seeded: { status?: string; state?: string } = {}) {
      const { hash, issued } = songSessionOf(new Request('http://localhost/api/songs'), venueId)
      const id = newId('sq')
      const played = seeded.status === 'played'
      await owner.query(
        `insert into restro.song_requests
           (id, tenant_id, venue_id, service_date, kind, greeting_text, guest_session_hash, status,
            is_free, amount_minor, price_id, currency, supporters, asked_at, release_by, marked_at,
            marked_by, settled_at, source, actor, job_id)
         values ($1, $2, $3, $4, 'greeting', 'Hello', $5, $6, false, 300, $7, 'EUR', 1, now(),
                 now() + interval '1 hour', case when $8 then now() end,
                 case when $8 then 'system' end, case when $8 then now() end, $9, $10, $11)`,
        [id, tenantId, venueId, night, hash, seeded.status ?? 'waiting', priceId, played, ...SEED],
      )
      const paid = await payment('song_request', {
        id,
        state: seeded.state ?? 'held',
        amountMinor: 300,
      })
      await owner.query(
        `insert into restro.song_supports
           (id, tenant_id, venue_id, song_request_id, guest_session_hash, payment_id, is_free,
            amount_minor, source, actor, job_id)
         values ($1, $2, $3, $4, $5, $6, false, 300, $7, $8, $9)`,
        [newId('sb'), tenantId, venueId, id, hash, paid.id, ...SEED],
      )
      await owner.query(
        `insert into restro.log_entries
           (tenant_id, venue_id, service_date, payment_id, kind, to_state, details, retention,
            source, actor, job_id)
         values ($1, $2, $3, $4, 'song_request.money', 'held', '{}'::jsonb, 'night', $5, $6, $7)`,
        [tenantId, venueId, night, paid.id, ...SEED],
      )
      const read = async (more: Record<string, string> = NEW_PAGE) => {
        const response = await handleSongsState(
          new Request(`http://localhost/api/songs?organization=${tenantId}&venue=${venueId}`, {
            headers: { cookie: `${songSessionCookieName(venueId)}=${issued}`, ...more },
          }),
          { pool: app, reads: new VolumeLimiter(SONG_READ_LIMITS) },
        )
        expect(response.status).toBe(200)
        const body = await response.json()
        const mine = SongsStateSchema.parse(body).mine.find((one) => one.id === id)
        if (mine === undefined) throw new Error('the guest’s own request is not in their read')
        return mine
      }
      return { id, paymentId: paid.id, read }
    }

    it('with the stop recorded, the request is over and its hold is named', async () => {
      const { paymentId, read } = await greeting()
      await pause()
      expect(songStage(await read())).toMatchObject({ kind: 'ended', note: 'pausedHeld' })
      // The release is refused and retried: the guest still reads the same.
      await owner.query(
        "update restro.payments set state = 'cancelling', reason = 'paying_paused' where id = $1",
        [paymentId],
      )
      expect(songStage(await read())).toMatchObject({ kind: 'ended', note: 'pausedHeld' })
    })

    it('before the record its money is being checked, and the request keeps its place', async () => {
      const { read } = await greeting()
      await paused(new Date().toISOString())
      expect(songStage(await read())).toMatchObject({ kind: 'waiting', note: 'beingChecked' })
    })

    it('played and asked for with no answer: being checked, whatever the pause recorded', async () => {
      const { paymentId, read } = await greeting({ status: 'played' })
      await unansweredCapture(paymentId)
      await pause()
      expect(songStage(await read())).toEqual({
        kind: 'played',
        outcome: null,
        note: 'beingChecked',
      })
    })

    it('one that changes while the guest reads it is read as it was or as it is', async () => {
      for (let after = 0, changed = true; changed; after += 1) {
        const { id, paymentId, read } = await greeting()
        await paused(new Date().toISOString())
        const seen = await changedDuring(
          after,
          () =>
            owner.query(
              `with refused as (
                 update restro.song_requests
                    set status = 'released', marked_at = now(), marked_by = 'system', settled_at = now()
                  where id = $4 returning id
               ), gone as (
                 update restro.payments set state = 'cancelling', reason = 'paying_paused'
                  where id = $3 returning id
               )
               insert into restro.payment_steps
                 (tenant_id, venue_id, payment_id, step, outcome, source, actor, job_id)
               select $1, $2, gone.id, 'stopCapture', 'done', $5, $6, $7 from gone, refused`,
              [tenantId, venueId, paymentId, id, ...SEED],
            ),
          () => read(),
        )
        changed = seen.changed
        const { status, stopped } = seen.answer
        expect(['waiting checking', 'released uncharged_held'], `after ${after} queries`).toContain(
          `${status} ${stopped}`,
        )
      }
    }, 60_000)

    it('while paying works, a hold waits for its play as before', async () => {
      const { read } = await greeting()
      const stage = songStage(await read())
      expect(stage.kind).toBe('waiting')
      expect(stage).not.toHaveProperty('note')
    })

    it('a page loaded before this release gets no new fact', async () => {
      const { read } = await greeting()
      await pause()
      expect(await read()).toHaveProperty('stopped')
      expect(await read({})).not.toHaveProperty('stopped')
    })
  })

  describe('a booking', () => {
    async function booking(state: string | null) {
      const id = newId('rv')
      const token = guestLinkToken(LINK_KEY, id)
      await owner.query(
        `insert into restro.reservations
           (id, tenant_id, venue_id, service_date, starts_at, kind, status, party_size, party_label,
            guest_token_hash, prepay_minor, prepay_currency, prepay_state,
            source, actor, job_id)
         values ($1, $2, $3, $4::date, now() + interval '2 hours', 'booking', 'reserved', 4,
                 'Guest', $5, 2000, 'EUR', $6, $7, $8, $9)`,
        [
          id,
          tenantId,
          venueId,
          night,
          guestLinkTokenHash(token),
          state === 'held' ? 'held' : 'asked',
          ...SEED,
        ],
      )
      const paid =
        state === null ? null : await payment('prepayment', { id, state, amountMinor: 2000 })
      if (paid !== null) {
        await owner.query('update restro.reservations set prepay_payment_id = $2 where id = $1', [
          id,
          paid.id,
        ])
      }
      const link = async (more: Record<string, string> = NEW_PAGE) => {
        const response = await handleGuestLinkRead(
          new Request(
            `http://localhost/api/booking/link/${token}?organization=${tenantId}&venue=${venueId}`,
            { headers: more },
          ),
          token,
          {
            pool: app,
            humanCheck: async () => 'passed',
            guestLinkKey: LINK_KEY,
            prepaymentsAllowed: true,
          },
        )
        expect(response.status).toBe(200)
        return GuestLinkBookingSchema.parse(await response.json())
      }
      const page = async (more: Record<string, string> = NEW_PAGE) => {
        const response = await handleBookingPayment(
          new Request(
            `http://localhost/api/booking/payment?organization=${tenantId}&venue=${venueId}`,
            { headers: { 'X-Restro-Payment': paid?.handle ?? '', ...more } },
          ),
          { pool: app, humanCheck: async () => 'passed', prepaymentsAllowed: true },
        )
        expect(response.status).toBe(200)
        return BookingPaymentReplySchema.parse(await response.json())
      }
      return { paymentId: paid?.id ?? '', link, page }
    }

    it('with the card held, reads what the card holds and that it can still be taken', async () => {
      const { link, page } = await booking('held')
      await pause()
      expect((await page()).stopped).toBe('held')
      const stopped = (await link()).prepaymentStopped
      expect(stopped).toEqual({ state: 'held', amountMinor: 2000, currency: 'EUR' })
      expect(prepaymentStopText('held', '€20.00', EN)).toBe(
        'Your card holds €20.00. Nothing has been taken yet. It can still be taken for this booking.',
      )
      expect(prepaymentStopText('held', '20,00 €', BG)).toBe(
        'По картата ви са задържани 20,00 €. Още нищо не е взето. Сумата все още може да бъде взета за тази резервация.',
      )
      // The pause lifts: the page reads as it did before.
      await paused(null)
      expect(await page()).not.toHaveProperty('stopped')
      expect(await link()).not.toHaveProperty('prepaymentStopped')
    })

    it('with the card form open or not opened yet, the booking is not paid yet', async () => {
      const open = await booking('awaiting_guest')
      const unopened = await booking(null)
      await pause()
      expect((await open.page()).stopped).toBe('paused')
      expect((await open.link()).prepaymentStopped?.state).toBe('paused')
      const link = await unopened.link()
      expect(link.prepaymentStopped?.state).toBe('paused')
      expect(link.prepayment?.canPay).toBe(false)
      expect(prepaymentStopText('paused', null, EN)).toBe(
        'Card payments are paused right now. Your booking is not paid yet.',
      )
      expect(prepaymentStopText('paused', null, BG)).toBe(
        'Плащането с карта в момента е спряно. Резервацията ви още не е платена.',
      )
    })

    it('asked for with no answer, is being checked', async () => {
      const { paymentId, link, page } = await booking('held')
      await unansweredCapture(paymentId)
      await pause()
      expect((await page()).stopped).toBe('checking')
      expect((await link()).prepaymentStopped?.state).toBe('checking')
      expect(prepaymentStopText('checking', null, EN)).toBe(
        'Your payment is being checked. Do not pay again. Call the club if you need to.',
      )
      expect(prepaymentStopText('checking', null, BG)).toBe(
        'Плащането ви се проверява. Не плащайте отново. Обадете се на клуба, ако е нужно.',
      )
    })

    it.each(['link', 'page'] as const)(
      'charged while the %s is read, never says that nothing has been taken yet',
      async (screen) => {
        for (let after = 0, changed = true; changed; after += 1) {
          const { paymentId, link, page } = await booking('held')
          await unansweredCapture(paymentId)
          await paused(new Date().toISOString())
          const seen = await changedDuring(
            after,
            () =>
              owner.query(
                `with taken as (
                   update restro.payments
                      set state = 'captured', captured_minor = 2000, settled_at = now()
                    where id = $3 returning id
                 )
                 insert into restro.payment_steps
                   (tenant_id, venue_id, payment_id, step, outcome, source, actor, job_id)
                 select $1, $2, taken.id, 'capture', 'done', $4, $5, $6 from taken`,
                [tenantId, venueId, paymentId, ...SEED],
              ),
            async () =>
              screen === 'page' ? (await page()).stopped : (await link()).prepaymentStopped?.state,
          )
          changed = seen.changed
          expect(['checking', undefined], `after ${after} queries`).toContain(seen.answer)
        }
      },
      60_000,
    )

    it('held at an account that was removed and replaced, is being checked: it can no longer be taken', async () => {
      const { link, page } = await booking('held')
      await accountReplaced()
      try {
        expect((await page()).stopped).toBe('checking')
        expect((await link()).prepaymentStopped?.state).toBe('checking')
      } finally {
        await accountBack()
      }
    })

    it("held past the hold's own deadline, is being checked", async () => {
      const { paymentId, link, page } = await booking('held')
      await owner.query(
        "update restro.payments set capture_before = now() - interval '1 minute' where id = $1",
        [paymentId],
      )
      await pause()
      expect((await page()).stopped).toBe('checking')
      expect((await link()).prepaymentStopped?.state).toBe('checking')
    })

    it('never says that nothing was charged because card payments stopped', () => {
      for (const words of [EN, BG]) {
        for (const stop of ['paused', 'held', 'checking'] as const) {
          expect(prepaymentStopText(stop, '€20.00', words)).not.toMatch(
            /nothing (was|will be) charged|не е таксуван|няма да/i,
          )
        }
      }
    })

    it('a page loaded before this release gets no new fact', async () => {
      const { link, page } = await booking('held')
      await pause()
      expect(await page({})).not.toHaveProperty('stopped')
      expect(await link({})).not.toHaveProperty('prepaymentStopped')
    })
  })
})
