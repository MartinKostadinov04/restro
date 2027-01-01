// @vitest-environment jsdom
// The roles page (#1279): every permission with its words, what can't be changed and why, and what
// a person can do through which role. Who the reader is comes in as core's answer about each role.
import { PERMISSION_LIST, type PermissionKey } from '@restro/core'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  duplicateRoleAction,
  endRoleAction,
  giveRoleAction,
  readPersonAction,
  saveRoleAction,
} from '@/server/settings/staff-actions'
import type { StaffView } from '@/server/settings/staff-view'
import type { TeamRoleView, TeamView } from '@/server/settings/team-view'
import { renderWithIntl, waitUntilClickable } from '@/test-utils'
import { CLUB_PERMISSIONS, groupKeys } from './role-ticks'
import { StaffPanel } from './staff-panel'

vi.mock('@/server/settings/staff-actions', () => ({
  duplicateRoleAction: vi.fn(),
  endRoleAction: vi.fn(),
  giveRoleAction: vi.fn(),
  readPersonAction: vi.fn(),
  saveRoleAction: vi.fn(),
  resetRoleAction: vi.fn(),
  archiveRoleAction: vi.fn(),
  setPinFallAction: vi.fn(),
}))
vi.mock('next/navigation', async (original) => ({
  ...(await original<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: () => {} }),
  useSearchParams: () => {
    const [, setTick] = useState(0)
    useEffect(() => {
      const draw = () => setTick((tick) => tick + 1)
      window.addEventListener('popstate', draw)
      return () => window.removeEventListener('popstate', draw)
    }, [])
    return new URLSearchParams(window.location.search)
  },
}))
vi.mock('@/lib/auth-client', () => ({ authClient: {} }))
vi.mock('@/server/actions', () => ({ returnToOrganization: vi.fn() }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const HERE = 'vn_0000000000000000000001'
const THERE = 'vn_0000000000000000000002'
const BAR = 'rl_0000000000000000000009'
const ANA = 'sm_0000000000000000000001'
const OK = { ok: true, details: {} } as const
const group = PERMISSION_LIST['menu.see'].group
const NOWHERE = { organization: false, venues: [], others: false }

function role(overrides: Partial<TeamRoleView> = {}): TeamRoleView {
  return {
    ref: BAR,
    version: 3,
    name: 'Bar lead',
    kind: null,
    permissions: ['menu.see'],
    edited: false,
    newPermissions: [],
    onlyAt: HERE,
    usedAt: { ...NOWHERE, venues: [{ id: HERE, name: 'Club Nova' }] },
    people: 1,
    tablets: 0,
    viewer: {
      cantEditAt: null,
      holderHoldsMore: false,
      cantAdd: {},
      mayGiveAt: [HERE, THERE],
      mayGiveEverywhere: false,
      mayDelete: false,
    },
    ...overrides,
  }
}

const viewer = (overrides: Partial<TeamRoleView['viewer']>) => ({
  ...role().viewer,
  ...overrides,
})

const team = (overrides: Partial<TeamView> = {}): TeamView => ({
  roles: [role()],
  seenPins: [],
  venues: [
    { id: HERE, name: 'Club Nova', modulesOff: [] },
    { id: THERE, name: 'Beach bar', modulesOff: [] },
  ],
  copyable: [BAR],
  ...overrides,
})

const view = (
  may: StaffView['may'] = ['people.see', 'people.give_role', 'roles.see', 'roles.edit'],
) =>
  ({
    venueId: HERE,
    venueName: 'Club Nova',
    roles: [{ ref: BAR, name: 'Bar lead', defaultKind: null, people: 1, givable: true }],
    people: [
      {
        id: ANA,
        name: 'Ana',
        roleRefs: [BAR],
        hasPin: true,
        accountId: null,
        everywhere: false,
        telegramGroup: false,
        manageable: true,
      },
    ],
    withoutRole: [],
    telegramGroup: false,
    accounts: [],
    devices: [],
    pendingDevices: [],
    may,
    tabletRoles: [],
    operator: false,
    mayMovePinFall: false,
    pinFall: { falls: {}, settingsExist: false },
    email: 'owner@example.com',
  }) as unknown as StaffView

// Next redraws `useSearchParams` after `pushState`; here the mock listens for `popstate`.
const push = window.history.pushState.bind(window.history)
window.history.pushState = (...args) => {
  push(...args)
  window.dispatchEvent(new Event('popstate'))
}

beforeEach(() => {
  window.history.replaceState(null, '', '/')
  vi.clearAllMocks()
})

async function open(data: TeamView = team(), may?: StaffView['may'], locale: 'en' | 'bg' = 'en') {
  const user = userEvent.setup()
  const drawn = renderWithIntl(<StaffPanel view={view(may)} team={data} />, { locale })
  await user.click(
    within(screen.getByTestId('staff-roles')).getByRole('button', { name: /^Bar lead/ }),
  )
  return { user, ...drawn }
}

const openGroup = async (user: ReturnType<typeof userEvent.setup>, id: string = group) =>
  user.click(within(screen.getByTestId(`group-${id}`)).getAllByRole('button')[0] as HTMLElement)

const box = (key: PermissionKey) =>
  screen.getByRole('checkbox', { name: PERMISSION_LIST[key].label.en })

describe('one role', () => {
  it.each(['en', 'bg'] as const)(
    'shows every permission with its words (%s)',
    async (locale) => {
      const { user } = await open(team(), undefined, locale)
      for (const section of screen.getAllByTestId(/^group-/)) {
        await user.click(within(section).getAllByRole('button')[0] as HTMLElement)
      }
      const shown = screen.getAllByRole('checkbox').map((one) => one.getAttribute('aria-label'))
      const all = CLUB_PERMISSIONS.filter((key) => key !== 'owner.owners')
      expect([...shown].sort()).toEqual(all.map((key) => PERMISSION_LIST[key].label[locale]).sort())
    },
    30_000,
  )

  it('is opened and left by keyboard, with the focus following', async () => {
    const user = userEvent.setup()
    renderWithIntl(<StaffPanel view={view()} team={team()} />)
    const row = () =>
      within(screen.getByTestId('staff-roles')).getByRole('button', { name: /^Bar lead/ })
    row().focus()
    await user.keyboard('{Enter}')
    expect(document.activeElement?.textContent).toBe('Bar lead')
    expect(window.location.search).toBe(`?role=${BAR}`)
    const back = screen.getByRole('button', { name: 'Staff and roles' })
    back.focus()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(document.activeElement).toBe(row()))
  })

  it('finds a permission by its name and by its group, and says when none matches', async () => {
    const { user } = await open()
    const search = screen.getByRole('searchbox', { name: 'Search permissions' })
    await user.type(search, PERMISSION_LIST['menu.see'].label.en)
    expect(box('menu.see')).toBeTruthy()
    await user.clear(search)
    await user.type(search, 'zzzz')
    expect(screen.getByTestId('role-no-match').textContent).toContain('zzzz')
    await user.keyboard('{Escape}')
    expect((search as HTMLInputElement).value).toBe('')
  })

  it('sends each permission of a group for "Everything", and says what came with it', async () => {
    const left = groupKeys(group).filter((key) => key !== 'menu.see')
    vi.mocked(saveRoleAction).mockResolvedValue({
      ok: true,
      details: { roleId: BAR, version: 4, added: left.join(','), alsoAdded: 'design.see' },
    })
    const { user } = await open()
    await openGroup(user)
    await user.click(screen.getByRole('radio', { name: 'Everything' }))
    expect(saveRoleAction).toHaveBeenCalledWith({
      venueId: HERE,
      roleId: BAR,
      version: 3,
      add: left,
      remove: [],
    })
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    const options = vi.mocked(toast.success).mock.calls[0]?.[1] as unknown as {
      description: string
      action: { onClick: () => void }
    }
    expect(options.description).toContain(PERMISSION_LIST['design.see'].label.en)
    // Undo puts back exactly what this save changed, against the version it made.
    options.action.onClick()
    await waitFor(() =>
      expect(saveRoleAction).toHaveBeenLastCalledWith({
        venueId: HERE,
        roleId: BAR,
        version: 4,
        add: [],
        remove: left,
        exactly: true,
      }),
    )
  })

  it('does not let a permission be ticked that the viewer may not give, and says why', async () => {
    const data = team({
      roles: [role({ permissions: [], viewer: viewer({ cantAdd: { 'menu.see': NOWHERE } }) })],
    })
    const { user } = await open(data)
    await openGroup(user)
    const locked = box('menu.see')
    expect(locked.getAttribute('aria-disabled')).toBe('true')
    const why = document.getElementById(locked.getAttribute('aria-describedby') ?? '')
    expect(why?.textContent).toContain("You can't give a permission you don't have.")
    await user.click(locked)
    expect(saveRoleAction).not.toHaveBeenCalled()
  })

  it('names the other places where the viewer lacks it', async () => {
    const at = { ...NOWHERE, venues: [{ id: THERE, name: 'Beach bar' }], others: true }
    const data = team({
      roles: [role({ permissions: [], viewer: viewer({ cantAdd: { 'menu.see': at } }) })],
    })
    const { user } = await open(data)
    await openGroup(user)
    expect(screen.getByTestId(`group-${group}`).textContent).toContain('Beach bar, other venues')
  })

  it.each([
    [
      'an organisation’s role that can be copied',
      { cantEditAt: { ...NOWHERE, organization: true } },
      [BAR],
      "This role is for the whole organisation, so you can't change it here. Copy it and change the copy.",
    ],
    [
      'one that cannot be copied',
      { cantEditAt: { ...NOWHERE, organization: true } },
      [],
      "This role is for the whole organisation, so you can't change it here.",
    ],
    [
      'one used at a venue where the viewer may not change roles',
      { cantEditAt: { ...NOWHERE, venues: [{ id: THERE, name: 'Beach bar' }] } },
      [BAR],
      "This role is also used where you can't change roles: Beach bar.",
    ],
  ])('locks %s, and says the way out', async (_what, about, copyable, words) => {
    const { user } = await open(team({ copyable, roles: [role({ viewer: viewer(about) })] }))
    expect(screen.getByTestId('role-notice').textContent).toBe(words)
    await openGroup(user)
    expect(screen.queryByRole('radiogroup')).toBeNull()
    expect(screen.queryByLabelText('Name')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Copy' }) === null).toBe(copyable.length === 0)
    await user.click(box('menu.see'))
    expect(saveRoleAction).not.toHaveBeenCalled()
  })

  it('takes nothing out while somebody who has the role holds more', async () => {
    const { user } = await open(
      team({ roles: [role({ viewer: viewer({ holderHoldsMore: true }) })] }),
    )
    expect(screen.getByTestId('role-notice').textContent).toContain('but not remove any')
    await openGroup(user)
    await user.click(box('menu.see'))
    expect(saveRoleAction).not.toHaveBeenCalled()
  })

  it('shows somebody who may only look everything locked, with no Copy', async () => {
    const { user } = await open(team({ copyable: [] }), ['roles.see'])
    expect(screen.getByTestId('role-notice').textContent).toContain('You can see this role')
    await openGroup(user)
    expect(box('menu.see').getAttribute('aria-disabled')).toBe('true')
    expect(screen.queryByRole('radiogroup')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull()
  })

  it('keeps the typed name when somebody else changed the role first, and says so', async () => {
    vi.mocked(saveRoleAction).mockResolvedValue({ ok: false, error: 'role_changed' })
    const { user } = await open()
    const name = screen.getByLabelText('Name') as HTMLInputElement
    await user.clear(name)
    await user.type(name, 'Night bar{Enter}')
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(name.value).toBe('Night bar')
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toContain('changed')
  })

  it('says a failed save is a failed save, not a refusal', async () => {
    vi.mocked(saveRoleAction).mockRejectedValue(new Error('down'))
    const { user } = await open()
    await openGroup(user)
    await waitUntilClickable(box('menu.see'))
    await user.click(box('menu.see'))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).not.toContain('permission')
  })

  it('says a permission’s module is off at a venue, and marks a new one', async () => {
    const key = CLUB_PERMISSIONS.find((one) => PERMISSION_LIST[one].module === 'song_requests')
    const picked = key as PermissionKey
    const data = team({
      roles: [role({ newPermissions: [picked] })],
      venues: [{ id: HERE, name: 'Club Nova', modulesOff: ['song_requests'] }],
    })
    const { user } = await open(data)
    const section = screen.getByTestId(`group-${PERMISSION_LIST[picked].group}`)
    expect(section.textContent).toContain('New')
    await openGroup(user, PERMISSION_LIST[picked].group)
    expect(section.textContent).toContain('Club Nova')
  })
})

describe('the list of roles', () => {
  const draw = (data: TeamView, may?: StaffView['may']) =>
    renderWithIntl(<StaffPanel view={view(may)} team={data} />)

  it('says the roles could not be read, and draws no empty list', () => {
    draw(team({ roles: null }))
    expect(screen.getByTestId('settings-failed-staff')).toBeTruthy()
    expect(screen.queryByTestId('staff-roles')).toBeNull()
  })

  it.each([
    ['people.see alone', ['people.see'] as const, true, false],
    ['roles.see alone', ['roles.see'] as const, false, true],
    ['neither', ['devices.see'] as const, false, false],
  ])('draws its parts for %s', (_who, may, people, roles) => {
    draw(team({ copyable: [] }), [...may])
    expect(screen.queryByTestId('staff-people') !== null).toBe(people)
    expect(screen.queryByTestId('staff-roles') !== null).toBe(roles)
  })

  it('tells two roles of one name apart by where they are used', () => {
    const other = role({ ref: 'rl_2', usedAt: { ...NOWHERE, organization: true } })
    draw(team({ roles: [role(), other] }))
    const list = screen.getByTestId('staff-roles')
    expect(list.textContent).toContain('Club Nova')
    expect(list.textContent).toMatch(/whole organisation/i)
  })

  it('copies a role, and keeps the name when the name is taken', async () => {
    vi.mocked(duplicateRoleAction).mockResolvedValue({ ok: false, error: 'role_name_taken' })
    const user = userEvent.setup()
    draw(team())
    await user.click(screen.getByRole('button', { name: 'Copy: Bar lead' }))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(duplicateRoleAction).toHaveBeenCalledWith(
      expect.objectContaining({ venueId: HERE, fromRoleId: BAR }),
    )
    expect(screen.getByRole('dialog')).toBeTruthy()
  })
})

describe('one person', () => {
  const person = {
    id: ANA,
    name: 'Ana',
    roles: [
      {
        roleId: BAR,
        name: 'Bar lead',
        kind: null,
        venue: { id: HERE, name: 'Club Nova', deleted: false },
        mayEnd: true,
      },
    ],
    permissions: [{ key: 'menu.see' as const, from: [{ roleId: BAR, venueId: HERE }] }],
    rolesElsewhere: false,
    mayChange: true,
  }
  const answers = (over: Partial<typeof person> = {}) =>
    vi.mocked(readPersonAction).mockResolvedValue({ ...OK, person: { ...person, ...over } })
  async function openAna(data: TeamView = team()) {
    const user = userEvent.setup()
    renderWithIntl(<StaffPanel view={view()} team={data} />)
    await user.click(screen.getByRole('button', { name: 'What Ana can do' }))
    await screen.findByTestId('person-sheet')
    return user
  }

  it('says what they can do and through which role', async () => {
    answers()
    await openAna()
    const can = await screen.findByTestId('person-can-do')
    expect(can.textContent).toContain(PERMISSION_LIST['menu.see'].label.en)
    expect(can.textContent).toContain('Through: Bar lead')
  })

  it('says they could not be read, never that they can do nothing', async () => {
    vi.mocked(readPersonAction).mockRejectedValue(new Error('down'))
    await openAna()
    expect(await screen.findByTestId('settings-failed-staff')).toBeTruthy()
    expect(screen.queryByTestId('person-can-do')).toBeNull()
  })

  it('offers nothing on somebody who holds more, and says why', async () => {
    answers({ mayChange: false, roles: [{ ...person.roles[0], mayEnd: false } as never] })
    await openAna()
    expect(await screen.findByTestId('person-locked')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Give a role' })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Remove Bar lead/ })).toBeNull()
  })

  it('shows where a role will count, gives it at the venues ticked, and undoes that', async () => {
    answers({ roles: [] })
    vi.mocked(giveRoleAction).mockResolvedValue(OK)
    vi.mocked(endRoleAction).mockResolvedValue(OK)
    const user = await openAna()
    await user.click(await screen.findByRole('button', { name: 'Give a role' }))
    const dialog = screen.getByRole('dialog', { name: 'Give a role' })
    expect(dialog.textContent).toContain('Counts at: Club Nova')
    await user.click(within(dialog).getByRole('checkbox', { name: 'Beach bar' }))
    expect(dialog.textContent).toContain('Counts at: Club Nova, Beach bar')
    await user.click(within(dialog).getByRole('button', { name: 'Give' }))
    const input = { venueId: HERE, staffMemberId: ANA, roleId: BAR, where: [HERE, THERE] }
    expect(giveRoleAction).toHaveBeenCalledWith(input)
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    const options = vi.mocked(toast.success).mock.calls[0]?.[1] as unknown as {
      action: { onClick: () => void }
    }
    options.action.onClick()
    await waitFor(() => expect(endRoleAction).toHaveBeenCalledWith(input))
  })

  it('takes a role from them at its own place', async () => {
    answers()
    vi.mocked(endRoleAction).mockResolvedValue(OK)
    const user = await openAna()
    await user.click(
      await screen.findByRole('button', { name: 'Remove Bar lead from Ana: Club Nova' }),
    )
    expect(endRoleAction).toHaveBeenCalledWith({
      venueId: HERE,
      staffMemberId: ANA,
      roleId: BAR,
      where: [HERE],
    })
  })
})
