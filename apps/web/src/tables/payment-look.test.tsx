// @vitest-environment jsdom
// Tables while card payments are stopped (#1290): the flag is the first thing on the tab, an empty
// one too, and a table whose card payment needs a look carries the mark and its line, in the list of
// a venue made by hand and in a POS venue's.
import { fireEvent, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { TableRowView, TablesView } from '@/server/tables/view'
import { renderWithIntl } from '@/test-utils'

import { openFolds, renderOpen } from './open-folds'
import { TablesPanel } from './tables-panel'
import { hall, row, view } from './test-view'

vi.mock('@/server/tables/actions', () => ({
  revealCodesAction: vi.fn().mockResolvedValue({ ok: true, codes: [] }),
}))
vi.mock('@/server/tables/tag-actions', () => ({}))
vi.mock('@/server/settings/paying-actions', () => ({ saveTablePayFirstAction: vi.fn() }))
vi.mock('@/lib/auth-client', () => ({ authClient: { signIn: { email: vi.fn() } } }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), message: vi.fn(), dismiss: vi.fn() },
}))

const flag: NonNullable<TablesView['flag']> = {
  state: 'lost',
  provider: 'Stripe',
  source: 'Till',
  canReconnect: true,
}
const LOOKS = [{ look: 'locked', provider: 'Stripe' }] as const
const halls = (over: Partial<TableRowView> = {}) => [
  hall({
    id: 'ar_1',
    name: 'Main hall',
    tables: [
      row({ id: 'tb_1', number: '1', shownAs: '1', looks: LOOKS, ...over }),
      row({ id: 'tb_2', number: '2', shownAs: '2', ...over }),
    ],
  }),
]

describe('the flag on Tables', () => {
  it.each([
    ['a venue with tables', view({ flag }), 'tables-tab'],
    [
      'a POS venue whose tables did not come yet',
      view({ flag, fromTill: true, total: 0, halls: [] }),
      'tables-empty',
    ],
  ])('is the first thing on the tab of %s, once', (_, shown, tab) => {
    const { container } = renderOpen(<TablesPanel view={shown} />)
    expect(screen.getByTestId(tab)).toBeTruthy()
    const flags = screen.getAllByTestId('pause-banner')
    expect(flags).toHaveLength(1)
    expect((container.textContent ?? '').startsWith(flags[0]?.textContent ?? '-')).toBe(true)
  })

  it('is not there while card payments work', () => {
    renderOpen(<TablesPanel view={view()} />)
    expect(screen.queryByTestId('pause-banner')).toBeNull()
  })
})

describe('the mark on a table', () => {
  it.each([
    ['by hand', false],
    ['from a POS', true],
  ])('is beside the heading of its folded list, once, at a venue %s', (_, fromTill) => {
    renderWithIntl(<TablesPanel view={view({ fromTill, sourceLabel: 'Till', halls: halls() })} />, {
      tillLabel: 'Till',
    })
    expect(screen.queryByTestId('payment-look-line')).toBeNull()
    expect(screen.getAllByRole('img', { name: 'Card payment needs a look' })).toHaveLength(1)
  })

  it.each([
    ['by hand', false, {}],
    ['from a POS', true, {}],
    ['from a POS and not tagged yet', true, { tag: 'not_assigned' }],
  ] as const)(
    'is on the one that needs a look, with its line, at a venue %s',
    (_, fromTill, over) => {
      renderOpen(
        <TablesPanel view={view({ fromTill, sourceLabel: 'Till', halls: halls(over) })} />,
        {
          tillLabel: 'Till',
        },
      )
      // Not assigned tables are in a closed group; a person taps it open.
      for (const group of screen.queryAllByTestId('group-trigger')) {
        if (group.getAttribute('aria-expanded') !== 'true') fireEvent.click(group)
      }
      openFolds()
      const mark = screen.getAllByTestId('payment-look')
      expect(mark).toHaveLength(1)
      expect(mark[0]?.textContent).toBe('Card payment needs a look')
      const table = (mark[0] as HTMLElement).closest('[data-table], li, article') as HTMLElement
      expect(within(table).getByTestId('payment-look-line').textContent).toContain('Check in Till')
      expect(table.textContent).toContain('1')
      expect(table.textContent).not.toContain('Table 2')
    },
  )
})
