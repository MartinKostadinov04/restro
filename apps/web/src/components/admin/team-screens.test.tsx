// @vitest-environment jsdom
// What Restro's team sees at the door (D211): the list of every organisation with its search, and
// the bar with the way out. Each says when the step did not happen, and stays where it was.
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { enterOrganization, leaveOrganization } from '@/server/actions'
import { renderWithIntl } from '@/test-utils'

import { OrganizationList } from './organization-list'
import { TeamBar } from './team-bar'

const push = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }))
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))
vi.mock('@/server/actions', () => ({ enterOrganization: vi.fn(), leaveOrganization: vi.fn() }))

const ORGANIZATIONS = [
  { id: 'tn_a', name: 'Аква Груп' },
  { id: 'tn_b', name: 'Night Group' },
]

beforeEach(() => {
  push.mockReset()
  vi.mocked(toast.error).mockReset()
  vi.mocked(enterOrganization).mockReset().mockResolvedValue({ ok: true })
  vi.mocked(leaveOrganization).mockReset().mockResolvedValue({ ok: true })
})

describe('the list of organisations', () => {
  it('filters by name as it is typed, in any case and alphabet', async () => {
    renderWithIntl(<OrganizationList organizations={ORGANIZATIONS} />)
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
    const search = screen.getByRole('searchbox', { name: 'Search by name' })
    await userEvent.type(search, ' АКВА')
    expect(screen.getAllByRole('listitem').map((row) => row.textContent)).toEqual([
      'Аква ГрупEnter',
    ])
    await userEvent.type(search, 'x')
    expect(screen.queryByRole('listitem')).toBeNull()
    expect(screen.getByRole('status').textContent).toBe(
      'No organisation matches “АКВАx”. Try a shorter part of the name.',
    )
  })

  it('says when there are none', () => {
    renderWithIntl(<OrganizationList organizations={[]} />)
    expect(screen.getByText('There are no organisations yet.')).toBeTruthy()
    expect(screen.queryByRole('searchbox')).toBeNull()
  })

  it('enters one and opens its venues', async () => {
    renderWithIntl(<OrganizationList organizations={ORGANIZATIONS} />)
    await userEvent.click(screen.getByRole('button', { name: 'Enter Night Group' }))
    await waitFor(() => expect(push).toHaveBeenCalledWith('/venues'))
    expect(enterOrganization).toHaveBeenCalledWith('tn_b')
  })

  it.each([
    ['refused', () => Promise.resolve({ ok: false })],
    ['cut off', () => Promise.reject(new Error('offline'))],
  ])('says so and stays when the entry is %s', async (_how, answer) => {
    vi.mocked(enterOrganization).mockImplementation(answer)
    renderWithIntl(<OrganizationList organizations={ORGANIZATIONS} />)
    await userEvent.click(screen.getByRole('button', { name: 'Enter Night Group' }))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "You didn't enter Night Group. Check the connection and try again.",
      ),
    )
    expect(push).not.toHaveBeenCalled()
  })
})

describe('the bar', () => {
  it('says where the team is, and leaves to the list', async () => {
    renderWithIntl(<TeamBar organization="Night Group" />)
    expect(screen.getByRole('region', { name: "Working as Restro's team" }).textContent).toContain(
      "You are in Night Group as Restro's team.",
    )
    await userEvent.click(screen.getByRole('button', { name: 'Leave organisation' }))
    await waitFor(() => expect(push).toHaveBeenCalledWith('/organizations'))
  })

  it('says so and stays when leaving fails', async () => {
    vi.mocked(leaveOrganization).mockRejectedValue(new Error('offline'))
    renderWithIntl(<TeamBar organization="Night Group" />)
    await userEvent.click(screen.getByRole('button', { name: 'Leave organisation' }))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'You are still in Night Group. Check the connection and try again.',
      ),
    )
    expect(push).not.toHaveBeenCalled()
  })
})
