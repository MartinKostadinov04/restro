// `POST /api/songs/support` (#528): the one thing this endpoint owes that nothing else can prove —
// **the room's queue file is queued in the `song_supports` row's own transaction.**
//
// #525 built `q/<venue id>.json` and the rule that goes with it: every write that moves the queue
// queues `publish-song-queue` in its own transaction (the outbox of #592). The file carries each
// request's `supporters` count and is written in queue order (D193; the keys are
// `queueOrder()`'s own docstring), so a second ask changes it, and one that did not queue the job
// would leave five hundred phones reading a stale list.
// `supportSong` had no web caller until this ticket, so there was nothing for #525 to wire.
//
// The command itself is proved on a real Postgres (`packages/core/src/service/songs/popularity.test.ts`);
// here the command is a stub, so what is held is only the door's own half: the jobs it hands
// `applyService` to queue, and that a refusal is worded for the guest's screen.
import { JOB_NAMES, newId } from '@restro/core'
import type { QueueExecutor } from '@restro/core/service'
import type { DbPool } from '@restro/db'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const supportSong = vi.fn()

vi.mock('@restro/core/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@restro/core/service')>()),
  supportSong: (...args: unknown[]) => supportSong(...args),
}))

const enqueued: { name: string; data: unknown; db: unknown }[] = []

vi.mock('../jobs', () => ({
  enqueueJobIn: async (db: unknown, name: string, data: unknown) => {
    enqueued.push({ db, name, data })
    return 'job-1'
  },
}))

const { handleSongSupport } = await import('./guest-api')

const tenantId = newId('tn')
const venueId = newId('vn')
const songRequestId = newId('sq')
const paymentId = newId('py')
const pool = {} as DbPool

const body = (over: Record<string, unknown> = {}) => ({
  organization: tenantId,
  venue: venueId,
  actionId: crypto.randomUUID(),
  songRequestId,
  ...over,
})

function post(input: Record<string, unknown>): Request {
  return new Request('https://restro.test/api/songs/support', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.9' },
    body: JSON.stringify(input),
  })
}

/** What `applyService` would hand the door's `queueJobs`, with one payment step owed. */
async function runQueueJobs(): Promise<void> {
  const input = supportSong.mock.calls[0]?.[1] as {
    queueJobs: (result: unknown, queue: QueueExecutor, owed: unknown) => Promise<void>
  }
  const queue = { executeSql: async () => ({ rows: [] }) } as unknown as QueueExecutor
  await input.queueJobs({ status: 'accepted' }, queue, {
    guestEmails: [],
    paymentSteps: [{ tenantId, venueId, paymentId }],
  })
}

describe('POST /api/songs/support (#528)', () => {
  beforeEach(() => {
    supportSong.mockReset()
    enqueued.length = 0
  })

  it("queues the venue's queue file and the hold in the `song_supports` row's own transaction", async () => {
    supportSong.mockResolvedValue({
      status: 'accepted',
      actionId: 'a',
      details: { songRequestId, supporters: 2, supported: true, free: false },
      paymentHandle: 'AAAAAAAAAAAAAAAAAAAAAA',
    })
    const response = await handleSongSupport(post(body()), { pool })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      ok: true,
      songRequestId,
      payment: { handle: 'AAAAAAAAAAAAAAAAAAAAAA' },
    })

    await runQueueJobs()
    // Both, in this order: the hold the worker owes, then the file the whole room reads.
    expect(enqueued.map((job) => job.name)).toEqual([
      JOB_NAMES.paymentPrepare,
      JOB_NAMES.publishSongQueue,
    ])
    expect(enqueued[1]?.data).toEqual({ tenantId, venueId })
    // Both ride in the write's own transaction (the outbox, #592), never on a pool of their own.
    expect(new Set(enqueued.map((job) => job.db)).size).toBe(1)
  })

  it('sends no amount and no table: the request and his own name, and nothing else', async () => {
    supportSong.mockResolvedValue({
      status: 'accepted',
      actionId: 'a',
      details: { songRequestId, supporters: 2, supported: true, free: true },
    })
    await handleSongSupport(post(body({ guestName: 'Ana' })), { pool })
    const input = supportSong.mock.calls[0]?.[1] as Record<string, unknown>
    expect(input.songRequestId).toBe(songRequestId)
    expect(input.guestName).toBe('Ana')
    expect(Object.keys(input)).not.toContain('amountMinor')
    expect(Object.keys(input)).not.toContain('tableId')
  })

  it('answers a free request with no payment handle at all', async () => {
    supportSong.mockResolvedValue({
      status: 'accepted',
      actionId: 'a',
      details: { songRequestId, supporters: 2, supported: true, free: true },
    })
    const response = await handleSongSupport(post(body()), { pool })
    expect(await response.json()).toEqual({ ok: true, songRequestId, payment: null })
  })

  it('words a second ask from the same guest for their screen, and queues nothing', async () => {
    supportSong.mockResolvedValue({ status: 'refused', actionId: null, code: 'already_supporting' })
    const response = await handleSongSupport(post(body()), { pool })
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ ok: false, refusal: 'already_supporting' })
    // A refusal never reaches `queueJobs` (the engine does not call it), so nothing was queued.
    expect(enqueued).toEqual([])
  })

  it("words a request the venue no longer holds as one that is over, never as 'unavailable'", async () => {
    supportSong.mockResolvedValue({ status: 'refused', actionId: null, code: 'request_missing' })
    const response = await handleSongSupport(post(body()), { pool })
    expect(await response.json()).toEqual({ ok: false, refusal: 'request_settled' })
  })

  it('refuses a body that is not one, without calling the command', async () => {
    const response = await handleSongSupport(post(body({ songRequestId: 'nope' })), { pool })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ ok: false, refusal: 'invalid_request' })
    expect(supportSong).not.toHaveBeenCalled()
  })

  it('hands on what the button showed, and answers a changed price with both amounts (D222)', async () => {
    const change = { oldMinor: 500, newMinor: 700, currency: 'EUR' }
    supportSong.mockResolvedValue({
      status: 'refused',
      actionId: null,
      code: 'price_changed',
      details: change,
    })
    const response = await handleSongSupport(post(body({ seenMinor: 500 })), { pool })
    expect(supportSong.mock.calls[0]?.[1]).toMatchObject({ seenMinor: 500 })
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ ok: false, refusal: 'price_changed', change })
  })

  it('leaves a page that sends no amount to the command, and refuses one that is no amount', async () => {
    supportSong.mockResolvedValue({
      status: 'refused',
      actionId: null,
      code: 'page_outdated',
      details: {},
    })
    const response = await handleSongSupport(post(body()), { pool })
    expect(supportSong.mock.calls[0]?.[1]).toMatchObject({ seenMinor: undefined })
    expect(await response.json()).toEqual({ ok: false, refusal: 'page_outdated' })
    for (const seenMinor of [-1, 4.5, '500', null]) {
      const wrong = await handleSongSupport(post(body({ seenMinor })), { pool })
      expect(wrong.status).toBe(400)
    }
    expect(supportSong).toHaveBeenCalledTimes(1)
  })
})
