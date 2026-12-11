// @vitest-environment jsdom
import type { ViewTheme } from '@restro/shell'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { themeColorMetas, useVenueThemeColor } from './theme-color'

const theme = (scheme: ViewTheme['scheme']): ViewTheme =>
  ({
    scheme,
    colors: { background: '#faf7f2' },
    colorsDark: { background: '#14110f' },
  }) as unknown as ViewTheme

function Page({ look }: { look: ViewTheme | null }) {
  useVenueThemeColor(look)
  return null
}

const metas = () =>
  [...document.head.querySelectorAll('meta[name="theme-color"]')].map((meta) => [
    meta.getAttribute('media'),
    meta.getAttribute('content'),
  ])

afterEach(cleanup)

describe("the status bar takes the venue's background (#816)", () => {
  it('gives a venue that follows the phone one colour per colour scheme', () => {
    expect(themeColorMetas(theme('auto'))).toEqual([
      { media: '(prefers-color-scheme: light)', color: '#faf7f2' },
      { media: '(prefers-color-scheme: dark)', color: '#14110f' },
    ])
  })

  it('gives a fixed scheme its one colour, for every phone', () => {
    expect(themeColorMetas(theme('light'))).toEqual([{ media: null, color: '#faf7f2' }])
    expect(themeColorMetas(theme('dark'))).toEqual([{ media: null, color: '#14110f' }])
  })

  it('writes nothing before the menu loads, and takes its tags out when the page leaves', () => {
    const page = render(<Page look={null} />)
    expect(metas()).toEqual([])
    page.rerender(<Page look={theme('dark')} />)
    expect(metas()).toEqual([[null, '#14110f']])
    page.rerender(<Page look={theme('auto')} />)
    expect(metas()).toEqual([
      ['(prefers-color-scheme: light)', '#faf7f2'],
      ['(prefers-color-scheme: dark)', '#14110f'],
    ])
    page.unmount()
    expect(metas()).toEqual([])
  })
})
