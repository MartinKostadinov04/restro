// A tile shows a spot's whole name or none (#492, R5 of the 11-18 screen review): spot «15» cut to
// «1…» on a 38 px tile read as spot 1.
import { describe, expect, it } from 'vitest'

import { nameWidthPx, rootFontScale, spotLabelFit } from './spot-label-fit'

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

  it('counts an emoji or a CJK character as about 1.2 em, and a joiner as nothing', () => {
    expect(nameWidthPx('🍸', 10)).toBeCloseTo(13)
    expect(nameWidthPx('卡', 10)).toBeCloseTo(13)
    expect(nameWidthPx('🍸', 10)).toBeGreaterThan(nameWidthPx('Ш', 10))
    // A variation selector adds no width to the emoji before it.
    expect(nameWidthPx('❤️', 10)).toBeCloseTo(nameWidthPx('❤', 10))
    // Three cocktails on a 48 px tile: 3 × 14.4 + 1 = 44.2 px, more than the 36 px inside.
    expect(spotLabelFit('🍸🍸🍸', { width: 48, height: 40 })).toBe('none')
  })

  it('measures the name at the browser’s text size', () => {
    // At the default size «15» fits a 38 px tile; at 150 % text it is 18 px type and does not.
    expect(spotLabelFit('15', { width: 38, height: 38 }, 1)).toBe('bare')
    expect(spotLabelFit('15', { width: 38, height: 38 }, 1.5)).toBe('none')
    // A 24 px tile holds a line of 12 px type but not of 24 px type (200 % text).
    expect(spotLabelFit('9', { width: 200, height: 24 }, 1)).toBe('symbol')
    expect(spotLabelFit('9', { width: 200, height: 24 }, 2)).toBe('none')
    // A broken reading falls back to the default size.
    expect(spotLabelFit('15', { width: 38, height: 38 }, Number.NaN)).toBe('bare')
    expect(spotLabelFit('15', { width: 38, height: 38 }, 0)).toBe('bare')
  })

  it('never shows a name its tile cannot hold whole at a larger text size', () => {
    for (const scale of [1.25, 1.5, 2]) {
      for (const name of ['9', '15', 'Сепаре 12', 'VIP 🍾']) {
        for (let width = 10; width <= 300; width += 3) {
          const fit = spotLabelFit(name, { width, height: 80 }, scale)
          const room = width - 4 - 8 * scale
          const text = nameWidthPx(name, 12 * scale)
          if (fit === 'bare') expect(text).toBeLessThanOrEqual(room)
          if (fit === 'symbol') expect(text + 18 * scale).toBeLessThanOrEqual(room)
        }
      }
    }
  })
})

describe('the browser’s text size', () => {
  it('reads the root font size over 16 px', () => {
    expect(rootFontScale('16px')).toBe(1)
    expect(rootFontScale('20px')).toBe(1.25)
    expect(rootFontScale('32px')).toBe(2)
  })

  it('falls back to the default when the reading is unusable', () => {
    expect(rootFontScale('')).toBe(1)
    expect(rootFontScale('medium')).toBe(1)
    expect(rootFontScale('0px')).toBe(1)
  })
})
