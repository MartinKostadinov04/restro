// The guest **song write** routes, attacked (#1070), through their real handlers on a real Postgres
// as restro_app, with no stub of core: another organisation's ids, another venue's request, a
// session that is not theirs or none at all, extra fields the page may not send, oversized and
// malformed bodies, another guest's payment handle, and rule 3 walked over every answer.
//
// **Why its own file.** `guest-api-attack.test.ts` is ordering-shaped all through: a table code in
// an `Authorization` header, `handleGuestState`/`handleGuestAction`/`handleGuestPayment`, and a POS
// reading seeded on a table. A song guest carries none of that — no table (D170), and the guest is
// a cookie the server issued and never a field of the request (D165) — so the rows would share
// nothing but the helpers. Those are shared: `attack-session`'s mocks, `attack-world`'s seeded
// organisations and fingerprints, and the same rule-3 key walk.
//
// **The limiter is the seam, never the module's own.** Every route counts the network's write
// budget through `deps.asks ?? songAsks`, and `songAsks` is one instance for the whole module: a
// test that spent it would leak into whatever ran next. Each call here gets a fresh limiter of the
// real figures, so nothing below is ever refused for the budget and nothing above is spent. What
// the budget itself does is `guest-limits.test.ts`'s and `order-greeting.test.ts`'s.
//
// **What this file does not do.** It does not drive the music service: the chosen song is handed in
// through the `chooseSong` seam the routes offer, so no attack spends a unit of the platform's key
// (which is what `attack-table.ts`'s `searchSongsAction` row pins for the search). The per-guest
// limits (D193) are the commands' own and are tested with them.
import { createHash, randomBytes, randomUUID } from 'node:crypto'

import { newId, serviceDate } from '@restro/core'
import type { DbPool } from '@restro/db'
import { SONG_API_MAX_BYTES } from '@restro/shell'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { openHoursAround } from '../../../../../packages/core/src/testing/open-hours'
import { getPool } from '../db'
import { VolumeLimiter } from '../guard/network-volume'
import {
  handleSongAsk,
  handleSongOrderGreeting,
  handleSongPayment,
  handleSongReport,
  handleSongSupport,
  handleSongsState,
  handleSongWithdraw,
  SONG_ASK_LIMITS,
  SONG_READ_LIMITS,
  type SongsApiDeps,
} from '../songs/guest-api'
import { songSessionCookieName } from '../songs/guest-session'
import { hasDatabase, openOwnerPool, useTestServerEnvironment } from '../test-database'
import { refusingFetch } from './attack-session'
import {
  changedTables,
  fingerprint,
  removeOrgs,
  type SeededOrg,
  type SeededVenue,
  seedOrg,
} from './tests/attack-world'

/** What the worker was asked for, and all it is: an attack test never reaches it. */
const queuedJobs: string[] = []
/** What the routes logged, so rule 3 and D111 can be read on the lines as well as the answers. */
const logged: { event: string; fields: Record<string, unknown> }[] = []

vi.mock('@/server/session', async () => (await import('./attack-session')).sessionModule)
vi.mock('next/cache', async () => (await import('./attack-session')).cacheModule)
vi.mock('next/headers', async () => (await import('./attack-session')).headersModule)
vi.mock('next-intl/server', async () => (await import('./attack-session')).intlModule)
vi.mock('@/server/jobs', async () => ({
  ...(await import('./attack-session')).jobsModule,
  enqueueJobIn: async (_db: unknown, name: string) => {
    queuedJobs.push(name)
    return 'job-attack'
  },
}))
vi.mock('@/server/log', () => ({
  logError: () => undefined,
  logWarn: () => undefined,
  logInfo: (event: string, fields: Record<string, unknown> = {}) => {
    logged.push({ event, fields })
  },
}))

const SEED = ['restro', 'system', 'attack-seed'] as const
/** The venue's figures here: a priced venue, so a write that is taken opens a real payment. */
const REQUEST_MINOR = 500
const GREETING_MINOR = 300
const WORDS = 'Happy birthday, Mira'
/** The second guest's song: their own request, not a second ask on the first guest's. */
const SECOND_REF = 'attackSongRefTwo'
/**
 * The parker's song. **Why there is a parker**: the night promotes requests to the DJ's set as it
 * fills itself (D164), and a request the DJ has is refused `already_with_dj` — a refusal that says
 * nothing about whose request it is, which would let the ownership tests pass against a route that
 * never checked. The set may not be sized 0 (its guardrail is 1..20), so it is sized 1 and this
 * one request holds the slot; every request below stays waiting, where only ownership can refuse.
 */
const PARKER_REF = 'attackSongRefParked'
const NETWORK = '203.0.113.11'

/** Key names that would be an internal field wherever they turn up (ordering's own list). */
const INTERNAL_KEY =
  /^(pos|posId|posName|posBillRef|bid|billId|placeId|articleId|article_id|article_name|cat_name|cost|costPrice|cost_price|integrationId|integration_id|tenantId|tenant_id|venueId|providerPaymentRef|handleHash|handle_hash|qrToken|qrCodeHash|sessionHash|session_hash|source|actor|jobId|job_id)$/

function keysOf(value: unknown, into: Set<string> = new Set()): Set<string> {
  if (Array.isArray(value)) for (const entry of value) keysOf(entry, into)
  else if (value !== null && typeof value === 'object') {
    for (const [key, inner] of Object.entries(value)) {
      into.add(key)
      keysOf(inner, into)
    }
  }
  return into
}

/** One guest's phone: the cookie value the server issued it, and its venue. */
interface Phone {
  readonly venueId: string
  readonly value: string
}

/**
 * The day end of the file's venues, chosen once: well away from the clock the file starts at, so a
 * night does not end under a test (#1495).
 */
const DAY_ENDS_AT = openHoursAround(new Date(), 'Europe/Sofia').serviceDayEndsAt

describe.skipIf(!hasDatabase)('the guest song write routes, attacked (as restro_app)', () => {
  let owner: pg.Pool
  let app: DbPool
  let victim: SeededOrg
  let other: SeededOrg
  let venue: SeededVenue
  let elsewhere: SeededVenue
  /** The songs the asks here choose, handed in through the route's own seam, by their ref. */
  const songOf = new Map<string, string>()
  /** The victim venue's guest, their request and the handle of its card step. */
  let guest: Phone
  let request: string
  let handle: string
  /** The other organisation's guest, their request and their handle: what must stay unreachable. */
  let theirGuest: Phone
  let theirRequest: string
  let theirHandle: string
  /** A second guest at the **same** venue, with their own request: the neighbour's row. */
  let neighbour: Phone
  let neighbourRequest: string

  const deps = () => ({
    pool: app,
    // Fresh every call: the module's own `songAsks` is never spent (see the header).
    asks: new VolumeLimiter(SONG_ASK_LIMITS),
    reads: new VolumeLimiter(SONG_READ_LIMITS),
    chooseSong: async (_pool: unknown, input: { readonly providerRef: string }) => {
      const found = songOf.get(input.providerRef)
      if (found === undefined) return { ok: false as const, refusal: 'unknown_song' as const }
      return { ok: true as const, songId: found, known: true }
    },
    queuePayment: async () => undefined,
  })

  const cookieOf = (phone: Phone | null): Record<string, string> =>
    phone === null ? {} : { cookie: `${songSessionCookieName(phone.venueId)}=${phone.value}` }

  /** One POST at a song write route, as a phone makes it. */
  const post = (
    handler: (request: Request, deps: SongsApiDeps) => Promise<Response>,
    route: string,
    body: unknown,
    phone: Phone | null = guest,
    headers: Record<string, string> = {},
  ) =>
    handler(
      new Request(`http://localhost/api/songs/${route}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': NETWORK,
          ...cookieOf(phone),
          ...headers,
        },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
      deps(),
    )

  /** The same ask, sent as a stream: no content-length, so only the byte cap can stop it. */
  const streamedPost = (text: string) =>
    handleSongAsk(
      new Request('http://localhost/api/songs/ask', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': NETWORK },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(text))
            controller.close()
          },
        }),
        // @ts-expect-error — a streamed body needs `duplex`, which these types do not carry.
        duplex: 'half',
      }),
      deps(),
    )

  const ids = (over: Record<string, unknown> = {}) => ({
    organization: victim.tenantId,
    venue: venue.id,
    ...over,
  })

  const askBody = (over: Record<string, unknown> = {}) =>
    ids({
      actionId: randomUUID(),
      providerRef: 'attackSongRef',
      seenMinor: REQUEST_MINOR,
      ...over,
    })
  const supportBody = (over: Record<string, unknown> = {}) =>
    ids({ actionId: randomUUID(), songRequestId: request, seenMinor: REQUEST_MINOR, ...over })
  const withdrawBody = (over: Record<string, unknown> = {}) =>
    ids({ songRequestId: request, ...over })
  /**
   * The greeting order (D203). Where the other doors name the request itself, this one names the
   * song the greeting asks to be read with, so an attack that hands the table a `songRequestId`
   * reaches this door in its own field and is not refused for the schema instead.
   */
  const orderGreetingBody = ({ songRequestId, ...over }: Record<string, unknown> = {}) =>
    ids({
      actionId: randomUUID(),
      greetingText: WORDS,
      attachedToId: songRequestId ?? request,
      seenMinor: GREETING_MINOR,
      ...over,
    })
  const reportBody = (over: Record<string, unknown> = {}) =>
    ids({ actionId: randomUUID(), songRequestId: request, reason: 'song', ...over })

  /** Every write route, with a body that is valid but for what a test puts in it. */
  const writes = () =>
    [
      ['ask', handleSongAsk, 'ask', askBody] as const,
      ['support', handleSongSupport, 'support', supportBody] as const,
      ['withdraw', handleSongWithdraw, 'withdraw', withdrawBody] as const,
      ['order-greeting', handleSongOrderGreeting, 'order-greeting', orderGreetingBody] as const,
      ['report', handleSongReport, 'report', reportBody] as const,
    ] as const

  /**
   * The routes that name a request of the guest's own, so a session that is not theirs is what
   * refuses them. The greeting order is one of them through its attachment (D203), even though it
   * mints a session of its own as the ask does — which is why the cookie test below leaves it out.
   */
  const sessionWrites = () => writes().filter(([name]) => name !== 'ask' && name !== 'support')
  /** The routes that issue a session of their own: a guest may arrive at any of them first. */
  const ISSUES_SESSION: readonly string[] = ['ask', 'support', 'order-greeting']

  /** A song request route's answer, read as JSON with its text kept for the id walk. */
  async function answerOf(response: Response) {
    const text = await response.text()
    return { status: response.status, text, body: JSON.parse(text) as unknown, response }
  }

  /**
   * A venue that takes song requests at a price, with a night whose door is open. Its service day
   * ends well away from the clock, so the night does not end under the test (#1495).
   */
  async function openSongs(org: SeededOrg, at: SeededVenue): Promise<void> {
    await owner.query(
      `update restro.venues
          set service_day_ends_at = $2, settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{modules}',
                '{"ordering": true, "reservations": true, "song_requests": true}'::jsonb)
        where id = $1`,
      [at.id, DAY_ENDS_AT],
    )
    await owner.query(
      `insert into restro.song_settings
         (tenant_id, venue_id, requests_on, free_requests_on, greetings_on,
          show_guest_names, release_minutes, awaiting_set_size, source, actor, job_id)
       values ($1, $2, true, false, true, true, 90, 1, $3, $4, $5)`,
      [org.tenantId, at.id, ...SEED],
    )
    await owner.query(
      `insert into restro.song_prices
         (id, tenant_id, venue_id, request_minor, greeting_minor,
          currency, source, actor, job_id)
       values ($1, $2, $3, $4, $5, 'EUR', $6, $7, $8)`,
      [newId('pl'), org.tenantId, at.id, REQUEST_MINOR, GREETING_MINOR, ...SEED],
    )
    const { rows } = await owner.query<{ timezone: string; ends: string }>(
      `select timezone, service_day_ends_at::text as ends from restro.venues where id = $1`,
      [at.id],
    )
    const night = serviceDate(new Date(), rows[0]?.timezone ?? 'UTC', rows[0]?.ends ?? '07:00:00')
    await owner.query(
      `insert into restro.song_nights
         (tenant_id, venue_id, service_date, requests_open, opened_at, source, actor, job_id)
       values ($1, $2, $3, true, now(), $4, $5, $6)`,
      [org.tenantId, at.id, night, ...SEED],
    )
    await owner.query(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, account_name, checks,
          connected_at, source, actor, job_id)
       values ($1, $2, 'sim-pay', $3, 'connected', 'Attack Club Ltd',
               jsonb_build_object('cardPayments', true, 'missing', '[]'::jsonb), now(), $4, $5, $6)`,
      [org.tenantId, at.id, `simacct_${randomUUID().replaceAll('-', '')}`, ...SEED],
    )
  }

  /**
   * One guest's first ask at a venue, through the route itself: the cookie the answer set is the
   * only session any test here holds, exactly as a phone holds it.
   */
  async function firstAsk(
    org: SeededOrg,
    at: SeededVenue,
    providerRef = 'attackSongRef',
  ): Promise<Phone & { request: string }> {
    const response = await handleSongAsk(
      new Request('http://localhost/api/songs/ask', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': NETWORK },
        body: JSON.stringify({
          organization: org.tenantId,
          venue: at.id,
          actionId: randomUUID(),
          providerRef,
          seenMinor: REQUEST_MINOR,
        }),
      }),
      deps(),
    )
    const answer = (await response.json()) as {
      ok: boolean
      songRequestId?: string
      payment?: { handle: string } | null
      refusal?: string
    }
    if (!answer.ok) throw new Error(`the ask was refused: ${JSON.stringify(answer)}`)
    const set = response.headers.get('set-cookie')
    const value = set?.split(';')[0]?.split('=')[1]
    if (value === undefined || answer.songRequestId === undefined) {
      throw new Error(`no session or request came back: ${String(set)}`)
    }
    return {
      venueId: at.id,
      value,
      request: answer.songRequestId,
      ...{ handle: answer.payment?.handle },
    } as Phone & { request: string }
  }

  beforeAll(async () => {
    useTestServerEnvironment()
    vi.stubGlobal('fetch', refusingFetch)
    owner = openOwnerPool()
    app = getPool()
    victim = await seedOrg(app, owner, 'SONGVICTIM')
    other = await seedOrg(app, owner, 'SONGOTHER')
    venue = victim.venues[0]
    elsewhere = other.venues[0]
    for (const ref of ['attackSongRef', SECOND_REF, PARKER_REF]) {
      const id = newId('sg')
      songOf.set(ref, id)
      await owner.query(
        `insert into restro.songs (id, provider_kind, provider_ref, title, artist, source, actor, job_id)
         values ($1, 'sim-music', $2, $3, 'The Attackers', $4, $5, $6)`,
        [id, `attack-${id}`, `Attack Song ${ref}`, ...SEED],
      )
    }
    await openSongs(victim, venue)
    await openSongs(other, elsewhere)

    // The parker first, at both venues: it takes the one slot in the DJ's set (see PARKER_REF).
    await firstAsk(victim, venue, PARKER_REF)
    await firstAsk(other, elsewhere, PARKER_REF)

    const mine = await firstAsk(victim, venue)
    guest = { venueId: mine.venueId, value: mine.value }
    request = mine.request
    handle = (mine as unknown as { handle: string }).handle
    const theirs = await firstAsk(other, elsewhere)
    theirGuest = { venueId: theirs.venueId, value: theirs.value }
    theirRequest = theirs.request
    theirHandle = (theirs as unknown as { handle: string }).handle
    const next = await firstAsk(victim, venue, SECOND_REF)
    neighbour = { venueId: next.venueId, value: next.value }
    neighbourRequest = next.request
    if (neighbourRequest === request) {
      throw new Error('the second guest joined the first guest’s request instead of making one')
    }
    const { rows } = await owner.query<{ id: string; status: string }>(
      'select id, status from restro.song_requests where id = any($1)',
      [[request, neighbourRequest]],
    )
    for (const row of rows) {
      if (row.status !== 'waiting') {
        throw new Error(`${row.id} is ${row.status}, not waiting: the parker did not hold the set`)
      }
    }
    if (handle === undefined || theirHandle === undefined) {
      throw new Error('a priced venue must open a payment: no handle came back')
    }
  }, 180_000)

  afterAll(async () => {
    vi.unstubAllGlobals()
    await removeOrgs(owner, [victim, other])
    await owner?.query('delete from restro.songs where id = any($1)', [[...songOf.values()]])
    await owner?.end()
  }, 120_000)

  describe("the guest's own session", () => {
    for (const [name, handler, route, body] of sessionWrites()) {
      it(`${name}: no cookie at all is refused, and moves nothing`, async () => {
        const before = await fingerprint(owner, victim.tenantId)
        const answer = await answerOf(await post(handler, route, body(), null))
        expect(answer.status).toBe(409)
        expect(answer.body).toMatchObject({ ok: false })
        expect(changedTables(before, await fingerprint(owner, victim.tenantId))).toEqual([])
      }, 60_000)

      it(`${name}: a cookie of another venue is no session here`, async () => {
        const before = await fingerprint(owner, victim.tenantId)
        const answer = await answerOf(await post(handler, route, body(), theirGuest))
        expect(answer.status).toBe(409)
        expect(changedTables(before, await fingerprint(owner, victim.tenantId))).toEqual([])
      }, 60_000)

      it(`${name}: an invented cookie of the right shape matches no row`, async () => {
        const invented = { venueId: venue.id, value: randomBytes(32).toString('base64url') }
        const before = await fingerprint(owner, victim.tenantId)
        const answer = await answerOf(await post(handler, route, body(), invented))
        expect(answer.status).toBe(409)
        expect(changedTables(before, await fingerprint(owner, victim.tenantId))).toEqual([])
      }, 60_000)

      it(`${name}: a cookie of the wrong shape is no session either`, async () => {
        const malformed = { venueId: venue.id, value: 'short-not-a-cookie' }
        const answer = await answerOf(await post(handler, route, body(), malformed))
        expect(answer.status).toBe(409)
      }, 60_000)
    }

    /**
     * **The sharp case, and the one the others cannot reach.** A missing or invented cookie matches
     * no row whatever the route does with it, so those tests pass even where a route fabricates a
     * session; this one holds a **real** session of this venue — the guest at the next table — and
     * names the first guest's request with it. Only the command's own ownership check refuses it,
     * which is what #1070 point 1 says nothing pins today.
     */
    it("a real session of this venue does not reach the next guest's request", async () => {
      const before = await fingerprint(owner, victim.tenantId)
      for (const [name, handler, route, body] of sessionWrites()) {
        const answer = await answerOf(await post(handler, route, body(), neighbour))
        expect(answer.status, name).toBe(409)
        expect(answer.body, name).toMatchObject({ ok: false })
      }
      expect(changedTables(before, await fingerprint(owner, victim.tenantId))).toEqual([])
    }, 120_000)

    /**
     * **The control for it.** The same session, naming its own request, is taken — so the refusals
     * above are the ownership check and not a route that refuses everything, and the request they
     * name is in a state a withdrawal is allowed from. It runs last of this block's writes,
     * because it withdraws the row it names.
     */
    it('that same session takes back its own request', async () => {
      const answer = await answerOf(
        await post(
          handleSongWithdraw,
          'withdraw',
          ids({ songRequestId: neighbourRequest }),
          neighbour,
        ),
      )
      expect(answer.status, answer.text).toBe(200)
      expect(answer.body).toEqual({ ok: true })
      const { rows } = await owner.query<{ status: string }>(
        'select status from restro.song_requests where id = $1',
        [neighbourRequest],
      )
      expect(rows[0]?.status).toBe('withdrawn')
    }, 60_000)

    it('the session is the cookie and never a field: its hash is not taken from the body', async () => {
      const hash = createHash('sha256').update(guest.value).digest('hex')
      for (const [, handler, route, body] of sessionWrites()) {
        const answer = await answerOf(await post(handler, route, body({ sessionHash: hash }), null))
        // Refused for the field, before the missing cookie is ever reached: a page that knew a
        // hash still could not name a guest with it.
        expect(answer.status).toBe(400)
      }
    }, 60_000)
  })

  describe("another organisation's ids", () => {
    /**
     * What each route answers a venue id that is not this organisation's, in the guest's own
     * vocabulary: the door is shut to them (the ask reads no venue at all), the request is not
     * theirs, or — where the command's own code has no words of its own on this path — the generic
     * one. Pinned route by route, so a cross-tenant pair that started being **taken** could not
     * hide inside a range of statuses.
     */
    const crossVenueRefusals: Record<string, string> = {
      ask: 'not_taking',
      support: 'unavailable',
      withdraw: 'request_settled',
      // Like the second ask: the route reads no door of its own before the command (it calls no
      // music service), so a venue the organisation does not hold is refused `venue_missing` by
      // `applyService` itself, before the command's own code runs — and that has no word of the
      // guest's, so it reaches them as the generic one.
      'order-greeting': 'unavailable',
      report: 'request_missing',
    }

    it("the victim's organisation with the other's venue takes nothing", async () => {
      const before = await fingerprint(owner, other.tenantId)
      for (const [, handler, route, body] of writes()) {
        const answer = await answerOf(
          await post(handler, route, body({ venue: elsewhere.id }), guest),
        )
        expect(answer.status, route).toBe(409)
        expect(answer.body, route).toEqual({ ok: false, refusal: crossVenueRefusals[route] })
        expect(answer.text).not.toContain('SONGOTHER')
      }
      expect(changedTables(before, await fingerprint(owner, other.tenantId))).toEqual([])
    }, 120_000)

    it("the other's organisation with the victim's venue takes nothing", async () => {
      const before = await fingerprint(owner, victim.tenantId)
      for (const [, handler, route, body] of writes()) {
        const answer = await answerOf(
          await post(handler, route, body({ organization: other.tenantId }), guest),
        )
        expect(answer.status, route).toBe(409)
        expect(answer.body, route).toMatchObject({ ok: false })
      }
      expect(changedTables(before, await fingerprint(owner, victim.tenantId))).toEqual([])
    }, 120_000)

    it("another venue's request, named with this venue's own ids, is not theirs to touch", async () => {
      const before = await fingerprint(owner, other.tenantId)
      for (const [, handler, route, body] of writes()) {
        if (route === 'ask') continue
        const answer = await answerOf(
          await post(handler, route, body({ songRequestId: theirRequest }), guest),
        )
        expect(answer.status).toBe(409)
        expect(answer.text).not.toContain(theirRequest)
      }
      expect(changedTables(before, await fingerprint(owner, other.tenantId))).toEqual([])
    }, 120_000)

    it("a second ask on another venue's request opens no money anywhere", async () => {
      const payments = async (tenantId: string) =>
        (
          await owner.query<{ n: number }>(
            `select count(*)::int as n from restro.payments where tenant_id = $1`,
            [tenantId],
          )
        ).rows[0]?.n
      const mineBefore = await payments(victim.tenantId)
      const theirsBefore = await payments(other.tenantId)
      const answer = await answerOf(
        await post(handleSongSupport, 'support', supportBody({ songRequestId: theirRequest })),
      )
      expect(answer.status).toBe(409)
      expect(await payments(victim.tenantId)).toBe(mineBefore)
      expect(await payments(other.tenantId)).toBe(theirsBefore)
    }, 60_000)
  })

  describe('the amount a page shows (D222)', () => {
    it.each([0, 1])(
      '%i for a priced send is asked about, and moves nothing',
      async (seenMinor) => {
        const before = await fingerprint(owner, victim.tenantId)
        // The ask and the join come from a phone new to the room: this guest has that request already.
        for (const [handler, route, body, newMinor, phone] of [
          [handleSongAsk, 'ask', askBody({ seenMinor }), REQUEST_MINOR, null],
          [handleSongSupport, 'support', supportBody({ seenMinor }), REQUEST_MINOR, null],
          [
            handleSongOrderGreeting,
            'order-greeting',
            orderGreetingBody({ seenMinor }),
            GREETING_MINOR,
          ],
        ] as const) {
          const answer = await answerOf(await post(handler, route, body, phone))
          expect(answer.status, route).toBe(409)
          expect(answer.body, route).toEqual({
            ok: false,
            refusal: 'price_changed',
            change: { oldMinor: seenMinor, newMinor, currency: 'EUR' },
          })
        }
        expect(changedTables(before, await fingerprint(owner, victim.tenantId))).toEqual([])
      },
      60_000,
    )
  })

  describe('extra fields', () => {
    const extras: readonly [string, Record<string, unknown>][] = [
      ['a price', { priceMinor: 1 }],
      ['an amount', { amountMinor: 1 }],
      ["a greeting's price", { greetingMinor: 1 }],
      ["another organisation's tenant id", { tenantId: 'tn_0123456789abcdefABCDEF' }],
      ['a table', { tableId: 'tb_0123456789abcdefABCDEF' }],
      ['a free door', { free: true, providerRef: undefined }],
      ['a source', { source: 'restro', actor: 'system' }],
    ]
    for (const [name, extra] of extras) {
      it(`${name} is refused, not used`, async () => {
        const before = await fingerprint(owner, victim.tenantId)
        for (const [, handler, route, body] of writes()) {
          // `free` is the ask's own field and only the ask may carry it, so the ask is the one
          // route where that row is not an unknown key; the command decides it (D162, #992).
          if (route === 'ask' && name === 'a free door') continue
          const answer = await answerOf(await post(handler, route, body(extra), guest))
          expect(answer.status, `${route}: ${JSON.stringify(answer.body)}`).toBe(400)
          expect(answer.body).toMatchObject({ ok: false, refusal: 'invalid_request' })
        }
        expect(changedTables(before, await fingerprint(owner, victim.tenantId))).toEqual([])
      }, 120_000)
    }
  })

  describe('the body', () => {
    it(`past ${SONG_API_MAX_BYTES} bytes is 413 too_large, declared or not`, async () => {
      const big = JSON.stringify({ ...askBody(), pad: 'x'.repeat(SONG_API_MAX_BYTES + 1_000) })
      const declared = await answerOf(await post(handleSongAsk, 'ask', big, guest))
      expect(declared.status).toBe(413)
      expect(declared.body).toEqual({ ok: false, refusal: 'too_large' })
      // And with no content-length of its own, so the cap is the stream's and not the header's.
      const streamed = await answerOf(await streamedPost(big))
      expect(streamed.status).toBe(413)
      expect(streamed.body).toEqual({ ok: false, refusal: 'too_large' })
      // **The control.** A streamed body that is not oversized must get through, or the refusal
      // above would be a body the test failed to attach rather than the cap doing its work.
      const small = await answerOf(await streamedPost(JSON.stringify(askBody())))
      expect(small.status, small.text).not.toBe(400)
    }, 60_000)

    // Brackets deep enough to fill the cap but for a margin: the bomb must be under `SONG_API_MAX_BYTES`
    // to reach the parser, and past it the cap refuses it first as an oversize body (#1083).
    const NESTING_DEPTH = Math.floor(SONG_API_MAX_BYTES / 2) - 16

    const bad: readonly [string, string][] = [
      ['not JSON', '{'],
      ['a number', '1'],
      ['null', 'null'],
      ['an array', '[]'],
      ['a string', '"ask"'],
      ['a nesting bomb', `${'['.repeat(NESTING_DEPTH)}${']'.repeat(NESTING_DEPTH)}`],
      ['a prototype', '{"__proto__":{"admin":true}}'],
    ]
    for (const [name, body] of bad) {
      it(`${name} is refused and moves nothing`, async () => {
        // Read from the live cap: a body past it is a 413, so this case would stop being a bad
        // body at all and the parser would go untested with the test still green.
        expect(Buffer.byteLength(body), `${name} must be under the cap`).toBeLessThanOrEqual(
          SONG_API_MAX_BYTES,
        )
        const before = await fingerprint(owner, victim.tenantId)
        for (const [, handler, route] of writes()) {
          const answer = await answerOf(await post(handler, route, body, guest))
          expect(answer.status).toBe(400)
          expect(answer.body).toMatchObject({ ok: false, refusal: 'invalid_request' })
        }
        expect(changedTables(before, await fingerprint(owner, victim.tenantId))).toEqual([])
      }, 120_000)
    }

    // **Written into the JSON text, not into an object literal**: `{ __proto__: … }` in a literal
    // sets the prototype, which `JSON.stringify` then drops, and the body would go out valid and be
    // taken. In the text it is an own key, which is what a hostile page would send.
    it('a __proto__ beside a valid body is refused, and pollutes nothing', async () => {
      const before = await fingerprint(owner, victim.tenantId)
      for (const [name, handler, route, body] of writes()) {
        const text = `{"__proto__":{"admin":true},${JSON.stringify(body()).slice(1)}`
        const answer = await answerOf(await post(handler, route, text, guest))
        expect(answer.status, `${name}: ${JSON.stringify(answer.body)}`).toBe(400)
        expect(answer.body).toMatchObject({ ok: false, refusal: 'invalid_request' })
      }
      expect(({} as Record<string, unknown>).admin).toBeUndefined()
      expect(changedTables(before, await fingerprint(owner, victim.tenantId))).toEqual([])
    }, 120_000)

    it('a refused body queues nothing of the worker’s', async () => {
      queuedJobs.length = 0
      for (const [, handler, route, body] of writes()) {
        await post(handler, route, body({ priceMinor: 1 }), guest)
      }
      expect(queuedJobs).toEqual([])
    }, 60_000)
  })

  describe("another guest's money", () => {
    const payment = (organization: string, venueId: string, which: string) =>
      handleSongPayment(
        new Request(
          `http://localhost/api/songs/payment?organization=${organization}&venue=${venueId}`,
          { headers: { 'x-restro-payment': which, 'x-forwarded-for': NETWORK } },
        ),
        deps(),
      )

    it("another venue's handle answers nothing through this venue's ids", async () => {
      const answer = await payment(victim.tenantId, venue.id, theirHandle)
      expect(answer.status).toBe(404)
      expect(await answer.text()).not.toContain('SONGOTHER')
    }, 60_000)

    it("this guest's own handle answers nothing through another organisation's ids", async () => {
      expect((await payment(other.tenantId, elsewhere.id, handle)).status).toBe(404)
      expect((await payment(other.tenantId, venue.id, handle)).status).toBe(404)
    }, 60_000)

    it('a handle nobody minted answers the same way as one that is not theirs', async () => {
      const invented = randomBytes(16).toString('base64url').slice(0, 22)
      expect((await payment(victim.tenantId, venue.id, invented)).status).toBe(404)
    }, 60_000)
  })

  describe('rule 3, on every answer', () => {
    it('no answer of a write route carries an id or a field of the backend', async () => {
      const forbidden = [
        victim.tenantId,
        other.tenantId,
        victim.integration,
        other.integration,
        venue.id,
        elsewhere.id,
        ...songOf.values(),
        guest.value,
        createHash('sha256').update(guest.value).digest('hex'),
        theirRequest,
        'sim-music',
        'sim-pay',
      ]
      for (const [name, handler, route, body] of writes()) {
        const answer = await answerOf(await post(handler, route, body(), guest))
        for (const value of forbidden) {
          expect(answer.text, `${name}: ${value}`).not.toContain(value)
        }
        const keys = [...keysOf(answer.body)].filter((key) => INTERNAL_KEY.test(key))
        expect(keys, name).toEqual([])
        expect(answer.response.headers.get('cache-control')).toBe('no-store')
        expect(answer.response.headers.get('referrer-policy')).toBe('no-referrer')
        expect(answer.response.headers.get('x-content-type-options')).toBe('nosniff')
      }
    }, 120_000)

    it('the session cookie is the server’s own, and the page cannot read it', async () => {
      const response = await post(handleSongAsk, 'ask', askBody(), null)
      const set = response.headers.get('set-cookie') ?? ''
      expect(set).toContain(`${songSessionCookieName(venue.id)}=`)
      expect(set).toContain('HttpOnly')
      expect(set).toContain('SameSite=Lax')
      expect(set).toContain('Path=/api/songs')
      // The value is the cookie, never the hash the platform keeps of it (D165).
      const value = set.split(';')[0]?.split('=')[1] ?? ''
      expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(await response.clone().text()).not.toContain(value)
    }, 60_000)

    it('a write route that takes nothing sets no cookie at all', async () => {
      for (const [name, handler, route, body] of writes().filter(
        ([which]) => !ISSUES_SESSION.includes(which),
      )) {
        const response = await post(handler, route, body(), null)
        expect(response.headers.get('set-cookie'), name).toBeNull()
      }
    }, 60_000)

    it('what the routes log is the venue, and nothing of the guest (D111)', async () => {
      logged.length = 0
      await post(handleSongAsk, 'ask', askBody(), guest)
      await post(handleSongOrderGreeting, 'order-greeting', orderGreetingBody(), guest)
      expect(logged.length).toBeGreaterThan(0)
      const text = JSON.stringify(logged)
      for (const value of [
        guest.value,
        createHash('sha256').update(guest.value).digest('hex'),
        WORDS,
        handle,
        NETWORK,
      ]) {
        expect(text, value).not.toContain(value)
      }
      expect(text).toContain(venue.id)
    }, 60_000)
  })

  // The first answer to a write can be lost on the way, and with it the only cookie the guest was
  // ever sent: the next send then counted as another guest's (issue 1422). Last in the file, as it
  // adds a guest to the venue.
  describe('the session is issued by the read, before anything is sent', () => {
    const read = (phone: Phone | null) =>
      handleSongsState(
        new Request(
          `http://localhost/api/songs?organization=${victim.tenantId}&venue=${venue.id}`,
          { headers: { 'x-forwarded-for': NETWORK, ...cookieOf(phone) } },
        ),
        deps(),
      )
    const phoneOf = (response: Response): Phone => {
      const value = response.headers.get('set-cookie')?.split(';')[0]?.split('=')[1]
      if (value === undefined) throw new Error('the read set no session cookie')
      return { venueId: venue.id, value }
    }
    const rowsOfSession = async (value: string) => {
      const { rows } = await owner.query<{ n: number }>(
        'select count(*)::int as n from restro.song_supports where guest_session_hash = $1',
        [createHash('sha256').update(value).digest('hex')],
      )
      return rows[0]?.n
    }

    it('a lost first answer is still theirs on the next read', async () => {
      const first = await read(null)
      expect(first.headers.get('cache-control')).toBe('no-store')
      const phone = phoneOf(first)
      expect(phone.value).toMatch(/^[A-Za-z0-9_-]{43}$/)
      // Looking writes nothing: the row is made at the first ask.
      expect(await rowsOfSession(phone.value)).toBe(0)
      // Sent, and its answer never read.
      await post(handleSongAsk, 'ask', askBody(), phone)
      const after = (await (await read(phone)).json()) as { mine: { id: string }[] }
      expect(after.mine.map((row) => row.id)).toEqual([request])
    }, 60_000)

    it('a read that carries a session sets none', async () => {
      expect((await read(guest)).headers.get('set-cookie')).toBeNull()
    }, 60_000)

    // The cookie now starts at the first look, so an ask starts its 36 hours again.
    it('an ask sends the guest’s own cookie again, for its whole life from now', async () => {
      const phone = phoneOf(await read(null))
      const response = await post(handleSongAsk, 'ask', askBody(), phone)
      const set = response.headers.get('set-cookie') ?? ''
      expect(set.split(';')[0]).toBe(`${songSessionCookieName(venue.id)}=${phone.value}`)
      expect(set).toContain('Max-Age=129600')
    }, 60_000)

    it('a closed door issues none', async () => {
      const door = (open: boolean) =>
        owner.query('update restro.song_nights set requests_open = $2 where venue_id = $1', [
          venue.id,
          open,
        ])
      await door(false)
      try {
        const response = await read(null)
        expect(((await response.json()) as { door: string }).door).toBe('closed')
        expect(response.headers.get('set-cookie')).toBeNull()
      } finally {
        await door(true)
      }
    }, 60_000)

    it.each([
      ['a second ask', handleSongSupport, 'support', () => supportBody()],
      [
        'a greeting',
        handleSongOrderGreeting,
        'order-greeting',
        () => orderGreetingBody({ attachedToId: undefined }),
      ],
    ] as const)(
      '%s sends the guest’s own cookie again too',
      async (_name, handler, route, body) => {
        const phone = phoneOf(await read(null))
        const set = (await post(handler, route, body(), phone)).headers.get('set-cookie') ?? ''
        expect(set.split(';')[0]).toBe(`${songSessionCookieName(venue.id)}=${phone.value}`)
        expect(set).toContain('Max-Age=129600')
      },
      60_000,
    )
  })
})
