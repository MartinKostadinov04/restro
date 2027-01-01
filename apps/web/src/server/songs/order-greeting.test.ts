// `POST /api/songs/order-greeting` (D203, #1086): a greeting of its own — the words, and at most
// one of the guest's own songs tonight to be read with. One door for every road a guest reaches it
// by, the offer a tap on a song the DJ already has carries back included (D200).
//
// What this door owes, and nothing else can prove:
//
// - **the network's write budget is counted before the command is reached.** Every other guest
//   write goes through `songAsks`, and a money write that skipped it would be the one endpoint a
//   room could hammer. The limiter here is the real `VolumeLimiter` the endpoints share, driven
//   past its own figure (`SONG_ASK_LIMITS`), so this is the budget that actually runs;
// - **the guest is the server's own cookie** (D165, D170): never a field of the request;
// - **no amount is sent**, because the venue's price is the command's own read when it runs (D197);
// - **the hold's first step rides in the write's own transaction** (the outbox, #592) and the
//   room's queue file is not re-published: a greeting is not a place in the queue (D203), so this
//   send moves nothing the file carries.
//
// The command itself is proved on a real Postgres
// (`packages/core/src/service/songs/greetings.test.ts`); here it is a stub, so what is held is the
// door's own half.
import { createHash } from 'node:crypto'

import { JOB_NAMES, newId } from '@restro/core'
import type { QueueExecutor } from '@restro/core/service'
import type { DbPool } from '@restro/db'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const orderGreeting = vi.fn()

vi.mock('@restro/core/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@restro/core/service')>()),
  orderGreeting: (...args: unknown[]) => orderGreeting(...args),
}))

const enqueued: { name: string; data: unknown; db: unknown }[] = []

vi.mock('../jobs', () => ({
  enqueueJobIn: async (db: unknown, name: string, data: unknown) => {
    enqueued.push({ db, name, data })
    return 'job-1'
  },
}))

const { handleSongOrderGreeting, SONG_ASK_LIMITS, songAsks } = await import('./guest-api')
const { songSessionCookieName } = await import('./guest-session')

const tenantId = newId('tn')
const venueId = newId('vn')
const songRequestId = newId('sq')
const attachedToId = newId('sq')
const paymentId = newId('py')
const pool = {} as DbPool
const HANDLE = 'AAAAAAAAAAAAAAAAAAAAAA'
const WORDS = 'Happy birthday, Mira'

const body = (over: Record<string, unknown> = {}) => ({
  organization: tenantId,
  venue: venueId,
  actionId: crypto.randomUUID(),
  greetingText: WORDS,
  attachedToId,
  ...over,
})

/** The cookie the guest's phone already has from the tap that recorded their own request. */
const TOKEN = 'a'.repeat(43)
/** What the platform keeps of that cookie, and all it ever keeps (D165). */
const SESSION_HASH = createHash('sha256').update(TOKEN).digest('hex')
const cookie = () => `${songSessionCookieName(venueId)}=${TOKEN}`

function post(input: Record<string, unknown>, options: { readonly signedIn?: boolean } = {}) {
  return new Request('https://restro.test/api/songs/order-greeting', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-forwarded-for': '203.0.113.9',
      ...(options.signedIn === false ? {} : { cookie: cookie() }),
    },
    body: JSON.stringify(input),
  })
}

/** What `applyService` would hand the door's `queueJobs`, with the greeting's hold owed. */
async function runQueueJobs(): Promise<void> {
  const input = orderGreeting.mock.calls[0]?.[1] as {
    queueJobs: (result: unknown, queue: QueueExecutor, owed: unknown) => Promise<void>
  }
  const queue = { executeSql: async () => ({ rows: [] }) } as unknown as QueueExecutor
  await input.queueJobs({ status: 'accepted' }, queue, {
    guestEmails: [],
    paymentSteps: [{ tenantId, venueId, paymentId }],
  })
}

describe('POST /api/songs/order-greeting (D203)', () => {
  beforeEach(() => {
    orderGreeting.mockReset()
    enqueued.length = 0
  })

  it("queues the greeting's hold in the write's own transaction, and not the room's queue file", async () => {
    orderGreeting.mockResolvedValue({
      status: 'accepted',
      actionId: 'a',
      details: { songRequestId, free: false },
      paymentHandle: HANDLE,
    })
    const response = await handleSongOrderGreeting(post(body()), { pool })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      ok: true,
      songRequestId,
      payment: { handle: HANDLE },
    })

    await runQueueJobs()
    // The hold alone: the queue file carries no greeting of anybody's, and the song this one names
    // kept its block, its place and its count, so nothing the room reads changed.
    expect(enqueued.map((job) => job.name)).toEqual([JOB_NAMES.paymentPrepare])
    expect(enqueued.map((job) => job.name)).not.toContain(JOB_NAMES.publishSongQueue)
  })

  it('sends the words, the song they name and the session, and no amount at all', async () => {
    orderGreeting.mockResolvedValue({
      status: 'accepted',
      actionId: 'a',
      details: { songRequestId, free: true },
    })
    await handleSongOrderGreeting(post(body()), { pool })
    const input = orderGreeting.mock.calls[0]?.[1] as Record<string, unknown>
    expect(input.greetingText).toBe(WORDS)
    expect(input.attachedToId).toBe(attachedToId)
    expect(input.sessionHash).toBe(SESSION_HASH)
    // What the greeting costs is the command's own read of the venue's price (D197), so the page
    // has no figure to send and none to be believed on.
    expect(Object.keys(input)).not.toContain('amountMinor')
    expect(Object.keys(input)).not.toContain('greetingMinor')
    expect(Object.keys(input)).not.toContain('tableId')
  })

  // A greeting read on its own is the same order with nothing named (D203): the key is left out
  // rather than sent as null, so the command's own `?? undefined` is what decides.
  it('leaves out the attachment where the guest named no song', async () => {
    orderGreeting.mockResolvedValue({
      status: 'accepted',
      actionId: 'a',
      details: { songRequestId, free: true },
    })
    const { attachedToId: _named, ...alone } = body()
    await handleSongOrderGreeting(post(alone), { pool })
    const input = orderGreeting.mock.calls[0]?.[1] as Record<string, unknown>
    expect(Object.keys(input)).not.toContain('attachedToId')
  })

  it('answers a given-away greeting with no payment handle at all', async () => {
    orderGreeting.mockResolvedValue({
      status: 'accepted',
      actionId: 'a',
      details: { songRequestId, free: true },
    })
    const response = await handleSongOrderGreeting(post(body()), { pool })
    expect(await response.json()).toEqual({ ok: true, songRequestId, payment: null })
  })

  // The limiter every guest write shares (#962), driven past its own figure: a money write must
  // not be the one endpoint that reaches the database without the room's budget being counted.
  it("counts the network's write budget, and refuses past it without calling the command", async () => {
    orderGreeting.mockResolvedValue({
      status: 'accepted',
      actionId: 'a',
      details: { songRequestId, free: true },
    })
    // The real limiter the endpoints share, so the figure under test is the one that runs.
    for (let i = 0; i < SONG_ASK_LIMITS.blockAfter + 1; i += 1) {
      songAsks.record('203.0.113.77')
    }
    const response = await handleSongOrderGreeting(
      new Request('https://restro.test/api/songs/order-greeting', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-forwarded-for': '203.0.113.77',
          cookie: cookie(),
        },
        body: JSON.stringify(body()),
      }),
      { pool },
    )
    expect(response.status).toBe(429)
    expect(await response.json()).toEqual({ ok: false, refusal: 'rate_limited' })
    expect(orderGreeting).not.toHaveBeenCalled()
  })

  // D189 point 1: the address the guest may leave for the provider's own confirmation of this
  // payment. The door carries it where there is one and leaves the key out where there is none, so
  // the command's own `?? null` is what decides, not a key the door invented.
  it("carries the guest's address where they left one, and no key at all where they did not", async () => {
    orderGreeting.mockResolvedValue({
      status: 'accepted',
      actionId: 'a',
      details: { songRequestId, free: false },
      paymentHandle: HANDLE,
    })
    await handleSongOrderGreeting(post(body({ receiptEmail: 'mira@example.test' })), { pool })
    const withOne = orderGreeting.mock.calls[0]?.[1] as Record<string, unknown>
    expect(withOne.receiptEmail).toBe('mira@example.test')

    orderGreeting.mockClear()
    await handleSongOrderGreeting(post(body()), { pool })
    const without = orderGreeting.mock.calls[0]?.[1] as Record<string, unknown>
    expect(Object.keys(without)).not.toContain('receiptEmail')
  })

  // The address is judged at the boundary, as the ask's is (D189 point 1a, #915): what the provider
  // would refuse never reaches a payment, and the greeting is not lost to it.
  it('refuses an address that is not one, without calling the command', async () => {
    const response = await handleSongOrderGreeting(post(body({ receiptEmail: 'mira@' })), { pool })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ ok: false, refusal: 'invalid_request' })
    expect(orderGreeting).not.toHaveBeenCalled()
  })

  // The schema stays strict with the address in it (#1066's own reason: a page cannot smuggle an
  // amount). An unknown key is still a body that is not one.
  it('refuses a key it does not know, the address notwithstanding', async () => {
    const response = await handleSongOrderGreeting(
      post(body({ receiptEmail: 'mira@example.test', greetingMinor: 1 })),
      { pool },
    )
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ ok: false, refusal: 'invalid_request' })
    expect(orderGreeting).not.toHaveBeenCalled()
  })

  // A song of somebody else's is a guess at an id, and the attachment's own refusal is what the
  // screen is told (D203): the door passes the code through and words nothing of its own.
  it('words the attachment’s own refusals for their screen', async () => {
    orderGreeting.mockResolvedValue({
      status: 'refused',
      actionId: null,
      code: 'attachment_not_yours',
    })
    const response = await handleSongOrderGreeting(post(body()), { pool })
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ ok: false, refusal: 'attachment_not_yours' })
    expect(enqueued).toEqual([])
  })

  it('words the cap on greetings waiting for their screen', async () => {
    orderGreeting.mockResolvedValue({
      status: 'refused',
      actionId: null,
      code: 'greeting_limit_reached',
    })
    const response = await handleSongOrderGreeting(post(body()), { pool })
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ ok: false, refusal: 'greeting_limit_reached' })
    expect(enqueued).toEqual([])
  })

  it('refuses a body that is not one, without calling the command', async () => {
    const response = await handleSongOrderGreeting(post(body({ greetingText: '' })), { pool })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ ok: false, refusal: 'invalid_request' })
    expect(orderGreeting).not.toHaveBeenCalled()
  })

  it('hands on what the button showed, and answers a changed price with both amounts (D222)', async () => {
    const change = { oldMinor: 500, newMinor: 700, currency: 'EUR' }
    orderGreeting.mockResolvedValue({
      status: 'refused',
      actionId: null,
      code: 'price_changed',
      details: change,
    })
    const response = await handleSongOrderGreeting(post(body({ seenMinor: 500 })), { pool })
    expect(orderGreeting.mock.calls[0]?.[1]).toMatchObject({ seenMinor: 500 })
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ ok: false, refusal: 'price_changed', change })
  })

  it('leaves a page that sends no amount to the command, and refuses one that is no amount', async () => {
    orderGreeting.mockResolvedValue({
      status: 'refused',
      actionId: null,
      code: 'page_outdated',
      details: {},
    })
    const response = await handleSongOrderGreeting(post(body()), { pool })
    expect(orderGreeting.mock.calls[0]?.[1]).toMatchObject({ seenMinor: undefined })
    expect(await response.json()).toEqual({ ok: false, refusal: 'page_outdated' })
    for (const seenMinor of [-1, 4.5, '500', null]) {
      const wrong = await handleSongOrderGreeting(post(body({ seenMinor })), { pool })
      expect(wrong.status).toBe(400)
    }
    expect(orderGreeting).toHaveBeenCalledTimes(1)
  })
})
