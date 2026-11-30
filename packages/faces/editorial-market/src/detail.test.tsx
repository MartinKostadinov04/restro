// @vitest-environment jsdom

// The foot of the dish page (#448). With ordering off the title already shows the item's name and
// price, so no bar repeats them at the foot with nothing to press; with ordering on the foot holds
// the order bar, the quantity and "Add to bag" (D72: the face sends, the host answers). Both kinds
// of the dish page (D130), the tall sheet and the full page.

import type { DesignValues, ViewModel } from '@restro/shell'
import { BASIC_DESIGN_VALUES, designView, resolvedCss, withDesign } from '@restro/shell/testing'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { EDITORIAL_CSS } from './css'
import { EditorialMarketFace } from './face'
import { EDITORIAL_MARKET_MANIFEST } from './manifest'
import { drawFace, itemNamed, orderHost, orderingFixture, resetPage } from './services/test-kit'

vi.setConfig({ testTimeout: 15_000 })

beforeEach(resetPage)
afterEach(() => {
  cleanup()
  document.body.style.overflow = ''
})

/** The ordering menu with Basic's design but the dish page's kind. */
function menuWith(kind: 'sheet' | 'page'): ViewModel {
  const values = structuredClone(BASIC_DESIGN_VALUES) as unknown as Record<
    string,
    Record<string, string>
  >
  values.dish = { ...values.dish, kind }
  return designView(
    withDesign(orderingFixture(), values as unknown as DesignValues),
    EDITORIAL_MARKET_MANIFEST,
  )
}

const openHummus = () => {
  fireEvent.click(screen.getByRole('button', { name: /^Hummus/ }))
  return screen.getByRole('dialog', { name: 'Hummus' })
}

for (const kind of ['sheet', 'page'] as const) {
  describe(`the foot of the dish page as a ${kind}`, () => {
    const view = menuWith(kind)
    const price = itemNamed(view, 'Hummus').price?.text ?? ''

    it('draws no bar with ordering off: the name and the price show once, in the title', () => {
      expect(price).not.toBe('')
      render(<EditorialMarketFace view={view} />)
      const page = openHummus()
      expect(page.querySelector('.rm-detail-title strong')?.textContent).toBe(price)
      expect(page.textContent?.split(price)).toHaveLength(2)
      expect(within(page).getAllByText('Hummus')).toHaveLength(2) // the dialog's name, the heading
      expect(page.querySelector('.rm-detail-bar')).toBeNull()
      expect(page.querySelector('.ro-dish-bar')).toBeNull()
      expect(within(page).queryByRole('button', { name: /Add to bag/ })).toBeNull()
      // With no order bar in it, the copy ends at the base's own space, not the bar's room.
      expect(page.querySelector('.rm-detail-copy.has-order-bar')).toBeNull()
    })

    it('draws the order bar with ordering on: the quantity and Add to bag with the price', () => {
      drawFace(orderHost(), view)
      const page = openHummus()
      const bar = page.querySelector('.ro-dish-bar') as HTMLElement
      expect(bar).not.toBeNull()
      const add = within(bar).getByRole('button', { name: /Add to bag/ })
      expect(add.textContent).toContain(price)
      expect(page.querySelector('.rm-detail-bar')).toBeNull()
      // The order bar keeps its room at the foot.
      expect(page.querySelector('.rm-detail-copy.has-order-bar .ro-dish-bar')).not.toBeNull()
    })
  })
}

it('ends a dish page without an order bar at 52 px and keeps 110 px for one (#448)', () => {
  const lines = resolvedCss(EDITORIAL_CSS, '.rm', {}, [])
  expect(lines).toContain('.rm-detail-copy { padding-bottom: 110px }')
  expect(lines).toContain('.rm-detail-copy:not(.has-order-bar) { padding-bottom: 52px }')
})
