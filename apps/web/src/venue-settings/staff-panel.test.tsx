// @vitest-environment jsdom
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { authClient } from '@/lib/auth-client'
import { returnToOrganization } from '@/server/actions'
import {
  addPersonAction,
  assignRoleAction,
  linkAccountAction,
  newPinAction,
  removeForGoodAction,
  removeFromVenueAction,
  resetRoleAction,
  revealPinAction,
  revokeSharedDeviceAction,
  setPinFallAction,
  updateRoleAction,
} from '@/server/settings/staff-actions'
import type { StaffView } from '@/server/settings/staff-view'
import { renderWithIntl, waitUntilClickable } from '@/test-utils'
import { PIN_FALL_ROWS } from './pin-fall'
import { StaffPanel } from './staff-panel'
import { PIN_SHOWN_MS } from './staff-people'

vi.mock('@/server/settings/staff-actions', () => ({
  addPersonAction: vi.fn(),
  assignRoleAction: vi.fn(),
  linkAccountAction: vi.fn(),
  newPinAction: vi.fn(),
  removeForGoodAction: vi.fn(),
  removeFromVenueAction: vi.fn(),
  renamePersonAction: vi.fn(),
  revealPinAction: vi.fn(),
  copyRoleAction: vi.fn(),
  updateRoleAction: vi.fn(),
  resetRoleAction: vi.fn(),
  archiveRoleAction: vi.fn(),
  revokeSharedDeviceAction: vi.fn(),
  setPinFallAction: vi.fn(),
  addDeviceAction: vi.fn(),
  cancelDeviceCodeAction: vi.fn(),
  setDeviceRoleAction: vi.fn(),
}))
vi.mock('@/lib/auth-client', () => ({
  authClient: {
    getSession: vi.fn(),
    signIn: { email: vi.fn() },
  },
}))
vi.mock('@/server/actions', () => ({ returnToOrganization: vi.fn() }))
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), message: vi.fn() },
}))

const VENUE = 'vn_0000000000000000000001'
const ANA = 'sm_0000000000000000000001'
const OWNER_ISH = 'sm_0000000000000000000002'

const STAFF_PERMISSIONS = [
  'tables.open_close',
  'tables.resume',
  'ordering.pause',
  'alerts.answer',
  'night.view',
] as const
const ALL_PERMISSIONS = [
  ...STAFF_PERMISSIONS,
  'ordering.lift',
  'sold_out',
  'log.view',
  'night.view_full',
  'money.follow_up',
  'settings.guards',
  'settings.codes',
  'settings.payment_tables',
  'settings.alerts',
  'settings.connect_payments',
  'settings.roles',
] as const

const TEAM_KEYS: StaffView['may'] = [
  'people.see',
  'people.edit',
  'people.give_role',
  'people.remove',
  'people.pin',
  'people.phone',
  'roles.see',
  'roles.edit',
  'devices.see',
  'devices.add',
  'devices.remove',
]

const TABLET_ROLES = [
  { ref: 'shared_tablet', name: 'Shared tablet', kind: 'shared_tablet' },
  { ref: 'staff', name: 'Staff', kind: 'staff' },
] as const

function view(overrides: Partial<StaffView> = {}): StaffView {
  return {
    venueId: VENUE,
    venueName: 'Club Nova',
    roles: [
      {
        ref: 'staff',
        name: 'Staff',
        defaultKind: 'staff',
        readOnly: false,
        permissions: STAFF_PERMISSIONS,
        edited: false,
        newPermissions: [],
        shipped: STAFF_PERMISSIONS,
        people: 1,
        givable: true,
        changeable: true,
      },
      {
        ref: 'manager',
        name: 'Manager',
        defaultKind: 'manager',
        readOnly: false,
        permissions: [...STAFF_PERMISSIONS, 'ordering.lift', 'log.view'],
        edited: false,
        newPermissions: [],
        shipped: [...STAFF_PERMISSIONS, 'ordering.lift', 'log.view'],
        people: 0,
        givable: true,
        changeable: true,
      },
      {
        ref: 'owner',
        name: 'Owner',
        defaultKind: 'owner',
        readOnly: true,
        permissions: ALL_PERMISSIONS,
        edited: false,
        newPermissions: [],
        shipped: ALL_PERMISSIONS,
        people: 1,
        givable: true,
        changeable: true,
      },
      {
        ref: 'rl_0000000000000000000009',
        name: 'Bar lead',
        defaultKind: null,
        readOnly: false,
        permissions: ['tables.open_close'],
        edited: false,
        newPermissions: [],
        shipped: [],
        people: 0,
        givable: true,
        changeable: true,
      },
    ],
    people: [
      {
        id: ANA,
        name: 'Ana',
        roleRef: 'staff',
        hasPin: true,
        accountId: null,
        everywhere: false,
        telegramGroup: false,
        manageable: true,
      },
      {
        id: OWNER_ISH,
        name: 'Boris',
        roleRef: 'owner',
        hasPin: true,
        accountId: 'u1',
        everywhere: true,
        telegramGroup: false,
        manageable: false,
      },
    ],
    withoutRole: [],
    telegramGroup: false,
    accounts: [],
    devices: [],
    pendingDevices: [],
    may: TEAM_KEYS.filter((key) => key !== 'devices.add'),
    tabletRoles: TABLET_ROLES,
    held: ['tables.open_close', 'settings.roles', 'settings.reservations'],
    operator: false,
    mayMovePinFall: true,
    pinFall: { falls: DEFAULT_FALLS, settingsExist: true },
    email: 'owner@example.com',
    ...overrides,
  }
}

/** D141's default, as the screen's own list states it (the venue has moved nothing). */
const DEFAULT_FALLS = Object.fromEntries(
  PIN_FALL_ROWS.map((row) => [row.action, row.fall]),
) as StaffView['pinFall']['falls']

const OK = { ok: true, details: {} } as const

beforeEach(() => {
  for (const action of [
    addPersonAction,
    assignRoleAction,
    linkAccountAction,
    newPinAction,
    removeForGoodAction,
    removeFromVenueAction,
    revealPinAction,
    revokeSharedDeviceAction,
    setPinFallAction,
    updateRoleAction,
  ]) {
    vi.mocked(action).mockReset()
  }
  vi.mocked(toast.success).mockReset()
  vi.mocked(toast.error).mockReset()
  vi.mocked(authClient.signIn.email).mockReset()
  vi.mocked(authClient.getSession).mockReset()
  vi.mocked(authClient.getSession).mockResolvedValue({
    data: { session: { activeOrganizationId: 'tn_second' } },
    error: null,
  } as never)
  vi.mocked(returnToOrganization).mockReset()
  vi.mocked(returnToOrganization).mockResolvedValue({ ok: true })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('Settings › Staff and roles', () => {
  it('shows the empty state with a filled "Add person" while nobody works here', () => {
    renderWithIntl(<StaffPanel view={view({ people: [] })} />)
    expect(screen.getByTestId('staff-empty').textContent).toContain(
      'Add the people who work at Club Nova. Each gets a PIN for the bar tablet; no email needed.',
    )
    expect(screen.getAllByRole('button', { name: 'Add person' })).toHaveLength(1)
  })

  it('adds a person and shows the PIN once, in the result', async () => {
    vi.mocked(addPersonAction).mockResolvedValue({
      ok: true,
      details: {},
      staffMemberId: 'sm_0000000000000000000003',
      pin: '4821',
    })
    const user = userEvent.setup()
    renderWithIntl(<StaffPanel view={view()} />)
    await user.click(screen.getByRole('button', { name: 'Add person' }))
    await user.type(screen.getByLabelText('Name'), 'Mila')
    await user.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() =>
      expect(addPersonAction).toHaveBeenCalledWith({
        venueId: VENUE,
        displayName: 'Mila',
        roleId: 'staff',
      }),
    )
    const result = await screen.findByTestId('pin-result')
    expect(result.textContent).toBe("Mila's PIN is 4821. They use it on the bar tablet.")
    await user.click(screen.getByRole('button', { name: 'Done' }))
    expect(screen.queryByTestId('pin-result')).toBeNull()
  })

  it('shows a PIN behind the eye for 30 seconds, then hides it again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.mocked(revealPinAction).mockResolvedValue({
      ok: true,
      details: {},
      staffMemberId: ANA,
      pin: '4821',
    })
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    renderWithIntl(<StaffPanel view={view()} />)
    expect(screen.getByTestId(`pin-${ANA}`).textContent).toBe('••••')
    await user.click(screen.getByRole('button', { name: 'Show PIN: Ana' }))
    await waitFor(() => expect(screen.getByTestId(`pin-${ANA}`).textContent).toBe('4821'))
    await act(async () => {
      vi.advanceTimersByTime(PIN_SHOWN_MS + 10)
    })
    expect(screen.getByTestId(`pin-${ANA}`).textContent).toBe('••••')
  })

  it('draws a person the actor may not manage with a name, a role and one line, no controls', () => {
    renderWithIntl(<StaffPanel view={view()} />)
    const row = screen.getByText('Boris').closest('li') as HTMLElement
    expect(
      within(row).getByText("You can't change this person: they have permissions you don't."),
    ).toBeTruthy()
    expect(within(row).queryByRole('combobox')).toBeNull()
    expect(within(row).queryByRole('button')).toBeNull()
  })

  it('shows the new PIN when giving a role drew one, and none otherwise (#1278)', async () => {
    const user = userEvent.setup()
    vi.mocked(assignRoleAction).mockResolvedValue({ ...OK, pin: '4821' })
    renderWithIntl(<StaffPanel view={view()} />)
    const pick = async () => {
      await user.click(screen.getAllByRole('combobox')[0] as HTMLElement)
      const other = (await screen.findAllByRole('option')).find(
        (option) => option.getAttribute('aria-selected') !== 'true',
      )
      await user.click(other as HTMLElement)
    }
    await pick()
    expect((await screen.findByTestId('pin-result')).textContent).toContain('4821')
    await user.click(screen.getByRole('button', { name: 'Done' }))

    vi.mocked(assignRoleAction).mockResolvedValue({ ...OK, pin: null })
    await pick()
    expect((await screen.findByTestId('pin-result')).textContent).toBe(
      "The PIN was made but can't be shown right now. Show it with the eye button.",
    )
    await user.click(screen.getByRole('button', { name: 'Done' }))

    vi.mocked(assignRoleAction).mockResolvedValue(OK)
    vi.mocked(toast.success).mockClear()
    await pick()
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    expect(screen.queryByTestId('pin-result')).toBeNull()
  })

  it('tells somebody whose role shows no PINs who can, and not of an eye button', async () => {
    const user = userEvent.setup()
    vi.mocked(addPersonAction).mockResolvedValue({
      ...OK,
      staffMemberId: 'sm_0000000000000000000003',
      pin: null,
    })
    const { may } = view()
    renderWithIntl(<StaffPanel view={view({ may: may.filter((key) => key !== 'people.pin') })} />)
    await user.click(screen.getByRole('button', { name: 'Add person' }))
    await user.type(screen.getByLabelText('Name'), 'Mila')
    await user.click(screen.getByRole('button', { name: 'Add' }))
    expect((await screen.findByTestId('pin-result')).textContent).toBe(
      "Mila has a new PIN, but your role doesn't let you see it. Ask someone whose role does.",
    )
  })

  it('puts a removed person back on Undo', async () => {
    vi.mocked(removeFromVenueAction).mockResolvedValue(OK)
    vi.mocked(assignRoleAction).mockResolvedValue(OK)
    const user = userEvent.setup()
    renderWithIntl(<StaffPanel view={view()} />)
    await user.click(screen.getByRole('button', { name: 'Ana' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Remove from Club Nova' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    const options = vi.mocked(toast.success).mock.calls[0]?.[1] as unknown as {
      action: { onClick: () => void }
    }
    options.action.onClick()
    await waitFor(() =>
      expect(assignRoleAction).toHaveBeenCalledWith({
        venueId: VENUE,
        staffMemberId: ANA,
        roleId: 'staff',
      }),
    )
  })

  describe('leaving (#1252)', () => {
    const TELEGRAM =
      'If Ana is in the Telegram group, remove them there too. Until then they can still read the alerts in it.'
    const ana = (over: Partial<StaffView['people'][number]> = {}) => {
      const person = view().people[0]
      if (person === undefined) throw new Error('no Ana')
      return { ...person, ...over }
    }
    const choose = async (shown: StaffView, item: string) => {
      const user = userEvent.setup()
      renderWithIntl(<StaffPanel view={shown} />)
      await user.click(screen.getByRole('button', { name: 'Ana' }))
      await user.click(await screen.findByRole('menuitem', { name: item }))
      return user
    }
    const said = () => vi.mocked(toast.success).mock.calls[0]

    it.each([
      [
        'a PIN only',
        {},
        'Ana is removed from every venue and their PIN stops working. Their past actions stay in the Log.',
        false,
      ],
      [
        'a PIN only and a Telegram group',
        { telegramGroup: true },
        'Ana is removed from every venue and their PIN stops working. Their past actions stay in the Log.',
        true,
      ],
      [
        'their own account and a Telegram group',
        { accountId: 'u2', telegramGroup: true },
        'Ana is removed from every venue. Their PIN, their access with their own account and the alerts sent to them personally stop at once. A shared device signed in with their account is signed out too. Their past actions stay in the Log.',
        true,
      ],
      [
        'an owner’s account and a Telegram group',
        { accountId: 'u2', everywhere: true, telegramGroup: true },
        'Ana is removed from every venue. Their PIN, their access with their own account and the alerts sent to them personally stop at once. A shared device signed in with their account is signed out too. Their past actions stay in the Log.',
        true,
      ],
    ])('says what removing for good ends: %s', async (_who, over, words, telegram) => {
      await choose(view({ people: [ana(over)] }), 'Remove for good')
      const dialog = await screen.findByRole('dialog')
      expect(within(dialog).getByText(words)).toBeTruthy()
      expect(within(dialog).queryByText(TELEGRAM) !== null).toBe(telegram)
    })

    it.each([
      ['a PIN only', {}, false, 'Saved', false],
      ['a PIN only and a group here', {}, true, 'Saved', true],
      ['a group at another venue alone', { telegramGroup: true }, false, 'Saved', false],
      [
        'their own account and a group here',
        { accountId: 'u2' },
        true,
        'Ana is removed from Club Nova. Undo brings back only the role. Alerts and shared devices have to be set up again.',
        true,
      ],
      ['an owner’s account', { accountId: 'u2', everywhere: true }, true, 'Saved', false],
    ])(
      'says what Undo leaves out after removing from one venue: %s',
      async (_who, over, group, words, telegram) => {
        vi.mocked(removeFromVenueAction).mockResolvedValue(OK)
        await choose(view({ people: [ana(over)], telegramGroup: group }), 'Remove from Club Nova')
        await waitFor(() => expect(toast.success).toHaveBeenCalled())
        expect(said()?.[0]).toBe(words)
        expect(said()?.[1]).toMatchObject({ action: { label: 'Undo' } })
        expect((said()?.[1] as { description?: string } | undefined)?.description).toBe(
          telegram ? TELEGRAM : undefined,
        )
      },
    )

    it.each([
      [
        'ended',
        'Ana no longer signs in here with that account. Their alerts and shared devices here have stopped. Linking it again brings back only the sign-in.',
      ],
      ['kept', 'Saved'],
    ])('says what unlinking did when the sign-in is %s', async (signIn, words) => {
      vi.mocked(linkAccountAction).mockResolvedValue({ ok: true, details: { signIn } })
      await choose(view({ people: [ana({ accountId: 'u2' })] }), 'Unlink the account')
      await waitFor(() => expect(toast.success).toHaveBeenCalled())
      expect(said()?.[0]).toBe(words)
    })

    it('says what stayed as it was when no owner would be left who can sign in', async () => {
      const last = { ok: false, error: 'last_owner' } as const
      vi.mocked(linkAccountAction).mockResolvedValue(last)
      vi.mocked(removeForGoodAction).mockResolvedValue(last)
      const user = await choose(
        view({ people: [ana({ accountId: 'u2', everywhere: true })] }),
        'Unlink the account',
      )
      const refused = async (words: string) =>
        waitFor(() => expect(toast.error).toHaveBeenLastCalledWith(words, expect.anything()))
      await refused(
        "Ana's account was not changed: no owner would be left who can sign in. Someone else who can sign in has to become an owner first.",
      )
      await user.click(screen.getByRole('button', { name: 'Ana' }))
      await user.click(await screen.findByRole('menuitem', { name: 'Remove for good' }))
      await user.click(await screen.findByRole('button', { name: 'Remove Ana' }))
      await refused(
        'Ana was not removed: no owner would be left who can sign in. Someone else who can sign in has to become an owner first.',
      )
    })

    it('lists the people with no role apart, to give a role or remove for good', async () => {
      const MILA = 'sm_0000000000000000000003'
      vi.mocked(assignRoleAction).mockResolvedValue(OK)
      vi.mocked(removeForGoodAction).mockResolvedValue(OK)
      const user = userEvent.setup()
      renderWithIntl(
        <StaffPanel
          view={view({
            people: [],
            withoutRole: [
              {
                id: MILA,
                name: 'Mila',
                accountId: null,
                telegramGroup: true,
                organizationRole: null,
                manageable: true,
                removable: true,
              },
            ],
          })}
        />,
      )
      const group = screen.getByRole('region', { name: 'No role at any venue' })
      await user.click(within(group).getByRole('combobox', { name: 'Role: Mila' }))
      await user.click(await screen.findByRole('option', { name: 'Manager' }))
      await waitFor(() =>
        expect(assignRoleAction).toHaveBeenCalledWith({
          venueId: VENUE,
          staffMemberId: MILA,
          roleId: 'manager',
        }),
      )
      const remove = within(group).getByRole('button', { name: 'Remove for good: Mila' })
      await waitFor(() => expect((remove as HTMLButtonElement).disabled).toBe(false))
      await waitUntilClickable(remove)
      await user.click(remove)
      const dialog = await screen.findByRole('dialog')
      expect(dialog.textContent).toContain('If Mila is in the Telegram group')
      await user.click(within(dialog).getByRole('button', { name: 'Remove Mila' }))
      await waitFor(() =>
        expect(removeForGoodAction).toHaveBeenCalledWith({ venueId: VENUE, staffMemberId: MILA }),
      )
    })

    it('names the organisation role there, and offers nothing the person may not do', () => {
      const person = { accountId: null, telegramGroup: false }
      renderWithIntl(
        <StaffPanel
          view={view({
            people: [],
            withoutRole: [
              {
                ...person,
                id: 'sm_0000000000000000000003',
                name: 'Mila',
                organizationRole: 'Owner',
                manageable: false,
                removable: false,
              },
              {
                ...person,
                id: 'sm_0000000000000000000004',
                name: 'Petar',
                organizationRole: 'Admin',
                manageable: true,
                removable: true,
              },
            ],
          })}
        />,
      )
      const group = screen.getByRole('region', { name: 'No role at any venue' })
      const [mila, petar] = within(group).getAllByRole('listitem')
      if (mila === undefined || petar === undefined) throw new Error('two people are listed')
      expect(within(mila).getByText('Owner')).toBeTruthy()
      expect(within(mila).queryByRole('combobox')).toBeNull()
      expect(within(mila).queryByRole('button', { name: /Remove for good/ })).toBeNull()
      expect(within(petar).getByText('Admin')).toBeTruthy()
      expect(within(petar).getByRole('combobox', { name: 'Role: Petar' })).toBeTruthy()
      expect(within(petar).getByRole('button', { name: 'Remove for good: Petar' })).toBeTruthy()
    })

    it('shows no such group while everybody has a role', () => {
      renderWithIntl(<StaffPanel view={view()} />)
      expect(screen.queryByText('No role at any venue')).toBeNull()
    })

    it('says a stopped shared device is signed out', async () => {
      const user = userEvent.setup()
      renderWithIntl(
        <StaffPanel
          view={view({
            devices: [
              {
                id: 'dv_0000000000000000000001',
                name: 'Bar tablet',
                since: '2026-12-01T10:00:00.000Z',
                isThisSession: false,
                paired: false,
                role: null,
              },
            ],
          })}
        />,
      )
      await user.click(screen.getByRole('button', { name: /Stop sharing/ }))
      expect((await screen.findByRole('dialog')).textContent).toContain(
        '“Bar tablet” is signed out at once. To share it again, sign in on it with a staff account.',
      )
    })
  })

  it('asks for the password again after 15 minutes, then does the change', async () => {
    vi.mocked(newPinAction)
      .mockResolvedValueOnce({ ok: false, error: 'sign_in_again' })
      .mockResolvedValueOnce({ ok: true, details: {}, staffMemberId: ANA, pin: '1234' })
    vi.mocked(authClient.signIn.email).mockResolvedValue({ data: {}, error: null } as never)
    const user = userEvent.setup()
    renderWithIntl(<StaffPanel view={view()} />)
    await user.click(screen.getByRole('button', { name: 'Ana' }))
    await user.click(await screen.findByRole('menuitem', { name: 'New PIN' }))
    expect(await screen.findByText('Enter your password to change settings')).toBeTruthy()
    // The dialog's text lands a render before Radix gives the layer its pointer events back.
    const password = screen.getByLabelText('Password')
    await waitUntilClickable(password)
    await user.type(password, 'secret-pass')
    await user.click(screen.getByRole('button', { name: 'Confirm' }))
    await waitFor(() =>
      expect(authClient.signIn.email).toHaveBeenCalledWith({
        email: 'owner@example.com',
        password: 'secret-pass',
      }),
    )
    expect((await screen.findByTestId('pin-result')).textContent).toContain('1234')
    expect(newPinAction).toHaveBeenCalledTimes(2)
  })

  it('keeps the organisation in use across the fresh sign-in before retrying (C1)', async () => {
    const order: string[] = []
    vi.mocked(newPinAction)
      .mockResolvedValueOnce({ ok: false, error: 'sign_in_again' })
      .mockImplementationOnce(async () => {
        order.push('retry')
        return { ok: true, details: {}, staffMemberId: ANA, pin: '1234' }
      })
    vi.mocked(authClient.signIn.email).mockImplementation(async () => {
      order.push('sign-in')
      return { data: {}, error: null } as never
    })
    vi.mocked(returnToOrganization).mockImplementation(async () => {
      order.push('set-active')
      return { ok: true }
    })
    const user = userEvent.setup()
    renderWithIntl(<StaffPanel view={view()} />)
    await user.click(screen.getByRole('button', { name: 'Ana' }))
    await user.click(await screen.findByRole('menuitem', { name: 'New PIN' }))
    await user.type(await screen.findByLabelText('Password'), 'secret-pass')
    await user.click(screen.getByRole('button', { name: 'Confirm' }))
    expect((await screen.findByTestId('pin-result')).textContent).toContain('1234')
    expect(returnToOrganization).toHaveBeenCalledWith('tn_second')
    expect(order).toEqual(['sign-in', 'set-active', 'retry'])
  })

  it('lets the password be sent again when the connection drops (C2)', async () => {
    vi.mocked(newPinAction).mockResolvedValue({ ok: false, error: 'sign_in_again' })
    vi.mocked(authClient.signIn.email).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const user = userEvent.setup()
    renderWithIntl(<StaffPanel view={view()} />)
    await user.click(screen.getByRole('button', { name: 'Ana' }))
    await user.click(await screen.findByRole('menuitem', { name: 'New PIN' }))
    await user.type(await screen.findByLabelText('Password'), 'secret-pass')
    await user.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(await screen.findByRole('alert')).toBeTruthy()
    const confirm = screen.getByRole('button', { name: 'Confirm' }) as HTMLButtonElement
    await waitFor(() => expect(confirm.disabled).toBe(false))
    expect(newPinAction).toHaveBeenCalledTimes(1)
  })

  it('switches back to the same organisation on a second press after the switch failed (C1)', async () => {
    vi.mocked(newPinAction)
      .mockResolvedValueOnce({ ok: false, error: 'sign_in_again' })
      .mockResolvedValueOnce({ ok: true, details: {}, staffMemberId: ANA, pin: '1234' })
    vi.mocked(authClient.signIn.email).mockResolvedValue({ data: {}, error: null } as never)
    // After the first sign-in the session sits in the first organisation; it must not be read.
    vi.mocked(authClient.getSession)
      .mockResolvedValueOnce({
        data: { session: { activeOrganizationId: 'tn_second' } },
        error: null,
      } as never)
      .mockResolvedValue({
        data: { session: { activeOrganizationId: 'tn_first' } },
        error: null,
      } as never)
    vi.mocked(returnToOrganization)
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValue({ ok: true })
    const user = userEvent.setup()
    renderWithIntl(<StaffPanel view={view()} />)
    await user.click(screen.getByRole('button', { name: 'Ana' }))
    await user.click(await screen.findByRole('menuitem', { name: 'New PIN' }))
    await user.type(await screen.findByLabelText('Password'), 'secret-pass')
    await user.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(newPinAction).toHaveBeenCalledTimes(1)
    const confirm = screen.getByRole('button', { name: 'Confirm' }) as HTMLButtonElement
    await waitFor(() => expect(confirm.disabled).toBe(false))
    await user.click(confirm)
    expect((await screen.findByTestId('pin-result')).textContent).toContain('1234')
    expect(vi.mocked(returnToOrganization).mock.calls).toEqual([['tn_second'], ['tn_second']])
  })

  it('signs nobody in when the organisation in use cannot be read (C1)', async () => {
    vi.mocked(newPinAction).mockResolvedValue({ ok: false, error: 'sign_in_again' })
    vi.mocked(authClient.getSession).mockResolvedValue({
      data: null,
      error: { status: 500 },
    } as never)
    const user = userEvent.setup()
    renderWithIntl(<StaffPanel view={view()} />)
    await user.click(screen.getByRole('button', { name: 'Ana' }))
    await user.click(await screen.findByRole('menuitem', { name: 'New PIN' }))
    await user.type(await screen.findByLabelText('Password'), 'secret-pass')
    await user.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(authClient.signIn.email).not.toHaveBeenCalled()
    expect(newPinAction).toHaveBeenCalledTimes(1)
  })

  it('words a refusal and keeps the toast', async () => {
    vi.mocked(assignRoleAction).mockResolvedValue({ ok: false, error: 'permission_denied' })
    const user = userEvent.setup()
    renderWithIntl(<StaffPanel view={view()} />)
    await user.click(screen.getByRole('combobox', { name: 'Role: Ana' }))
    await user.click(await screen.findByRole('option', { name: 'Manager' }))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "You can't change Ana: they hold rights you don't.",
        {
          duration: Number.POSITIVE_INFINITY,
          closeButton: true,
        },
      ),
    )
  })

  it('lists roles with their people, and the Owner role alone is fixed (#366)', async () => {
    const user = userEvent.setup()
    renderWithIntl(<StaffPanel view={view()} />)
    const roles = screen.getByTestId('staff-roles')
    expect(within(roles).getAllByRole('listitem')).toHaveLength(4)
    expect(within(roles).getAllByText(/Default/)).toHaveLength(3)
    await user.click(within(roles).getByText('Owner'))
    const sheet = await screen.findByRole('dialog')
    expect(within(sheet).getByTestId('role-owner-fixed').textContent).toContain('every ability')
    // Codes are the owner's and admin's: a tick for them would decide nothing.
    expect(within(sheet).queryByText('Make new table codes')).toBeNull()
    for (const box of within(sheet).getAllByRole('checkbox')) {
      expect((box as HTMLInputElement).disabled || box.getAttribute('data-disabled') !== null).toBe(
        true,
      )
    }
  })

  it('unticks an ability on the Staff role in place, named by its kind (#366)', async () => {
    vi.mocked(updateRoleAction).mockResolvedValue(OK)
    const user = userEvent.setup()
    renderWithIntl(<StaffPanel view={view({ held: ALL_PERMISSIONS })} />)
    await user.click(within(screen.getByTestId('staff-roles')).getByText('Staff'))
    const sheet = await screen.findByRole('dialog')
    // No copy, no new screen: the tick on the role itself, saved at once.
    await user.click(within(sheet).getByRole('checkbox', { name: /Resume a paused table/ }))
    await waitFor(() =>
      expect(updateRoleAction).toHaveBeenCalledWith({
        venueId: VENUE,
        roleId: 'staff',
        permissions: ['tables.open_close', 'ordering.pause', 'alerts.answer', 'night.view'],
      }),
    )
  })

  it('offers one Reset on an edited default role, with the confirm naming what it will hold', async () => {
    vi.mocked(resetRoleAction).mockResolvedValue(OK)
    const user = userEvent.setup()
    const edited = view()
    const roles = edited.roles.map((role) =>
      role.ref === 'staff'
        ? { ...role, edited: true, permissions: ['tables.open_close'] as const }
        : role,
    )
    renderWithIntl(<StaffPanel view={{ ...edited, roles, held: ALL_PERMISSIONS }} />)
    await user.click(within(screen.getByTestId('staff-roles')).getByText('Staff'))
    const sheet = await screen.findByRole('dialog')
    await user.click(within(sheet).getByRole('button', { name: /Reset to what Restro ships/ }))
    const confirm = await screen.findByTestId('role-reset-body')
    expect(confirm.textContent).toContain('Open and close tables for phones')
    expect(confirm.textContent).toContain('Resume a paused table')
    await user.click(screen.getByRole('button', { name: 'Reset role' }))
    await waitFor(() =>
      expect(resetRoleAction).toHaveBeenCalledWith({ venueId: VENUE, roleId: 'staff' }),
    )
  })

  it('shows a role the venue has never edited with no Reset and nothing marked new', async () => {
    const user = userEvent.setup()
    renderWithIntl(<StaffPanel view={view()} />)
    await user.click(within(screen.getByTestId('staff-roles')).getByText('Staff'))
    const sheet = await screen.findByRole('dialog')
    expect(within(sheet).queryByRole('button', { name: /Reset/ })).toBeNull()
    expect(within(sheet).queryByText(/Restro added a new ability/)).toBeNull()
  })

  it('marks an ability Restro added after the venue’s edit, unticked in its own group (#366)', async () => {
    const user = userEvent.setup()
    const base = view()
    const roles = base.roles.map((role) =>
      role.ref === 'staff'
        ? { ...role, edited: true, newPermissions: ['sold_out'] as const }
        : role,
    )
    renderWithIntl(<StaffPanel view={{ ...base, roles, held: ALL_PERMISSIONS }} />)
    await user.click(within(screen.getByTestId('staff-roles')).getByText('Staff'))
    const sheet = await screen.findByRole('dialog')
    expect(within(sheet).getByTestId('perm-new-sold_out').textContent).toContain(
      'Restro added a new ability',
    )
    expect(
      within(sheet)
        .getByRole('checkbox', { name: /Mark items sold out/ })
        .getAttribute('aria-checked'),
    ).toBe('false')
  })

  it('saves a tick on a venue’s own role at once and shows what the actor cannot give as read-only', async () => {
    vi.mocked(updateRoleAction).mockResolvedValue(OK)
    const user = userEvent.setup()
    renderWithIntl(<StaffPanel view={view()} />)
    await user.click(within(screen.getByTestId('staff-roles')).getByText('Bar lead'))
    const sheet = await screen.findByRole('dialog')
    expect(
      within(sheet).getAllByText("You can't give what you don't hold.").length,
    ).toBeGreaterThan(0)
    await user.click(
      within(sheet).getByRole('checkbox', { name: 'Open and close tables for phones' }),
    )
    await waitFor(() =>
      expect(updateRoleAction).toHaveBeenCalledWith({
        venueId: VENUE,
        roleId: 'rl_0000000000000000000009',
        permissions: [],
      }),
    )
  })

  it('lets the owner add a tablet with a code; a paired one is marked, a waiting code can be cancelled (#311)', () => {
    renderWithIntl(
      <StaffPanel
        view={view({
          may: TEAM_KEYS,
          devices: [
            {
              id: 'dv_0000000000000000000001',
              name: 'Bar tablet',
              since: '2026-12-01T20:00:00.000Z',
              isThisSession: false,
              paired: true,
              role: TABLET_ROLES[0],
            },
          ],
          pendingDevices: [
            {
              id: 'dv_0000000000000000000002',
              name: 'Door tablet',
              expiresAt: '2026-12-04T20:05:00.000Z',
            },
          ],
        })}
      />,
    )
    expect(screen.getByRole('button', { name: 'Add a device' })).toBeTruthy()
    expect(screen.getByTestId('staff-devices').textContent).toContain('Paired with a code')
    expect(
      within(screen.getByTestId('staff-devices')).getByRole('button', { name: 'Remove' }),
    ).toBeTruthy()
    expect(screen.getByTestId('staff-device-pending').textContent).toContain('Door tablet')
    expect(screen.getByRole('button', { name: 'Cancel the code' })).toBeTruthy()
  })

  it('lets a paired tablet with no role be given one', () => {
    renderWithIntl(
      <StaffPanel
        view={view({
          may: TEAM_KEYS,
          devices: [
            {
              id: 'dv_0000000000000000000001',
              name: 'Bar tablet',
              since: '2026-12-01T20:00:00.000Z',
              isThisSession: false,
              paired: true,
              role: null,
            },
          ],
        })}
      />,
    )
    expect(screen.getByRole('combobox', { name: 'Role: Bar tablet' })).toBeTruthy()
  })

  it('offers no code without the permission to add tablets', () => {
    renderWithIntl(<StaffPanel view={view()} />)
    expect(screen.queryByRole('button', { name: 'Add a device' })).toBeNull()
  })
})

describe('Settings › Staff and roles with one permission at a time (D212)', () => {
  const SEES = { people: 'people.see', roles: 'roles.see', devices: 'devices.see' } as const
  const tablet = {
    id: 'dv_0000000000000000000001',
    name: 'Bar tablet',
    since: '2026-12-01T20:00:00.000Z',
    isThisSession: false,
    paired: true,
    role: TABLET_ROLES[0],
  }
  const shown = (may: StaffView['may'][number][]) => {
    const { people } = view()
    return renderWithIntl(
      <StaffPanel
        view={view({ may, devices: [tablet], people: people.filter((one) => one.id === ANA) })}
      />,
    )
  }
  const button = (name: string | RegExp) => screen.queryByRole('button', { name })
  const combo = (name: string | RegExp) => screen.queryByRole('combobox', { name })

  const LOOK = "You can look at the team here. Your role doesn't include changing it."

  it('says so at the top when the person can change nothing on the page', () => {
    renderWithIntl(
      <StaffPanel
        view={view({ may: [SEES.people, SEES.roles, SEES.devices], mayMovePinFall: false })}
      />,
    )
    expect(screen.getByTestId('staff-read-only').textContent).toBe(LOOK)
  })

  it.each([
    'people.edit',
    'people.give_role',
    'people.remove',
    'people.pin',
    'people.phone',
    'roles.edit',
    'devices.add',
    'devices.remove',
  ] as const)('does not say so to somebody who holds %s', (key) => {
    renderWithIntl(<StaffPanel view={view({ may: [SEES.people, key], mayMovePinFall: false })} />)
    expect(screen.queryByTestId('staff-read-only')).toBeNull()
  })

  it('does not say so to somebody who may move where the PIN falls', () => {
    renderWithIntl(<StaffPanel view={view({ may: [SEES.people], mayMovePinFall: true })} />)
    expect(screen.queryByTestId('staff-read-only')).toBeNull()
  })

  it('says so when the page may not let them move where the PIN falls', () => {
    renderWithIntl(
      <StaffPanel
        view={view({ may: [SEES.people], held: ['settings.reservations'], mayMovePinFall: false })}
      />,
    )
    expect(screen.getByTestId('staff-read-only')).toBeTruthy()
  })

  it('draws only the parts the person may see', () => {
    shown([SEES.devices])
    expect(screen.queryByTestId('staff-people')).toBeNull()
    expect(screen.queryByTestId('staff-roles')).toBeNull()
    expect(screen.getByTestId('staff-devices')).toBeTruthy()
    expect(button('Add a device')).toBeNull()
    expect(button('Remove')).toBeNull()
    expect(combo('Role: Bar tablet')).toBeNull()
  })

  it.each([
    ['people.give_role', 'Role: Ana'],
    ['people.pin', 'Show PIN: Ana'],
  ] as const)('with %s alone offers its own control and no other', (key, own) => {
    shown([SEES.people, key])
    expect(button(own) ?? combo(own)).toBeTruthy()
    for (const other of ['Add person', 'Role: Ana', 'Show PIN: Ana']) {
      if (other !== own) expect(button(other) ?? combo(other)).toBeNull()
    }
    expect(button('Ana') === null).toBe(key === 'people.give_role')
  })

  it('offers "Add person" only to somebody who can also give a role', () => {
    const { unmount } = shown([SEES.people, 'people.edit'])
    expect(button('Add person')).toBeNull()
    unmount()
    shown([SEES.people, 'people.edit', 'people.give_role'])
    expect(button('Add person')).toBeTruthy()
  })

  it.each([
    ['people.edit', ['Rename']],
    ['people.pin', ['New PIN']],
    ['people.phone', ['Link to an account']],
    ['people.remove', ['Remove from Club Nova', 'Remove for good']],
  ] as const)('with %s alone, the menu of a person holds its own items', async (key, items) => {
    shown([SEES.people, key])
    await userEvent.setup().click(screen.getByRole('button', { name: 'Ana' }))
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(items)
  })

  it('lets nobody change a role without roles.edit', async () => {
    shown([SEES.roles])
    expect(button(/^Copy/)).toBeNull()
    await userEvent.setup().click(screen.getByRole('button', { name: /^Bar lead/ }))
    for (const box of screen.getAllByRole('checkbox')) {
      expect((box as HTMLButtonElement).disabled).toBe(true)
    }
    expect(screen.queryByLabelText('Name')).toBeNull()
  })

  it.each([
    [
      true,
      "This role is for the whole organisation, so you can't change it here. Copy it and change the copy.",
    ],
    [false, "This role is for the whole organisation, so you can't change it here."],
  ])(
    'locks a role of the organisation, and advises a copy only where it can be made (%s)',
    async (givable, words) => {
      const roles = view().roles.map((role) =>
        role.defaultKind === null ? { ...role, edited: true, changeable: false, givable } : role,
      )
      renderWithIntl(<StaffPanel view={view({ roles })} />)
      const copy = screen.queryByRole('button', { name: 'Copy: Bar lead' })
      expect(copy !== null).toBe(givable)
      await userEvent.setup().click(screen.getByRole('button', { name: /^Bar lead/ }))
      expect(screen.getByTestId('role-organisation').textContent).toBe(words)
      for (const box of screen.getAllByRole('checkbox')) {
        expect((box as HTMLButtonElement).disabled).toBe(true)
      }
      for (const name of ['Archive role', /^Reset/]) {
        expect(screen.queryByRole('button', { name })).toBeNull()
      }
      expect(screen.queryByLabelText('Name')).toBeNull()
    },
  )

  it('offers a tablet its role and the code with devices.add, and no removal', () => {
    shown([SEES.devices, 'devices.add'])
    expect(button('Add a device')).toBeTruthy()
    expect(combo('Role: Bar tablet')).toBeTruthy()
    expect(button('Remove')).toBeNull()
  })

  it('removes a paired tablet only with devices.add beside devices.remove', () => {
    shown([SEES.devices, 'devices.remove'])
    expect(button('Remove')).toBeNull()
  })
})

describe('Settings › Staff and roles › Where the PIN falls (D141, #324)', () => {
  /** One of an action's two radios. */
  const radio = (action: string, fall: 'tap' | 'pin') =>
    screen.getByTestId(`pin-fall-${action}-${fall}`) as HTMLInputElement
  /** Where the screen shows an action falling now. */
  const chosen = (action: string) => (radio(action, 'tap').checked ? 'tap' : 'pin')

  it('draws every action where D141 puts it, and says so where the venue moved one', () => {
    renderWithIntl(
      <StaffPanel
        view={view({
          pinFall: { falls: { ...DEFAULT_FALLS, cancel: 'tap' }, settingsExist: true },
        })}
      />,
    )
    const list = screen.getByTestId('pin-fall')
    expect(within(list).getAllByRole('radiogroup')).toHaveLength(PIN_FALL_ROWS.length)
    expect(chosen('status')).toBe('tap')
    expect(chosen('create')).toBe('pin')
    // The one line this venue moved says where the default had it.
    expect(chosen('cancel')).toBe('tap')
    expect(list.textContent).toContain('Default: a PIN')
    expect(list.textContent).not.toContain('Default: one tap')
  })

  it('moves one line at once, with Undo, and leaves the others alone', async () => {
    vi.mocked(setPinFallAction).mockResolvedValue(OK)
    const user = userEvent.setup()
    renderWithIntl(<StaffPanel view={view()} />)
    await user.click(screen.getByTestId('pin-fall-walk_in-pin'))
    await waitFor(() =>
      expect(setPinFallAction).toHaveBeenCalledWith({
        venueId: VENUE,
        action: 'walk_in',
        fall: 'pin',
      }),
    )
    expect(setPinFallAction).toHaveBeenCalledTimes(1)
    const toasted = vi.mocked(toast.success).mock.calls[0]
    expect(toasted?.[0]).toBe('Saved')
    expect(toasted?.[1]).toMatchObject({ action: { label: 'Undo' } })
  })

  it('says what is missing when the venue has no reservation settings yet, and changes nothing', () => {
    renderWithIntl(
      <StaffPanel view={view({ pinFall: { falls: DEFAULT_FALLS, settingsExist: false } })} />,
    )
    expect(screen.getByTestId('staff-panel').textContent).toContain(
      "Set this venue's reservation settings first.",
    )
    expect(radio('status', 'pin').disabled).toBe(true)
    expect(setPinFallAction).not.toHaveBeenCalled()
  })

  it('shows the list read-only to someone who may not change the reservation settings', () => {
    renderWithIntl(<StaffPanel view={view({ mayMovePinFall: false })} />)
    expect(screen.getByTestId('staff-panel').textContent).toContain(
      'Only someone who may change the reservation settings can move these.',
    )
    expect(radio('create', 'tap').disabled).toBe(true)
  })

  it('gives the roles sheet a Reservations group whose settings two need an own sign-in', async () => {
    const user = userEvent.setup()
    renderWithIntl(<StaffPanel view={view()} />)
    await user.click(screen.getByRole('button', { name: /^Owner/ }))
    const sheet = await screen.findByRole('dialog')
    expect(within(sheet).getByRole('group', { name: 'Reservations' })).toBeTruthy()
    expect(sheet.textContent).toContain(
      "Work tonight's reservations: arrivals, walk-ins, the waiting list",
    )
    expect(sheet.textContent).toContain('Change the reservation settings')
    expect(sheet.textContent).toContain(
      "The reservation settings and the guest records need the person's own sign-in",
    )
  })

  // #885, D171: before this group the two song rights were on no screen at all, so the DJ-only
  // role D171 describes could be seeded and never made by the venue.
  it('gives the roles sheet a Song requests group with both song rights and its note', async () => {
    const user = userEvent.setup()
    renderWithIntl(<StaffPanel view={view()} />)
    await user.click(screen.getByRole('button', { name: /^Owner/ }))
    const sheet = await screen.findByRole('dialog')
    const group = within(sheet).getByRole('group', { name: 'Song requests' })
    expect(group.textContent).toContain('Work the song queue on the DJ screen')
    expect(group.textContent).toContain('Change the song request settings and prices')
    // Two ticks and no third: D171 gives the door to whoever holds `ordering.pause` already.
    expect(within(group).getAllByRole('checkbox')).toHaveLength(2)
  })

  // The note says what no tick can: the door comes with Pause ordering (`songs.open_door` asks for
  // `ordering.pause`, core's `songs/commands.ts`), a queue-only role lands on the DJ screen and
  // nowhere else (`holdsSongRightsOnly`, `opensVenueScreen`), and the prices need an own sign-in
  // (`isSettingsPermission` plus the engine's `own_sign_in_required` for a staff actor).
  it('warns under the Song requests group about the door, the DJ-only ceiling and the PIN', async () => {
    const user = userEvent.setup()
    renderWithIntl(<StaffPanel view={view()} />)
    await user.click(screen.getByRole('button', { name: /^Owner/ }))
    const sheet = await screen.findByRole('dialog')
    const group = within(sheet).getByRole('group', { name: 'Song requests' })
    expect(group.textContent).toContain('goes straight to the DJ screen and sees nothing else')
    expect(group.textContent).toContain('Opening and closing requests comes with Pause ordering.')
    expect(group.textContent).toContain(
      "The song request settings need the person's own sign-in; a PIN never opens them.",
    )
    // The note quotes the visible label of `ordering.pause`: the two must stay the same words.
    expect(sheet.textContent).toContain('Pause ordering')
  })
})
