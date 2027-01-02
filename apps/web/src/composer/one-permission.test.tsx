// @vitest-environment jsdom
// The Structure screen for a person holding one fine permission of the menu (D212, #1274): it opens,
// shows that one control and no other. The server's refusals are `server/action`'s generated tests.
import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import type { MenuKey } from '@/lib/held'
import { renderWithIntl } from '@/test-utils'

import { Composer } from './composer'
import { fieldMayOf } from './field-may'
import { makeTestView } from './test-view'

vi.mock('./actions', () => ({}))
vi.mock('./payment-mode-actions', () => ({}))
vi.mock('./sold-out-actions', () => ({}))
vi.mock('./tag-actions', () => ({}))
vi.mock('@/server/item-sheet/actions', () => ({}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/venues/vn_0123456789ABCDEFGHIJKL',
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({ venueId: 'vn_0123456789ABCDEFGHIJKL' }),
}))

function studio(held: readonly MenuKey[]) {
  const { view: made, ids } = makeTestView()
  // Every section with its stored names, which the names dialog opens over.
  const sections = Object.fromEntries(
    Object.entries(made.sections).map(([id, section]) => [
      id,
      { ...section, names: { own: {}, pos: {} } },
    ]),
  )
  const view = { ...made, sections }
  return renderWithIntl(
    <Composer
      venueId="vn_0123456789ABCDEFGHIJKL"
      menuId={ids.menu}
      view={view}
      defaultLocale="bg_BG"
      enabledLocales={['bg_BG', 'en_US']}
      shownLocales={['bg_BG', 'en_US']}
      currency="EUR"
      held={held}
      hasTill={false}
      payFirstDefault={null}
    />,
    { locale: 'en' },
  )
}

/** Controls that each ask a permission of their own. */
const CONTROLS = ['new-section', 'new-item', 'section-menu', 'item-select', 'select-all']

const drawn = () => CONTROLS.filter((testId) => screen.queryAllByTestId(testId).length > 0)

const pressable = () =>
  screen
    .getAllByRole('switch')
    .filter((control) => !control.hasAttribute('disabled'))
    .map((control) => control.dataset.testid)

describe('the Studio for one fine permission', () => {
  it.each([
    ['menu.item_photo', [], []],
    ['menu.item_sold_out', [], []],
    ['menu.section_add', ['new-section', 'section-menu'], []],
    ['menu.item_add', ['new-item'], []],
    ['menu.item_hide', [], ['item-visible']],
  ] as const)('%s shows its own control and no other', (key, controls, switches) => {
    studio([key])
    expect(screen.queryByTestId('composer-read-only')).toBeNull()
    expect(drawn()).toEqual(controls)
    expect([...new Set(pressable())]).toEqual(switches)
  })
})

describe('the names a new item or section asks for', () => {
  it.each([
    ['menu.item_add', 'new-item'],
    ['menu.section_add', 'new-section'],
  ] as const)('%s alone asks for the main language only', async (key, control) => {
    studio([key])
    await userEvent.click(screen.getByTestId(control))
    expect(screen.getByTestId(`${control}-name-bg_BG`)).toBeDefined()
    expect(screen.queryByTestId(`${control}-name-en_US`)).toBeNull()
  })

  it.each([
    ['menu.item_add', 'new-item'],
    ['menu.section_add', 'new-section'],
  ] as const)('%s with translating asks for the other languages too', async (key, control) => {
    studio([key, 'menu.item_translate'])
    await userEvent.click(screen.getByTestId(control))
    expect(screen.getByTestId(`${control}-name-en_US`)).toBeDefined()
  })
})

describe('an item’s boxes', () => {
  const may = (...held: MenuKey[]) => fieldMayOf((key) => held.includes(key), 'bg_BG')

  it('open by each field’s own permission', () => {
    expect(may('menu.item_photo')('image')).toBe(true)
    expect(may('menu.item_photo')('name')).toBe(false)
    expect(may('menu.item_photo')('price')).toBe(false)
    expect(may('menu.item_text')('portion')).toBe(true)
  })

  it('split a text by language: its own permission in the main one, translating in the rest', () => {
    expect(may('menu.item_name')('name', 'bg_BG')).toBe(true)
    expect(may('menu.item_name')('name', 'en_US')).toBe(false)
    expect(may('menu.item_translate')('description', 'en_US')).toBe(true)
    expect(may('menu.item_translate')('description', 'bg_BG')).toBe(false)
  })
})

// The screen is in English here and the menu's main language is Bulgarian (#1281): renaming in place
// writes English, which asks translating; the names dialog opens each field by its own permission.
describe('renaming by either permission', () => {
  const namesDialog = async (held: readonly MenuKey[]) => {
    studio(held)
    await userEvent.click(screen.getAllByTestId('section-menu')[0] as HTMLElement)
    await userEvent.click(screen.getByTestId('section-names'))
    const panel = await screen.findByTestId('names-panel')
    return [...panel.querySelectorAll('input')].map((input) => [input.lang, !input.disabled])
  }

  it('lets a translator type in the other languages only', async () => {
    expect(await namesDialog(['menu.item_translate'])).toEqual([
      ['bg', false],
      ['en', true],
    ])
  })

  it('lets whoever names sections type in the main language only', async () => {
    expect(await namesDialog(['menu.section_name'])).toEqual([
      ['bg', true],
      ['en', false],
    ])
  })

  it('offers the pencil for the language it would write', () => {
    studio(['menu.item_translate'])
    expect(screen.queryByTestId('section-rename-start')).not.toBeNull()
  })

  it('offers no pencil that the server would refuse', () => {
    studio(['menu.section_name'])
    expect(screen.queryByTestId('section-rename-start')).toBeNull()
  })
})
