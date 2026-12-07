import { describe, expect, it } from 'vitest'

import { planLabelSize } from './plan-label-fit'
import { nameWidthPx } from './spot-label-fit'

describe('room names fit their own rooms', () => {
  it('leaves room around short and long Cyrillic names without overflowing', () => {
    for (const text of ['WC', 'КУХНЯ', 'СЪБЛЕКАЛНЯ', 'ОХРАНА / КАМЕРИ']) {
      const box = { width: 900, height: 300, text, vertical: false }
      const font = planLabelSize(box)
      expect(nameWidthPx(text, font)).toBeLessThan(box.width)
      expect(font).toBeLessThan(box.height / 2)
    }
  })

  it('fits a vertical room name along the height and reduces type in a narrow room', () => {
    const horizontal = { width: 600, height: 80, text: 'ГАРДЕРОБ', vertical: false }
    const vertical = { width: 80, height: 600, text: 'ГАРДЕРОБ', vertical: true }
    expect(planLabelSize(vertical)).toBe(planLabelSize(horizontal))
    expect(planLabelSize({ ...vertical, width: 30 })).toBeLessThan(planLabelSize(vertical))
  })
})
