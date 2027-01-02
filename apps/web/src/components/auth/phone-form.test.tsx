// @vitest-environment jsdom
// The page a phone is set up on (#1280): what it says of a phone that can't, and of a code that
// doesn't work.
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { lockHere, passkeysHere, setUpPhone } from '@/service/own-phone'
import { keepOnlyMyAlertsHere } from '@/service/push-device'
import { renderWithIntl } from '@/test-utils'

import { PhoneForm } from './phone-form'

const replace = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace, refresh: vi.fn() }) }))
vi.mock('@/service/own-phone', () => ({
  lockHere: vi.fn(),
  passkeysHere: vi.fn(),
  setUpPhone: vi.fn(),
}))

vi.mock('@/service/push-device', () => ({ keepOnlyMyAlertsHere: vi.fn() }))

const TABLET = 'use your PIN on the shared tablet'
beforeEach(() => {
  replace.mockReset()
  vi.mocked(setUpPhone).mockReset()
  vi.mocked(keepOnlyMyAlertsHere).mockReset().mockResolvedValue()
  vi.mocked(passkeysHere).mockReturnValue(true)
  vi.mocked(lockHere).mockResolvedValue(true)
})
const type = async (code = 'abc def ghj') => {
  const user = userEvent.setup()
  renderWithIntl(<PhoneForm available />)
  await user.type(screen.getByLabelText('Code'), code)
  await user.click(screen.getByRole('button', { name: 'Set up this phone' }))
}

describe('PhoneForm', () => {
  it.each([
    [true, '/'],
    [false, '/login'],
  ])('sets the phone up; signed in: %s', async (signedIn, where) => {
    vi.mocked(setUpPhone).mockResolvedValue({ ok: true, signedIn })
    await type()
    expect(setUpPhone).toHaveBeenCalledWith('abc def ghj')
    await waitFor(() => expect(replace).toHaveBeenCalledWith(where))
  })

  it('ends the alerts of whoever had the phone before, and only then goes in', async () => {
    vi.mocked(setUpPhone).mockResolvedValue({ ok: true, signedIn: true })
    let ended = () => {}
    vi.mocked(keepOnlyMyAlertsHere).mockReturnValue(
      new Promise((resolve) => {
        ended = resolve
      }),
    )
    await type()
    await waitFor(() => expect(keepOnlyMyAlertsHere).toHaveBeenCalledOnce())
    expect(replace).not.toHaveBeenCalled()
    ended()
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/'))
  })

  it.each([
    ['code_wrong', 'That code is not right. Check it and try again.'],
    ['code_expired', 'That code no longer works. Ask for a new one.'],
    ['code_locked', 'Too many wrong tries for that code. Ask for a new one.'],
    ['too_many', 'Too many attempts. Wait a few minutes and try again.'],
    ['cancelled', 'Nothing was set up. Try again.'],
    ['already_here', 'This phone can already sign in. Go to the sign-in page.'],
    ['failed', 'Setting up failed. Try again.'],
    ['phone_gone', 'Setting up failed. Try again.'],
  ] as const)('says what went wrong, by the field: %s', async (error, words) => {
    vi.mocked(setUpPhone).mockResolvedValue({ ok: false, error })
    await type()
    expect((await screen.findByTestId('phone-error')).textContent).toBe(words)
    expect(screen.getByLabelText('Code').getAttribute('aria-describedby')).toBe('phone-error')
    const go = screen.getByRole('button', { name: 'Set up this phone' }) as HTMLButtonElement
    expect(go.disabled).toBe(false)
    expect(replace).not.toHaveBeenCalled()
  })

  it.each([
    ['the browser has no passkeys', true, false, ' Or open this page in Safari or Chrome.'],
    ['the address can’t have them', false, true, ''],
  ])(
    'sends to the shared tablet, with nothing to type, where %s',
    async (_why, site, browser, or) => {
      vi.mocked(passkeysHere).mockReturnValue(browser)
      renderWithIntl(<PhoneForm available={site} />)
      expect((await screen.findByTestId('phone-error')).textContent).toBe(
        `This phone can't sign in this way. Use your PIN on the shared tablet.${or}`,
      )
      expect(screen.queryByLabelText('Code')).toBeNull()
    },
  )

  it('warns a phone that says it has no lock, and lets it try', async () => {
    vi.mocked(lockHere).mockResolvedValue(false)
    vi.mocked(setUpPhone).mockResolvedValue({ ok: false, error: 'no_lock_or_unsupported' })
    renderWithIntl(<PhoneForm available />)
    expect((await screen.findByTestId('phone-doubt')).textContent).toContain(TABLET)
    const user = userEvent.setup()
    await user.type(screen.getByLabelText('Code'), 'ABC-DEF-GHJ')
    await user.click(screen.getByRole('button', { name: 'Set up this phone' }))
    // Said once, as what went wrong.
    expect((await screen.findByTestId('phone-error')).textContent).toContain(TABLET)
    expect(screen.queryByTestId('phone-doubt')).toBeNull()
  })
})
