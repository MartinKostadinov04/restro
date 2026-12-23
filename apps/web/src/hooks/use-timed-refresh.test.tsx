// @vitest-environment jsdom
// The timed refresh (RR-88): it asks the server whether it can be reached before it refreshes, and
// when it cannot it leaves the screen alone and says so.
import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  changesUrl,
  refreshIfReachable,
  serverReachable,
  useTimedRefresh,
} from './use-timed-refresh'

const navigation = vi.hoisted(() => ({ refresh: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: navigation.refresh }) }))

const fetchMock = vi.fn<typeof fetch>()

function Probe(props: { enabled?: boolean; visibleOnly?: boolean; quiet?: boolean }) {
  const { offline } = useTimedRefresh({ every: 5000, ...props })
  return <p data-testid="state">{offline ? 'offline' : 'online'}</p>
}

const answer = () => Promise.resolve(new Response('{}', { status: 200 }))
const lost = () => Promise.reject(new TypeError('Failed to fetch'))

async function pass(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  navigation.refresh.mockReset()
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('serverReachable', () => {
  it('asks the liveness endpoint, which the sign-in gate leaves alone, and never from a cache', async () => {
    fetchMock.mockImplementation(answer)
    expect(await serverReachable()).toBe(true)
    const [url, init] = fetchMock.mock.calls[0] ?? []
    expect(url).toBe('/api/health')
    expect(init?.cache).toBe('no-store')
    expect(init?.redirect).toBe('manual')
  })

  it('counts any answer as reachable: an error status, a redirect to sign-in', async () => {
    fetchMock.mockImplementationOnce(() => Promise.resolve(new Response('', { status: 503 })))
    expect(await serverReachable()).toBe(true)
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve({ type: 'opaqueredirect', status: 0 } as Response),
    )
    expect(await serverReachable()).toBe(true)
  })

  it('counts no answer as out of reach: a lost connection, a timeout', async () => {
    fetchMock.mockImplementationOnce(lost)
    expect(await serverReachable()).toBe(false)
    fetchMock.mockImplementationOnce(() =>
      Promise.reject(new DOMException('The operation timed out.', 'TimeoutError')),
    )
    expect(await serverReachable()).toBe(false)
  })
})

describe('useTimedRefresh', () => {
  it('refreshes after each probe that gets an answer, and shows nothing wrong', async () => {
    fetchMock.mockImplementation(answer)
    render(<Probe />)
    await pass(4999)
    expect(navigation.refresh).not.toHaveBeenCalled()
    await pass(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(navigation.refresh).toHaveBeenCalledTimes(1)
    await pass(10_000)
    expect(navigation.refresh).toHaveBeenCalledTimes(3)
    expect(screen.getByTestId('state').textContent).toBe('online')
  })

  it('does not refresh while the server cannot be reached, and refreshes the moment it can', async () => {
    fetchMock.mockImplementation(lost)
    render(<Probe />)
    await pass(20_000)
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(navigation.refresh).not.toHaveBeenCalled()
    expect(screen.getByTestId('state').textContent).toBe('offline')
    fetchMock.mockImplementation(answer)
    await pass(5000)
    expect(navigation.refresh).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('state').textContent).toBe('online')
  })

  it('notices the connection coming back at once', async () => {
    fetchMock.mockImplementation(lost)
    render(<Probe />)
    await pass(5000)
    expect(screen.getByTestId('state').textContent).toBe('offline')
    fetchMock.mockImplementation(answer)
    await act(async () => {
      window.dispatchEvent(new Event('online'))
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(navigation.refresh).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('state').textContent).toBe('online')
  })

  it('does not stack probes when one is slow', async () => {
    fetchMock.mockImplementation(() => new Promise<Response>(() => undefined))
    render(<Probe />)
    await pass(30_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(navigation.refresh).not.toHaveBeenCalled()
  })

  it('does nothing while it is switched off, and stops when it goes away', async () => {
    fetchMock.mockImplementation(answer)
    const off = render(<Probe enabled={false} />)
    await pass(20_000)
    expect(fetchMock).not.toHaveBeenCalled()
    off.unmount()
    const on = render(<Probe />)
    on.unmount()
    await pass(20_000)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('can skip the ticks of a hidden tab', async () => {
    fetchMock.mockImplementation(answer)
    const state = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    render(<Probe visibleOnly />)
    await pass(10_000)
    expect(fetchMock).not.toHaveBeenCalled()
    state.mockReturnValue('visible')
    await pass(5000)
    expect(navigation.refresh).toHaveBeenCalledTimes(1)
    state.mockRestore()
  })
})

describe('useTimedRefresh, quiet (#1203)', () => {
  const hide = () => vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  const show = async (state: ReturnType<typeof hide>) => {
    state.mockReturnValue('visible')
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(0)
    })
  }

  it('keeps its pace for the first minute, then ticks every 30 seconds', async () => {
    fetchMock.mockImplementation(answer)
    render(<Probe quiet />)
    await pass(60_000)
    expect(navigation.refresh).toHaveBeenCalledTimes(12)
    await pass(29_999)
    expect(navigation.refresh).toHaveBeenCalledTimes(12)
    await pass(1)
    expect(navigation.refresh).toHaveBeenCalledTimes(13)
  })

  it('a job that never ends, for an hour: a small upper limit, not 720 refreshes', async () => {
    fetchMock.mockImplementation(answer)
    render(<Probe quiet />)
    await pass(60 * 60 * 1000)
    expect(navigation.refresh.mock.calls.length).toBeLessThanOrEqual(150)
  })

  it('does nothing while the tab is hidden, and refreshes at once when it is shown again', async () => {
    fetchMock.mockImplementation(answer)
    const state = hide()
    render(<Probe quiet />)
    await pass(10 * 60 * 1000)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(navigation.refresh).not.toHaveBeenCalled()
    await show(state)
    expect(navigation.refresh).toHaveBeenCalledTimes(1)
    state.mockRestore()
  })

  it('a tab shown again within the interval of its last refresh waits for the next tick', async () => {
    fetchMock.mockImplementation(answer)
    const state = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    render(<Probe quiet />)
    await pass(5000)
    expect(navigation.refresh).toHaveBeenCalledTimes(1)
    state.mockReturnValue('hidden')
    await pass(2000)
    await show(state)
    expect(navigation.refresh).toHaveBeenCalledTimes(1)
    state.mockRestore()
  })

  it('without it, a hidden tab is still refreshed (the screens that rely on it keep their pace)', async () => {
    fetchMock.mockImplementation(answer)
    const state = hide()
    render(<Probe />)
    await pass(15_000)
    expect(navigation.refresh).toHaveBeenCalledTimes(3)
    state.mockRestore()
  })
})

describe('refreshIfReachable', () => {
  it('refreshes once when the server answers, and not when it does not', async () => {
    fetchMock.mockImplementationOnce(answer)
    await refreshIfReachable(navigation.refresh)
    expect(navigation.refresh).toHaveBeenCalledTimes(1)
    fetchMock.mockImplementationOnce(lost)
    await refreshIfReachable(navigation.refresh)
    expect(navigation.refresh).toHaveBeenCalledTimes(1)
  })
})

describe('useTimedRefresh, asking first (#1203)', () => {
  const URL = changesUrl('vn_a', 'tonight')
  function Asking({ drawn, visibleOnly }: { drawn: string | null; visibleOnly?: boolean }) {
    const { offline } = useTimedRefresh({
      every: 5000,
      ask: { url: URL, drawn },
      ...(visibleOnly === undefined ? {} : { visibleOnly }),
    })
    return <p data-testid="state">{offline ? 'offline' : 'online'}</p>
  }
  const marked = (mark: string) => () =>
    Promise.resolve(new Response(JSON.stringify({ mark }), { status: 200 }))
  const status = (code: number) => () => Promise.resolve(new Response('', { status: code }))
  const state = () => screen.getByTestId('state').textContent

  it('asks for the mark and refreshes nothing while it is the one drawn', async () => {
    fetchMock.mockImplementation(marked('a'))
    render(<Asking drawn="a" />)
    await pass(55_000)
    expect(navigation.refresh).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(11)
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/venues/vn_a/changes?of=tonight')
    expect(fetchMock.mock.calls[0]?.[1]?.cache).toBe('no-store')
    expect(state()).toBe('online')
  })

  it('refreshes when the mark moves, and at each tick until the new one is drawn', async () => {
    fetchMock.mockImplementation(marked('b'))
    const view = render(<Asking drawn="a" />)
    await pass(10_000)
    // A refresh that failed is tried again at the next tick: the drawn mark is what counts.
    expect(navigation.refresh).toHaveBeenCalledTimes(2)
    view.rerender(<Asking drawn="b" />)
    await pass(10_000)
    expect(navigation.refresh).toHaveBeenCalledTimes(2)
  })

  it('refreshes where the page could not make a mark', async () => {
    fetchMock.mockImplementation(marked('a'))
    render(<Asking drawn={null} />)
    await pass(5000)
    expect(navigation.refresh).toHaveBeenCalledTimes(1)
  })

  it('refreshes when it is refused or sent elsewhere, so the person reaches sign-in', async () => {
    for (const code of [401, 403, 404]) {
      navigation.refresh.mockReset()
      fetchMock.mockImplementation(status(code))
      const view = render(<Asking drawn="a" />)
      await pass(5000)
      expect(navigation.refresh, String(code)).toHaveBeenCalledTimes(1)
      view.unmount()
    }
    navigation.refresh.mockReset()
    fetchMock.mockImplementation(() =>
      Promise.resolve({ type: 'opaqueredirect', status: 0, ok: false } as Response),
    )
    render(<Asking drawn="a" />)
    await pass(5000)
    expect(navigation.refresh).toHaveBeenCalledTimes(1)
  })

  it('reads anyway when the server fails to say: a missed order is worse than a read', async () => {
    fetchMock.mockImplementation((url) => (url === '/api/health' ? answer() : status(500)()))
    render(<Asking drawn="a" />)
    await pass(5000)
    expect(navigation.refresh).toHaveBeenCalledTimes(1)
    expect(state()).toBe('online')
  })

  it('says offline, and leaves the screen alone, when nothing answers', async () => {
    fetchMock.mockImplementation(lost)
    render(<Asking drawn="a" />)
    await pass(20_000)
    expect(navigation.refresh).not.toHaveBeenCalled()
    expect(state()).toBe('offline')
    fetchMock.mockImplementation(marked('a'))
    await pass(5000)
    expect(state()).toBe('online')
    expect(navigation.refresh).not.toHaveBeenCalled()
  })

  it('reads in full once a minute, for what moves with the clock alone', async () => {
    fetchMock.mockImplementation(marked('a'))
    render(<Asking drawn="a" />)
    await pass(59_999)
    expect(navigation.refresh).not.toHaveBeenCalled()
    await pass(1)
    expect(navigation.refresh).toHaveBeenCalledTimes(1)
    await pass(60_000)
    expect(navigation.refresh).toHaveBeenCalledTimes(2)
  })

  it('counts that minute only while seen, and reads at once when shown again', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    fetchMock.mockImplementation(marked('a'))
    render(<Asking drawn="a" />)
    await pass(600_000)
    expect(navigation.refresh).not.toHaveBeenCalled()
    visibility.mockReturnValue('visible')
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(navigation.refresh).toHaveBeenCalledTimes(1)
    visibility.mockRestore()
  })

  it('a hidden tab of a screen that skips hidden ticks does not ask at all', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    fetchMock.mockImplementation(marked('b'))
    render(<Asking drawn="a" visibleOnly />)
    await pass(600_000)
    expect(fetchMock).not.toHaveBeenCalled()
    visibility.mockRestore()
  })
})
