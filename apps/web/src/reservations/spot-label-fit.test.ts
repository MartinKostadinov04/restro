// A tile shows a spot's whole name or none (#492, R5 of the 11-18 screen round): spot «15» cut to
// «1…» on a 38 px tile read as spot 1.
import { describe, expect, it } from 'vitest'

import { nameWidthPx, spotLabelFit } from './spot-label-fit'

describe('a spot’s name on its tile', () => {
  it('drops the kind’s symbol before it cuts the name, at the walk’s 38 px', () => {
    // 38 px less two borders and two paddings leaves 26: «15» fits, «15» and its symbol do not.
    expect(spotLabelFit('15', { width: 38, height: 38 })).toBe('bare')
    expect(spotLabelFit('16', { width: 38, height: 38 })).toBe('bare')
  })

  it('shows the symbol and the name once both fit', () => {
    expect(spotLabelFit('15', { width: 60, height: 40 })).toBe('symbol')
    expect(spotLabelFit('Сепаре 1', { width: 120, height: 60 })).toBe('symbol')
  })

  it('shows no name rather than part of one', () => {
    expect(spotLabelFit('101', { width: 24, height: 40 })).toBe('none')
    expect(spotLabelFit('Бар 1 · стол 13', { width: 60, height: 60 })).toBe('none')
  })

  it('shows no name on a tile too low for a line of text', () => {
    expect(spotLabelFit('9', { width: 200, height: 18 })).toBe('none')
  })

  it('shows everything before the frame is measured', () => {
    expect(spotLabelFit('Бар 12 вляво', null)).toBe('symbol')
  })

  it('never shows a name its tile cannot hold whole, whatever the size', () => {
    for (const name of ['9', '15', '101', '40/41', '53А', 'Сепаре 12', 'Бар 2 · стол 15', 'VIP']) {
      for (let width = 10; width <= 200; width += 2) {
        const fit = spotLabelFit(name, { width, height: 40 })
        const room = width - 12
        if (fit === 'bare') expect(nameWidthPx(name)).toBeLessThanOrEqual(room)
        if (fit === 'symbol') expect(nameWidthPx(name) + 18).toBeLessThanOrEqual(room)
      }
    }
  })

  it('estimates a wide letter wider than a narrow one, and grows with the name', () => {
    expect(nameWidthPx('Ш')).toBeGreaterThan(nameWidthPx('1'))
    expect(nameWidthPx('1')).toBeGreaterThan(nameWidthPx('.'))
    expect(nameWidthPx('101')).toBeGreaterThan(nameWidthPx('10'))
  })
})
