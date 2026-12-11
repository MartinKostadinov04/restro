// `POST /api/songs/buy-greeting` (D200, #1065 point 2): the words a guest sends from the offer the
// tap's answer carried, to go with a song the DJ already has.
//
// What this door owes, and nothing else can prove:
//
// - **the network's write budget is counted before the command is reached.** Every other guest
//   write goes through `songAsks`, and a money write that skipped it would be the one endpoint a
//   room could hammer. The limiter here is the real `VolumeLimiter` the endpoints share, driven
//   past its own figure (`SONG_ASK_LIMITS`), so this is the budget that actually runs;
// - **the guest is the server's own cookie** (D165, D170): no session, no words;
// - **no amount is sent**, because the venue's price is the command's own read when it runs (D197);
// - **the hold's first step rides in the write's own transaction** (the outbox, #592) and the
//   room's queue file is not re-published: this send moves nothing the file carries.
//
// The command itself is proved on a real Postgres
// (`packages/core/src/service/songs/with-dj-backing.test.ts`); here it is a stub, so what is held
// is the door's own half.
import { createHash } from 'node:crypto'

import { JOB_NAMES, newId } from '@restro/core'
import type { QueueExecutor } from '@restro/core/service'
import type { DbPool } from '@restro/db'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const buyBackingGreeting = vi.fn()

vi.mock('@restro/core/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@restro/core/service')>()),
  buyBackingGreeting: (...args: unknown[]) => buyBackingGreeting(...args),
}))

const enqueued: { name: string; data: unknown; db: unknown }[] = []

vi.mock('../jobs', () => ({
  enqueueJobIn: async (db: unknown, name: string, data: unknown) => {
    enqueued.push({ db, name, data })
    return 'job-1'
  },
}))

const { handleSongBuyGreeting, SONG_ASK_LIMITS, songAsks } = await import('./guest-api')
const { songSessionCookieName } = await import('./guest-session')

const tenantId = newId('tn')
const venueId = newId('vn')
const songRequestId = newId('sq')
const paymentId = newId('py')
const pool = {} as DbPool
const HANDLE = 'AAAAAAAAAAAAAAAAAAAAAA'
const WORDS = 'Happy birthday, Mira'

const body = (over: Record<string, unknown> = {}) => ({
  organization: tenantId,
  venue: venueId,
  actionId: crypto.randomUUID(),
  songRequestId,
  greetingText: WORDS,
  ...over,
})

/** The cookie the guest's phone already has from the tap that recorded their backing. */
const TOKEN = 'a'.repeat(43)
/** What the platform keeps of that cookie, and all it ever keeps (D165). */
const SESSION_HASH = createHash('sha256').update(TOKEN).digest('hex')
const cookie = () => `${songSessionCookieName(venueId)}=${TOKEN}`

function post(input: Record<string, unknown>, options: { readonly signedIn?: boolean } = {}) {
  return new Request('https://restro.test/api/songs/buy-greeting', {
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
  const input = buyBackingGreeting.mock.calls[0]?.[1] as {
    queueJobs: (result: unknown, queue: QueueExecutor, owed: unknown) => Promise<void>
  }
  const queue = { executeSql: async () => ({ rows: [] }) } as unknown as QueueExecutor
  await input.queueJobs({ status: 'accepted' }, queue, {
    guestEmails: [],
    paymentSteps: [{ tenantId, venueId, paymentId }],
  })
}

describe('POST /api/songs/buy-greeting (#1065 point 2)', () => {
  beforeEach(() => {
    buyBackingGreeting.mockReset()
    enqueued.length = 0
  })

  it("queues the greeting's hold in the write's own transaction, and not the room's queue file", async () => {
    buyBackingGreeting.mockResolvedValue({
      status: 'accepted',
      actionId: 'a',
      details: { songRequestId, free: false, greetingState: 'waiting' },
      paymentHandle: HANDLE,
    })
    const response = await handleSongBuyGreeting(post(body()), { pool })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, payment: { handle: HANDLE } })

    await runQueueJobs()
    // The hold alone: the file carries no greeting of anybody's, and the song kept its block, its
    // place and its count, so nothing the room reads changed.
    expect(enqueued.map((job) => job.name)).toEqual([JOB_NAMES.paymentPrepare])
    expect(enqueued.map((job) => job.name)).not.toContain(JOB_NAMES.publishSongQueue)
  })

  it('sends the request, the session and the words, and no amount at all', async () => {
    buyBackingGreeting.mockResolvedValue({
      status: 'accepted',
      actionId: 'a',
      details: { songRequestId, free: true, greetingState: 'waiting' },
    })
    await handleSongBuyGreeting(post(body()), { pool })
    const input = buyBackingGreeting.mock.calls[0]?.[1] as Record<string, unknown>
    expect(input.songRequestId).toBe(songRequestId)
    expect(input.greetingText).toBe(WORDS)
    expect(input.sessionHash).toBe(SESSION_HASH)
    // What the greeting costs is the command's own read of the venue's price (D197), so the page
    // has no figure to send and none to be believed on.
    expect(Object.keys(input)).not.toContain('amountMinor')
    expect(Object.keys(input)).not.toContain('greetingMinor')
    expect(Object.keys(input)).not.toContain('tableId')
  })

  it('answers a given-away greeting with no payment handle at all', async () => {
    buyBackingGreeting.mockResolvedValue({
      status: 'accepted',
      actionId: 'a',
      details: { songRequestId, free: true, greetingState: 'waiting' },
    })
    const response = await handleSongBuyGreeting(post(body()), { pool })
    expect(await response.json()).toEqual({ ok: true, payment: null })
  })

  // The limiter every guest write shares (#962), driven past its own figure: a money write must
  // not be the one endpoint that reaches the database without the room's budget being counted.
  it("counts the network's write budget, and refuses past it without calling the command", async () => {
    buyBackingGreeting.mockResolvedValue({
      status: 'accepted',
      actionId: 'a',
      details: { songRequestId, free: true, greetingState: 'waiting' },
    })
    // The real limiter the endpoints share, so the figure under test is the one that runs.
    for (let i = 0; i < SONG_ASK_LIMITS.blockAfter + 1; i += 1) {
      songAsks.record('203.0.113.77')
    }
    const response = await handleSongBuyGreeting(
      new Request('https://restro.test/api/songs/buy-greeting', {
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
    expect(buyBackingGreeting).not.toHaveBeenCalled()
  })

  // D189 point 1: the address the guest may leave for the provider's own confirmation of this
  // payment. The door carries it where there is one and leaves the key out where there is none, so
  // the command's own `?? null` is what decides, not a key the door invented.
  it("carries the guest's address where they left one, and no key at all where they did not", async () => {
    buyBackingGreeting.mockResolvedValue({
      status: 'accepted',
      actionId: 'a',
      details: { songRequestId, free: false, greetingState: 'waiting' },
      paymentHandle: HANDLE,
    })
    await handleSongBuyGreeting(post(body({ receiptEmail: 'mira@example.test' })), { pool })
    const withOne = buyBackingGreeting.mock.calls[0]?.[1] as Record<string, unknown>
    expect(withOne.receiptEmail).toBe('mira@example.test')

    buyBackingGreeting.mockClear()
    await handleSongBuyGreeting(post(body()), { pool })
    const without = buyBackingGreeting.mock.calls[0]?.[1] as Record<string, unknown>
    expect(Object.keys(without)).not.toContain('receiptEmail')
  })

  // The address is judged at the boundary, as the ask's is (D189 point 1a, #915): what the provider
  // would refuse never reaches a payment, and the greeting is not lost to it.
  it('refuses an address that is not one, without calling the command', async () => {
    const response = await handleSongBuyGreeting(post(body({ receiptEmail: 'mira@' })), { pool })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ ok: false, refusal: 'invalid_request' })
    expect(buyBackingGreeting).not.toHaveBeenCalled()
  })

  // The schema stays strict with the address in it (#1066's own reason: a page cannot smuggle an
  // amount). An unknown key is still a body that is not one.
  it('refuses a key it does not know, the address notwithstanding', async () => {
    const response = await handleSongBuyGreeting(
      post(body({ receiptEmail: 'mira@example.test', greetingMinor: 1 })),
      { pool },
    )
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ ok: false, refusal: 'invalid_request' })
    expect(buyBackingGreeting).not.toHaveBeenCalled()
  })

  it('refuses a guest with no session of their own, without calling the command', async () => {
    const response = await handleSongBuyGreeting(post(body(), { signedIn: false }), { pool })
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ ok: false, refusal: 'request_settled' })
    expect(buyBackingGreeting).not.toHaveBeenCalled()
  })

  it('refuses a body that is not one, without calling the command', async () => {
    const response = await handleSongBuyGreeting(post(body({ greetingText: '' })), { pool })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ ok: false, refusal: 'invalid_request' })
    expect(buyBackingGreeting).not.toHaveBeenCalled()
  })

  it('words a second greeting on the same backing for their screen', async () => {
    buyBackingGreeting.mockResolvedValue({
      status: 'refused',
      actionId: null,
      code: 'greeting_unanswered',
    })
    const response = await handleSongBuyGreeting(post(body()), { pool })
    expect(response.status).toBe(409)
    // No words of its own on the guest's screen yet, so the generic one: the screen never offers a
    // second greeting, and the wording owner has not been asked for a line nobody can reach.
    expect(await response.json()).toEqual({ ok: false, refusal: 'unavailable' })
    expect(enqueued).toEqual([])
  })
})
