// @vitest-environment jsdom
// The menu's name in the Studio's title (#1367, D217): a menu of the venue's menus, the open one
// ticked and the default one marked, with "Fill in from a file" (D208) and "Manage menus" under
// them. The name is there in the server's HTML (S35 of the 11-18 screen review, #459).
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { NextIntlClientProvider } from 'next-intl'
import { renderToString } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { renderWithIntl } from '@/test-utils'

import en from '../../messages/en.json'
import { MenuName } from './menu-bar'

const navigation = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn(), search: '' }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: navigation.replace, push: navigation.push }),
  usePathname: () => '/venues/vn_1/studio',
  useSearchParams: () => new URLSearchParams(navigation.search),
}))

const LONG = 'Club Biad, the Friday and Saturday late night cocktail menu!'
const MENUS = [
  { id: 'mn_a', name: null, live: true },
  { id: 'mn_b', name: 'Brunch', live: false },
]

beforeEach(() => {
  navigation.replace.mockReset()
  navigation.push.mockReset()
  navigation.search = ''
  window.history.replaceState(null, '', '/')
})

function setup(props: Partial<Parameters<typeof MenuName>[0]> = {}) {
  return renderWithIntl(
    <MenuName venueId="vn_1" venueName="Club Sofia" menus={MENUS} currentId="mn_a" {...props} />,
    { locale: 'en' },
  )
}

const name = () => screen.getByTestId('menu-switcher')
const open = () => userEvent.click(name())

describe('the menu’s name in the title', () => {
  it('names the open menu in the first paint', () => {
    const html = renderToString(
      <NextIntlClientProvider locale="en" messages={en}>
        <MenuName venueId="vn_1" venueName="Club Sofia" menus={MENUS} currentId="mn_b" />
      </NextIntlClientProvider>,
    )
    expect(html).toContain('Brunch')
  })

  it('cuts a long name with an ellipsis and reads it out whole', () => {
    setup({ menus: [{ id: 'mn_a', name: LONG, live: true }] })
    expect(screen.getByRole('button', { name: LONG })).toBe(name())
    expect(within(name()).getByText(LONG).className).toContain('truncate')
  })

  it('lists every menu, the open one ticked and the default one marked', async () => {
    const menus = Array.from({ length: 12 }, (_, index) => ({
      id: `mn_${index}`,
      name: index === 0 ? null : `Menu ${index}`,
      live: index === 0,
    }))
    setup({ menus, currentId: 'mn_3' })
    await open()
    expect(screen.getByText('Menus')).toBeTruthy()
    const options = screen.getAllByRole('menuitemradio')
    expect(options).toHaveLength(12)
    expect(options[0]?.textContent).toBe('Club SofiaOpens by default')
    expect(options.map((option) => option.getAttribute('aria-checked') === 'true')).toEqual(
      menus.map((menu) => menu.id === 'mn_3'),
    )
    expect(screen.getAllByTestId('menu-live')).toHaveLength(1)
  })

  it('opens by keyboard; Escape closes it and returns the focus to the name', async () => {
    setup()
    name().focus()
    await userEvent.keyboard('{Enter}')
    expect(screen.getByRole('menu')).toBeTruthy()
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    expect(document.activeElement).toBe(name())
  })

  it('opens another menu in the address, leaving the old menu’s section and item behind', async () => {
    window.history.replaceState(null, '', '/?sub=structure&section=nd_s&item=nd_i')
    setup()
    await open()
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Brunch' }))
    await waitFor(() => expect(navigation.replace).toHaveBeenCalledTimes(1))
    const url = new URL(navigation.replace.mock.calls[0]?.[0] as string, 'http://x')
    expect(url.pathname).toBe('/venues/vn_1/studio')
    expect(url.searchParams.get('menu')).toBe('mn_b')
    expect(url.searchParams.get('sub')).toBe('structure')
    expect(url.searchParams.has('section')).toBe(false)
    expect(url.searchParams.has('item')).toBe(false)
  })

  it('does nothing when the open menu is chosen again', async () => {
    setup()
    await open()
    await userEvent.click(screen.getByRole('menuitemradio', { name: /Club Sofia/ }))
    expect(navigation.replace).not.toHaveBeenCalled()
  })

  it('leads to filling in from a file and to managing the menus', async () => {
    setup({ fillHref: '/venues/vn_1/studio/fill?menu=mn_a' })
    await open()
    await userEvent.click(screen.getByRole('menuitem', { name: 'Fill in from a file' }))
    expect(navigation.push).toHaveBeenLastCalledWith('/venues/vn_1/studio/fill?menu=mn_a')
    await open()
    await userEvent.click(screen.getByRole('menuitem', { name: 'Manage menus' }))
    expect(navigation.push).toHaveBeenLastCalledWith('/venues/vn_1/settings')
  })

  it('leaves out filling in from a file where it is not given the way', async () => {
    setup()
    await open()
    expect(screen.queryByRole('menuitem', { name: 'Fill in from a file' })).toBeNull()
    expect(screen.getByRole('menuitem', { name: 'Manage menus' })).toBeTruthy()
  })

  it('lets the page hold a switch or a way out', async () => {
    const hold = vi.fn(() => true)
    setup({ hold })
    await open()
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Brunch' }))
    await open()
    await userEvent.click(screen.getByRole('menuitem', { name: 'Manage menus' }))
    expect(hold.mock.calls.map((call) => (call as unknown[])[1])).toEqual(['switch', 'leave'])
    expect(navigation.replace).not.toHaveBeenCalled()
    expect(navigation.push).not.toHaveBeenCalled()
  })
})
