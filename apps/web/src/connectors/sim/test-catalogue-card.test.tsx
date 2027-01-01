// @vitest-environment jsdom
// "Load a test catalogue" (#895): where the card shows, a refusal before upload, and the loading
// state. A made-up file only.
import { MAX_CATALOGUE_UPLOAD_BYTES } from '@restro/core'
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { INSTANCE_ID, instanceView, run, VENUE_ID } from '@/connectors/test-view'
import { InstancePanel } from '@/integration/instance-panel'
import type { InstanceView } from '@/server/integration/view'
import { renderWithIntl } from '@/test-utils'

const toasts = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), dismiss: vi.fn() }))
vi.mock('sonner', () => ({ toast: toasts }))
const navigation = vi.hoisted(() => ({ refresh: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: navigation.refresh }) }))
vi.mock('@/server/integration/actions', () => ({
  removeInstanceAction: vi.fn(),
  syncAllAction: vi.fn(),
}))

const fetchMock = vi.fn()

beforeEach(() => {
  for (const fn of Object.values(toasts)) fn.mockReset()
  fetchMock.mockReset()
  navigation.refresh.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const simInstance = (change: Partial<InstanceView> = {}) =>
  instanceView({
    kind: 'sim',
    source: 'Simulated POS',
    name: 'Test simulator',
    takesCredentials: false,
    settings: { kind: 'sim' },
    ...change,
  })

const panel = (instance: InstanceView, testCatalogue: boolean, locale: 'en' | 'bg' = 'en') =>
  renderWithIntl(
    <InstancePanel
      instance={instance}
      may={{ connect: true, edit: true, remove: true, syncAll: true }}
      sealReady
      testCatalogue={testCatalogue}
    />,
    { locale },
  )

const menuJson = (size?: number) =>
  new File([size === undefined ? '{"venue":"Test Bar"}' : new Uint8Array(size)], 'menu.json', {
    type: 'application/json',
  })

describe('the test catalogue card', () => {
  it('shows beside Sync everything for an operator, and never otherwise', () => {
    const { unmount } = panel(simInstance(), true)
    const headings = within(screen.getByTestId('instance'))
      .getAllByRole('heading', { level: 3 })
      .map((heading) => heading.textContent)
    expect(headings.slice(-3)).toEqual(['Sync everything', 'Load a test catalogue', 'Sync history'])
    unmount()

    const hidden = panel(simInstance(), false)
    expect(screen.queryByTestId('test-catalogue')).toBeNull()
    hidden.unmount()
    // A system without one never shows it.
    panel(instanceView(), true)
    expect(screen.queryByTestId('test-catalogue')).toBeNull()
  })

  it('refuses a file over 2 MiB before sending it, with a toast that stays and names the fix', async () => {
    panel(simInstance(), true)
    await userEvent.upload(
      screen.getByTestId('test-catalogue-file'),
      menuJson(MAX_CATALOGUE_UPLOAD_BYTES + 1),
    )
    await userEvent.click(screen.getByTestId('test-catalogue-load'))
    expect(fetchMock).not.toHaveBeenCalled()
    expect(toasts.error).toHaveBeenCalledWith(
      'The file is larger than 2 MB. Choose a smaller menu.json.',
      expect.objectContaining({ duration: Number.POSITIVE_INFINITY, closeButton: true }),
    )
  })

  it('refuses without a file', async () => {
    panel(simInstance(), true)
    await userEvent.click(screen.getByTestId('test-catalogue-load'))
    expect(fetchMock).not.toHaveBeenCalled()
    expect(toasts.error).toHaveBeenCalledWith(
      'Choose a menu.json first, then press Load.',
      expect.objectContaining({ closeButton: true }),
    )
  })

  it('sends the file for the venue, then says it is loading until the run shows', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ importId: 'im_x' }), { status: 202 }))
    const view = panel(simInstance(), true)
    await userEvent.upload(screen.getByTestId('test-catalogue-file'), menuJson())
    await userEvent.click(screen.getByTestId('test-catalogue-load'))

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(
      `/api/integrations/test-catalogue?integrationId=${INSTANCE_ID}&venueId=${VENUE_ID}`,
    )
    expect(init.method).toBe('POST')
    await waitFor(() =>
      expect(toasts.success).toHaveBeenCalledWith(
        'The catalogue is loading. The result will show in the sync history.',
        expect.anything(),
      ),
    )
    const button = screen.getByTestId('test-catalogue-load')
    expect(button.textContent).toBe('Loading…')
    expect((button as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByRole('status').textContent).toBe(
      'The catalogue is loading. The result will show in the sync history.',
    )

    // The run arrives with the next refresh: the card is ready again.
    view.rerender(
      <InstancePanel
        instance={simInstance({ runs: [run({ id: 'jr_upload', kind: 'catalogue_upload' })] })}
        may={{ connect: true, edit: true, remove: true, syncAll: true }}
        sealReady
        testCatalogue
      />,
    )
    await waitFor(() => expect(screen.getByTestId('test-catalogue-load').textContent).toBe('Load'))
  })

  it('a shown tab refreshes once when the wait limit is reached (#1203)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      // The server answers a health check only once the card has stopped waiting, so none of the
      // waiting's own refreshes happens: what is counted is the one the limit brings.
      fetchMock.mockImplementation(async (url: string) => {
        if (String(url).includes('test-catalogue')) {
          return new Response(JSON.stringify({ importId: 'im_x' }), { status: 202 })
        }
        await new Promise((resolve) => setTimeout(resolve, 100))
        if (screen.getByTestId('test-catalogue-load').textContent !== 'Load') {
          throw new TypeError('offline')
        }
        return new Response('ok')
      })
      panel(simInstance(), true)
      const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) })
      await user.upload(screen.getByTestId('test-catalogue-file'), menuJson())
      await user.click(screen.getByTestId('test-catalogue-load'))
      await waitFor(() => expect(toasts.success).toHaveBeenCalled())
      const before = navigation.refresh.mock.calls.length

      // Over the limit in small steps, so that the card is drawn idle before the answers arrive.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(170 * 1000)
      })
      for (let step = 0; step < 400; step++) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(50)
        })
      }
      expect(screen.getByTestId('test-catalogue-load').textContent).toBe('Load')
      expect(navigation.refresh).toHaveBeenCalledTimes(before + 1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a tab hidden past the wait limit refreshes once when it is shown again (#1203)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    try {
      fetchMock.mockImplementation(async (url: string) =>
        String(url).includes('test-catalogue')
          ? new Response(JSON.stringify({ importId: 'im_x' }), { status: 202 })
          : new Response('ok'),
      )
      panel(simInstance(), true)
      const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) })
      await user.upload(screen.getByTestId('test-catalogue-file'), menuJson())
      await user.click(screen.getByTestId('test-catalogue-load'))
      await waitFor(() => expect(toasts.success).toHaveBeenCalled())

      // The tab is hidden, and the three minutes of waiting run out while it is.
      visibility.mockReturnValue('hidden')
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
      })
      expect(screen.getByTestId('test-catalogue-load').textContent).toBe('Load')
      const before = navigation.refresh.mock.calls.length

      visibility.mockReturnValue('visible')
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        await vi.advanceTimersByTimeAsync(10)
      })
      expect(navigation.refresh).toHaveBeenCalledTimes(before + 1)
      // Once: showing it again later does not refresh again.
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        await vi.advanceTimersByTimeAsync(60 * 1000)
      })
      expect(navigation.refresh).toHaveBeenCalledTimes(before + 1)
    } finally {
      visibility.mockRestore()
      vi.useRealTimers()
    }
  })

  it('shows the server’s refusal as a toast that stays', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: 'busy' }), { status: 409 }))
    panel(simInstance(), true)
    await userEvent.upload(screen.getByTestId('test-catalogue-file'), menuJson())
    await userEvent.click(screen.getByTestId('test-catalogue-load'))
    await waitFor(() =>
      expect(toasts.error).toHaveBeenCalledWith(
        'A catalogue is already loading for this venue. Wait for its result in the history, then try again.',
        expect.objectContaining({ duration: Number.POSITIVE_INFINITY }),
      ),
    )
    expect(screen.getByTestId('test-catalogue-load').textContent).toBe('Load')
  })

  it('has its Bulgarian text', () => {
    panel(simInstance(), true, 'bg')
    expect(screen.getByRole('heading', { name: 'Зареди тестов каталог' })).toBeTruthy()
    expect(screen.getByTestId('test-catalogue-load').textContent).toBe('Зареди')
  })
})
