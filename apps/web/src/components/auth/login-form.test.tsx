// @vitest-environment jsdom
// WCAG 3.3.1 (lane 5 S29): a failed sign-in marks both fields invalid and names the sentence that
// says why, so a screen reader reads it with the field. And the way in with one's own phone (#1280).
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { authClient } from '@/lib/auth-client'
import { passkeysHere, signInByPasskey } from '@/service/own-phone'
import { keepOnlyMyAlertsHere } from '@/service/push-device'
import { renderWithIntl } from '@/test-utils'

import { LoginForm } from './login-form'

const replace = vi.fn()
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace, refresh: vi.fn(), push: vi.fn() }),
}))
vi.mock('@/service/own-phone', async (original) => ({
  ...(await original<typeof import('@/service/own-phone')>()),
  passkeysHere: vi.fn(() => true),
  signInByPasskey: vi.fn(),
}))
vi.mock('@/service/push-device', () => ({ alertsHere: vi.fn(), keepOnlyMyAlertsHere: vi.fn() }))
vi.mock('@/lib/auth-client', () => ({ authClient: { signIn: { email: vi.fn() } } }))

beforeEach(() => {
  replace.mockReset()
  vi.mocked(passkeysHere).mockReturnValue(true)
  vi.mocked(signInByPasskey).mockReset()
  vi.mocked(keepOnlyMyAlertsHere).mockReset().mockResolvedValue()
})

describe('LoginForm', () => {
  const byPhone = () => screen.findByRole('button', { name: 'Sign in without a password' })

  it('signs in with this phone and goes where the page was asked to', async () => {
    vi.mocked(signInByPasskey).mockResolvedValue({ ok: true })
    const user = userEvent.setup()
    renderWithIntl(<LoginForm next="/venues" passkeys />)
    await user.click(await byPhone())
    expect(signInByPasskey).toHaveBeenCalledWith('sign_in')
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/venues'))
    expect(keepOnlyMyAlertsHere).toHaveBeenCalledOnce()
  })

  it('ends what alerts are somebody else’s after an email too', async () => {
    vi.mocked(authClient.signIn.email).mockResolvedValue({ data: {}, error: null } as never)
    const user = userEvent.setup()
    renderWithIntl(<LoginForm next="/venues" passkeys={false} />)
    await user.type(screen.getByLabelText('Email'), 'someone@example.test')
    await user.type(screen.getByLabelText('Password'), 'a-password')
    await waitFor(() =>
      expect((screen.getByRole('button') as HTMLButtonElement).disabled).toBe(false),
    )
    await user.click(screen.getByRole('button'))
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/venues'))
    expect(keepOnlyMyAlertsHere).toHaveBeenCalledOnce()
  })

  it.each([
    [
      'phone_gone',
      "This device can't sign in any more. Ask for a new code, or sign in with email.",
    ],
    ['too_many', 'Too many attempts. Wait a moment and try again.'],
    ['cancelled', 'Signing in failed. Try again.'],
    ['failed', 'Signing in failed. Try again.'],
  ] as const)('says why this phone did not sign in: %s', async (error, words) => {
    vi.mocked(signInByPasskey).mockResolvedValue({ ok: false, error })
    const user = userEvent.setup()
    renderWithIntl(<LoginForm next="/venues" passkeys />)
    await user.click(await byPhone())
    expect((await screen.findByTestId('login-error')).textContent).toBe(words)
    expect(replace).not.toHaveBeenCalled()
    expect(((await byPhone()) as HTMLButtonElement).disabled).toBe(false)
  })

  it.each([
    ['the browser has no passkeys', true, false],
    ['the address can’t have them', false, true],
  ])('offers email and password alone where %s', async (_why, site, browser) => {
    vi.mocked(passkeysHere).mockReturnValue(browser)
    renderWithIntl(<LoginForm next="/venues" passkeys={site} />)
    await waitFor(() => expect(screen.getAllByRole('button')).toHaveLength(1))
  })

  it('ties a wrong email or password to both fields', async () => {
    vi.mocked(authClient.signIn.email).mockResolvedValue({
      data: null,
      error: { status: 401 },
    } as never)
    const user = userEvent.setup()
    renderWithIntl(<LoginForm next="/venues" passkeys={false} />)
    const email = screen.getByLabelText('Email')
    const password = screen.getByLabelText('Password')
    expect(email.getAttribute('aria-invalid')).toBeNull()
    expect(email.getAttribute('aria-describedby')).toBeNull()
    await user.type(email, 'someone@example.test')
    await user.type(password, 'not-the-password')
    await waitFor(() =>
      expect((screen.getByRole('button') as HTMLButtonElement).disabled).toBe(false),
    )
    await user.click(screen.getByRole('button'))
    const error = await screen.findByTestId('login-error')
    expect(error.id).toBe('login-error')
    for (const field of [email, password]) {
      expect(field.getAttribute('aria-invalid')).toBe('true')
      expect(field.getAttribute('aria-describedby')).toBe('login-error')
    }
  })
})
