// @vitest-environment jsdom
// The song page reads a request for as long as its line can still change, and then stops (#1323).
// It also learns that the door has reopened, and repeats a search it had refused (#1325).

import { type SongGuestRequest, type SongsState, SongsStateSchema } from '@restro/shell'
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { searchSongsAction } from '@/music/actions'
import { useSongs } from './use-songs'

vi.mock('@/music/actions', () => ({ searchSongsAction: vi.fn() }))

const IDS = { organization: 'tn_0000000000000000000001', venue: 'vn_0000000000000000000001' }
const POLL_MS = 6_000
const CLOSED_MS = 30_000
const HOUR_MS = 3_600_000

function request(over: Partial<SongGuestRequest> = {}): SongGuestRequest {
  return {
    id: 'sq_0000000000000000000001',
    kind: 'song',
    title: 'Song',
    artist: 'Artist',
    isFree: false,
    ownFree: false,
    status: 'played',
    place: null,
    attachedToId: null,
    ahead: null,
    moneyState: 'held',
    moneyWasHeld: true,
    reason: null,
    amountMinor: 500,
    currency: 'EUR',
    canWithdraw: false,
    withdrawn: false,
    report: null,
    canReport: false,
    ...over,
  }
}

const FREE = { isFree: true, ownFree: true, moneyState: null, moneyWasHeld: false, amountMinor: 0 }

let mine: SongGuestRequest[] = []
let reads = 0
let door: SongsState['door'] = 'open'
let failing = false
const search = vi.mocked(searchSongsAction)
const REFUSED = { ok: false, refusal: 'not_open' } as const
const FOUND = {
  ok: true,
  answer: { songs: [{ providerRef: 'ref', title: 'Song', artist: 'Artist' }], narrowed: null },
} as unknown as Awaited<ReturnType<typeof searchSongsAction>>
let visibility: DocumentVisibilityState = 'visible'

function reply(): SongsState {
  return SongsStateSchema.parse({
    venueName: 'Venue',
    door,
    price: { requestMinor: 500, greetingMinor: null, currency: 'EUR' },
    greetings: false,
    freeGreetings: false,
    freeRequests: false,
    livePaid: [],
    showNames: false,
    releaseMinutes: 60,
    timeZone: 'Europe/Sofia',
    canPay: true,
    mine,
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  reads = 0
  door = 'open'
  failing = false
  search.mockReset()
  search.mockImplementation(async () => (door === 'open' ? FOUND : REFUSED))
  visibility = 'visible'
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      // The queue's published file is read too, and is not what is counted here.
      if (!url.startsWith('/api/songs?')) return new Response(null, { status: 404 })
      reads += 1
      if (failing) throw new Error('offline')
      return Response.json(reply())
    }),
  )
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(document, 'visibilityState')
})

/** One poll at a time: React holds an update until its `act` ends, so a long one would not read. */
async function pass(ms: number) {
  let left = ms
  do {
    const step = Math.min(left, POLL_MS)
    await act(() => vi.advanceTimersByTimeAsync(step))
    left -= step
  } while (left > 0)
}

async function open(...rows: SongGuestRequest[]) {
  mine = rows
  const { result } = renderHook(() => useSongs(IDS))
  await pass(0)
  expect(result.current.stage).toBe('ready')
  return result
}

describe('useSongs, reading the guest’s requests again', () => {
  it('shows the payment of a played song without a reload, and then stops', async () => {
    const result = await open(request())
    mine = [request({ moneyState: 'captured' })]
    await pass(POLL_MS)
    expect(result.current.state?.mine[0]?.moneyState).toBe('captured')
    const settled = reads
    await pass(HOUR_MS)
    expect(reads).toBe(settled)
  })

  it('puts a free song back to waiting when the DJ undoes the mark', async () => {
    const result = await open(request(FREE))
    mine = [request({ ...FREE, status: 'waiting' })]
    await pass(POLL_MS)
    expect(result.current.state?.mine[0]?.status).toBe('waiting')
    // Live again: read for as long as it takes.
    const before = reads
    await pass(100 * POLL_MS)
    expect(reads).toBe(before + 100)
  })

  it('gives up on a payment that never ends', async () => {
    await open(request())
    await pass(HOUR_MS)
    expect(reads).toBe(1 + 120)
  })

  it('does not read on a request that ended without a play', async () => {
    await open(request({ status: 'released', moneyState: 'released', reason: 'night_ended' }))
    await pass(HOUR_MS)
    expect(reads).toBe(1)
  })

  it('neither reads nor uses up the wait while the page is hidden', async () => {
    await open(request())
    visibility = 'hidden'
    await pass(HOUR_MS)
    expect(reads).toBe(1)
    visibility = 'visible'
    await pass(HOUR_MS)
    expect(reads).toBe(1 + 120)
  })
})

async function type(result: Awaited<ReturnType<typeof open>>, text: string) {
  act(() => result.current.setQuery(text))
  await pass(POLL_MS)
  // And once more for the search a read after the refusal asks for.
  await pass(POLL_MS)
}

/** The page goes away or comes back, and says so as a browser does. */
async function turn(to: DocumentVisibilityState) {
  visibility = to
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await pass(0)
}

describe('useSongs, a search while requests are off', () => {
  it('searches the same text once the door reopens, for a guest with no request', async () => {
    const result = await open()
    door = 'closed'
    await type(result, 'abba')
    expect(result.current.searchStatus).toBe('closed')
    door = 'open'
    await pass(CLOSED_MS)
    await pass(POLL_MS)
    expect(result.current.searchStatus).toBe('done')
    expect(result.current.hits).toHaveLength(1)
    expect(search).toHaveBeenCalledTimes(2)
    expect(search.mock.calls[1]?.[0]).toEqual(search.mock.calls[0]?.[0])
  })

  it('searches once and reads 40 times while the door stays closed', async () => {
    door = 'closed'
    const result = await open()
    await type(result, 'abba')
    await pass(HOUR_MS)
    expect(search).toHaveBeenCalledTimes(1)
    // The load, the read the refusal asks for, and the closed door's own.
    expect(reads).toBe(2 + 40)
    await pass(HOUR_MS)
    expect(reads).toBe(2 + 40)
  })

  it('counts a failed read towards the 40', async () => {
    door = 'closed'
    await open()
    failing = true
    await pass(HOUR_MS)
    expect(reads).toBe(1 + 40)
  })

  it('searches text refused at an open door twice in all', async () => {
    search.mockImplementation(async () => REFUSED)
    const result = await open()
    await type(result, 'abba')
    await pass(HOUR_MS)
    await turn('hidden')
    await turn('visible')
    await pass(HOUR_MS)
    expect(search).toHaveBeenCalledTimes(2)
    await type(result, 'abbas')
    await pass(HOUR_MS)
    expect(search).toHaveBeenCalledTimes(4)
  })

  it('allows the automatic search again after a read says the door is not open', async () => {
    search.mockImplementation(async () => REFUSED)
    const result = await open()
    await type(result, 'abba')
    expect(search).toHaveBeenCalledTimes(2)
    door = 'closed'
    await turn('visible')
    door = 'open'
    await pass(CLOSED_MS)
    await pass(POLL_MS)
    expect(search).toHaveBeenCalledTimes(3)
  })

  it('searches again where the open door is read before the refusal arrives', async () => {
    door = 'closed'
    const result = await open()
    let refuse = () => {}
    search.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          refuse = () => resolve(REFUSED)
        }),
    )
    await type(result, 'abba')
    door = 'open'
    await pass(CLOSED_MS)
    await act(async () => refuse())
    await pass(0)
    await pass(POLL_MS)
    expect(result.current.searchStatus).toBe('done')
    expect(search).toHaveBeenCalledTimes(2)
  })

  it('does not read a hidden page, and reads once on the way back', async () => {
    door = 'closed'
    await open()
    await turn('hidden')
    await pass(HOUR_MS)
    expect(reads).toBe(1)
    await turn('visible')
    expect(reads).toBe(2)
    await turn('hidden')
    await turn('visible')
    expect(reads).toBe(2)
  })

  it('gives the closed door its 40 reads back on the way back', async () => {
    door = 'closed'
    await open()
    await pass(HOUR_MS)
    await turn('visible')
    await pass(HOUR_MS)
    expect(reads).toBe(1 + 40 + 1 + 40)
  })

  it('does not refill the wait of their own requests on the way back', async () => {
    await open(request())
    await pass(HOUR_MS)
    await turn('visible')
    await pass(HOUR_MS)
    expect(reads).toBe(1 + 120 + 1)
  })

  it('does not add the closed door’s reads to those of a live request', async () => {
    door = 'closed'
    await open(request({ ...FREE, status: 'waiting' }))
    await pass(10 * CLOSED_MS)
    expect(reads).toBe(1 + (10 * CLOSED_MS) / POLL_MS)
  })

  it('does not read on where the venue takes no requests', async () => {
    door = 'off'
    await open()
    await pass(HOUR_MS)
    expect(reads).toBe(1)
  })
})

// A lost answer, then the other choice (issue 1209): the choice is part of what the guest sends, so
// a changed one is a new send. The server here answers as `askSongRequest` does: a known action id
// repeats its request, and a new one for a song this guest already asked for is refused.
describe('useSongs, a lost answer and then a changed choice', () => {
  const SONG = { providerRef: 'ref', title: 'Song', artist: 'Artist' }
  let sent: { actionId: string; free?: boolean }[] = []
  let lose = 1

  beforeEach(() => {
    sent = []
    lose = 1
    const reading = fetch
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/songs/withdraw') {
          mine = []
          return Response.json({ ok: true })
        }
        if (url !== '/api/songs/ask') return reading(url)
        const body = JSON.parse(String(init?.body))
        sent.push(body)
        const made = sent[0]?.actionId
        if (sent.length === 1) {
          mine = [request({ ...FREE, status: 'waiting', canWithdraw: true })]
        }
        if (lose > 0) {
          lose -= 1
          throw new Error('the answer was lost')
        }
        return body.actionId === made
          ? Response.json({
              ok: true,
              songRequestId: 'sq_0000000000000000000001',
              supported: true,
              withDj: false,
              payment: null,
            })
          : Response.json({ ok: false, refusal: 'already_supporting' }, { status: 409 })
      }),
    )
  })

  async function send(result: Awaited<ReturnType<typeof open>>, free: boolean) {
    await act(async () =>
      result.current.ask(free ? { free: true, seenMinor: 0 } : { seenMinor: 500 }),
    )
    await pass(0)
  }

  it.each([
    ['Free, then Pay', true],
    ['Pay, then Free', false],
  ])('%s: a new action id, and their first request is there to take back', async (_name, first) => {
    const result = await open()
    act(() => result.current.pick(SONG))
    await send(result, first)
    expect(result.current.refusal).toBe('unavailable')
    await send(result, !first)
    expect(sent[1]?.actionId).not.toBe(sent[0]?.actionId)
    expect(result.current.refusal).toBe('already_supporting')
    expect(result.current.state?.mine).toHaveLength(1)
    expect(result.current.state?.mine[0]?.canWithdraw).toBe(true)
    await act(async () => result.current.withdraw('sq_0000000000000000000001'))
    await pass(0)
    expect(result.current.state?.mine).toHaveLength(0)
  })

  it('keeps the action id while the choice is the same, over a second lost answer too', async () => {
    lose = 2
    const result = await open()
    act(() => result.current.pick(SONG))
    await send(result, true)
    await send(result, true)
    await send(result, true)
    expect(new Set(sent.map((body) => body.actionId)).size).toBe(1)
    expect(result.current.refusal).toBeNull()
  })
})

// Greeting words changed after a lost answer (issue 1422). The server here answers as
// `orderSongGreeting` does: a known action id repeats its order with no handle, whatever the words
// say, and a new one makes an order with a handle of its own.
describe('useSongs, a greeting sent again after a lost answer', () => {
  let sent: { actionId: string; greetingText: string; attachedToId?: string }[] = []
  let lose = 1

  beforeEach(() => {
    sent = []
    lose = 1
    sessionStorage.clear()
    const orders = new Map<string, string>()
    const reading = fetch
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url !== '/api/songs/order-greeting') return reading(url)
        const body = JSON.parse(String(init?.body))
        sent.push(body)
        const repeated = orders.has(body.actionId)
        if (!repeated) orders.set(body.actionId, `sq_000000000000000000000${orders.size + 1}`)
        if (lose > 0) {
          lose -= 1
          throw new Error('the answer was lost')
        }
        return Response.json({
          ok: true,
          songRequestId: orders.get(body.actionId),
          payment: repeated ? null : { handle: 'B'.repeat(22) },
        })
      }),
    )
  })

  async function order(result: Awaited<ReturnType<typeof open>>, words: string) {
    act(() => result.current.setGreetingWords(words))
    await act(async () => result.current.orderGreeting(null, 400))
    await pass(0)
  }

  it('sends changed words under a new action id, and keeps the card step of that order alone', async () => {
    const written = vi.spyOn(Storage.prototype, 'setItem')
    const result = await open()
    await order(result, 'Old words')
    expect(result.current.refusal).toBe('unavailable')
    await order(result, 'New words')
    expect(sent[1]?.actionId).not.toBe(sent[0]?.actionId)
    expect(sent[1]?.greetingText).toBe('New words')
    const kept = written.mock.calls.filter(([key]) => key === `restro.songs.payment.${IDS.venue}`)
    expect(kept.length).toBeGreaterThan(0)
    for (const [, value] of kept) expect(value).toContain('sq_0000000000000000000002')
    written.mockRestore()
  })

  it('keeps the action id while the words are the same, spaces at the ends aside', async () => {
    lose = 2
    const result = await open()
    await order(result, 'Same words')
    await order(result, 'Same words ')
    await order(result, 'Same words')
    expect(new Set(sent.map((body) => body.actionId)).size).toBe(1)
    expect(result.current.refusal).toBeNull()
  })
})

// What makes a send a new one (issue 1422). Every send's answer is lost, so the id is what is read.
describe('useSongs, the action id of a send', () => {
  const SONG = { providerRef: 'ref', title: 'Song', artist: 'Artist' }
  let sent: { url: string; actionId: string }[] = []

  beforeEach(() => {
    sent = []
    const reading = fetch
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method !== 'POST') return reading(url)
        sent.push({ url, ...JSON.parse(String(init.body)) })
        throw new Error('the answer was lost')
      }),
    )
  })

  async function greet(result: Awaited<ReturnType<typeof open>>, attached: string | null) {
    act(() => result.current.setGreetingWords('Words'))
    await act(async () => result.current.orderGreeting(attached, 400))
    await pass(0)
  }

  it('is new for another attached song, "none" included, and kept for the same one', async () => {
    const result = await open()
    await greet(result, 'sq_0000000000000000000001')
    await greet(result, 'sq_0000000000000000000002')
    await greet(result, null)
    await greet(result, null)
    const ids = sent.map((body) => body.actionId)
    expect(new Set(ids.slice(0, 3)).size).toBe(3)
    expect(ids[3]).toBe(ids[2])
  })

  it('is new for a song asked after a greeting, with no other song picked between', async () => {
    const result = await open()
    act(() => result.current.pick(SONG))
    await greet(result, null)
    await act(async () => result.current.ask({ seenMinor: 500 }))
    await pass(0)
    expect(sent.map((body) => body.url)).toEqual(['/api/songs/order-greeting', '/api/songs/ask'])
    expect(sent[1]?.actionId).not.toBe(sent[0]?.actionId)
  })
})

// One read of the state at a time (issue 1422): each read with no cookie is answered with a new one.
describe('useSongs, a slow first read', () => {
  const SONG = { providerRef: 'ref', title: 'Song', artist: 'Artist' }
  /** Answers each read held back, oldest first. */
  let answer: (() => void)[] = []
  let posts = 0

  beforeEach(() => {
    answer = []
    posts = 0
    mine = []
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (init?.method === 'POST') posts += 1
        if (!url.startsWith('/api/songs?')) {
          return Promise.resolve(new Response(null, { status: 404 }))
        }
        return new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
          answer.push(() => resolve(Response.json(reply())))
        })
      }),
    )
  })

  const mount = (venue: string) => renderHook(() => useSongs({ ...IDS, venue }))
  const answerNext = async () => {
    await act(async () => answer.shift()?.())
    await pass(0)
  }

  it('starts no second read while the first is unanswered, the page left and opened again', async () => {
    const venue = 'vn_0000000000000000000002'
    const first = mount(venue)
    await pass(0)
    first.unmount()
    const again = mount(venue)
    await pass(0)
    expect(answer).toHaveLength(1)
    // And nothing is sent before a read has answered this page.
    act(() => again.result.current.pick(SONG))
    act(() => again.result.current.setGreetingWords('Words'))
    await act(async () => again.result.current.ask({ seenMinor: 500 }))
    await act(async () => again.result.current.orderGreeting(null, 400))
    await act(async () => again.result.current.support('sq_0000000000000000000001', 500))
    expect(posts).toBe(0)
    await answerNext()
    expect(answer).toHaveLength(1)
    await answerNext()
    expect(again.result.current.stage).toBe('ready')
    again.unmount()
  })

  it('gives up on a read that hangs, and lets the next one run', async () => {
    const venue = 'vn_0000000000000000000003'
    const first = mount(venue)
    await pass(0)
    first.unmount()
    const again = mount(venue)
    await pass(0)
    answer.shift()
    await pass(10_000)
    expect(answer).toHaveLength(1)
    await answerNext()
    expect(again.result.current.stage).toBe('ready')
    again.unmount()
  })
})

// A price that changed after the page read it (D222 point 6): the answer carries both amounts and
// no sentence, and the next send names the new one.
describe('useSongs, a changed price', () => {
  const SONG = { providerRef: 'ref', title: 'Song', artist: 'Artist' }
  const WAITING = 'sq_0000000000000000000009'
  const CHANGE = { oldMinor: 500, newMinor: 700, currency: 'EUR' }
  let sent: { url: string; seenMinor: number; actionId: string }[] = []
  let answers: (() => Response)[] = []
  const changed =
    (change = CHANGE) =>
    () =>
      Response.json({ ok: false, refusal: 'price_changed', change }, { status: 409 })
  const taken = () =>
    Response.json({
      ok: true,
      songRequestId: 'sq_0000000000000000000001',
      supported: false,
      withDj: false,
      payment: null,
    })

  beforeEach(() => {
    sent = []
    answers = []
    sessionStorage.clear()
    const reading = fetch
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method !== 'POST') return reading(url)
        sent.push({ url, ...JSON.parse(String(init.body)) })
        const answer = answers.shift()
        if (answer === undefined) throw new Error('the answer was lost')
        return answer()
      }),
    )
  })

  async function run(send: () => void) {
    await act(async () => send())
    await pass(0)
  }

  it('asks with both amounts, keeps the song, and closes once the new price was taken', async () => {
    answers = [changed(), changed({ ...CHANGE, oldMinor: 700, newMinor: 800 }), taken]
    const result = await open()
    act(() => result.current.pick(SONG))
    await run(() => result.current.ask({ seenMinor: 500 }))
    expect(result.current.priceChange).toEqual({ ...CHANGE, send: 'ask', songRequestId: null })
    expect(result.current.refusal).toBeNull()
    expect(result.current.picked).toEqual(SONG)
    await run(() => result.current.ask({ seenMinor: 700 }))
    expect(result.current.priceChange).toMatchObject({ oldMinor: 700, newMinor: 800 })
    await run(() => result.current.ask({ seenMinor: 800 }))
    expect(result.current.priceChange).toBeNull()
    expect(sent.map((body) => body.seenMinor)).toEqual([500, 700, 800])
  })

  it('reads the price again, so the form behind the question is right too', async () => {
    answers = [changed()]
    const result = await open()
    act(() => result.current.pick(SONG))
    const before = reads
    await run(() => result.current.ask({ seenMinor: 500 }))
    expect(reads).toBe(before + 1)
  })

  it('keeps the greeting’s words, and steps back with nothing sent', async () => {
    answers = [changed({ ...CHANGE, oldMinor: 400, newMinor: 600 })]
    const result = await open()
    act(() => result.current.setGreetingWords('Happy birthday'))
    await run(() => result.current.orderGreeting(null, 400))
    expect(result.current.priceChange).toMatchObject({ send: 'greeting', newMinor: 600 })
    act(() => result.current.stepBack())
    expect(result.current.priceChange).toBeNull()
    expect(result.current.greetingWords).toBe('Happy birthday')
    expect(sent).toHaveLength(1)
  })

  it('asks about a join on that request', async () => {
    answers = [changed()]
    const result = await open()
    await run(() => result.current.support(WAITING, 500))
    expect(result.current.priceChange).toEqual({
      ...CHANGE,
      send: 'support',
      songRequestId: WAITING,
    })
  })

  it('keeps the question over a lost confirmation, and sends that one again as the same', async () => {
    answers = [changed()]
    const result = await open()
    act(() => result.current.pick(SONG))
    await run(() => result.current.ask({ seenMinor: 500 }))
    await run(() => result.current.ask({ seenMinor: 700 }))
    expect(result.current.refusal).toBe('unavailable')
    expect(result.current.priceChange).toMatchObject({ newMinor: 700 })
    answers = [taken]
    await run(() => result.current.ask({ seenMinor: 700 }))
    expect(sent[2]?.actionId).toBe(sent[1]?.actionId)
    expect(result.current.priceChange).toBeNull()
  })

  it('is closed by another song, and by another send', async () => {
    answers = [changed(), changed()]
    const result = await open()
    act(() => result.current.pick(SONG))
    await run(() => result.current.ask({ seenMinor: 500 }))
    act(() => result.current.pick({ ...SONG, providerRef: 'other' }))
    expect(result.current.priceChange).toBeNull()
    await run(() => result.current.ask({ seenMinor: 500 }))
    expect(result.current.priceChange).not.toBeNull()
    await run(() => result.current.support(WAITING, 500))
    expect(result.current.priceChange).toBeNull()
  })
})
