// @vitest-environment jsdom
// The Table manager for a person holding one fine permission of it (D212, #1275): it opens, shows
// that permission's controls and no other. The server's refusals are `server/action`'s generated
// tests.
import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { TABLES_KEYS, type TablesKey, type TablesView } from '@/server/tables/view'

import { renderOpen } from './open-folds'
import { TablesPanel } from './tables-panel'
import { view } from './test-view'

vi.mock('@/server/tables/actions', () => ({
  revealCodesAction: vi.fn(async () => ({ ok: false })),
}))
vi.mock('@/server/tables/tag-actions', () => ({}))
vi.mock('@/server/settings/paying-actions', () => ({}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), message: vi.fn() },
}))

const CODED = 'tb_0000000000000000000002'
const TERRACE = 'ar_0000000000000000000002'

/** What the tab draws outside its menus, each asking for a permission. */
const CONTROLS = [
  'add-area',
  'add-table',
  'create-all',
  'hall-rename-open',
  'print-sheet-link',
  'qr-address-card',
  'qr-thumb',
  'remove-gone',
  'route-select',
  'pay-first-select',
  'table-number-input',
  'table-rename-open',
  'tag-control',
]

const payFirst = {
  own: null,
  applies: true,
  level: 'venue',
  inherited: { applies: true, level: 'venue' },
} as const

/** A venue that could show every control: made by hand, or with a till and its tags. */
function tab(fromTill: boolean, held: readonly TablesKey[]): TablesView {
  const base = view({ fromTill, held })
  return {
    ...base,
    paying: { email: '', missing: [] },
    payFirst: { email: '' },
    tags: fromTill ? { email: '', goneIds: ['tb_0000000000000000000099'] } : null,
    halls: base.halls.map((hall) => ({
      ...hall,
      payFirst,
      tables: hall.tables.map((table) => ({ ...table, payFirst })),
    })),
  }
}

const show = (fromTill: boolean, held: readonly TablesKey[]) =>
  renderOpen(<TablesPanel view={tab(fromTill, held)} />)

const drawn = () => CONTROLS.filter((testId) => screen.queryAllByTestId(testId).length > 0)

/** The items behind a "…", or null where there is none. */
async function itemsOf(within_: HTMLElement, trigger: string): Promise<string[] | null> {
  const button = within(within_).queryByTestId(trigger)
  if (button === null) return null
  await userEvent.setup({ delay: null }).click(button)
  const items = screen.getAllByRole('menuitem').map((item) => item.dataset.testid ?? '')
  await userEvent.setup({ delay: null }).keyboard('{Escape}')
  return items
}

const byId = (testId: string, attribute: string, id: string) => {
  const found = screen
    .getAllByTestId(testId)
    .find((element) => element.getAttribute(attribute) === id)
  if (!found) throw new Error(`no ${testId} ${id}`)
  return found
}

const MOVES = ['move-up', 'move-down', 'move-to']

/** Made by hand: what each permission shows on the tab, behind a table's "…" and an area's "…". */
const BY_HAND: Partial<Record<TablesKey, readonly [string[], string[] | null, string[] | null]>> = {
  'tables.area_edit': [
    ['add-area', 'hall-rename-open'],
    null,
    ['toggle-hall-hidden', 'move-hall-up', 'move-hall-down'],
  ],
  'tables.area_delete': [[], null, ['delete-hall']],
  'tables.table_edit': [
    ['add-table', 'table-number-input', 'table-rename-open'],
    ['toggle-hidden', ...MOVES],
    null,
  ],
  'tables.table_delete': [[], ['delete-table'], null],
  'tables.payment_table': [[], ['mark-payment-table'], null],
  'tables.pos_tables': [[], null, null],
  'tables.pay_first': [['pay-first-select'], null, null],
  'codes.see': [['print-sheet-link', 'qr-address-card', 'qr-thumb'], null, null],
  'codes.create': [['create-all'], null, null],
  'codes.replace': [[], ['new-code', 'turn-off-code'], null],
  'menu.menu_route': [['route-select'], ['pick-menu'], null],
  'account.connect': [[], null, null],
}

describe('the Table manager for one fine permission', () => {
  it('has a row for every permission the tab asks about', () => {
    expect(Object.keys(BY_HAND).sort()).toEqual([...TABLES_KEYS].sort())
  })

  it.each(Object.entries(BY_HAND))(
    '%s shows its own controls and no other, on a venue made by hand',
    async (key, [controls, table, area]) => {
      show(false, [key as TablesKey])
      expect(drawn()).toEqual(controls)
      expect(await itemsOf(byId('table-card', 'data-table-id', CODED), 'table-menu')).toEqual(table)
      expect(await itemsOf(byId('hall', 'data-area-id', TERRACE), 'hall-menu')).toEqual(area)
    },
  )

  it.each([
    ['tables.area_edit', ['hall-rename-open']],
    ['tables.area_delete', []],
    ['tables.table_edit', ['table-rename-open']],
    ['tables.table_delete', []],
    ['tables.payment_table', ['tag-control']],
    ['tables.pos_tables', ['remove-gone']],
    ['codes.create', []],
  ] as const)('%s shows its own controls and no other, on a venue with a till', (key, controls) => {
    show(true, [key])
    expect(drawn()).toEqual(controls)
  })

  it('offers a code to a table without one for codes.create alone', async () => {
    show(false, ['codes.create'])
    const plain = byId('table-card', 'data-table-id', 'tb_0000000000000000000010')
    expect(await itemsOf(plain, 'table-menu')).toEqual(['create-code'])
  })

  it.each([
    ['made by hand', false, ['tables.pos_tables']],
    ['with a till', true, ['tables.area_delete', 'tables.table_delete', 'codes.create']],
  ] as const)(
    'says the role includes no change only to somebody who can change nothing, on a venue %s',
    (_, fromTill, idle) => {
      const silent = TABLES_KEYS.filter((key) => {
        const { unmount } = show(fromTill, [key])
        const said = screen.queryByTestId('tables-read-only')?.textContent
        unmount()
        if (said === undefined) return false
        expect(said).toBe(
          "You can look at the tables here. Your role doesn't include changing them.",
        )
        return true
      })
      expect(silent.sort()).toEqual([...idle, 'codes.see', 'account.connect'].sort())
    },
  )

  it('says the codes are not in the role only without codes.see', () => {
    const { unmount } = show(false, ['codes.see'])
    expect(screen.queryByTestId('tables-codes-hidden')).toBeNull()
    unmount()
    show(false, ['tables.area_edit'])
    expect(screen.getByTestId('tables-codes-hidden').textContent).toBe(
      "Your role doesn't include seeing the codes. Ask someone whose role does.",
    )
  })
})
