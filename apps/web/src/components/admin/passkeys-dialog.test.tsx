// @vitest-environment jsdom
// Somebody's own passkeys, from their name menu (#1280): what the dialog shows, adds and ends, and
// that a shared device's menu has none of it.
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { SidebarProvider } from '@/components/ui/sidebar'
import {
  addPasskey,
  type MyPasskeys,
  myPasskeys,
  passkeysHere,
  removePasskey,
} from '@/service/own-phone'
import { stopPushOnThisBrowser } from '@/service/push-device'
import { MESSAGES, renderWithIntl } from '@/test-utils'

import { UserMenu, UserMenuItems } from './user-menu'

const replace = vi.fn()
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace, refresh: vi.fn() }),
  unstable_rethrow: () => undefined,
}))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
vi.mock('@/i18n/actions', () => ({ setAdminLocale: vi.fn() }))
vi.mock('@/server/actions', () => ({ returnToOrganization: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/auth-client', () => ({
  authClient: {
    getSession: vi.fn(async () => ({
      data: { user: { email: 'maria@demo-club.test' }, session: { activeOrganizationId: 'tn_1' } },
    })),
    signIn: { email: vi.fn(async () => ({ error: null })) },
  },
}))
vi.mock('@/service/push-device', () => ({ stopPushOnThisBrowser: vi.fn(async () => undefined) }))
vi.mock('@/service/own-phone', () => ({
  addPasskey: vi.fn(),
  myPasskeys: vi.fn(),
  passkeysHere: vi.fn(),
  removePasskey: vi.fn(),
}))

const PHONE = { id: 'key-1', device: 'iPhone', addedAt: '2027-01-02T10:00:00.000Z' }
const OTHER = { id: 'key-2', device: null, addedAt: '2026-12-20T10:00:00.000Z' }
type Key = typeof PHONE | typeof OTHER
const listed = (passkeys: readonly Key[], mayAdd: boolean, more: Partial<MyPasskeys> = {}) =>
  vi
    .mocked(myPasskeys)
    .mockResolvedValue({ ok: true, passkeys, mayAdd, onTablet: false, byCode: false, ...more })
const has = (...passkeys: Key[]) => listed(passkeys, true)

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }))
  vi.mocked(passkeysHere).mockReturnValue(true)
  has()
})

const openDialog = async (locale: 'en' | 'bg' = 'en') => {
  const user = userEvent.setup()
  renderWithIntl(
    <SidebarProvider>
      <UserMenu name="Maria" email="maria@demo-club.test" />
    </SidebarProvider>,
    { locale },
  )
  await user.click(screen.getByTestId('user-menu'))
  await user.click(await screen.findByTestId('passkeys'))
  return { user, dialog: within(await screen.findByTestId('passkeys-dialog')) }
}
const ADD = { name: 'Add a passkey' }

describe('the Passkeys dialog', () => {
  it.each(['en', 'bg'] as const)(
    'says what they are for, and that there are none (%s)',
    async (locale) => {
      const { dialog } = await openDialog(locale)
      const words = MESSAGES[locale].user
      expect(await dialog.findByText(words.passkey_none)).toBeTruthy()
      expect(dialog.getByText(words.passkey_line)).toBeTruthy()
      expect(dialog.getByRole('button', { name: words.passkey_add })).toBeTruthy()
    },
  )

  it('lists them with the day, and one whose device isn’t known', async () => {
    has(PHONE, OTHER)
    const { dialog } = await openDialog()
    expect(await dialog.findByText('iPhone')).toBeTruthy()
    expect(dialog.getByText('Since Jan 2, 2027')).toBeTruthy()
    expect(
      dialog.getByRole('button', { name: 'Remove: Another device, added Dec 20, 2026' }),
    ).toBeTruthy()
  })

  it('adds one and reads the list again', async () => {
    const { user, dialog } = await openDialog()
    vi.mocked(addPasskey).mockResolvedValue({ ok: true })
    const add = await dialog.findByRole('button', ADD)
    has(PHONE)
    await user.click(add)
    expect(await dialog.findByText('iPhone')).toBeTruthy()
    expect(toast.success).toHaveBeenCalledWith('Passkey added.')
  })

  it.each([
    ['cancelled', 'Nothing was set up. Try again.'],
    ['failed', 'Setting up failed. Try again.'],
    ['too_many', 'Too many attempts. Wait a few minutes and try again.'],
    ['already_here', 'This device already has your passkey.'],
    ['unsupported', MESSAGES.en.user.passkey_on_tablet],
    ['no_lock_or_unsupported', MESSAGES.en.user.passkey_no_lock],
  ] as const)('says why none was added: %s', async (error, sentence) => {
    vi.mocked(addPasskey).mockResolvedValue({ ok: false, error })
    const { user, dialog } = await openDialog()
    await user.click(await dialog.findByRole('button', ADD))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(sentence, expect.objectContaining({})),
    )
    expect(dialog.getByRole('button', ADD)).toHaveProperty('disabled', false)
  })

  it('asks for the password when the sign-in is old, and then adds it', async () => {
    vi.mocked(addPasskey).mockResolvedValueOnce({ ok: false, error: 'sign_in_again' })
    const { user, dialog } = await openDialog()
    await user.click(await dialog.findByRole('button', ADD))
    await user.type(await screen.findByLabelText('Password'), 'a-test-password-1')
    vi.mocked(addPasskey).mockResolvedValueOnce({ ok: true })
    await user.keyboard('{Enter}')
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Passkey added.'))
    expect(addPasskey).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['in a browser without passkeys', () => vi.mocked(passkeysHere).mockReturnValue(false)],
    ['to somebody whose phones come with codes', () => listed([PHONE], false, { byCode: true })],
  ])('offers no adding %s', async (_, given) => {
    has(PHONE)
    given()
    const { dialog } = await openDialog()
    await dialog.findByText('iPhone')
    expect(dialog.queryByRole('button', ADD)).toBeNull()
  })

  it.each(['en', 'bg'] as const)(
    'says why on a shared tablet, in place of adding (%s)',
    async (locale) => {
      listed([PHONE], false, { onTablet: true })
      const { dialog } = await openDialog(locale)
      const words = MESSAGES[locale].user
      expect(await dialog.findByText(words.passkey_on_tablet)).toBeTruthy()
      expect(dialog.queryByRole('button', { name: words.passkey_add })).toBeNull()
      expect(dialog.getByText('iPhone')).toBeTruthy()
    },
  )

  it('asks before it ends one, and keeps it when they say so', async () => {
    has(PHONE, OTHER)
    const { user, dialog } = await openDialog()
    const remove = await dialog.findByRole('button', { name: /^Remove: iPhone/ })
    await user.click(remove)
    expect(screen.getByText(MESSAGES.en.user.passkey_remove_body)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Keep passkey' }))
    expect(removePasskey).not.toHaveBeenCalled()
    await user.click(remove)
    vi.mocked(removePasskey).mockResolvedValue({ ok: true, signedOut: false })
    has(OTHER)
    await user.click(screen.getByRole('button', { name: 'Remove passkey' }))
    expect(removePasskey).toHaveBeenCalledWith('key-1')
    await waitFor(() => expect(dialog.queryByText('iPhone')).toBeNull())
    expect(toast.success).toHaveBeenCalledWith('Passkey removed.')
    expect(replace).not.toHaveBeenCalled()
  })

  it('says a phone set up with a code needs a new one', async () => {
    listed([PHONE], false, { byCode: true })
    const { user, dialog } = await openDialog()
    await user.click(await dialog.findByRole('button', { name: /^Remove: iPhone/ }))
    expect(screen.getByText(MESSAGES.en.user.passkey_remove_body_no_email)).toBeTruthy()
  })

  it('leaves for the sign-in page when this sign-in went with it', async () => {
    has(PHONE)
    vi.mocked(removePasskey).mockResolvedValue({ ok: true, signedOut: true })
    const { user, dialog } = await openDialog()
    await user.click(await dialog.findByRole('button', { name: /^Remove: iPhone/ }))
    await user.click(screen.getByRole('button', { name: 'Remove passkey' }))
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/login'))
    expect(stopPushOnThisBrowser).toHaveBeenCalledOnce()
  })

  it('says it could not end one, and leaves it in the list', async () => {
    has(PHONE)
    vi.mocked(removePasskey).mockResolvedValue({ ok: false, error: 'failed' })
    const { user, dialog } = await openDialog()
    await user.click(await dialog.findByRole('button', { name: /^Remove: iPhone/ }))
    await user.click(screen.getByRole('button', { name: 'Remove passkey' }))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        MESSAGES.en.ownerSettings.err.failed,
        expect.objectContaining({}),
      ),
    )
    expect(dialog.getByText('iPhone')).toBeTruthy()
  })

  it('offers the list again when it could not be read', async () => {
    vi.mocked(myPasskeys).mockResolvedValue({ ok: false, error: 'failed' })
    const { user, dialog } = await openDialog()
    const retry = await dialog.findByRole('button', { name: 'Try again' })
    expect(dialog.queryByRole('button', ADD)).toBeNull()
    has(PHONE)
    await user.click(retry)
    expect(await dialog.findByText('iPhone')).toBeTruthy()
  })
})

describe('a shared device’s menu', () => {
  it('has no passkeys', async () => {
    renderWithIntl(
      <DropdownMenu defaultOpen>
        <DropdownMenuTrigger>menu</DropdownMenuTrigger>
        <DropdownMenuContent>
          <UserMenuItems />
        </DropdownMenuContent>
      </DropdownMenu>,
    )
    expect(await screen.findByTestId('sign-out')).toBeTruthy()
    expect(screen.queryByTestId('passkeys')).toBeNull()
  })
})
