// @vitest-environment jsdom
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { authClient } from '@/lib/auth-client'
import { returnToOrganization } from '@/server/actions'
import {
  addPersonAction,
  giveRoleAction,
  newPinAction,
  removeForGoodAction,
  removeFromVenueAction,
  revealPinAction,
  revokeSharedDeviceAction,
  setPinFallAction,
  unlinkAccountAction,
} from '@/server/settings/staff-actions'
import type { StaffView } from '@/server/settings/staff-view'
import { NO_TEAM } from '@/server/settings/team-view'
import { renderWithIntl, waitUntilClickable } from '@/test-utils'
import { PIN_FALL_ROWS } from './pin-fall'
import { StaffPanel } from './staff-panel'
import { PIN_SHOWN_MS } from './staff-people'

vi.mock('@/server/settings/staff-actions', () => ({
  addPersonAction: vi.fn(),
  giveRoleAction: vi.fn(),
  endRoleAction: vi.fn(),
  readPersonAction: vi.fn(),
  newPinsAction: vi.fn(),
  unlinkAccountAction: vi.fn(),
  addPhoneAction: vi.fn(),
  cancelPhoneCodeAction: vi.fn(),
  readPhoneCodeAction: vi.fn(),
  endPhoneAction: vi.fn(),
  newPinAction: vi.fn(),
  removeForGoodAction: vi.fn(),
  removeFromVenueAction: vi.fn(),
  renamePersonAction: vi.fn(),
  revealPinAction: vi.fn(),
  duplicateRoleAction: vi.fn(),
  saveRoleAction: vi.fn(),
  resetRoleAction: vi.fn(),
  archiveRoleAction: vi.fn(),
  revokeSharedDeviceAction: vi.fn(),
  setPinFallAction: vi.fn(),
  addDeviceAction: vi.fn(),
  cancelDeviceCodeAction: vi.fn(),
  setDeviceRoleAction: vi.fn(),
}))
vi.mock('@/server/settings/team-view', () => ({
  NO_TEAM: { roles: [], seenPins: [], venues: [], copyable: [] },
}))
vi.mock('next/navigation', async (original) => ({
  ...(await original<typeof import('next/navigation')>()),
  useSearchParams: () => new URLSearchParams(window.location.search),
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
    timeZone: 'Pacific/Auckland',
    roles: [
      { ref: 'staff', name: 'Staff', defaultKind: 'staff', people: 1, givable: true },
      { ref: 'manager', name: 'Manager', defaultKind: 'manager', people: 0, givable: true },
      { ref: 'owner', name: 'Owner', defaultKind: 'owner', people: 1, givable: true },
      {
        ref: 'rl_0000000000000000000009',
        name: 'Bar lead',
        defaultKind: null,
        people: 0,
        givable: true,
      },
    ],
    people: [
      {
        id: ANA,
        name: 'Ana',
        roleRefs: ['staff'],
        hasPin: true,
        hasPhone: false,
        hasAccount: false,
        ownAccount: false,
        everywhere: false,
        telegramGroup: false,
        manageable: true,
      },
      {
        id: OWNER_ISH,
        name: 'Boris',
        roleRefs: ['owner'],
        hasPin: true,
        hasPhone: false,
        hasAccount: true,
        ownAccount: true,
        everywhere: true,
        telegramGroup: false,
        manageable: false,
      },
    ],
    withoutRole: [],
    telegramGroup: false,
    devices: [],
    pendingDevices: [],
    may: TEAM_KEYS.filter((key) => key !== 'devices.add'),
    tabletRoles: TABLET_ROLES,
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
    giveRoleAction,
    unlinkAccountAction,
    newPinAction,
    removeForGoodAction,
    removeFromVenueAction,
    revealPinAction,
    revokeSharedDeviceAction,
    setPinFallAction,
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
    renderWithIntl(<StaffPanel team={NO_TEAM} view={view({ people: [] })} />)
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
    renderWithIntl(<StaffPanel team={NO_TEAM} view={view()} />)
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
    renderWithIntl(<StaffPanel team={NO_TEAM} view={view()} />)
    expect(screen.getByTestId(`pin-${ANA}`).textContent).toBe('••••')
    await user.click(screen.getByRole('button', { name: 'Show PIN: Ana' }))
    await waitFor(() => expect(screen.getByTestId(`pin-${ANA}`).textContent).toBe('4821'))
    await act(async () => {
      vi.advanceTimersByTime(PIN_SHOWN_MS + 10)
    })
    expect(screen.getByTestId(`pin-${ANA}`).textContent).toBe('••••')
  })

  it('draws a person the actor may not manage with a name, a role and one line, no controls', () => {
    renderWithIntl(<StaffPanel team={NO_TEAM} view={view()} />)
    const row = screen.getByText('Boris').closest('li') as HTMLElement
    expect(
      within(row).getByText("You can't change this person: they have permissions you don't."),
    ).toBeTruthy()
    expect(within(row).queryByRole('combobox')).toBeNull()
    // Their name alone opens them, to read what they can do.
    expect(
      within(row)
        .getAllByRole('button')
        .map((one) => one.textContent),
    ).toEqual(['Boris'])
  })

  it('shows the new PIN when giving a role drew one, and none otherwise (#1278)', async () => {
    const user = userEvent.setup()
    const mila = {
      id: 'sm_0000000000000000000003',
      name: 'Mila',
      hasAccount: false,
      ownAccount: false,
      telegramGroup: false,
      organizationRoles: [],
      manageable: true,
      removable: false,
    }
    vi.mocked(giveRoleAction).mockResolvedValue({ ...OK, pin: '4821', seesPin: true })
    renderWithIntl(<StaffPanel team={NO_TEAM} view={view({ withoutRole: [mila] })} />)
    const pick = async () => {
      await user.click(screen.getByRole('combobox', { name: 'Role: Mila' }))
      await user.click(await screen.findByRole('option', { name: 'Manager' }))
    }
    await pick()
    expect((await screen.findByTestId('pin-result')).textContent).toContain('4821')
    await user.click(screen.getByRole('button', { name: 'Done' }))

    vi.mocked(giveRoleAction).mockResolvedValue({ ...OK, pin: null, seesPin: true })
    await pick()
    expect((await screen.findByTestId('pin-result')).textContent).toBe(
      "The PIN was made but can't be shown right now. Show it with the eye button.",
    )
    await user.click(screen.getByRole('button', { name: 'Done' }))

    // The viewer may see PINs here, but not at this person's other venue.
    vi.mocked(giveRoleAction).mockResolvedValue({ ...OK, pin: null, seesPin: false })
    await pick()
    expect((await screen.findByTestId('pin-result')).textContent).toBe(
      "Mila has a new PIN, but your role doesn't let you see it. Ask someone whose role does.",
    )
    await user.click(screen.getByRole('button', { name: 'Done' }))

    vi.mocked(giveRoleAction).mockResolvedValue(OK)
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
    renderWithIntl(
      <StaffPanel team={NO_TEAM} view={view({ may: may.filter((key) => key !== 'people.pin') })} />,
    )
    await user.click(screen.getByRole('button', { name: 'Add person' }))
    await user.type(screen.getByLabelText('Name'), 'Mila')
    await user.click(screen.getByRole('button', { name: 'Add' }))
    expect((await screen.findByTestId('pin-result')).textContent).toBe(
      "Mila has a new PIN, but your role doesn't let you see it. Ask someone whose role does.",
    )
  })

  it('puts a removed person back on Undo', async () => {
    vi.mocked(removeFromVenueAction).mockResolvedValue(OK)
    vi.mocked(giveRoleAction).mockResolvedValue(OK)
    const user = userEvent.setup()
    renderWithIntl(<StaffPanel team={NO_TEAM} view={view()} />)
    await user.click(screen.getByRole('button', { name: 'Ana' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Remove from Club Nova' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    const options = vi.mocked(toast.success).mock.calls[0]?.[1] as unknown as {
      action: { onClick: () => void }
    }
    options.action.onClick()
    await waitFor(() =>
      expect(giveRoleAction).toHaveBeenCalledWith({
        venueId: VENUE,
        staffMemberId: ANA,
        roleId: 'staff',
        where: [VENUE],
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
      renderWithIntl(<StaffPanel team={NO_TEAM} view={shown} />)
      await user.click(screen.getByRole('button', { name: 'Ana' }))
      await user.click(await screen.findByRole('menuitem', { name: item }))
      return user
    }
    const said = () => vi.mocked(toast.success).mock.calls[0]

    it.each([
      [
        'a PIN only',
        {},
        'Ana is removed from every venue and their PIN stops working. Their phones are signed out. Their past actions stay in the Log.',
        false,
      ],
      [
        'a PIN only and a Telegram group',
        { telegramGroup: true },
        'Ana is removed from every venue and their PIN stops working. Their phones are signed out. Their past actions stay in the Log.',
        true,
      ],
      [
        'their own account and a Telegram group',
        { hasAccount: true, telegramGroup: true },
        'Ana is removed from every venue. Their PIN, their access with their own account and the alerts sent to them personally stop at once. A shared device signed in with their account is signed out too. Their phones are signed out. Their past actions stay in the Log.',
        true,
      ],
      [
        'an owner’s account and a Telegram group',
        { hasAccount: true, everywhere: true, telegramGroup: true },
        'Ana is removed from every venue. Their PIN, their access with their own account and the alerts sent to them personally stop at once. A shared device signed in with their account is signed out too. Their phones are signed out. Their past actions stay in the Log.',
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
        { hasAccount: true },
        true,
        'Ana is removed from Club Nova. Undo brings back only the role. Alerts and shared devices have to be set up again.',
        true,
      ],
      ['an owner’s account', { hasAccount: true, everywhere: true }, true, 'Saved', false],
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
        'Ana no longer signs in here with that account. Their alerts and shared devices here have stopped. For a new sign-in, add a phone for them.',
      ],
      ['kept', 'Saved'],
    ])('says what unlinking did when the sign-in is %s', async (signIn, words) => {
      vi.mocked(unlinkAccountAction).mockResolvedValue({ ok: true, details: { signIn } })
      const user = await choose(
        view({ people: [ana({ hasAccount: true, ownAccount: true })] }),
        'Unlink the account',
      )
      const dialog = await screen.findByRole('dialog')
      expect(dialog.textContent).toContain("it can't be linked again")
      expect(unlinkAccountAction).not.toHaveBeenCalled()
      await user.click(within(dialog).getByRole('button', { name: 'Unlink the account' }))
      expect(unlinkAccountAction).toHaveBeenCalledWith({ venueId: VENUE, staffMemberId: ANA })
      await waitFor(() => expect(toast.success).toHaveBeenCalled())
      expect(said()?.[0]).toBe(words)
    })

    it('says "Own phone" of somebody who has one, and not of an account alone', () => {
      renderWithIntl(
        <StaffPanel
          team={NO_TEAM}
          view={view({
            people: [
              ana({ hasAccount: true, ownAccount: true }),
              ana({ id: 'sm_0000000000000000000077', name: 'Vera', hasPhone: true }),
            ],
          })}
        />,
      )
      const rows = within(screen.getByTestId('staff-people')).getAllByRole('listitem')
      expect(rows.map((row) => row.textContent?.includes('Own phone'))).toEqual([false, true])
    })

    it('offers no account to link, and nothing to unlink without one of their own', async () => {
      const user = userEvent.setup()
      renderWithIntl(
        <StaffPanel
          team={NO_TEAM}
          view={view({ people: [ana({ hasAccount: true, ownAccount: false })] })}
        />,
      )
      await user.click(screen.getByRole('button', { name: 'Ana' }))
      await screen.findByRole('menuitem', { name: 'Remove for good' })
      expect(screen.queryByRole('menuitem', { name: /link/i })).toBeNull()
    })

    it('says what stayed as it was when no owner would be left who can sign in', async () => {
      const last = { ok: false, error: 'last_owner' } as const
      vi.mocked(unlinkAccountAction).mockResolvedValue(last)
      vi.mocked(removeForGoodAction).mockResolvedValue(last)
      const user = await choose(
        view({ people: [ana({ hasAccount: true, ownAccount: true, everywhere: true })] }),
        'Unlink the account',
      )
      await user.click(
        within(await screen.findByRole('dialog')).getByRole('button', {
          name: 'Unlink the account',
        }),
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
      vi.mocked(giveRoleAction).mockResolvedValue(OK)
      vi.mocked(removeForGoodAction).mockResolvedValue(OK)
      const user = userEvent.setup()
      renderWithIntl(
        <StaffPanel
          team={NO_TEAM}
          view={view({
            people: [],
            withoutRole: [
              {
                id: MILA,
                name: 'Mila',
                hasAccount: false,
                ownAccount: false,
                telegramGroup: true,
                organizationRoles: [],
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
        expect(giveRoleAction).toHaveBeenCalledWith({
          venueId: VENUE,
          staffMemberId: MILA,
          roleId: 'manager',
          where: [VENUE],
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
      const person = { hasAccount: false, ownAccount: false, telegramGroup: false }
      renderWithIntl(
        <StaffPanel
          team={NO_TEAM}
          view={view({
            people: [],
            withoutRole: [
              {
                ...person,
                id: 'sm_0000000000000000000003',
                name: 'Mila',
                organizationRoles: [{ name: 'Owner', kind: 'owner' }],
                manageable: false,
                removable: false,
              },
              {
                ...person,
                id: 'sm_0000000000000000000004',
                name: 'Petar',
                organizationRoles: [{ name: 'Admin', kind: 'admin' }],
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
      renderWithIntl(<StaffPanel team={NO_TEAM} view={view()} />)
      expect(screen.queryByText('No role at any venue')).toBeNull()
    })

    it('says a stopped shared device is signed out', async () => {
      const user = userEvent.setup()
      renderWithIntl(
        <StaffPanel
          team={NO_TEAM}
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
    renderWithIntl(<StaffPanel team={NO_TEAM} view={view()} />)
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
    renderWithIntl(<StaffPanel team={NO_TEAM} view={view()} />)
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
    renderWithIntl(<StaffPanel team={NO_TEAM} view={view()} />)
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
    renderWithIntl(<StaffPanel team={NO_TEAM} view={view()} />)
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
    renderWithIntl(<StaffPanel team={NO_TEAM} view={view()} />)
    await user.click(screen.getByRole('button', { name: 'Ana' }))
    await user.click(await screen.findByRole('menuitem', { name: 'New PIN' }))
    await user.type(await screen.findByLabelText('Password'), 'secret-pass')
    await user.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(authClient.signIn.email).not.toHaveBeenCalled()
    expect(newPinAction).toHaveBeenCalledTimes(1)
  })

  it('words a refusal and keeps the toast', async () => {
    vi.mocked(removeFromVenueAction).mockResolvedValue({ ok: false, error: 'permission_denied' })
    const user = userEvent.setup()
    renderWithIntl(<StaffPanel team={NO_TEAM} view={view()} />)
    await user.click(screen.getByRole('button', { name: 'Ana' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Remove from Club Nova' }))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "You can't change Ana: they have permissions you don't.",
        { duration: Number.POSITIVE_INFINITY, closeButton: true },
      ),
    )
  })

  it('lets the owner add a tablet with a code; a paired one is marked, a waiting code can be cancelled (#311)', () => {
    renderWithIntl(
      <StaffPanel
        team={NO_TEAM}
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
    // 20:05 UTC by the venue's clock, whatever the server's or the reader's is.
    expect(screen.getByTestId('staff-device-pending').textContent).toContain('9:05 AM')
    expect(screen.getByTestId('staff-devices').textContent).toContain('Dec 2, 2026')
    expect(screen.getByRole('button', { name: 'Cancel the code' })).toBeTruthy()
  })

  it('lets a paired tablet with no role be given one', () => {
    renderWithIntl(
      <StaffPanel
        team={NO_TEAM}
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
    renderWithIntl(<StaffPanel team={NO_TEAM} view={view()} />)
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
  const shown = (
    may: StaffView['may'][number][],
    over: Partial<StaffView['people'][number]> = {},
  ) => {
    const people = view().people.map((one) => ({ ...one, ...over }))
    return renderWithIntl(
      <StaffPanel
        team={NO_TEAM}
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
        team={NO_TEAM}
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
    renderWithIntl(
      <StaffPanel team={NO_TEAM} view={view({ may: [SEES.people, key], mayMovePinFall: false })} />,
    )
    expect(screen.queryByTestId('staff-read-only')).toBeNull()
  })

  it('does not say so to somebody who may move where the PIN falls', () => {
    renderWithIntl(
      <StaffPanel team={NO_TEAM} view={view({ may: [SEES.people], mayMovePinFall: true })} />,
    )
    expect(screen.queryByTestId('staff-read-only')).toBeNull()
  })

  it('says so when the page may not let them move where the PIN falls', () => {
    renderWithIntl(
      <StaffPanel team={NO_TEAM} view={view({ may: [SEES.people], mayMovePinFall: false })} />,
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

  it('with people.pin alone offers the eye and no other control', () => {
    shown([SEES.people, 'people.pin'])
    expect(button('Show PIN: Ana')).toBeTruthy()
    expect(button('Add person')).toBeNull()
    expect(button('Ana')).toBeTruthy()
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
    ['people.remove', ['Remove from Club Nova', 'Remove for good']],
  ] as const)('with %s alone, the menu of a person holds its own items', async (key, items) => {
    shown([SEES.people, key])
    await userEvent.setup().click(screen.getByRole('button', { name: 'Ana' }))
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(items)
  })

  it('with people.phone alone, offers a menu only for an account of one’s own (#1280)', async () => {
    const { unmount } = shown([SEES.people, 'people.phone'])
    // Their phones are in the sheet their name opens; the menu would be empty.
    expect(button('What Ana can do')).toBeTruthy()
    expect(button('Ana')).toBeNull()
    unmount()
    shown([SEES.people, 'people.phone'], { ownAccount: true })
    await userEvent.setup().click(screen.getByRole('button', { name: 'Ana' }))
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'Unlink the account',
    ])
  })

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
        team={NO_TEAM}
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
    renderWithIntl(<StaffPanel team={NO_TEAM} view={view()} />)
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
      <StaffPanel
        team={NO_TEAM}
        view={view({ pinFall: { falls: DEFAULT_FALLS, settingsExist: false } })}
      />,
    )
    expect(screen.getByTestId('staff-panel').textContent).toContain(
      "Set this venue's reservation settings first.",
    )
    expect(radio('status', 'pin').disabled).toBe(true)
    expect(setPinFallAction).not.toHaveBeenCalled()
  })

  it('shows the list read-only to someone who may not change the reservation settings', () => {
    renderWithIntl(<StaffPanel team={NO_TEAM} view={view({ mayMovePinFall: false })} />)
    expect(screen.getByTestId('staff-panel').textContent).toContain(
      'Only someone who may change the reservation settings can move these.',
    )
    expect(radio('create', 'tap').disabled).toBe(true)
  })
})
