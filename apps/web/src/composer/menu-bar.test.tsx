// @vitest-environment jsdom
// The menu switcher names the open menu in the server's HTML (S35 of the 11-18 screen review,
// #459): Radix fills an empty SelectValue from the option list only after the page has hydrated,
// so the trigger was blank for as long as that took.
import { NextIntlClientProvider } from 'next-intl'
import { renderToString } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

import en from '../../messages/en.json'
import { MenuBar } from './menu-bar'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  usePathname: () => '/venues/vn_1',
  useSearchParams: () => new URLSearchParams(),
}))

const html = (currentId: string) =>
  renderToString(
    <NextIntlClientProvider locale="en" messages={en}>
      <MenuBar
        venueId="vn_1"
        venueName="Club Sofia"
        currentId={currentId}
        menus={[
          { id: 'mn_a', name: null, live: true },
          { id: 'mn_b', name: 'Brunch', live: false },
        ]}
      />
    </NextIntlClientProvider>,
  )

describe('MenuBar', () => {
  it('names the open menu in the first paint, with its live mark', () => {
    const trigger = /<button[^>]*data-testid="menu-switcher".*?<\/button>/s.exec(html('mn_a'))?.[0]
    expect(trigger).toContain('Club Sofia')
    expect(trigger).toContain('Opens by default')
  })

  it('lets a long name wrap beside its live mark instead of cutting it (#787)', () => {
    const trigger = /<button[^>]*data-testid="menu-switcher".*?<\/button>/s.exec(html('mn_a'))?.[0]
    expect(trigger).not.toContain('truncate')
    expect(trigger).toContain('line-clamp-none')
    expect(trigger).toContain('data-[size=default]:h-auto')
    expect(trigger).toContain('shrink-0')
  })

  it('leads to filling in from a file only where it is given the way (D208)', () => {
    expect(html('mn_a')).not.toContain('Fill in from a file')
    const withWay = renderToString(
      <NextIntlClientProvider locale="en" messages={en}>
        <MenuBar
          venueId="vn_1"
          venueName="Club Sofia"
          currentId="mn_a"
          menus={[{ id: 'mn_a', name: null, live: true }]}
          fillHref="/venues/vn_1/studio/fill?menu=mn_a"
        />
      </NextIntlClientProvider>,
    )
    expect(withWay).toContain('Fill in from a file')
    expect(withWay).toContain('href="/venues/vn_1/studio/fill?menu=mn_a"')
  })

  it('names another menu without the live mark', () => {
    const trigger = /<button[^>]*data-testid="menu-switcher".*?<\/button>/s.exec(html('mn_b'))?.[0]
    expect(trigger).toContain('Brunch')
    expect(trigger).not.toContain('Opens by default')
  })
})
