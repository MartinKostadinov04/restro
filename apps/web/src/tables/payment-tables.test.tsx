// @vitest-environment jsdom
import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import type { PaymentTablesView, TablesView } from '@/server/tables/view'
import { renderOpen as renderWithIntl } from './open-folds'

import { TablesPanel } from './tables-panel'
import { view } from './test-view'

// Payment tables in the Table manager (#215, D194): a table is a Payment table by its tag. What
// stays of #215 is the readiness hint, one line per bar that has Guest tables and no Payment table,
// and what a Payment table does not have: a code, a menu, a Guest card.
vi.mock('@/server/tables/actions', () => ({
  createAllCodesAction: vi.fn(),
  issueCodeAction: vi.fn(),
  renameTableAction: vi.fn(),
  turnOffCodeAction: vi.fn(),
  createAreaAction: vi.fn(),
  renameAreaAction: vi.fn(),
  setAreaHiddenAction: vi.fn(),
  moveAreaAction: vi.fn(),
  deleteAreaAction: vi.fn(),
  createTableAction: vi.fn(),
  setTableNumberAction: vi.fn(),
  setTableHiddenAction: vi.fn(),
  moveTableAction: vi.fn(),
  deleteTableAction: vi.fn(),
  setMenuRouteAction: vi.fn(),
  revealCodesAction: vi.fn().mockResolvedValue({ ok: true, codes: [] }),
}))
vi.mock('@/server/tables/tag-actions', () => ({
  setTableTagAction: vi.fn(),
  linkTableAction: vi.fn(),
  removeGoneTablesAction: vi.fn(),
}))
vi.mock('@/lib/auth-client', () => ({ authClient: { signIn: { email: vi.fn() } } }))
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), message: vi.fn() },
}))

const CODED = 'tb_0000000000000000000002'
const PAYMENT = 'tb_0000000000000000000010'
const BAR = { id: 'br_0000000000000000000001', name: 'Roof bar' }

const paying = (overrides: Partial<PaymentTablesView> = {}): PaymentTablesView => ({
  canMark: true,
  email: 'owner@club.test',
  missing: [{ name: 'Roof bar' }],
  ...overrides,
})

/** The default view with the coded table and one Payment table in the roof bar, and paying on. */
function payingView(overrides: Partial<TablesView> = {}): TablesView {
  const base = view()
  return {
    ...base,
    paying: paying(),
    halls: base.halls.map((hall) => ({
      ...hall,
      tables: hall.tables.map((table) => {
        if (table.id === CODED) return { ...table, bar: BAR }
        if (table.id === PAYMENT) {
          return {
            ...table,
            isPublic: false,
            hasCode: false,
            isPaymentTable: true,
            tag: 'payment' as const,
            bar: BAR,
            menu: null,
          }
        }
        return table
      }),
    })),
    ...overrides,
  }
}

describe('payment tables in the Table manager', () => {
  it('says, per bar, that it has no payment table yet and how to get one', () => {
    renderWithIntl(<TablesPanel view={payingView()} />)
    expect(screen.getByTestId('payment-tables-banner').textContent).toBe(
      'Roof bar: no payment table yet. Tag one of its tables Payment.',
    )
  })

  it('has one line for each bar, the tables with no bar as “No bar”', () => {
    renderWithIntl(
      <TablesPanel
        view={payingView({
          paying: paying({ missing: [{ name: 'A' }, { name: 'B' }, { name: null }] }),
        })}
      />,
    )
    expect(screen.getAllByTestId('payment-tables-missing').map((line) => line.textContent)).toEqual(
      [
        'A: no payment table yet. Tag one of its tables Payment.',
        'B: no payment table yet. Tag one of its tables Payment.',
        'No bar: no payment table yet. Tag one of its tables Payment.',
      ],
    )
  })

  it('has no hint once every bar has a payment table, and none where paying is not offered', () => {
    const { unmount } = renderWithIntl(
      <TablesPanel view={payingView({ paying: paying({ missing: [] }) })} />,
    )
    expect(screen.queryByTestId('payment-tables-banner')).toBeNull()
    unmount()
    renderWithIntl(<TablesPanel view={payingView({ paying: null })} />)
    expect(screen.queryByTestId('payment-tables-banner')).toBeNull()
  })

  it('reads in Bulgarian', () => {
    renderWithIntl(<TablesPanel view={payingView()} />, { locale: 'bg' })
    expect(screen.getByTestId('payment-tables-banner').textContent).toBe(
      'Roof bar: още няма маса за плащане. Отбележете една от масите му като „За плащане“.',
    )
  })

  it('lists a Payment table in its own collapsed group: tagged Payment, no code, no menu, no card', async () => {
    const user = userEvent.setup()
    renderWithIntl(<TablesPanel view={payingView()} />)
    const group = screen.getByTestId('group-payment')
    expect(within(group).getByTestId('group-trigger').textContent).toBe('Payment tables (1)')
    // Collapsed: the row is not drawn until the group opens.
    expect(within(group).queryByTestId('pos-row')).toBeNull()
    await user.click(within(group).getByTestId('group-trigger'))
    const row = within(group).getByTestId('pos-row')
    expect(row.getAttribute('data-table-id')).toBe(PAYMENT)
    expect(within(row).getByTestId('tag-payment').getAttribute('aria-pressed')).toBe('true')
    expect(within(row).getByTestId('code-status').textContent).toBe('No code')
    expect(within(row).queryByTestId('route-picker')).toBeNull()
    expect(
      screen
        .getAllByTestId('table-card')
        .some((card) => card.getAttribute('data-table-id') === PAYMENT),
    ).toBe(false)
  })

  it('shows the tag as text, not a control, to a person without the right to tag', () => {
    const base = payingView()
    renderWithIntl(
      <TablesPanel
        view={{
          ...base,
          tags: base.tags === null ? null : { ...base.tags, canTag: false },
        }}
      />,
    )
    expect(screen.queryByTestId('tag-control')).toBeNull()
    expect(screen.getAllByTestId('tag-badge')[0]?.textContent).toBe('Guest')
  })
})
