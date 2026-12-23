// @vitest-environment jsdom
// Settings › General (S3, D84, D91): the organisation's name and address name. An owner renames
// the organisation with the pencil (Enter saves, Escape cancels) and edits the address name in a
// field with its own Save; anyone else sees the values as text. The preview of the address, the
// shape check while typed, the suggestion from the name, the leave-page warning with "Unsaved",
// and what happens with the server's answers (the rules are the action's, tested in
// server/organization-actions.test.ts).
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { updateOrganizationAction } from '@/server/organization-actions'
import { DRAWN_IN, renderWithIntl } from '@/test-utils'

import { OrganizationGeneral } from './organization-general'

vi.mock('@/server/organization-actions', () => ({ updateOrganizationAction: vi.fn() }))
const toasts = vi.hoisted(() => ({ success: vi.fn(), warning: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast: toasts }))

function general(
  overrides: Partial<Parameters<typeof OrganizationGeneral>[0]> = {},
  locale?: 'bg',
) {
  renderWithIntl(
    <OrganizationGeneral name="Нощна група" slug="night-group" canEdit {...overrides} />,
    locale ? { locale } : {},
  )
  return userEvent.setup({ delay: null })
}

const nameEdit = () => screen.getByTestId('general-name-edit')
const nameInput = () => screen.getByTestId('general-name-field-input') as HTMLInputElement
const nameText = () => screen.getByTestId('general-name-text').textContent
const slugInput = () => screen.getByTestId('general-slug-input') as HTMLInputElement
const slugSave = () => screen.getByTestId('general-slug-save') as HTMLButtonElement
const preview = () => screen.getByTestId('general-slug-preview').textContent

/** Opens the pencil, replaces the name with `next` and presses Enter. */
async function rename(user: ReturnType<typeof userEvent.setup>, next: string) {
  await user.click(nameEdit())
  await user.clear(nameInput())
  await user.type(nameInput(), `${next}{Enter}`)
}

const REFUSED = { duration: Number.POSITIVE_INFINITY, closeButton: true }

beforeEach(() => {
  vi.mocked(updateOrganizationAction).mockReset()
  toasts.success.mockReset()
  toasts.warning.mockReset()
  toasts.error.mockReset()
})

describe('Settings › General for an owner', () => {
  it('renders every message of the page in both languages without a formatting error', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      for (const locale of [undefined, 'bg'] as const) {
        general({}, locale)
        expect(screen.getByText(/after \/m\/|след \/m\//)).toBeTruthy()
        cleanup()
      }
      expect(errors).not.toHaveBeenCalled()
    } finally {
      errors.mockRestore()
    }
  })

  it('shows the name with a pencil and the address name in a field whose Save waits for a change', () => {
    general()
    expect(nameText()).toBe('Нощна група')
    expect(nameEdit().getAttribute('aria-label')).toBe('Rename Нощна група')
    expect(screen.queryByTestId('general-name-field-input')).toBeNull()
    expect(screen.queryByTestId('general-name-save')).toBeNull()
    expect(slugInput().value).toBe('night-group')
    expect(slugSave().disabled).toBe(true)
    expect(screen.queryByTestId('unsaved')).toBeNull()
    expect(screen.queryByTestId('general-read-only')).toBeNull()
  })

  it('previews the whole address, follows what is typed, and says the old address keeps working', async () => {
    const user = general()
    expect(preview()).toBe('/m/night-group/your-venue')
    expect(screen.getByTestId('general-slug-keep').textContent).toContain(
      'The old address keeps working',
    )
    await user.clear(slugInput())
    await user.type(slugInput(), 'day-group')
    expect(preview()).toBe('/m/day-group/your-venue')
  })

  it('checks the shape of the address name as it is typed: lower-case, spaces become hyphens, nothing else', async () => {
    const user = general()
    await user.clear(slugInput())
    await user.type(slugInput(), 'My Own')
    expect(slugInput().value).toBe('my-own')
    expect(slugSave().disabled).toBe(false)
    expect(slugInput().getAttribute('aria-invalid')).toBeNull()

    await user.clear(slugInput())
    await user.type(slugInput(), 'Not_a_slug!')
    // No red text under the field: the field is marked, and Save says what is wrong in the toast.
    expect(slugInput().getAttribute('aria-invalid')).toBe('true')
    expect(screen.queryByRole('alert')).toBeNull()
    // The preview does not show an address nobody could use.
    expect(preview()).toBe('/m/night-group/your-venue')
    await user.click(slugSave())
    expect(toasts.error).toHaveBeenCalledWith(
      'Use lower-case Latin letters, digits and single hyphens, for example night-group.',
      REFUSED,
    )
    expect(updateOrganizationAction).not.toHaveBeenCalled()
  })

  it('suggests an address name from the saved name, in Latin letters', async () => {
    const user = general()
    const suggest = screen.getByTestId('general-slug-suggest') as HTMLButtonElement
    // "Нощна група" is transliterated.
    expect(suggest.disabled).toBe(false)
    await user.click(suggest)
    expect(slugInput().value).toBe('noshtna-grupa')
    expect(slugSave().disabled).toBe(false)
    expect(suggest.disabled).toBe(true)
  })

  it('opens the name in place; Escape closes it and saves nothing', async () => {
    const user = general()
    await user.click(nameEdit())
    expect(nameInput().value).toBe('Нощна група')
    expect(nameInput().maxLength).toBe(200)
    await user.type(nameInput(), '2{Escape}')
    expect(screen.queryByTestId('general-name-field-input')).toBeNull()
    expect(nameText()).toBe('Нощна група')
    expect(document.activeElement).toBe(nameEdit())
    expect(updateOrganizationAction).not.toHaveBeenCalled()
  })

  it('does not save an empty name or the same one', async () => {
    const user = general()
    await user.click(nameEdit())
    await user.clear(nameInput())
    await user.keyboard('{Enter}')
    expect(nameInput().value).toBe('')
    await user.type(nameInput(), '  Нощна група ')
    await user.keyboard('{Enter}')
    expect(updateOrganizationAction).not.toHaveBeenCalled()
    expect(nameText()).toBe('Нощна група')
  })

  it('saves the name alone, trimmed, on Enter, and says so', async () => {
    vi.mocked(updateOrganizationAction).mockResolvedValue({
      ok: true,
      name: 'Day Group',
      slug: 'night-group',
      filesQueued: true,
    })
    const user = general()
    await rename(user, '  Day Group  ')

    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith('Name saved.'))
    expect(updateOrganizationAction).toHaveBeenCalledWith({
      organizationId: DRAWN_IN,
      name: 'Day Group',
    })
    await waitFor(() => expect(nameText()).toBe('Day Group'))
    // The address name was not touched.
    expect(slugInput().value).toBe('night-group')
  })

  it('saves the address name alone, and shows the new address', async () => {
    vi.mocked(updateOrganizationAction).mockResolvedValue({
      ok: true,
      name: 'Нощна група',
      slug: 'day-group',
      filesQueued: true,
    })
    const user = general()
    await user.clear(slugInput())
    await user.type(slugInput(), 'day-group')
    await user.click(slugSave())

    await waitFor(() => expect(toasts.success).toHaveBeenCalledTimes(1))
    expect(updateOrganizationAction).toHaveBeenCalledWith({
      organizationId: DRAWN_IN,
      slug: 'day-group',
    })
    expect(String(toasts.success.mock.calls[0]?.[0])).toContain(
      'Guests who open the old address are taken to the new one',
    )
    expect(toasts.warning).not.toHaveBeenCalled()
    expect(preview()).toBe('/m/day-group/your-venue')
    await waitFor(() => expect(slugSave().disabled).toBe(true))
    expect(screen.queryByTestId('unsaved')).toBeNull()
    expect(nameText()).toBe('Нощна група')
  })

  it('warns when the saved address name could not be carried to the guest files yet', async () => {
    vi.mocked(updateOrganizationAction).mockResolvedValue({
      ok: true,
      name: 'Нощна група',
      slug: 'day-group',
      filesQueued: false,
    })
    const user = general()
    await user.clear(slugInput())
    await user.type(slugInput(), 'day-group')
    await user.click(slugSave())

    await waitFor(() => expect(toasts.warning).toHaveBeenCalledTimes(1))
    expect(String(toasts.warning.mock.calls[0]?.[0])).toContain('publish a menu')
    expect(toasts.success).not.toHaveBeenCalled()
    // It is saved all the same.
    expect(preview()).toBe('/m/day-group/your-venue')
  })

  it('says what went wrong for each refusal of the address name in the toast that stays, and keeps what was typed', async () => {
    for (const [error, text] of [
      ['not_allowed', "Only an owner can change the organisation's name or address name."],
      ['invalid', 'This cannot be used. Check it and try again.'],
      [
        'taken',
        'Another organisation has this address name, or had it before. Choose another one.',
      ],
      ['failed', "Restro couldn't save this. Nothing changed; try again."],
    ] as const) {
      toasts.error.mockReset()
      vi.mocked(updateOrganizationAction).mockResolvedValue({ ok: false, error })
      const user = general()
      await user.clear(slugInput())
      await user.type(slugInput(), 'day-group')
      await user.click(slugSave())
      await waitFor(() => expect(toasts.error).toHaveBeenCalledWith(text, REFUSED))
      expect(slugInput().value).toBe('day-group')
      expect(screen.queryByRole('alert')).toBeNull()
      cleanup()
    }
  })

  it('says what went wrong when the name is refused, and leaves the field open with what was typed', async () => {
    vi.mocked(updateOrganizationAction).mockResolvedValue({ ok: false, error: 'not_allowed' })
    const user = general()
    await rename(user, 'Нощна група 2')
    await waitFor(() =>
      expect(toasts.error).toHaveBeenCalledWith(
        "Only an owner can change the organisation's name or address name.",
        REFUSED,
      ),
    )
    expect(toasts.success).not.toHaveBeenCalled()
    expect(nameInput().value).toBe('Нощна група 2')
  })

  it('treats a failing call like a failed save', async () => {
    vi.mocked(updateOrganizationAction).mockRejectedValue(new Error('network'))
    const user = general()
    await user.clear(slugInput())
    await user.type(slugInput(), 'day-group')
    await user.click(slugSave())
    await waitFor(() =>
      expect(toasts.error).toHaveBeenCalledWith(
        "Restro couldn't save this. Nothing changed; try again.",
        REFUSED,
      ),
    )
  })

  it('shows "Unsaved" and warns before leaving only while the address name holds an edit', async () => {
    const user = general()
    const leave = () => {
      const event = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    }
    expect(leave()).toBe(false)
    // Opening the name's pencil is not an unsaved edit of a form.
    await user.click(nameEdit())
    expect(leave()).toBe(false)
    await user.keyboard('{Escape}')

    await user.type(slugInput(), '2')
    expect(screen.getByTestId('unsaved').textContent).toBe('Unsaved')
    expect(leave()).toBe(true)
    await user.type(slugInput(), '{Backspace}')
    expect(screen.queryByTestId('unsaved')).toBeNull()
    expect(leave()).toBe(false)
    fireEvent.change(slugInput(), { target: { value: 'other' } })
    expect(leave()).toBe(true)
  })
})

describe('Settings › General for an admin or a member', () => {
  it('shows the name and the address name as text, with no pencil, no field and no Save', () => {
    general({ canEdit: false })
    expect(nameText()).toBe('Нощна група')
    expect(screen.getByTestId('general-slug-text').textContent).toBe('night-group')
    expect(preview()).toBe('/m/night-group/your-venue')
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByTestId('general-name-edit')).toBeNull()
    expect(screen.queryByTestId('general-slug-save')).toBeNull()
    expect(screen.queryByTestId('general-slug-suggest')).toBeNull()
    expect(screen.getByTestId('general-read-only').textContent).toBe(
      'Only an owner can change this.',
    )
    expect(updateOrganizationAction).not.toHaveBeenCalled()
  })
})

describe('Settings › General in Bulgarian', () => {
  it('is in Bulgarian when the interface is', () => {
    general({}, 'bg')
    expect(screen.getByLabelText('Име в адреса')).toBe(slugInput())
    expect(slugSave().textContent).toBe('Запази името в адреса')
  })
})
