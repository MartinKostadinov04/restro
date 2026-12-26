// @vitest-environment jsdom
// The row of views that scrolls sideways (#464, K8): the same row at every width (no dropdown), a
// fade where it goes on past the edge, and the arrow keys moving between the views.
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'

import { Tabs, TabsTrigger } from '@/components/ui/tabs'

import { ScrollingTabList } from './scrolling-tab-list'

const VIEWS = ['structure', 'design', 'alerts']

function row(current = 'structure') {
  return render(
    <Tabs value={current} activationMode="manual">
      <ScrollingTabList current={current} aria-label="Views">
        {VIEWS.map((view) => (
          <TabsTrigger key={view} value={view}>
            {view}
          </TabsTrigger>
        ))}
      </ScrollingTabList>
    </Tabs>,
  )
}

/** Gives the row the box of a phone: 200 px wide holding 500 px of views, scrolled to `left`. */
function overflow(left: number) {
  const list = screen.getByRole('tablist')
  Object.defineProperty(list, 'clientWidth', { configurable: true, value: 200 })
  Object.defineProperty(list, 'scrollWidth', { configurable: true, value: 500 })
  list.scrollLeft = left
  fireEvent.scroll(list)
  return list
}

const edge = (side: 'before' | 'after') =>
  document.querySelector(`[data-edge="${side}"]`)?.getAttribute('data-visible')

describe('the scrolling row of views', () => {
  it('is a row of tabs at every width, never a dropdown', () => {
    row()
    expect(screen.getAllByRole('tab')).toHaveLength(3)
    expect(screen.queryByRole('combobox')).toBeNull()
  })

  it('fades where there is more: after at the start, both in the middle, before at the end', () => {
    row()
    overflow(0)
    expect([edge('before'), edge('after')]).toEqual(['false', 'true'])
    overflow(100)
    expect([edge('before'), edge('after')]).toEqual(['true', 'true'])
    overflow(300)
    expect([edge('before'), edge('after')]).toEqual(['true', 'false'])
  })

  it('has no fade when the row fits', () => {
    row()
    expect([edge('before'), edge('after')]).toEqual(['false', 'false'])
  })

  it('keeps each view its own width, so a narrow row scrolls instead of squeezing', () => {
    row()
    expect(screen.getByRole('tablist').className).toContain('*:flex-none')
  })

  it('the arrow keys move between the views', async () => {
    row()
    const tabs = screen.getAllByRole('tab')
    tabs[0]?.focus()
    await userEvent.keyboard('{ArrowRight}')
    expect(document.activeElement).toBe(tabs[1])
    await userEvent.keyboard('{ArrowRight}{ArrowRight}')
    // The row wraps round, as a tab list does.
    expect(document.activeElement).toBe(tabs[0])
    await userEvent.keyboard('{ArrowLeft}')
    expect(document.activeElement).toBe(tabs[2])
  })
})
