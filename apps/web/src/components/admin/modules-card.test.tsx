// @vitest-environment jsdom
// Venue › Settings › Modules (D155, #461): the card's states — as saved, all off, each refusal, no
// right, a hand-made venue, the Bulgarian words — and the switch each tap sends. The action is
// mocked: what reaches the database is `modules.test.ts`'s (core).
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { switchModuleAction } from '@/server/settings/modules-actions'
import { renderWithIntl } from '@/test-utils'

import { ModulesCard } from './modules-card'

vi.mock('@/server/settings/modules-actions', () => ({ switchModuleAction: vi.fn() }))
vi.mock('@/lib/auth-client', () => ({ authClient: { signIn: { email: vi.fn() } } }))
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), message: vi.fn() },
}))

const VENUE = 'vn_0000000000000000000001'
const EMAIL = 'owner@example.com'
const ON = { ordering: true, reservations: true, song_requests: false }
const OFF = { ordering: false, reservations: false, song_requests: false }

const row = (module: string) => {
  const found = document.querySelector(`[data-module="${module}"]`)
  if (!(found instanceof HTMLElement)) throw new Error(module)
  return found
}
const switchOf = (module: string) => within(row(module)).getByRole('switch')

beforeEach(() => vi.clearAllMocks())

describe('ModulesCard', () => {
  it('draws a switch per module as saved, song requests off until built', () => {
    renderWithIntl(<ModulesCard venueId={VENUE} email={EMAIL} modules={ON} takesOrders canSwitch />)
    expect(screen.getByRole('heading', { name: 'Modules' })).toBeTruthy()
    expect(switchOf('ordering').getAttribute('aria-checked')).toBe('true')
    expect(switchOf('reservations').getAttribute('aria-checked')).toBe('true')
    expect(switchOf('song_requests').getAttribute('aria-checked')).toBe('false')
    expect(switchOf('song_requests').hasAttribute('disabled')).toBe(true)
    expect(screen.getByText('Ordering at the table and Tonight')).toBeTruthy()
    expect(screen.getByText('Reservations, the plan and the guests')).toBeTruthy()
    expect(screen.queryByTestId('modules-read-only')).toBeNull()
  })

  it('switches a module on and offers Undo, which switches it back', async () => {
    vi.mocked(switchModuleAction).mockResolvedValue({ ok: true, modules: ON })
    renderWithIntl(
      <ModulesCard venueId={VENUE} email={EMAIL} modules={OFF} takesOrders canSwitch />,
    )
    await userEvent.click(switchOf('reservations'))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    expect(switchModuleAction).toHaveBeenCalledWith({
      venueId: VENUE,
      module: 'reservations',
      on: true,
    })
    const [message, options] = vi.mocked(toast.success).mock.calls[0] ?? []
    expect(message).toBe('Reservations is on.')
    const undo = (options as unknown as { action: { onClick: () => void } }).action
    undo.onClick()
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
  ] as const)('words the %s refusal %s as the fix', async (module, error, sentence) => {
    vi.mocked(switchModuleAction).mockResolvedValue({ ok: false, error })
    const saved = error === 'no_bill' ? { ...ON, ordering: false } : ON
    renderWithIntl(
      <ModulesCard venueId={VENUE} email={EMAIL} modules={saved} takesOrders canSwitch />,
    )
    await userEvent.click(switchOf(module))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe(sentence)
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('shows the switches read-only, and says who switches, to anyone but the owner', () => {
    renderWithIntl(
      <ModulesCard venueId={VENUE} email={EMAIL} modules={ON} takesOrders canSwitch={false} />,
    )
    expect(switchOf('ordering').hasAttribute('disabled')).toBe(true)
    expect(switchOf('reservations').hasAttribute('disabled')).toBe(true)
    expect(screen.getByTestId('modules-read-only').textContent).toBe(
      "Only the organisation's owner switches modules.",
    )
  })

  it('keeps a hand-made venue’s Ordering off and says why', () => {
    renderWithIntl(
      <ModulesCard venueId={VENUE} email={EMAIL} modules={OFF} takesOrders={false} canSwitch />,
    )
    expect(switchOf('ordering').hasAttribute('disabled')).toBe(true)
    expect(within(row('ordering')).getByTestId('modules-reason').textContent).toBe(
      'This venue cannot take orders onto a bill.',
    )
    expect(switchOf('reservations').hasAttribute('disabled')).toBe(false)
  })

  it('offers no Undo when a hand-made venue’s Ordering goes off: it cannot come back on', async () => {
    vi.mocked(switchModuleAction).mockResolvedValue({
      ok: true,
      modules: { ...ON, ordering: false },
    })
    renderWithIntl(
      <ModulesCard venueId={VENUE} email={EMAIL} modules={ON} takesOrders={false} canSwitch />,
    )
    await userEvent.click(switchOf('ordering'))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    const [message, options] = vi.mocked(toast.success).mock.calls[0] ?? []
    expect(message).toBe('Ordering is off.')
    expect((options as { action?: unknown } | undefined)?.action).toBeUndefined()
  })

  it('reads in Bulgarian, the longest name included', () => {
    renderWithIntl(
      <ModulesCard venueId={VENUE} email={EMAIL} modules={OFF} takesOrders canSwitch />,
      {
        locale: 'bg',
      },
    )
    expect(screen.getByRole('heading', { name: 'Модули' })).toBeTruthy()
    expect(screen.getByText('Заявки за песни')).toBeTruthy()
    expect(screen.getByText('Поръчки на масата и Тази вечер')).toBeTruthy()
  })
})
