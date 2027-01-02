// What a guest's own phone reads once everything their card was charged was refunded (#1388): their
// card on a shared bill, a payment by one card, a song, a greeting and a booking's prepayment. The
// refund reaches Restro as the provider's list read back (`payment.observe`), and each case walks
// from there through the guest routes to the screen the shell picks. Only refunds that cover the
// whole charge change anything. Needs a real Postgres; no provider and no POS is called.

import { randomBytes, randomUUID } from 'node:crypto'
import { hashTableCode, newId, serviceDate } from '@restro/core'
import { createArea, createTable } from '@restro/core/apply'
import {
  prepareModules,
  prepareOpenedModules,
  prepareTenant,
  prepareVenue,
} from '@restro/core/prepare-venue'
import { roleRows } from '@restro/core/role-rows-testing'
import { seedAuthority } from '@restro/core/seed-authority'
import {
  applyService,
  forgetGuestCodes,
  guestLinkToken,
  guestLinkTokenHash,
  hashPaymentHandle,
} from '@restro/core/service'
import { createPool, type DbPool } from '@restro/db'
import {
  GUEST_STOPS_HEADER,
  GUEST_STOPS_KNOWN,
  payScreen,
  type ShareView,
  SongsStateSchema,
  shareScreen,
  songStage,
  TABLE_AUTH_SCHEME,
} from '@restro/shell'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  createTableServices,
  newPhoneValue,
  payHandleKey,
  shareHandleKey,
} from '@/guest/services-client'
import { handleBookingPayment } from './booking-api'
import { handleGuestLinkRead } from './booking-link-api'
import { VolumeLimiter } from './guard/network-volume'
import { type GuestApiDeps, handleGuestPayment, handleGuestState } from './guest-api'
import { handleSongsState, SONG_READ_LIMITS } from './songs/guest-api'
import { songSessionCookieName, songSessionOf } from './songs/guest-session'
import { appDatabaseUrl, hasDatabase, openOwnerPool, testSlug } from './test-database'

const SEED = ['restro', 'system', 'test-seed'] as const
const ACCOUNT = `simacct_${randomUUID().replaceAll('-', '')}`
/** A made-up key of the right length: it only signs this test's own links. */
const LINK_KEY = randomBytes(32).toString('base64url')

/** How a page names what it knows: this release's, the one before it, and one before that. */
const THIS_PAGE = GUEST_STOPS_KNOWN
const OLDER_PAGES = ['1', null] as const
type Page = string | null
const headersOf = (page: Page): Record<string, string> =>
  page === null ? {} : { [GUEST_STOPS_HEADER]: page }

/** A charged card as its rows stand, and what its phone reads. */
interface Charged {
  readonly paymentId: string
  /** The card of a shared bill; null for a payment by one card. */
  readonly holdId: string | null
  readonly capturedMinor: number
  /** What the phone draws. */
  readonly read: () => Promise<unknown>
  /** The answer's own text, as a page of that release gets it. */
  readonly raw: (page: Page) => Promise<string>
}

interface Refund {
  readonly amountMinor: number
  readonly failed?: boolean
  readonly pending?: boolean
  readonly restroRefundId?: string
}

describe.skipIf(!hasDatabase)('a card refunded in full (#1388)', () => {
  let owner: pg.Pool
  let app: DbPool
  const tenantId = newId('tn')
  let venueId = ''
  let night = ''
  let tableId = ''
  let sitting = ''
  let priceId = ''
  /** The venue's owner, who answers what became of a refund nobody knows the end of. */
  const ownerId = `refunded-owner-${randomUUID()}`
  const songId = newId('sg')
  const code = `code${randomUUID().replaceAll('-', '')}`

  beforeAll(async () => {
    owner = openOwnerPool()
    app = createPool(appDatabaseUrl(), { max: 4 })
    const slug = testSlug('refunded-in-full')
    await prepareTenant(app, { tenantId, name: slug })
    const venue = await prepareVenue(app, tenantId, { name: slug, slug })
    venueId = venue.id
    night = serviceDate(new Date(), venue.timezone, venue.serviceDayEndsAt)
    const area = await createArea(app, seedAuthority(tenantId), venueId, 'Hall')
    if (!area.ok) throw new Error('area refused')
    const made = await createTable(app, seedAuthority(tenantId), {
      areaId: area.area.id,
      name: 'Table 1',
      number: '1',
    })
    if (!made.ok) throw new Error('table refused')
    tableId = made.table.id
    await owner.query('update restro.tables set qr_token = $2, qr_code_hash = $3 where id = $1', [
      tableId,
      code,
      await hashTableCode(code),
    ])
    await owner.query(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, connected_at, source, actor, job_id)
       values ($1, $2, 'sim-pay', $3, 'connected', now(), $4, $5, $6)`,
      [tenantId, venueId, ACCOUNT, ...SEED],
    )
    sitting = newId('st')
    await owner.query(
      `insert into restro.sittings
         (id, tenant_id, venue_id, table_id, service_date, opened_how, source, actor, job_id)
       values ($1, $2, $3, $4, $5, 'one', $6, $7, $8)`,
      [sitting, tenantId, venueId, tableId, night, ...SEED],
    )
    await prepareOpenedModules(app, tenantId, { venueId, opened: { song_requests: true } })
    await prepareModules(app, tenantId, { venueId, modules: { song_requests: true } })
    await owner.query(
      `insert into restro.song_settings
         (tenant_id, venue_id, requests_on, greetings_on, source, actor, job_id)
       values ($1, $2, true, true, $3, $4, $5)`,
      [tenantId, venueId, ...SEED],
    )
    await owner.query('insert into restro.auth_organization (id, name, slug) values ($1, $2, $3)', [
      tenantId,
      'Refunded in full',
      tenantId.toLowerCase().replaceAll('_', '-'),
    ])
    await owner.query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
      ownerId,
      'Owner',
      `${ownerId}@example.test`,
    ])
    await owner.query(
      'insert into restro.auth_member (id, organization_id, user_id, role) values ($1, $2, $3, $4)',
      [`m-${ownerId}`, tenantId, ownerId, 'member'],
    )
    await roleRows(owner, tenantId).holdEverywhere(ownerId, 'owner')
    priceId = newId('pl')
    await owner.query(
      `insert into restro.song_prices
         (id, tenant_id, venue_id, request_minor, greeting_minor, currency, source, actor, job_id)
       values ($1, $2, $3, 500, 300, 'EUR', $4, $5, $6)`,
      [priceId, tenantId, venueId, ...SEED],
    )
    await owner.query(
      `insert into restro.songs (id, provider_kind, provider_ref, title, artist, source, actor, job_id)
       values ($1, 'sim-music', $2, 'Seeded song', 'Seeded artist', $3, $4, $5)`,
      [songId, `refunded-${songId}`, ...SEED],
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
      await client.query('delete from restro.auth_member where user_id = $1', [ownerId])
      await client.query('delete from restro.auth_user where id = $1', [ownerId])
      await client.query('delete from restro.auth_organization where id = $1', [tenantId])
      await client.query('delete from restro.tenants where id = $1', [tenantId])
      await client.query('delete from restro.songs where id = $1', [songId])
    } finally {
      await client.query("set session_replication_role = 'origin'")
      client.release()
    }
    await app.end()
    await owner.end()
  })

  /** The provider's own list of a card's refunds, read back as the worker records its notice. */
  async function refundsRead(of: Charged, refunds: readonly Refund[]) {
    const id = of.holdId ?? of.paymentId
    const read = await applyService(
      app,
      {
        type: 'payment.observe',
        paymentId: of.paymentId,
        providerKind: 'sim-pay',
        providerPaymentRef: `simpay_${id}`,
        capturedMinor: of.capturedMinor,
        refunds: refunds.map((refund, n) => ({
          ref: `simre_${n}_${id}`,
          failed: false,
          pending: false,
          ...refund,
        })),
        dispute: null,
        disputeDueAt: null,
      },
      {
        tenantId,
        venueId,
        origin: 'worker',
        actor: { kind: 'system' },
        jobId: `test-${randomUUID()}`,
      },
    )
    expect(read.result).toMatchObject({ status: 'accepted' })
  }

  /** A refund of the whole charge Restro asked for itself, with no answer recorded yet. */
  async function askedByRestro(of: Charged) {
    const refund = newId('rf')
    await owner.query(
      `insert into restro.payment_refunds
         (id, tenant_id, venue_id, payment_id, hold_id, amount_minor, service_date, origin,
          line_position, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, 'line', 1, $8, $9, $10)`,
      [refund, tenantId, venueId, of.paymentId, of.holdId, of.capturedMinor, night, ...SEED],
    )
    return refund
  }

  interface Paid {
    readonly kind: 'on_bill' | 'song_request' | 'prepayment'
    readonly state?: string
    readonly reason?: string
    /** What was taken; null while a shared bill is still short of a card. */
    readonly capturedMinor: number | null
    /** The song request or the booking it pays for. */
    readonly of?: string
    /** What the cards share, for a shared bill. */
    readonly sharedMinor?: number
  }

  /** The states a payment's row is still open in: it has no `settled_at` yet. */
  const OPEN = ['checked']

  /** A payment whose money was taken, with the handle its phone keeps. */
  async function payment(paid: Paid) {
    const id = newId('py')
    const handle = randomBytes(16).toString('base64url')
    const shared = paid.sharedMinor ?? null
    const atTable = paid.kind === 'on_bill'
    await owner.query(
      `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, song_request_id, reservation_id,
          service_date, kind, state, reason, handle_hash, amount_minor, tip_minor, shared_minor,
          captured_minor, currency, provider_kind, provider_account_ref, provider_payment_ref,
          settled_at, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 0, $14, $15, 'EUR',
               'sim-pay', $16, $17, case when $21 then null else now() end, $18, $19, $20)`,
      [
        id,
        tenantId,
        venueId,
        atTable ? tableId : null,
        atTable ? sitting : null,
        paid.kind === 'song_request' ? paid.of : null,
        paid.kind === 'prepayment' ? paid.of : null,
        night,
        paid.kind,
        paid.state ?? 'captured',
        paid.reason ?? null,
        hashPaymentHandle(handle),
        shared ?? paid.capturedMinor,
        shared,
        paid.capturedMinor,
        ACCOUNT,
        shared === null ? `simpay_${id}` : null,
        ...SEED,
        OPEN.includes(paid.state ?? 'captured'),
      ],
    )
    return { id, handle }
  }

  const deps = (): GuestApiDeps => ({
    pool: app,
    passKey: null,
    queueReading: async () => undefined,
    queuePayment: async () => undefined,
  })

  /** The page's own client over the real routes, holding `handle` as this phone's payment or part. */
  function phone(key: string, handle: string) {
    const kept = new Map([[key, `${handle}|${Date.now() + 3_600_000}`]])
    // Many phones read one table here, faster than the table's own limit allows.
    forgetGuestCodes()
    const answers: string[] = []
    const client = createTableServices({
      code,
      phone: newPhoneValue(randomBytes(16)),
      now: Date.now,
      fetch: async (url, init) => {
        const request = new Request(new URL(url, 'http://localhost'), init)
        const paid = new URL(request.url).pathname === '/api/guest/payment'
        const response = await (paid ? handleGuestPayment : handleGuestState)(request, deps())
        answers.push(`${response.status} ${await response.clone().text()}`)
        return response
      },
      // The first reads are due at once; no later one is made.
      setTimer: (run, ms, kind) => {
        if (kind !== 'guard' && ms === 0) queueMicrotask(run)
        return () => undefined
      },
      durable: {
        get: (name) => kept.get(name) ?? null,
        set: (name, value) => void kept.set(name, value),
        remove: (name) => void kept.delete(name),
      },
    })
    client.start()
    return { client, answers }
  }

  /** One read of a table route, as a page of that release makes it. */
  async function tableText(path: string, handle: string, page: Page) {
    forgetGuestCodes()
    const request = new Request(`http://localhost/api/guest/${path}`, {
      headers: {
        Authorization: `${TABLE_AUTH_SCHEME} ${code}`,
        'X-Restro-Payment': handle,
        ...headersOf(page),
      },
    })
    const response = await (path === 'payment' ? handleGuestPayment : handleGuestState)(
      request,
      deps(),
    )
    expect(response.status).toBe(200)
    return response.text()
  }

  async function oneCard(more: { state?: string; reason?: string } = {}): Promise<Charged> {
    const { id, handle } = await payment({ kind: 'on_bill', capturedMinor: 3000, ...more })
    return {
      paymentId: id,
      holdId: null,
      capturedMinor: 3000,
      read: async () => {
        const { client, answers } = phone(payHandleKey(code), handle)
        return vi.waitFor(() => {
          const view = client.getState().payment
          if (view == null) throw new Error(`no payment on the phone: ${answers.join(' | ')}`)
          return payScreen(view)
        })
      },
      raw: (page) => tableText('payment', handle, page),
    }
  }

  type Card = Charged & { readonly view: () => Promise<ShareView> }

  /** One guest's card of a shared bill: charged, or refused and let go with nothing taken. */
  async function cardOf(paymentId: string, card: 'charged' | 'refused' = 'charged'): Promise<Card> {
    const charged = card === 'charged'
    const id = newId('ph')
    const handle = randomBytes(16).toString('base64url')
    await owner.query(
      `insert into restro.payment_holds
         (id, tenant_id, venue_id, payment_id, state, handle_hash, amount_minor, tip_minor,
          captured_minor, currency, provider_kind, provider_account_ref, provider_payment_ref,
          settled_at, source, actor, job_id, reason)
       values ($1, $2, $3, $4, $11, $5, 3000, 0, $12, 'EUR', 'sim-pay', $6, $7, now(),
               $8, $9, $10, $13)`,
      [
        id,
        tenantId,
        venueId,
        paymentId,
        hashPaymentHandle(handle),
        ACCOUNT,
        `simpay_${id}`,
        ...SEED,
        charged ? 'captured' : 'released',
        charged ? 3000 : null,
        charged ? null : 'card_declined',
      ],
    )
    const view = async () => {
      const { client, answers } = phone(shareHandleKey(code), handle)
      return vi.waitFor(() => {
        const share = client.getState().share
        if (share == null) throw new Error(`no share on the phone: ${answers.join(' | ')}`)
        return share
      })
    }
    return {
      paymentId,
      holdId: id,
      capturedMinor: 3000,
      view,
      read: async () => shareScreen(await view()),
      raw: (page) => tableText('state?view=bill', handle, page),
    }
  }

  /** A bill two cards paid together. */
  async function sharedBill(more: { state?: string; reason?: string } = {}) {
    const { id } = await payment({
      kind: 'on_bill',
      sharedMinor: 6000,
      capturedMinor: 6000,
      ...more,
    })
    return { mine: await cardOf(id), theirs: await cardOf(id) }
  }

  /** A bill still short of one guest's card: `mine` is charged, `theirs` was refused (D202). */
  async function shortBill() {
    const { id } = await payment({
      kind: 'on_bill',
      sharedMinor: 6000,
      capturedMinor: null,
      state: 'checked',
      reason: 'share_short',
    })
    await owner.query(
      `update restro.payments set gathering_ends_at = now() + interval '10 minutes' where id = $1`,
      [id],
    )
    return { mine: await cardOf(id), theirs: await cardOf(id, 'refused') }
  }

  /** A song that was played, or a greeting that was read out, and this guest paid for. */
  async function played(kind: 'song' | 'greeting'): Promise<Charged> {
    const { hash, issued } = songSessionOf(new Request('http://localhost/api/songs'), venueId)
    const id = newId('sq')
    const amountMinor = kind === 'song' ? 500 : 300
    await owner.query(
      `insert into restro.song_requests
         (id, tenant_id, venue_id, service_date, kind, song_id, greeting_text, guest_session_hash,
          status, is_free, amount_minor, price_id, currency, supporters, asked_at, release_by,
          marked_at, marked_by, settled_at, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, 'played', false, $9, $10, 'EUR', 1, now(),
               now() + interval '1 hour', now(), 'system', now(), $11, $12, $13)`,
      [
        id,
        tenantId,
        venueId,
        night,
        kind,
        kind === 'song' ? songId : null,
        kind === 'song' ? null : 'Hello',
        hash,
        amountMinor,
        priceId,
        ...SEED,
      ],
    )
    const paid = await payment({ kind: 'song_request', of: id, capturedMinor: amountMinor })
    await owner.query(
      `insert into restro.song_supports
         (id, tenant_id, venue_id, song_request_id, guest_session_hash, payment_id, is_free,
          amount_minor, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, false, $7, $8, $9, $10)`,
      [newId('sb'), tenantId, venueId, id, hash, paid.id, amountMinor, ...SEED],
    )
    const raw = async (page: Page) => {
      const response = await handleSongsState(
        new Request(`http://localhost/api/songs?organization=${tenantId}&venue=${venueId}`, {
          headers: { cookie: `${songSessionCookieName(venueId)}=${issued}`, ...headersOf(page) },
        }),
        { pool: app, reads: new VolumeLimiter(SONG_READ_LIMITS) },
      )
      expect(response.status).toBe(200)
      return response.text()
    }
    return {
      paymentId: paid.id,
      holdId: null,
      capturedMinor: amountMinor,
      raw,
      read: async () => {
        const state = SongsStateSchema.parse(JSON.parse(await raw(THIS_PAGE)))
        const mine = state.mine.find((one) => one.id === id)
        if (mine === undefined) throw new Error('the guest’s own request is not in their read')
        return songStage(mine)
      },
    }
  }

  /** A booking whose prepayment was taken: the page after paying, or the guest's own link. */
  async function booking(where: 'page' | 'link'): Promise<Charged> {
    const id = newId('rv')
    const token = guestLinkToken(LINK_KEY, id)
    await owner.query(
      `insert into restro.reservations
         (id, tenant_id, venue_id, service_date, starts_at, kind, status, party_size, party_label,
          guest_token_hash, prepay_minor, prepay_currency, prepay_state, prepay_method,
          source, actor, job_id)
       values ($1, $2, $3, $4::date, now() + interval '2 hours', 'booking', 'reserved', 4,
               'Guest', $5, 2000, 'EUR', 'taken', 'online', $6, $7, $8)`,
      [id, tenantId, venueId, night, guestLinkTokenHash(token), ...SEED],
    )
    const paid = await payment({ kind: 'prepayment', of: id, capturedMinor: 2000 })
    await owner.query('update restro.reservations set prepay_payment_id = $2 where id = $1', [
      id,
      paid.id,
    ])
    const at = `organization=${tenantId}&venue=${venueId}`
    const common = {
      pool: app,
      humanCheck: async () => 'passed' as const,
      prepaymentsAllowed: true,
    }
    const raw = async (page: Page) => {
      const response =
        where === 'link'
          ? await handleGuestLinkRead(
              new Request(`http://localhost/api/booking/link/${token}?${at}`, {
                headers: headersOf(page),
              }),
              token,
              { ...common, guestLinkKey: LINK_KEY },
            )
          : await handleBookingPayment(
              new Request(`http://localhost/api/booking/payment?${at}`, {
                headers: { 'X-Restro-Payment': paid.handle, ...headersOf(page) },
              }),
              common,
            )
      expect(response.status).toBe(200)
      return response.text()
    }
    return {
      paymentId: paid.id,
      holdId: null,
      capturedMinor: 2000,
      raw,
      read: async () => {
        const answer = JSON.parse(await raw(THIS_PAGE)) as Record<string, unknown>
        return where === 'link'
          ? { refunded: answer.prepaymentRefunded ?? null }
          : { state: answer.state, refundedInFull: answer.refundedInFull ?? false }
      },
    }
  }

  const PLACES: readonly {
    readonly place: string
    readonly charge: () => Promise<Charged>
    readonly paid: unknown
    readonly refunded: unknown
  }[] = [
    {
      place: 'their card on a shared bill',
      charge: async () => (await sharedBill()).mine,
      paid: { kind: 'paid' },
      refunded: { kind: 'refunded' },
    },
    {
      place: 'a payment by one card',
      charge: () => oneCard(),
      paid: { kind: 'paid' },
      refunded: { kind: 'refunded' },
    },
    {
      place: 'a song that was played',
      charge: () => played('song'),
      paid: { kind: 'played', outcome: 'taken' },
      refunded: { kind: 'played', outcome: 'playedRefunded' },
    },
    {
      place: 'a greeting that was read out',
      charge: () => played('greeting'),
      paid: { kind: 'played', outcome: 'taken' },
      refunded: { kind: 'played', outcome: 'playedRefunded' },
    },
    {
      place: 'a booking’s prepayment, on the page after paying',
      charge: () => booking('page'),
      paid: { state: 'taken', refundedInFull: false },
      refunded: { state: 'taken', refundedInFull: true },
    },
    {
      place: 'a booking’s prepayment, on the guest’s own link',
      charge: () => booking('link'),
      paid: { refunded: null },
      refunded: { refunded: { amountMinor: 2000, currency: 'EUR' } },
    },
  ]

  describe.each(PLACES)('$place', ({ charge, paid, refunded }) => {
    it('reads the refund once all of it was refunded, and not before', async () => {
      const card = await charge()
      expect(await card.read()).toEqual(paid)
      await refundsRead(card, [{ amountMinor: card.capturedMinor }])
      expect(await card.read()).toEqual(refunded)
    })

    it('refunded in part, down to the last cent, reads as paid', async () => {
      const card = await charge()
      await refundsRead(card, [{ amountMinor: card.capturedMinor - 1 }])
      expect(await card.read()).toEqual(paid)
    })

    it('two refunds that make the full amount read as refunded only from the second', async () => {
      const card = await charge()
      const first = { amountMinor: 100 }
      await refundsRead(card, [first])
      expect(await card.read()).toEqual(paid)
      await refundsRead(card, [first, { amountMinor: card.capturedMinor - 100 }])
      expect(await card.read()).toEqual(refunded)
    })

    it('a refund that failed reads as paid, and one that fails later reads as paid again', async () => {
      const card = await charge()
      const whole = { amountMinor: card.capturedMinor }
      await refundsRead(card, [{ ...whole, failed: true }])
      expect(await card.read()).toEqual(paid)
      await refundsRead(card, [{ ...whole, failed: true }, whole])
      expect(await card.read()).toEqual(refunded)
      await refundsRead(card, [
        { ...whole, failed: true },
        { ...whole, failed: true },
      ])
      expect(await card.read()).toEqual(paid)
    })

    it('one Restro asked for reads as paid until the provider’s own list has it', async () => {
      const card = await charge()
      const restroRefundId = await askedByRestro(card)
      expect(await card.read()).toEqual(paid)
      await refundsRead(card, [{ amountMinor: card.capturedMinor, restroRefundId }])
      expect(await card.read()).toEqual(refunded)
    })

    it('one the provider still holds reads as paid until it is made (#1398)', async () => {
      const card = await charge()
      const whole = { amountMinor: card.capturedMinor }
      await refundsRead(card, [{ ...whole, pending: true }])
      expect(await card.read()).toEqual(paid)
      expect(await card.raw(THIS_PAGE)).not.toMatch(/refundedInFull|prepaymentRefunded/)
      await refundsRead(card, [whole])
      expect(await card.read()).toEqual(refunded)
    })

    it('one held that then fails was never told (#1398)', async () => {
      const card = await charge()
      const whole = { amountMinor: card.capturedMinor }
      await refundsRead(card, [{ ...whole, pending: true }])
      await refundsRead(card, [{ ...whole, failed: true }])
      expect(await card.read()).toEqual(paid)
    })

    it('one Restro asked for reads as paid while the provider holds it (#1398)', async () => {
      const card = await charge()
      const whole = { amountMinor: card.capturedMinor, restroRefundId: await askedByRestro(card) }
      await refundsRead(card, [{ ...whole, pending: true }])
      expect(await card.read()).toEqual(paid)
      await refundsRead(card, [whole])
      expect(await card.read()).toEqual(refunded)
    })

    it('a part made and the rest held reads as paid until the rest is made (#1398)', async () => {
      const card = await charge()
      const rest = { amountMinor: card.capturedMinor - 100 }
      await refundsRead(card, [{ amountMinor: 100 }, { ...rest, pending: true }])
      expect(await card.read()).toEqual(paid)
      await refundsRead(card, [{ amountMinor: 100 }, rest])
      expect(await card.read()).toEqual(refunded)
    })

    it('one nobody knows the end of reads as paid', async () => {
      const card = await charge()
      const refund = await askedByRestro(card)
      await owner.query('update restro.payment_refunds set unknown_at = now() where id = $1', [
        refund,
      ])
      expect(await card.read()).toEqual(paid)
    })

    it('a person’s answer that it wasn’t refunded keeps it paid', async () => {
      const card = await charge()
      const refund = await askedByRestro(card)
      await owner.query('update restro.payment_refunds set unknown_at = now() where id = $1', [
        refund,
      ])
      const answered = await applyService(
        app,
        { type: 'payment.refund_answer', refundId: refund, answer: 'not_refunded' },
        {
          tenantId,
          venueId,
          origin: 'staff',
          actor: { kind: 'user', userId: ownerId, sessionId: `s-${ownerId}` },
          jobId: `test-${randomUUID()}`,
        },
      )
      expect(answered.result).toMatchObject({ status: 'accepted', details: { changed: true } })
      expect(await card.read()).toEqual(paid)
      expect(await card.raw(THIS_PAGE)).not.toMatch(/refundedInFull|prepaymentRefunded/)
    })

    it('a page of this release is told, and one loaded before it gets no new fact', async () => {
      const card = await charge()
      await refundsRead(card, [{ amountMinor: card.capturedMinor }])
      const fact = /refundedInFull|prepaymentRefunded/
      for (const page of OLDER_PAGES) expect(await card.raw(page), `${page}`).not.toMatch(fact)
      expect(await card.raw(THIS_PAGE)).toMatch(fact)
    })
  })

  it('the other phones on the same shared bill read what they read before', async () => {
    const { mine, theirs } = await sharedBill()
    const before = await theirs.view()
    expect(shareScreen(before)).toEqual({ kind: 'paid' })
    // What a phone with no card on the bill reads is the same view without a card of its own.
    const table = shareScreen({ ...before, mine: null })
    await refundsRead(mine, [{ amountMinor: 3000 }])
    expect(await theirs.view()).toEqual(before)
    expect(shareScreen({ ...(await mine.view()), mine: null })).toEqual(table)
  })

  it('a card refunded while the bill is still short reads it, and the other phone stays', async () => {
    const { mine, theirs } = await shortBill()
    const before = await theirs.view()
    expect(shareScreen(before)).toEqual({ kind: 'open' })
    expect(before.leftMinor).toBe(3000)
    expect(await mine.read()).toEqual({ kind: 'paid' })
    await refundsRead(mine, [{ amountMinor: 3000 }])
    expect(await mine.read()).toEqual({ kind: 'refunded' })
    expect(await theirs.view()).toEqual(before)
  })

  it('a shared bill that ended unpaid keeps its own words for the refund Restro made', async () => {
    const { mine } = await sharedBill({ state: 'unconfirmed', reason: 'share_refunded' })
    const before = await mine.read()
    expect(before).toMatchObject({ kind: 'ended', end: 'refunded' })
    await refundsRead(mine, [{ amountMinor: 3000 }])
    expect(await mine.read()).toEqual(before)
    expect(await mine.raw(THIS_PAGE)).not.toMatch(/refundedInFull/)
  })

  it('a card let go and charged all the same follows the table once it is refunded', async () => {
    const { mine } = await sharedBill()
    await owner.query(`update restro.payment_holds set reason = 'expired' where id = $1`, [
      mine.holdId,
    ])
    expect(await mine.read()).toEqual({ kind: 'releasing' })
    await refundsRead(mine, [{ amountMinor: 3000 }])
    // The others paid the bill, so this phone's card was never part of it.
    expect(await mine.read()).toEqual({ kind: 'settled' })
  })

  it('a card let go and charged all the same is released only once its refund is made (#1398)', async () => {
    const { mine } = await sharedBill()
    await owner.query(`update restro.payment_holds set reason = 'expired' where id = $1`, [
      mine.holdId,
    ])
    await refundsRead(mine, [{ amountMinor: 3000, pending: true }])
    expect(await mine.read()).toEqual({ kind: 'releasing' })
    await refundsRead(mine, [{ amountMinor: 3000 }])
    expect(await mine.read()).toEqual({ kind: 'settled' })
    expect(await mine.raw(THIS_PAGE)).not.toMatch(/refundedInFull/)
  })

  it('a card charged and refunded before the bill is closed is still waiting, with no new fact', async () => {
    const card = await oneCard({ state: 'checked' })
    expect(await card.read()).toEqual({ kind: 'waiting' })
    await refundsRead(card, [{ amountMinor: 3000 }])
    expect(await card.read()).toEqual({ kind: 'waiting' })
    expect(await card.raw(THIS_PAGE)).not.toMatch(/refundedInFull/)
  })

  it('a payment taken and not confirmed on the bill reads the refund too', async () => {
    const card = await oneCard({ state: 'unconfirmed', reason: 'close_unknown' })
    expect(await card.read()).toEqual({ kind: 'paid' })
    await refundsRead(card, [{ amountMinor: 3000 }])
    expect(await card.read()).toEqual({ kind: 'refunded' })
  })

  describe.each([
    ['a payment by one card', (answer: object) => oneCard(answer)],
    ['their card on a shared bill', async (answer: object) => (await sharedBill(answer)).mine],
  ] as const)('a bill that was paid twice (D221, #1465): %s', (_, charge) => {
    it('says so until the card is refunded in full, and a part of it is not enough', async () => {
      const card = await charge({ state: 'unconfirmed', reason: 'paid_twice' })
      expect(await card.read()).toEqual({ kind: 'paid' })
      expect(await card.raw(THIS_PAGE)).toMatch(/"paidTwice":true/)
      await refundsRead(card, [{ amountMinor: card.capturedMinor - 1 }])
      expect(await card.raw(THIS_PAGE)).toMatch(/"paidTwice":true/)
      // Held by the provider, it isn't refunded yet (#1398).
      await refundsRead(card, [{ amountMinor: card.capturedMinor, pending: true }])
      expect(await card.raw(THIS_PAGE)).toMatch(/"paidTwice":true/)
      await refundsRead(card, [{ amountMinor: card.capturedMinor }])
      expect(await card.read()).toEqual({ kind: 'refunded' })
      expect(await card.raw(THIS_PAGE)).not.toMatch(/"paidTwice"/)
    })

    it('a page loaded before it gets no new fact, and one that knows refunds still does', async () => {
      const card = await charge({ state: 'unconfirmed', reason: 'paid_twice' })
      for (const page of [...OLDER_PAGES, '2']) {
        expect(await card.raw(page), `${page}`).not.toMatch(/"paidTwice"/)
      }
      await refundsRead(card, [{ amountMinor: card.capturedMinor }])
      expect(await card.raw('2')).toMatch(/"refundedInFull":true/)
    })

    it('a payment with any other answer is not told it', async () => {
      const card = await charge({ state: 'unconfirmed', reason: 'receipt_printed' })
      expect(await card.raw(THIS_PAGE)).not.toMatch(/"paidTwice"/)
    })
  })
})
