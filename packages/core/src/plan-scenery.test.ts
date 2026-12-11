import { describe, expect, it } from 'vitest'

import { PlanScenerySchema, readPlanScenery } from './plan-scenery'

describe('non-bookable plan scenery', () => {
  const wall = { kind: 'wall', x: 10, y: 20, width: 400, height: 8 }

  it('accepts bounded rectangles and escaped labels, independent of spots', () => {
    expect(PlanScenerySchema.safeParse([wall]).success).toBe(true)
    expect(
      readPlanScenery([
        { kind: 'label', x: 1, y: 2, width: 50, height: 20, text: '<script>', vertical: false },
      ]),
    ).toHaveLength(1)
  })

  it('refuses markup instructions, off-grid or fractional coordinates and unbounded payloads', () => {
    for (const bad of [
      [{ ...wall, d: 'M0 0 L10 10' }],
      [{ ...wall, x: -1 }],
      [{ ...wall, x: 9999 }],
      [{ ...wall, width: 0 }],
      [{ ...wall, y: 0.1 }],
      [{ ...wall, kind: 'path' }],
      Array.from({ length: 1001 }, () => wall),
    ])
      expect(PlanScenerySchema.safeParse(bad).success).toBe(false)
  })

  it('keeps old plans empty and ignores corrupt stored drawing instructions', () => {
    expect(readPlanScenery(undefined)).toEqual([])
    expect(readPlanScenery({ url: 'https://example.test/plan.svg' })).toEqual([])
  })
})
