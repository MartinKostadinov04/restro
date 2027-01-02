// @vitest-environment jsdom
// Signing out stops this phone's buzz (RR-86), from both places a person can sign out, and nothing
// the browser does can hold the sign-out back. The server ends its row with the session, by the address
// it is sent (server/security/own-phones.test.ts). And signing in keeps only one's own alerts (#1280).
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { UserMenu } from '@/components/admin/user-menu'
import { PairForm } from '@/components/auth/pair-form'
import { SignOutButton } from '@/components/auth/sign-out-button'
import { SidebarProvider } from '@/components/ui/sidebar'
import { keepOnlyMyAlertsHere, stopPushOnThisBrowser } from '@/service/push-device'
import messages from '../../messages/en.json'

const signOut = vi.hoisted(() => vi.fn(async () => undefined))
const replace = vi.hoisted(() => vi.fn())
const toastError = vi.hoisted(() => vi.fn())
vi.mock('sonner', () => ({ toast: { error: toastError } }))
vi.mock('@/lib/auth-client', () => ({ authClient: { signOut } }))
vi.mock('@/i18n/actions', () => ({ setAdminLocale: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace, refresh: vi.fn() }),
}))

function fakeWorker(getRegistration: () => Promise<unknown>) {
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { getRegistration },
  })
}

const ADDRESS = 'https://push.example.test/this-phone'
function holding() {
  const unsubscribe = vi.fn(async () => true)
  const getRegistration = vi.fn(async () => ({
    pushManager: { getSubscription: async () => ({ endpoint: ADDRESS, unsubscribe }) },
  }))
  fakeWorker(getRegistration)
  return { unsubscribe, getRegistration }
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  signOut.mockClear()
  replace.mockClear()
  Reflect.deleteProperty(navigator, 'serviceWorker')
})

function drawButton() {
  render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <SignOutButton />
    </NextIntlClientProvider>,
  )
}
const tapSignOut = () =>
  userEvent.click(screen.getByRole('button', { name: messages.user.signOut }))

describe('the sign-out button', () => {
  it('signs out, then ends this browser’s subscription for the staff scope', async () => {
    const { unsubscribe, getRegistration } = holding()
    drawButton()
    await tapSignOut()
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/login'))
    expect(getRegistration).toHaveBeenCalledWith('/venues/')
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(signOut).toHaveBeenCalledExactlyOnceWith({ fetchOptions: { body: { alerts: ADDRESS } } })
  })

  it('stays where it is and says so when the sign-out cannot reach the server (RR-88)', async () => {
    toastError.mockClear()
    replace.mockClear()
    const { unsubscribe } = holding()
    signOut.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    drawButton()
    await tapSignOut()
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(messages.user.signOutFailed))
    expect(replace).not.toHaveBeenCalled()
    // Still signed in, so this phone's alerts stay on.
    expect(unsubscribe).not.toHaveBeenCalled()
  })

  it('still signs out when the browser throws', async () => {
    fakeWorker(async () => {
      throw new Error('push is broken')
    })
    drawButton()
    await tapSignOut()
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/login'))
    expect(signOut).toHaveBeenCalledOnce()
  })

  it('still signs out when unsubscribing fails', async () => {
    const unsubscribe = vi.fn(async () => {
      throw new Error('no connection')
    })
    fakeWorker(async () => ({
      pushManager: { getSubscription: async () => ({ unsubscribe }) },
    }))
    drawButton()
    await tapSignOut()
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/login'))
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(signOut).toHaveBeenCalledOnce()
  })

  it('still signs out in a browser with no push API, or with nothing held', async () => {
    drawButton()
    await tapSignOut()
    await waitFor(() => expect(signOut).toHaveBeenCalledOnce())

    fakeWorker(async () => undefined)
    await tapSignOut()
    await waitFor(() => expect(signOut).toHaveBeenCalledTimes(2))
  })
})

describe('the user menu in the sidebar', () => {
  it('ends this browser’s subscription as it signs out', async () => {
    const { unsubscribe } = holding()
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }))
    render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <SidebarProvider>
          <UserMenu name="Maria" email="maria@demo-club.test" />
        </SidebarProvider>
      </NextIntlClientProvider>,
    )
    await userEvent.click(screen.getByTestId('user-menu'))
    await userEvent.click(await screen.findByTestId('sign-out'))
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/login'))
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(signOut).toHaveBeenCalledOnce()
    vi.unstubAllGlobals()
  })
})

describe('somebody signs in where alerts are on', () => {
  const answers = (answer: () => Promise<Response>) => {
    const asked = vi.fn<typeof fetch>(answer)
    vi.stubGlobal('fetch', asked)
    return asked
  }
  afterEach(() => vi.unstubAllGlobals())

  it('keeps their own', async () => {
    const { unsubscribe } = holding()
    const asked = answers(async () => Response.json({ mine: true }))
    await keepOnlyMyAlertsHere()
    expect(asked.mock.calls[0]?.[0]).toBe('/api/auth/alerts/mine')
    expect(JSON.parse(String(asked.mock.calls[0]?.[1]?.body))).toEqual({ alerts: ADDRESS })
    expect(unsubscribe).not.toHaveBeenCalled()
  })

  it.each([
    ['they are somebody else’s', async () => Response.json({ mine: false })],
    ['the server fails', async () => new Response('<html>', { status: 502 })],
    ['nobody answers', async () => Promise.reject(new TypeError('offline'))],
  ])('ends them where %s', async (_why, answer) => {
    const { unsubscribe } = holding()
    answers(answer)
    await keepOnlyMyAlertsHere()
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it('asks nothing where none are on, and lets a browser without push in', async () => {
    const asked = answers(async () => Response.json({ mine: true }))
    await keepOnlyMyAlertsHere()
    fakeWorker(async () => undefined)
    await keepOnlyMyAlertsHere()
    expect(asked).not.toHaveBeenCalled()
  })

  it('ends them and lets the person in within four seconds when the server hangs', async () => {
    vi.useFakeTimers()
    const { unsubscribe } = holding()
    answers(() => new Promise(() => undefined))
    const done = vi.fn()
    void keepOnlyMyAlertsHere().then(done)
    await vi.advanceTimersByTimeAsync(4_000)
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(done).toHaveBeenCalledOnce()
  })
})

describe('a browser where alerts are on becomes the venue’s tablet', () => {
  afterEach(() => vi.unstubAllGlobals())

  it.each([
    ['a right code ends them', true, 1],
    ['a wrong one leaves them', false, 0],
  ])('%s, and the server is told which they are', async (_what, ok, ended) => {
    const { unsubscribe } = holding()
    const asked = vi.fn<typeof fetch>(async (url) =>
      Response.json(
        String(url).endsWith('/alerts/mine') ? { mine: false } : { ok, error: 'code_wrong' },
      ),
    )
    vi.stubGlobal('fetch', asked)
    render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <PairForm />
      </NextIntlClientProvider>,
    )
    await userEvent.type(screen.getByLabelText(messages.pair.code), 'ABC-DEF-GHJ')
    await userEvent.click(screen.getByRole('button', { name: messages.pair.go }))
    if (ok) await waitFor(() => expect(replace).toHaveBeenCalledWith('/'))
    else await screen.findByRole('alert')
    expect(asked.mock.calls[0]?.[0]).toBe('/api/auth/device/pair')
    expect(JSON.parse(String(asked.mock.calls[0]?.[1]?.body))).toEqual({
      code: 'ABC-DEF-GHJ',
      alerts: ADDRESS,
    })
    expect(unsubscribe).toHaveBeenCalledTimes(ended)
  })
})

describe('a browser that never answers', () => {
  it('holds the sign-out for two seconds at most', async () => {
    vi.useFakeTimers()
    fakeWorker(() => new Promise(() => undefined))
    let finished = false
    void stopPushOnThisBrowser().then(() => {
      finished = true
    })
    await vi.advanceTimersByTimeAsync(1_999)
    expect(finished).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(finished).toBe(true)
  })
})
