// @vitest-environment jsdom
// Venue › Settings › Modules (D155, #461; D210): the card's states — as saved, with and without
// access, for the owner, for Restro's team and for everybody else, each refusal, a hand-made venue,
// the Bulgarian words — and what each tap sends. The actions are mocked: who may do what is
// `modules-actions.test.ts`'s, what reaches the database `modules.test.ts`'s (core).
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'react'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { openModuleAction, switchModuleAction } from '@/server/settings/modules-actions'
import { renderWithIntl } from '@/test-utils'

import { ModulesCard } from './modules-card'

vi.mock('@/server/settings/modules-actions', () => ({
  openModuleAction: vi.fn(),
  switchModuleAction: vi.fn(),
}))
vi.mock('@/lib/auth-client', () => ({ authClient: { signIn: { email: vi.fn() } } }))
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), message: vi.fn() },
}))

const VENUE = 'vn_0000000000000000000001'
const EMAIL = 'owner@example.com'
const ON = { ordering: true, reservations: true, song_requests: false }
const OFF = { ordering: false, reservations: false, song_requests: false }
const ALL = { ordering: true, reservations: true, song_requests: true }
const NO_ACCESS = "This venue has no access to this module. Restro's team gives access."

/** The card for the owner of a venue with access to every module, unless said otherwise. */
const card = (props: Partial<ComponentProps<typeof ModulesCard>> = {}, locale?: 'bg') =>
  renderWithIntl(
    <ModulesCard
      venueId={VENUE}
      email={EMAIL}
      modules={ON}
      opened={ALL}
      takesOrders
      canSwitch
      restroTeam={false}
      {...props}
    />,
    locale === undefined ? undefined : { locale },
  )

const row = (module: string) => {
  const found = document.querySelector(`[data-module="${module}"]`)
  if (!(found instanceof HTMLElement)) throw new Error(module)
  return found
}
const switchOf = (module: string) => within(row(module)).getByRole('switch')
const disabled = (module: string) => switchOf(module).hasAttribute('disabled')
/** The one line under a row that says why its switch cannot be turned on; null when it can. */
const reasonOf = (module: string) =>
  within(row(module)).queryByTestId('modules-reason')?.textContent ?? null
/** What Restro's team reads about the venue's access; null for everybody else. */
const accessOf = (module: string) =>
  within(row(module)).queryByTestId('modules-access')?.textContent ?? null
/** The last success toast's line and its Undo. */
const lastDone = () => {
  const [message, options] = vi.mocked(toast.success).mock.calls.at(-1) ?? []
  return { message, undo: (options as { action?: { onClick: () => void } } | undefined)?.action }
}

beforeEach(() => vi.clearAllMocks())

describe('ModulesCard', () => {
  it('draws a switch per module as saved', () => {
    card()
    expect(screen.getByRole('heading', { name: 'Modules' })).toBeTruthy()
    expect(switchOf('ordering').getAttribute('aria-checked')).toBe('true')
    expect(switchOf('reservations').getAttribute('aria-checked')).toBe('true')
    expect(switchOf('song_requests').getAttribute('aria-checked')).toBe('false')
    expect(screen.getByText('Ordering at the table and Tonight')).toBeTruthy()
    expect(screen.getByText('Reservations, the plan and the guests')).toBeTruthy()
    expect(screen.getByText("Song requests from guests and the DJ's screen")).toBeTruthy()
    expect(screen.queryByTestId('modules-read-only')).toBeNull()
  })

  it.each(['ordering', 'reservations', 'song_requests'] as const)(
    'gives the owner the switch of %s, song requests too, where the venue has access',
    async (module) => {
      vi.mocked(switchModuleAction).mockResolvedValue({ ok: true, modules: ALL })
      card({ modules: OFF })
      expect(disabled(module)).toBe(false)
      expect(reasonOf(module)).toBeNull()
      await userEvent.click(switchOf(module))
      expect(switchModuleAction).toHaveBeenCalledWith({ venueId: VENUE, module, on: true })
    },
  )

  it.each(['ordering', 'reservations', 'song_requests'] as const)(
    'keeps %s off for the owner, and says who gives access, where the venue has none',
    async (module) => {
      card({ modules: OFF, opened: { ...ALL, [module]: false } })
      expect(switchOf(module).getAttribute('aria-checked')).toBe('false')
      expect(disabled(module)).toBe(true)
      expect(reasonOf(module)).toBe(NO_ACCESS)
      await userEvent.click(switchOf(module))
      expect(switchModuleAction).not.toHaveBeenCalled()
      const others = ['ordering', 'reservations', 'song_requests'].filter((one) => one !== module)
      expect(others.map((one) => [disabled(one), reasonOf(one)])).toEqual([
        [false, null],
        [false, null],
      ])
    },
  )

  it("shows nobody but Restro's team the state of the access or a button for it", () => {
    card({ modules: OFF, opened: OFF })
    expect(screen.queryAllByTestId('modules-access')).toEqual([])
    expect(screen.queryAllByRole('button')).toEqual([])
  })

  it('switches a module on and offers Undo, which switches it back', async () => {
    vi.mocked(switchModuleAction).mockResolvedValue({ ok: true, modules: ON })
    card({ modules: OFF })
    await userEvent.click(switchOf('reservations'))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    expect(switchModuleAction).toHaveBeenCalledWith({
      venueId: VENUE,
      module: 'reservations',
      on: true,
    })
    expect(lastDone().message).toBe('Reservations is on.')
    lastDone().undo?.onClick()
    await waitFor(() =>
      expect(switchModuleAction).toHaveBeenLastCalledWith({
        venueId: VENUE,
        module: 'reservations',
        on: false,
      }),
    )
  })

  it.each([
    ['ordering', 'guest_features_on', 'Turn the guest features off and publish first.'],
    ['ordering', 'tables_open', 'Tables are still open tonight. Close them first.'],
    ['reservations', 'booking_page_on', 'Turn the booking page off first.'],
    ['reservations', 'bookings_to_come', 'There are reservations for nights to come.'],
    ['ordering', 'no_bill', 'This venue cannot take orders onto a bill.'],
    // The access was removed after this page was drawn.
    ['song_requests', 'module_not_opened', NO_ACCESS],
  ] as const)('words the %s refusal %s as the fix', async (module, error, sentence) => {
    vi.mocked(switchModuleAction).mockResolvedValue({ ok: false, error })
    const saved = error === 'no_bill' ? { ...ON, ordering: false } : ON
    card({ modules: saved })
    await userEvent.click(switchOf(module))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe(sentence)
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('shows an admin or a member the switches read-only, and who switches and who gives access', () => {
    card({ opened: ON, canSwitch: false })
    expect(['ordering', 'reservations', 'song_requests'].map(disabled)).toEqual([true, true, true])
    expect(screen.getByTestId('modules-read-only').textContent).toBe(
      "Your role doesn't include switching modules on and off. Ask someone whose role does.",
    )
    expect(reasonOf('ordering')).toBeNull()
    expect(reasonOf('song_requests')).toBe(NO_ACCESS)
    expect(screen.queryAllByTestId('modules-access')).toEqual([])
    expect(screen.queryAllByRole('button')).toEqual([])
  })

  it('keeps a hand-made venue’s Ordering off and says why', () => {
    card({ modules: OFF, takesOrders: false })
    expect(disabled('ordering')).toBe(true)
    expect(reasonOf('ordering')).toBe('This venue cannot take orders onto a bill.')
    expect(disabled('reservations')).toBe(false)
  })

  it('gives a hand-made venue’s Ordering one reason, the bill, without access too', () => {
    card({ modules: OFF, opened: OFF, takesOrders: false })
    expect(within(row('ordering')).getAllByTestId('modules-reason')).toHaveLength(1)
    expect(reasonOf('ordering')).toBe('This venue cannot take orders onto a bill.')
    expect(reasonOf('reservations')).toBe(NO_ACCESS)
  })

  it('offers no Undo when a hand-made venue’s Ordering goes off: it cannot come back on', async () => {
    vi.mocked(switchModuleAction).mockResolvedValue({
      ok: true,
      modules: { ...ON, ordering: false },
    })
    card({ takesOrders: false })
    await userEvent.click(switchOf('ordering'))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    expect(lastDone()).toEqual({ message: 'Ordering is off.', undo: undefined })
  })

  describe("for Restro's team", () => {
    it('says which modules the venue has access to, with one button a row beside the switches', () => {
      card({ opened: ON, restroTeam: true })
      expect(accessOf('ordering')).toBe('This venue has access.')
      expect(accessOf('song_requests')).toBe('This venue has no access.')
      // The state line stands for the owner's line: never both.
      expect(reasonOf('song_requests')).toBeNull()
      expect(['ordering', 'reservations', 'song_requests'].map(disabled)).toEqual([
        false,
        false,
        true,
      ])
      expect(screen.getAllByRole('switch')).toHaveLength(3)
      const buttons = screen.getAllByRole('button')
      expect(buttons.map((button) => button.textContent)).toEqual([
        'Remove access',
        'Remove access',
        'Give access',
      ])
      expect(buttons.map((button) => button.getAttribute('aria-label'))).toEqual([
        'Remove access: Ordering',
        'Remove access: Reservations',
        'Give access: Song requests',
      ])
    })

    it('says a hand-made venue’s Ordering has no bill and, apart from that, no access', () => {
      card({ modules: OFF, opened: OFF, takesOrders: false, restroTeam: true })
      expect(reasonOf('ordering')).toBe('This venue cannot take orders onto a bill.')
      expect(accessOf('ordering')).toBe('This venue has no access.')
    })

    it.each([
      [
        'Give access: Song requests',
        true,
        'This venue now has access to Song requests. The module is still off.',
      ],
      ['Remove access: Reservations', false, 'This venue no longer has access to Reservations.'],
    ] as const)('%s: says so, and Undo puts it back', async (button, opened, sentence) => {
      const module = opened ? 'song_requests' : 'reservations'
      const saved = { ordering: false, reservations: !opened, song_requests: false }
      vi.mocked(openModuleAction).mockResolvedValue({ ok: true, opened: ALL })
      card({ modules: OFF, opened: saved, restroTeam: true })
      await userEvent.click(screen.getByRole('button', { name: button }))
      await waitFor(() => expect(toast.success).toHaveBeenCalled())
      expect(openModuleAction).toHaveBeenCalledWith({ venueId: VENUE, module, opened })
      expect(lastDone().message).toBe(sentence)
      lastDone().undo?.onClick()
      await waitFor(() =>
        expect(openModuleAction).toHaveBeenLastCalledWith({
          venueId: VENUE,
          module,
          opened: !opened,
        }),
      )
      expect(switchModuleAction).not.toHaveBeenCalled()
    })

    it.each([
      ['module_on', 'This module is still on. Switch it off first, then remove the access.'],
      ['forbidden', "You can't change that."],
    ] as const)('words the refusal %s', async (error, sentence) => {
      vi.mocked(openModuleAction).mockResolvedValue({ ok: false, error })
      card({ restroTeam: true })
      await userEvent.click(screen.getByRole('button', { name: 'Remove access: Reservations' }))
      await waitFor(() => expect(toast.error).toHaveBeenCalled())
      expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe(sentence)
      expect(toast.success).not.toHaveBeenCalled()
    })

    it('reads in Bulgarian', async () => {
      vi.mocked(openModuleAction).mockResolvedValue({ ok: true, opened: ALL })
      card({ modules: OFF, opened: { ...OFF, reservations: true }, restroTeam: true }, 'bg')
      expect(accessOf('ordering')).toBe('Заведението няма достъп.')
      expect(accessOf('reservations')).toBe('Заведението има достъп.')
      expect(screen.getByRole('button', { name: 'Махни достъпа: Резервации' })).toBeTruthy()
      await userEvent.click(screen.getByRole('button', { name: 'Дай достъп: Поръчки' }))
      await waitFor(() => expect(toast.success).toHaveBeenCalled())
      expect(lastDone().message).toBe(
        'Заведението вече има достъп до „Поръчки“. Модулът още е изключен.',
      )
    })
  })

  it('reads in Bulgarian, the longest name included', () => {
    card({ modules: OFF, opened: OFF }, 'bg')
    expect(screen.getByRole('heading', { name: 'Модули' })).toBeTruthy()
    expect(screen.getByText('Заявки за песни')).toBeTruthy()
    expect(screen.getByText('Поръчки на масата и Тази вечер')).toBeTruthy()
    expect(screen.getByText('Заявки за песни от гостите и екранът на диджея')).toBeTruthy()
    expect(reasonOf('song_requests')).toBe(
      'Заведението няма достъп до този модул. Достъп дава екипът на Restro.',
    )
  })
})
