// @vitest-environment jsdom
// What an open venue screen does while a publish runs (#1203): it asks the publisher's small state
// instead of reloading the page every 3 seconds, slows down after a minute, stays quiet in a hidden
// tab, refreshes the page only when the answer differs from the page's data, and never because an
// ask got no answer (RR-88). The server is a plain object; "refreshing" copies it into the page.
import { act, fireEvent, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { PublisherState, PublishRunView } from '@/server/publish/view'
import { renderWithIntl } from '@/test-utils'
import {
  PublisherProvider,
  PublisherStateSync,
  PublishOutcome,
  usePublisherContext,
} from './publisher-context'
import { VENUE_ID } from './test-view'
import { WATCH_FAST_FOR_MS, WATCH_FAST_MS, WATCH_SLOW_MS } from './use-publisher-watch'

const actions = vi.hoisted(() => ({
  publishNowAction: vi.fn(),
  approveHeldAction: vi.fn(),
  rejectHeldAction: vi.fn(),
}))
vi.mock('@/server/publish/actions', () => actions)

const world = vi.hoisted(() => ({
  /** What the database holds. */
  server: { lastRun: null, busy: null } as unknown as PublisherState,
  /** Copies the database into the page, as a refreshed page would. */
  render: () => {},
  refresh: vi.fn(),
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({
    refresh: () => {
      world.refresh()
      world.render()
    },
  }),
}))

const run = (
  id: string,
  state: PublishRunView['state'] = 'published',
  version = 3,
): PublishRunView => ({
  id,
  state,
  version: state === 'published' || state === 'unchanged' ? version : null,
  refusal: null,
})
const STATE_A: PublisherState = { lastRun: run('jr_a', 'published', 2), busy: null }
const STATE_A_BUSY: PublisherState = { lastRun: run('jr_a', 'published', 2), busy: 'publish' }
const ENDED: PublisherState = { lastRun: run('jr_b', 'published', 3), busy: null }

/** The asks the tab made, and what the next one is answered with. */
const asks = { urls: [] as string[], answer: () => Promise.resolve(Response.json(world.server)) }

function Buttons() {
  const publisher = usePublisherContext()
  return (
    <>
      <button type="button" data-testid="press-publish" onClick={() => publisher.publish()} />
      <button
        type="button"
        data-testid="press-approve"
        onClick={() => publisher.approve('sn_held')}
      />
      <button
        type="button"
        data-testid="press-reject"
        onClick={() => publisher.reject('sn_held')}
      />
    </>
  )
}

/** The venue page: the publisher with the page's data, which a refresh re-reads from the server. */
function Page({ first }: { first: PublisherState }) {
  const [page, setPage] = useState(first)
  world.render = () => setPage(world.server)
  return (
    <PublisherProvider venueId={VENUE_ID}>
      <PublisherStateSync state={page} />
      <Buttons />
      <PublishOutcome />
    </PublisherProvider>
  )
}

async function pass(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

async function press(id: 'press-publish' | 'press-approve' | 'press-reject') {
  await act(async () => {
    fireEvent.click(screen.getByTestId(id))
    await vi.advanceTimersByTimeAsync(0)
  })
}

/** The page is drawn with what it holds; the database holds `server`. */
function open(first: PublisherState, server: PublisherState = first) {
  world.server = server
  return renderWithIntl(<Page first={first} />)
}

let visibility: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.useFakeTimers()
  world.refresh.mockReset()
  asks.urls = []
  asks.answer = () => Promise.resolve(Response.json(world.server))
  for (const action of Object.values(actions)) action.mockReset()
  // The action queues the job and, as a server action revalidating the page does, the page is
  // drawn again with the job waiting.
  const queued = async () => {
    world.server = { ...world.server, busy: 'publish' }
    world.render()
    return { ok: true, queued: true }
  }
  actions.publishNowAction.mockImplementation(queued)
  actions.approveHeldAction.mockImplementation(queued)
  actions.rejectHeldAction.mockResolvedValue({ ok: true })
  visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (!String(url).includes('/publisher')) return new Response('{}')
      asks.urls.push(String(url))
      return asks.answer()
    }),
  )
})
afterEach(() => {
  visibility.mockRestore()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('a publish that never ends (the worker is stopped)', () => {
  it('in a visible tab, for an hour: no page refresh at all, and a few asks', async () => {
    open(STATE_A_BUSY)
    await pass(60 * 60 * 1000)
    expect(world.refresh).not.toHaveBeenCalled()
    // 20 in the first minute, then one every 30 seconds: 138. The old reload made 1200 refreshes.
    expect(asks.urls.length).toBeGreaterThan(100)
    expect(asks.urls.length).toBeLessThanOrEqual(150)
    expect(asks.urls[0]).toBe(`/api/venues/${VENUE_ID}/publisher`)
  })

  it('asks every 3 seconds for the first minute, then every 30 seconds', async () => {
    open(STATE_A_BUSY)
    await pass(WATCH_FAST_MS - 1)
    expect(asks.urls).toHaveLength(0)
    await pass(1)
    expect(asks.urls).toHaveLength(1)
    await pass(WATCH_FAST_FOR_MS - WATCH_FAST_MS)
    expect(asks.urls).toHaveLength(WATCH_FAST_FOR_MS / WATCH_FAST_MS)
    await pass(WATCH_SLOW_MS - 1)
    expect(asks.urls).toHaveLength(WATCH_FAST_FOR_MS / WATCH_FAST_MS)
    await pass(1)
    expect(asks.urls).toHaveLength(WATCH_FAST_FOR_MS / WATCH_FAST_MS + 1)
  })

  it('in a hidden tab asks nothing, and asks at once when the tab is shown again', async () => {
    visibility.mockReturnValue('hidden')
    open(STATE_A_BUSY)
    await pass(60 * 60 * 1000)
    expect(asks.urls).toHaveLength(0)
    expect(world.refresh).not.toHaveBeenCalled()

    visibility.mockReturnValue('visible')
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(asks.urls).toHaveLength(1)
    expect(world.refresh).not.toHaveBeenCalled()
  })

  it('goes quiet when the tab is hidden in the middle of it', async () => {
    open(STATE_A_BUSY)
    await pass(10_000)
    const before = asks.urls.length
    visibility.mockReturnValue('hidden')
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(0)
    })
    await pass(10 * 60 * 1000)
    expect(asks.urls).toHaveLength(before)
  })

  it('never has two asks out at once', async () => {
    let open_ = 0
    let most = 0
    asks.answer = () =>
      new Promise<Response>((resolve) => {
        open_ += 1
        most = Math.max(most, open_)
        setTimeout(() => {
          open_ -= 1
          resolve(Response.json(world.server))
        }, 7000)
      })
    open(STATE_A_BUSY)
    await pass(5 * 60 * 1000)
    expect(most).toBe(1)
    expect(asks.urls.length).toBeGreaterThan(5)
  })

  it('a new press starts the fast minute again', async () => {
    open(STATE_A_BUSY)
    await pass(5 * 60 * 1000)
    const slow = asks.urls.length
    await pass(WATCH_SLOW_MS)
    expect(asks.urls).toHaveLength(slow + 1)
    await press('press-publish')
    const before = asks.urls.length
    await pass(30_000)
    expect(asks.urls.length - before).toBeGreaterThanOrEqual(9)
  })
})

describe('a publish that ends', () => {
  it('refreshes the page once, and the outcome is worded from the page', async () => {
    open(STATE_A)
    await press('press-publish')
    // Queued: the page already shows it as waiting (the action's own re-render).
    await pass(WATCH_FAST_MS * 2)
    expect(asks.urls).toHaveLength(2)
    expect(world.refresh).not.toHaveBeenCalled()
    expect(screen.queryByTestId('publish-outcome')).toBeNull()

    world.server = ENDED
    await pass(WATCH_FAST_MS)
    expect(world.refresh).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('publish-outcome-title').textContent).toBe('Version 3 is live')
    // Nothing is busy any more: no more asks, no more refreshes.
    const asked = asks.urls.length
    await pass(10 * 60 * 1000)
    expect(asks.urls).toHaveLength(asked)
    expect(world.refresh).toHaveBeenCalledTimes(1)
  })

  it('does the same for Approve', async () => {
    open(STATE_A)
    await press('press-approve')
    await pass(WATCH_FAST_MS)
    world.server = ENDED
    await pass(WATCH_FAST_MS)
    expect(world.refresh).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('publish-outcome-title').textContent).toBe('Version 3 is live')
  })

  it('a refused publish is worded too', async () => {
    open(STATE_A)
    await press('press-publish')
    world.server = {
      lastRun: { id: 'jr_c', state: 'refused', version: null, refusal: 'no_visible_items' },
      busy: null,
    }
    await pass(WATCH_FAST_MS)
    expect(world.refresh).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('publish-outcome')).toBeTruthy()
    expect(screen.queryByTestId('publish-outcome-title')?.textContent ?? '').not.toContain(
      'is live',
    )
  })

  it('a run that began and ended before the first ask: the page already has it, so no ask and no refresh', async () => {
    open(STATE_A)
    actions.publishNowAction.mockImplementation(async () => {
      // The page's own re-render after the action already shows the run: newer than the press's
      // baseline, and over.
      world.server = ENDED
      world.render()
      return { ok: true, queued: true }
    })
    await press('press-publish')
    expect(screen.getByTestId('publish-outcome-title').textContent).toBe('Version 3 is live')
    await pass(60 * 1000)
    expect(asks.urls).toHaveLength(0)
    expect(world.refresh).not.toHaveBeenCalled()
  })

  it('a job that waits and a run that is running refresh nothing: one refresh, at the end', async () => {
    open(STATE_A)
    actions.publishNowAction.mockImplementation(async () => {
      // The action did not re-render the page: it still holds the press's baseline.
      world.server = STATE_A_BUSY
      return { ok: true, queued: true }
    })
    await press('press-publish')
    // Queued, then running, as the route answers them.
    await pass(WATCH_FAST_MS * 3)
    world.server = { lastRun: run('jr_b', 'running'), busy: 'publish' }
    await pass(WATCH_FAST_MS * 5)
    expect(asks.urls.length).toBeGreaterThanOrEqual(8)
    expect(world.refresh).not.toHaveBeenCalled()
    // It ends, and the job is gone in the same answer.
    world.server = ENDED
    await pass(WATCH_FAST_MS)
    expect(world.refresh).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('publish-outcome-title').textContent).toBe('Version 3 is live')
    await pass(10 * 60 * 1000)
    expect(world.refresh).toHaveBeenCalledTimes(1)
  })

  it('queued, running, files being written, ended: the end and the files arrive apart, so two refreshes at most', async () => {
    open(STATE_A)
    actions.publishNowAction.mockImplementation(async () => {
      world.server = STATE_A_BUSY
      return { ok: true, queued: true }
    })
    await press('press-publish')
    await pass(WATCH_FAST_MS * 2)
    world.server = { lastRun: run('jr_b', 'running'), busy: 'publish' }
    await pass(WATCH_FAST_MS * 2)
    expect(world.refresh).not.toHaveBeenCalled()
    // The run is over but the files are still being written (`busy` is not null yet).
    world.server = { lastRun: run('jr_b', 'published', 3), busy: 'files' }
    await pass(WATCH_FAST_MS * 3)
    expect(world.refresh).toHaveBeenCalledTimes(1)
    world.server = ENDED
    await pass(WATCH_FAST_MS * 3)
    expect(world.refresh).toHaveBeenCalledTimes(2)
    await pass(10 * 60 * 1000)
    expect(world.refresh).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('publish-outcome-title').textContent).toBe('Version 3 is live')
  })

  it('Reject needs no watching: the action re-renders the page and nothing stays busy', async () => {
    open(STATE_A)
    await press('press-reject')
    await pass(60 * 60 * 1000)
    expect(asks.urls).toHaveLength(0)
    expect(world.refresh).not.toHaveBeenCalled()
  })

  it('a return to an earlier version: files being written end with one refresh', async () => {
    open({ lastRun: STATE_A.lastRun, busy: 'files' })
    await pass(WATCH_FAST_MS * 5)
    expect(world.refresh).not.toHaveBeenCalled()
    world.server = STATE_A
    await pass(WATCH_FAST_MS)
    expect(world.refresh).toHaveBeenCalledTimes(1)
    await pass(10 * 60 * 1000)
    expect(world.refresh).toHaveBeenCalledTimes(1)
  })

  it('refreshes once for an answer, not again while the page stays as it was', async () => {
    open(STATE_A_BUSY, ENDED)
    // A refresh that leaves the page's data unchanged (it is slow to arrive, or never will).
    world.render = () => {}
    await pass(10 * 60 * 1000)
    expect(world.refresh).toHaveBeenCalledTimes(1)
    // A different answer is a new reason.
    world.server = { lastRun: run('jr_d', 'failed'), busy: null }
    await pass(WATCH_SLOW_MS)
    expect(world.refresh).toHaveBeenCalledTimes(2)
  })
})

describe('an ask that gets no answer (RR-88)', () => {
  it('never refreshes the page, and is tried again at the next turn', async () => {
    open(STATE_A_BUSY, ENDED)
    asks.answer = () => Promise.reject(new TypeError('Failed to fetch'))
    await pass(60 * 1000)
    expect(asks.urls).toHaveLength(20)
    expect(world.refresh).not.toHaveBeenCalled()

    asks.answer = () => Promise.resolve(new Response('', { status: 503 }))
    await pass(60 * 1000)
    expect(world.refresh).not.toHaveBeenCalled()

    asks.answer = () => Promise.resolve(new Response('not json', { status: 200 }))
    await pass(60 * 1000)
    expect(world.refresh).not.toHaveBeenCalled()

    asks.answer = () => Promise.resolve(Response.json(world.server))
    await pass(WATCH_SLOW_MS)
    expect(world.refresh).toHaveBeenCalledTimes(1)
  })

  it('an ask that is not answered yet is waited for: no second one is made beside it', async () => {
    open(STATE_A_BUSY, ENDED)
    asks.answer = () => new Promise<Response>(() => undefined)
    await pass(60 * 1000)
    // The first is out and stays out: no second one is made while it is.
    expect(asks.urls).toHaveLength(1)
    expect(world.refresh).not.toHaveBeenCalled()
  })
})

describe('signed out', () => {
  it('refreshes once, so the person reaches the sign-in page, and not again', async () => {
    open(STATE_A_BUSY)
    asks.answer = () => Promise.resolve(new Response('Not signed in', { status: 401 }))
    await pass(10 * 60 * 1000)
    expect(world.refresh).toHaveBeenCalledTimes(1)
  })
})
