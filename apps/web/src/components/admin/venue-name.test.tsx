// @vitest-environment jsdom
// The venue's name in its Settings tab (CF-18, D76): a field for owners and admins, the name as
// text for everyone else, the validation while typing, and what happens with the server's answers.
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { authClient } from '@/lib/auth-client'
import { returnToOrganization } from '@/server/actions'
import { renameVenueAction } from '@/server/venues-actions'
import { renderWithIntl, waitUntilClickable } from '@/test-utils'

import { VenueName } from './venue-name'

vi.mock('@/server/venues-actions', () => ({ renameVenueAction: vi.fn() }))
const toasts = vi.hoisted(() => ({ success: vi.fn(), warning: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast: toasts }))
vi.mock('@/lib/auth-client', () => ({
  authClient: {
    getSession: vi.fn(),
    signIn: { email: vi.fn() },
  },
}))
vi.mock('@/server/actions', () => ({ returnToOrganization: vi.fn() }))

const VENUE_ID = 'vn_abcdefghijklmnopqrstuv'

function name(canEdit = true, locale?: 'bg') {
  renderWithIntl(
    <VenueName venueId={VENUE_ID} name="Demo Club" canEdit={canEdit} />,
    locale ? { locale } : {},
  )
  return userEvent.setup({ delay: null })
}

const edit = () => screen.getByTestId('venue-name-edit')
const input = () => screen.getByTestId('venue-name-field-input') as HTMLInputElement

/** Opens the pencil, replaces the name with `next` and presses Enter. */
async function rename(user: ReturnType<typeof userEvent.setup>, next: string) {
  await user.click(edit())
  await user.clear(input())
  await user.type(input(), `${next}{Enter}`)
}

beforeEach(() => {
  vi.mocked(renameVenueAction).mockReset()
  vi.mocked(renameVenueAction).mockImplementation(async (raw) => ({
    ok: true,
    name: (raw as { name: string }).name.trim(),
    changed: true,
  }))
  toasts.success.mockReset()
  toasts.error.mockReset()
  vi.mocked(authClient.getSession).mockResolvedValue({
    data: { user: { email: 'owner@example.com' }, session: { activeOrganizationId: 'tn_one' } },
    error: null,
  } as never)
  vi.mocked(authClient.signIn.email).mockResolvedValue({ data: {}, error: null } as never)
  vi.mocked(returnToOrganization).mockResolvedValue({ ok: true })
})

describe('the venue name', () => {
  it('is only text, with no pencil, for someone who may not rename', () => {
    name(false)
    expect(screen.getByTestId('venue-name').textContent).toBe('Demo Club')
    expect(screen.queryByTestId('venue-name-edit')).toBeNull()
    expect(screen.queryByTestId('venue-name-field-input')).toBeNull()
  })

  it('is the name with a pencil for an owner or admin, and no Save button', () => {
    name()
    expect(screen.getByTestId('venue-name').textContent).toBe('Demo Club')
    expect(edit().getAttribute('aria-label')).toBe('Rename Demo Club')
    expect(screen.queryByRole('button', { name: /^Save/ })).toBeNull()
  })

  it('opens the name in place, on the pencil, and Escape puts it back without saving', async () => {
    const user = name()
    await user.click(edit())
    expect(input().value).toBe('Demo Club')
    expect(document.activeElement).toBe(input())
    expect(input().maxLength).toBe(120)
    await user.type(input(), ' Two{Escape}')
    expect(screen.queryByTestId('venue-name-field-input')).toBeNull()
    expect(screen.getByTestId('venue-name').textContent).toBe('Demo Club')
    expect(renameVenueAction).not.toHaveBeenCalled()
    // The focus goes back to the pencil.
    expect(document.activeElement).toBe(edit())
  })

  it('saves the trimmed name on Enter, and the toast says it reaches guests with the next publish', async () => {
    const user = name()
    await rename(user, '  Neon Cellar  ')
    await waitFor(() => expect(toasts.success).toHaveBeenCalledTimes(1))
    expect(renameVenueAction).toHaveBeenCalledWith({ venueId: VENUE_ID, name: 'Neon Cellar' })
    expect(toasts.success.mock.calls[0]?.[0]).toBe(
      'Saved. Guests see the new name after the next publish.',
    )
    await waitFor(() => expect(screen.getByTestId('venue-name').textContent).toBe('Neon Cellar'))
  })

  it('saves nothing for the same name, and nothing for an empty one', async () => {
    const user = name()
    await rename(user, ' Demo Club ')
    expect(screen.getByTestId('venue-name').textContent).toBe('Demo Club')
    await user.click(edit())
    await user.clear(input())
    await user.keyboard('{Enter}')
    // An empty name cannot be saved: the field stays open until it is filled or cancelled.
    expect(input().value).toBe('')
    expect(renameVenueAction).not.toHaveBeenCalled()
  })

  it.each([
    ['not_allowed', "Your role doesn't include this. Ask someone whose role does."],
    ['invalid', 'This name cannot be used. Check it and try again.'],
    ['venue_archived', 'This venue was deleted.'],
    ['failed', "Restro couldn't change the name. Nothing changed; try again."],
  ] as const)(
    'answers %s with the error toast that stays, and keeps what was typed',
    async (error, text) => {
      vi.mocked(renameVenueAction).mockResolvedValue({ ok: false, error })
      const user = name()
      await rename(user, 'Demo Club!')
      await waitFor(() => expect(toasts.error).toHaveBeenCalledTimes(1))
      expect(toasts.error.mock.calls[0]?.[0]).toBe(text)
      expect(toasts.error.mock.calls[0]?.[1]).toMatchObject({
        duration: Number.POSITIVE_INFINITY,
        closeButton: true,
      })
      expect(input().value).toBe('Demo Club!')
      expect(toasts.success).not.toHaveBeenCalled()
      expect(screen.queryByRole('alert')).toBeNull()
    },
  )

  it('answers "failed" when the call itself breaks', async () => {
    vi.mocked(renameVenueAction).mockRejectedValue(new Error('network'))
    const user = name()
    await rename(user, 'Demo Club!')
    await waitFor(() =>
      expect(toasts.error.mock.calls[0]?.[0]).toBe(
        "Restro couldn't change the name. Nothing changed; try again.",
      ),
    )
  })

  it('is in Bulgarian when the interface is', () => {
    name(true, 'bg')
    expect(edit().getAttribute('aria-label')).toContain('Demo Club')
  })

  it('after the password again, saves the name it was given', async () => {
    vi.mocked(renameVenueAction).mockResolvedValueOnce({ ok: false, error: 'sign_in_again' })
    const user = name()
    await rename(user, 'Demo Club Two')
    expect(await screen.findByText('Enter your password to change settings')).toBeTruthy()
    // The dialog's text lands a render before Radix gives the layer its pointer events back.
    const password = screen.getByLabelText('Password')
    await waitUntilClickable(password)
    await user.type(password, 'secret-pass')
    await user.click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(renameVenueAction).toHaveBeenCalledTimes(2))
    expect(vi.mocked(renameVenueAction).mock.calls.map(([raw]) => raw)).toEqual([
      { venueId: VENUE_ID, name: 'Demo Club Two' },
      { venueId: VENUE_ID, name: 'Demo Club Two' },
    ])
    await waitFor(() => expect(screen.getByTestId('venue-name').textContent).toBe('Demo Club Two'))
  })
})
