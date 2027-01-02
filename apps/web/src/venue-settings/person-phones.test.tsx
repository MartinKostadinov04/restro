// @vitest-environment jsdom
// A person's own phones in their sheet (#1280): the list, the one-time code while it waits, is used
// or runs out, and ending a phone.
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  addPhoneAction,
  cancelPhoneCodeAction,
  endPhoneAction,
  type PersonRead,
  readPhoneCodeAction,
} from '@/server/settings/staff-actions'
import { useSettingsRun } from '@/service/use-settings-run'
import { renderWithIntl } from '@/test-utils'

import { PersonPhones, PHONE_CODE_ASKED_MS } from './person-phones'

const refresh = vi.fn()
const router = { refresh }
vi.mock('next/navigation', async (original) => ({
  ...(await original<typeof import('next/navigation')>()),
  useRouter: () => router,
}))
vi.mock('@/server/settings/staff-actions', () => ({
  addPhoneAction: vi.fn(),
  cancelPhoneCodeAction: vi.fn(),
  readPhoneCodeAction: vi.fn(),
  endPhoneAction: vi.fn(),
}))
vi.mock('@/lib/auth-client', () => ({ authClient: { getSession: vi.fn() } }))
vi.mock('@/server/actions', () => ({ returnToOrganization: vi.fn() }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const VENUE = 'vn_0000000000000000000001'
const ANA = 'sm_0000000000000000000001'
const CODE = 'pc_0000000000000000000001'
const PHONE = 'pn_0000000000000000000001'
const OK = { ok: true, details: {} } as const

const phone = (over: Partial<PersonRead['phones'][number]> = {}): PersonRead['phones'][number] => ({
  id: PHONE,
  device: 'iPhone',
  addedAt: '2026-12-01T10:00:00.000Z' as never,
  givenBy: { name: 'Boris' },
  ...over,
})
const person = (over: Partial<PersonRead> = {}): PersonRead => ({
  id: ANA,
  name: 'Ana',
  roles: [],
  permissions: [],
  rolesElsewhere: false,
  mayChange: true,
  phones: [],
  ownAccount: false,
  mayAddPhone: true,
  mayEndPhone: true,
  ...over,
})

function Section({ known }: { known: PersonRead }) {
  const runner = useSettingsRun('owner@example.test')
  return (
    <>
      <PersonPhones
        known={known}
        venueId={VENUE}
        timeZone="Pacific/Auckland"
        runner={runner}
        words={() => undefined}
      />
      {runner.dialog}
    </>
  )
}
const draw = (over: Partial<PersonRead> = {}) => renderWithIntl(<Section known={person(over)} />)

beforeEach(() => {
  for (const mock of [
    addPhoneAction,
    cancelPhoneCodeAction,
    readPhoneCodeAction,
    endPhoneAction,
    toast.success,
    toast.error,
    refresh,
  ]) {
    vi.mocked(mock).mockReset()
  }
  vi.mocked(addPhoneAction).mockResolvedValue({
    ok: true,
    codeId: CODE,
    code: 'ABC-DEF-GHJ',
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  })
  vi.mocked(readPhoneCodeAction).mockResolvedValue({ ...OK, state: 'waiting' })
})
afterEach(() => vi.useRealTimers())

describe('the phones', () => {
  it('are listed with who added each, as far as that may be told', () => {
    draw({
      phones: [
        phone({ device: null, givenBy: 'restro' }),
        phone({ id: 'pn_2' }),
        // The evening of the 1st in London is the 2nd at the venue.
        phone({
          id: 'pn_3',
          device: 'Android',
          givenBy: null,
          addedAt: '2026-12-01T20:00:00.000Z' as never,
        }),
      ],
    })
    const rows = screen.getAllByRole('listitem').map((row) => row.textContent)
    expect(rows[0]).toMatch(/^PhoneAdded Dec 1, 2026 by Restro's team/)
    expect(rows[1]).toMatch(/^iPhoneAdded Dec 1, 2026 by Boris/)
    expect(rows[2]).toMatch(/^AndroidSince Dec 2, 2026/)
  })

  it('offer nothing to somebody who may only look', () => {
    draw({ phones: [phone()], mayAddPhone: false, mayEndPhone: false })
    expect(screen.getByText('iPhone')).toBeTruthy()
    expect(screen.queryAllByRole('button')).toEqual([])
  })

  it('are for somebody with an email to add themselves, and it says where', () => {
    draw({ ownAccount: true, mayAddPhone: false })
    const section = screen.getByTestId('person-phones')
    expect(section.textContent).toContain('signs in with email. They add a phone themselves')
    expect(section.textContent).not.toContain('No phones yet')
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('are not spoken of to somebody who does not manage that person', () => {
    draw({ ownAccount: true, mayAddPhone: false, mayEndPhone: false })
    expect(screen.queryByTestId('person-phones')).toBeNull()
  })

  it('are removed after a question that says what it does', async () => {
    vi.mocked(endPhoneAction).mockResolvedValue(OK)
    const user = userEvent.setup()
    draw({ phones: [phone()] })
    await user.click(screen.getByRole('button', { name: 'Remove: iPhone, added Dec 1, 2026' }))
    const dialog = await screen.findByRole('dialog', { name: 'Remove this phone?' })
    expect(dialog.textContent).toContain('on any device that shares its passkey')
    expect(endPhoneAction).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole('button', { name: 'Remove phone' }))
    expect(endPhoneAction).toHaveBeenCalledWith({ venueId: VENUE, phoneId: PHONE })
    await waitFor(() => expect(vi.mocked(toast.success).mock.calls[0]?.[0]).toBe('Phone removed.'))
    // Ended for good: no Undo.
    expect(vi.mocked(toast.success).mock.calls[0]?.[1]).toEqual({})
    expect(document.activeElement?.textContent).toBe('Phones')
  })

  it('are read again when one could not be removed', async () => {
    vi.mocked(endPhoneAction).mockResolvedValue({ ok: false, error: 'phone_missing' })
    const user = userEvent.setup()
    draw({ phones: [phone()] })
    await user.click(screen.getByRole('button', { name: /^Remove/ }))
    await user.click(await screen.findByRole('button', { name: 'Remove phone' }))
    await waitFor(() => expect(refresh).toHaveBeenCalled())
    expect(toast.error).toHaveBeenCalled()
  })
})

describe('the code', () => {
  /** Opens the dialog with the clock in the test's hand. */
  const open = async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, now: new Date('2026-12-01T20:05:00.000Z') })
    vi.mocked(addPhoneAction).mockResolvedValue({
      ok: true,
      codeId: CODE,
      code: 'ABC-DEF-GHJ',
      expiresAt: '2026-12-01T20:15:00.000Z',
    })
    draw()
    fireEvent.click(screen.getByRole('button', { name: 'Add a phone' }))
    return screen.findByRole('dialog', { name: 'Code for Ana' })
  }
  const later = (ms = PHONE_CODE_ASKED_MS) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms)
    })

  it('is shown with the page to type it in, and waits for the phone', async () => {
    const dialog = await open()
    expect(addPhoneAction).toHaveBeenCalledWith({ venueId: VENUE, staffMemberId: ANA })
    expect(screen.getByTestId('person-phone-code').textContent).toBe('ABC-DEF-GHJ')
    expect(dialog.textContent).toContain(`open ${window.location.origin}/phone and type the code`)
    // Until when, as the venue's clocks say it, wherever whoever looks is.
    expect(dialog.textContent?.match(/9:15 AM/g)).toHaveLength(2)
    expect(within(dialog).getByRole('status').textContent).toMatch(
      /^Waiting for the phone\..*9:15 AM/,
    )
  })

  it('says the phone is in, reads the list again and asks no more', async () => {
    const dialog = await open()
    vi.mocked(readPhoneCodeAction).mockResolvedValue({ ...OK, state: 'added' })
    await later()
    expect(readPhoneCodeAction).toHaveBeenCalledWith({ venueId: VENUE, codeId: CODE })
    expect(within(dialog).getByRole('status').textContent).toBe('Phone added.')
    expect(dialog.textContent).not.toContain('type the code')
    expect(screen.queryByTestId('person-phone-code')).toBeNull()
    expect(within(dialog).queryByRole('button', { name: 'Cancel the code' })).toBeNull()
    expect(refresh).toHaveBeenCalledTimes(1)
    await later(PHONE_CODE_ASKED_MS * 3)
    expect(readPhoneCodeAction).toHaveBeenCalledTimes(1)
  })

  it('still waits once the dialog is closed, and gives the focus back', async () => {
    const dialog = await open()
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(cancelPhoneCodeAction).not.toHaveBeenCalled()
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Add a phone'))
    vi.mocked(readPhoneCodeAction).mockResolvedValue({ ...OK, state: 'added' })
    await later()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('says it no longer works, and shows it no more', async () => {
    const dialog = await open()
    vi.mocked(readPhoneCodeAction).mockResolvedValue({ ...OK, state: 'over' })
    await later()
    expect(within(dialog).getByRole('status').textContent).toBe(
      'The code no longer works. Close this and add the phone again.',
    )
    expect(dialog.textContent).not.toContain('type the code')
    expect(screen.queryByTestId('person-phone-code')).toBeNull()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('goes on waiting through a lost connection, and ends with its time', async () => {
    const dialog = await open()
    vi.mocked(readPhoneCodeAction).mockRejectedValue(new Error('down'))
    await later()
    expect(within(dialog).getByRole('status').textContent).toContain('Waiting for the phone.')
    await later(600_000)
    expect(within(dialog).getByRole('status').textContent).toContain('no longer works')
  })

  it('is taken back with Cancel the code', async () => {
    vi.mocked(cancelPhoneCodeAction).mockResolvedValue(OK)
    const dialog = await open()
    const cancel = within(dialog).getByRole<HTMLButtonElement>('button', {
      name: 'Cancel the code',
    })
    await waitFor(() => expect(cancel.disabled).toBe(false))
    fireEvent.click(cancel)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(cancelPhoneCodeAction).toHaveBeenCalledWith({ venueId: VENUE, codeId: CODE })
    await later(PHONE_CODE_ASKED_MS * 2)
    expect(readPhoneCodeAction).not.toHaveBeenCalled()
  })

  it('is not made while too many wait, and says so', async () => {
    vi.mocked(addPhoneAction).mockResolvedValue({ ok: false, error: 'too_many_codes' })
    draw()
    fireEvent.click(screen.getByRole('button', { name: 'Add a phone' }))
    await waitFor(() =>
      expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toContain('Too many phone codes'),
    )
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
