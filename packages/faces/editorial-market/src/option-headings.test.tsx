// @vitest-environment jsdom
// The heading of a group of options that the POS has in Bulgarian only, with Restro's translation
// published beside it and without (#1446): the guest reads other words, and chooses, pays and sends
// the same.

import { designView, type Fixture, styleCases, withDesign } from '@restro/shell/testing'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { EDITORIAL_MARKET_MANIFEST } from './manifest'
import { drawFace, orderHost, orderingFixture, resetPage } from './services/test-kit'

vi.setConfig({ testTimeout: 15_000 })
beforeEach(resetPage)
afterEach(() => {
  cleanup()
  document.body.style.overflow = ''
})

/** The ordering menu with this as the published name of the group of sizes. */
function menuWith(heading: Record<string, string>): Fixture {
  const fixture = orderingFixture()
  const snapshot = structuredClone(fixture.snapshot)
  const size = Object.values(snapshot.modifier_groups).find(({ name }) => name.en_US === 'Size')
  if (size === undefined) throw new Error('the test menu has no sizes')
  size.name = heading
  return { ...fixture, snapshot }
}

describe.each(styleCases())('$id: the heading of a group of options', ({ values }) => {
  /** Opens the dish, chooses the large one and adds it; what was read, and what was sent. */
  async function choose(heading: Record<string, string>) {
    const host = orderHost()
    drawFace(host, designView(withDesign(menuWith(heading), values), EDITORIAL_MARKET_MANIFEST))
    fireEvent.click(screen.getByRole('button', { name: /^Bowl/ }))
    const dish = screen.getByRole('dialog', { name: 'Bowl' })
    const sizes = within(dish).getByRole('radiogroup')
    const read = { text: dish.textContent ?? '', bulgarian: dish.querySelector('[lang="bg-BG"]') }
    const prices = within(sizes)
      .getAllByRole('radio')
      .map((option) => option.closest('label, li, div')?.textContent)
    fireEvent.click(within(sizes).getByRole('radio', { name: /Large/ }))
    fireEvent.click(within(dish).getByRole('button', { name: /Add to bag/ }))
    await waitFor(() => expect(host.of('order.add')).toHaveLength(1))
    const { actionId: _, ...sent } = host.of('order.add')[0]?.command ?? { actionId: '' }
    cleanup()
    return { read, prices, sent }
  }

  it('reads in the guest’s language, and changes nothing but the words', async () => {
    const asSent = await choose({ bg_BG: 'Размер' })
    expect(asSent.read.text).toContain('Размер')
    expect(asSent.read.bulgarian?.textContent).toContain('Размер')
    const translated = await choose({ bg_BG: 'Размер', en_US: 'Size' })
    expect(translated.read.text).toContain('Size')
    expect(translated.read.text).not.toContain('Размер')
    expect(translated.read.bulgarian).toBeNull()
    expect(translated.prices).toEqual(asSent.prices)
    expect(translated.sent).toEqual(asSent.sent)
    expect(JSON.stringify(translated.sent)).not.toContain('Size')
  })
})
