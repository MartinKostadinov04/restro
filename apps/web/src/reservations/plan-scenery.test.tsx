// @vitest-environment jsdom
import type { PlanScenery } from '@restro/core'
import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { PlanSceneryLayer } from './plan-scenery'

const box = { x: 100, y: 200, width: 800, height: 1600 }

describe('non-bookable plan scenery', () => {
  it('uses the same coordinate frame as the spots without adding tap targets', () => {
    const scenery: PlanScenery = [
      { kind: 'wall', x: 120, y: 210, width: 12, height: 300 },
      { kind: 'sofa', x: 160, y: 300, width: 60, height: 20 },
      { kind: 'column', x: 250, y: 300, width: 20, height: 20 },
    ]
    const { container } = render(<PlanSceneryLayer scenery={scenery} box={box} />)
    const svg = container.querySelector('svg')
    expect(svg?.getAttribute('viewBox')).toBe('100 200 800 1600')
    expect(svg?.getAttribute('aria-hidden')).toBe('true')
    expect(svg?.classList.contains('pointer-events-none')).toBe(true)
    expect(container.querySelectorAll('rect')).toHaveLength(3)
    expect(container.querySelectorAll('button, a, [tabindex]')).toHaveLength(0)
    expect(container.querySelector('rect')?.getAttribute('width')).toBe('12')
    expect(container.querySelectorAll('path, polygon')).toHaveLength(0)
  })

  it('escapes venue labels and leaves plans without scenery alone', () => {
    const text = '<img src=x onerror=alert(1)>'
    const { container, rerender } = render(
      <PlanSceneryLayer
        box={box}
        scenery={[{ kind: 'label', x: 100, y: 200, width: 200, height: 50, text, vertical: false }]}
      />,
    )
    expect(container.querySelector('text')?.textContent).toBe(text)
    expect(container.querySelector('img')).toBeNull()
    rerender(<PlanSceneryLayer scenery={[]} box={box} />)
    expect(container.childElementCount).toBe(0)
  })
})
