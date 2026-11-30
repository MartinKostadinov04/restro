// The plan's whole view and its opening zoom (S17 of the 11-18 screen review; #493, #494). "Whole
// plan" frames the plan's real bounds on both sides of the frame, centred; on a phone the plan
// opens at the zoom where its median spot is a 44 px target (Restro's floor, D123), on its first
// spot. Pure arithmetic, so unit tests; the drawn result at 390 px is
// `e2e/reservations-plan.spec.ts`'s.
import { describe, expect, it } from 'vitest'

import {
  fitView,
  holdInFrame,
  leastScale,
  medianSide,
  openingScale,
  openingView,
  PLAN_TOUCH_FLOOR_PX,
  PLAN_ZOOM_MAX,
  PLAN_ZOOM_MIN,
  type PlanView,
  planOpening,
  wholeView,
  zoomAbout,
} from './plan-zoom'

const ROOM = { x: 0, y: 0, width: 1000, height: 800 }
const spot = (x: number, y: number, width: number, height: number) => ({ x, y, width, height })

/** Where a grid box lands in the frame at a view, in pixels. */
function drawnBox(
  view: PlanView,
  box: { x: number; y: number; width: number; height: number },
  room: { x: number; y: number; width: number },
  frameWidth: number,
) {
  const unit = (frameWidth * view.scale) / room.width
  return {
    left: view.x + (box.x - room.x) * unit,
    top: view.y + (box.y - room.y) * unit,
    width: box.width * unit,
    height: box.height * unit,
  }
}

describe('the whole plan', () => {
  // The demo club as it is seeded: 118 spots, drawn in a room taller than it is wide.
  const club = { x: 2024, y: 1316, width: 4882, height: 5540 }

  for (const frame of [
    { width: 1232, height: 540 },
    { width: 752, height: 600 },
    { width: 358, height: 487 },
  ]) {
    it(`shows all of a tall room, centred, in a ${frame.width} × ${frame.height} frame`, () => {
      const view = fitView(club, club, frame)
      const drawn = drawnBox(view, club, club, frame.width)
      expect(drawn.width).toBeLessThanOrEqual(frame.width + 1e-6)
      expect(drawn.height).toBeLessThanOrEqual(frame.height + 1e-6)
      // One side fills the frame; the other has the same space on both of its ends.
      expect(Math.max(drawn.width / frame.width, drawn.height / frame.height)).toBeCloseTo(1)
      expect(drawn.left).toBeCloseTo(frame.width - drawn.left - drawn.width)
      expect(drawn.top).toBeCloseTo(frame.height - drawn.top - drawn.height)
    })
  }

  it('frames the spots, not the empty grid before them, where the room starts at the origin', () => {
    // The editor's room runs from 0: at 800 px the first third of it was empty (#494).
    const room = { x: 0, y: 0, width: 6906, height: 6856 }
    const frame = { width: 600, height: 596 }
    const view = fitView(club, room, frame)
    const drawn = drawnBox(view, club, room, frame.width)
    expect(drawn.left).toBeGreaterThanOrEqual(-1e-6)
    expect(drawn.left + drawn.width).toBeLessThanOrEqual(frame.width + 1e-6)
    expect(drawn.top + drawn.height).toBeLessThanOrEqual(frame.height + 1e-6)
    expect(drawn.left).toBeCloseTo(frame.width - drawn.left - drawn.width)
    expect(drawn.height).toBeCloseTo(frame.height)
    // Zoomed in past the room's own width, because the spots take less than all of it.
    expect(view.scale).toBeGreaterThan(1)
  })

  it('is the room at the frame’s width where nothing can be measured', () => {
    expect(fitView(club, club, { width: 0, height: 400 })).toEqual({ scale: 1, x: 0, y: 0 })
    expect(fitView({ ...club, width: 0 }, club, { width: 400, height: 400 })).toEqual({
      scale: 1,
      x: 0,
      y: 0,
    })
    expect(wholeView({}, { width: 400, height: 400 })).toEqual({ scale: 1, x: 0, y: 0 })
  })

  it('never fits past the largest zoom, so one small spot does not open the plan on itself', () => {
    // One 20-unit stool in the 1,000-unit room would fill a 400 px frame at 50×.
    const frame = { width: 400, height: 400 }
    const view = fitView(spot(490, 390, 20, 20), ROOM, frame)
    expect(view.scale).toBe(PLAN_ZOOM_MAX)
    // Still centred on it, and a zoom in from there stays at the largest zoom.
    const drawn = drawnBox(view, spot(490, 390, 20, 20), ROOM, frame.width)
    expect(drawn.left + drawn.width / 2).toBeCloseTo(frame.width / 2)
    expect(drawn.top + drawn.height / 2).toBeCloseTo(frame.height / 2)
    expect(zoomAbout(view, 1.25, { x: 200, y: 200 }, leastScale(view.scale)).scale).toBe(
      PLAN_ZOOM_MAX,
    )
  })

  it('fits the room unless a screen names its own bounds', () => {
    const frame = { width: 400, height: 300 }
    expect(wholeView({ room: club }, frame)).toEqual(fitView(club, club, frame))
    const inner = spot(3000, 2000, 500, 500)
    expect(wholeView({ room: club, fitTo: inner }, frame)).toEqual(fitView(inner, club, frame))
  })

  it('is as far out as a zoom goes, where it is further out than the fixed minimum', () => {
    expect(leastScale(0.37)).toBe(0.37)
    expect(leastScale(1)).toBe(PLAN_ZOOM_MIN)
    expect(leastScale(0)).toBe(PLAN_ZOOM_MIN)
    // Zooming out of the whole plan of a tall room never jumps in to the fixed minimum.
    const out = zoomAbout({ scale: 0.37, x: 0, y: 0 }, 0.8, { x: 0, y: 0 }, leastScale(0.37))
    expect(out.scale).toBe(0.37)
  })
})

describe('the zoom a plan opens at on a phone', () => {
  it('draws a spot of the given side at least 44 px on its shorter side', () => {
    // A 20-unit stool in a 1,000-unit room on a 358 px frame is 7.16 px at the whole room.
    const scale = openingScale(20, 1000, 358)
    expect((20 / 1000) * 358 * scale).toBeGreaterThanOrEqual(PLAN_TOUCH_FLOOR_PX)
  })

  it('never opens smaller than the whole plan, and never past the largest zoom', () => {
    expect(openingScale(400, 1000, 358)).toBe(1)
    expect(openingScale(400, 1000, 358, PLAN_TOUCH_FLOOR_PX, 0.8)).toBe(0.8)
    expect(openingScale(1, 1000, 358)).toBe(PLAN_ZOOM_MAX)
  })

  it('opens whole where nothing can be measured', () => {
    expect(openingScale(0, 1000, 358)).toBe(1)
    expect(openingScale(20, 1000, 0)).toBe(1)
  })

  it('is set by the median spot, so the bar stools do not open it on three spots', () => {
    // The demo club in grid units: 16 booths, 60 tables, 42 stools (the stools are 72 to 78).
    const places = [
      ...Array.from({ length: 16 }, () => spot(0, 0, 262, 262)),
      ...Array.from({ length: 60 }, () => spot(0, 0, 133, 133)),
      ...Array.from({ length: 42 }, () => spot(0, 0, 72, 72)),
    ]
    expect(medianSide(places)).toBe(133)
    const room = { x: 2024, y: 1316, width: 4882, height: 5540 }
    const opening = planOpening('k', places, room)
    if (opening === null) throw new Error('no opening')
    const frame = { width: 358, height: 487 }
    const view = openingView(opening, frame)
    const unit = (frame.width * view.scale) / room.width
    expect(133 * unit).toBeGreaterThanOrEqual(PLAN_TOUCH_FLOOR_PX)
    // The smallest spot set it to 8.4×; the median opens at about half that.
    expect(view.scale).toBeLessThan(openingScale(72, room.width, frame.width) * 0.6)
  })

  it('takes the upper middle of an even count, and nothing of no spots', () => {
    expect(medianSide([spot(0, 0, 40, 40), spot(0, 0, 80, 60), spot(0, 0, 90, 90)])).toBe(60)
    expect(medianSide([spot(0, 0, 40, 40), spot(0, 0, 80, 80)])).toBe(80)
    expect(medianSide([])).toBe(0)
  })
})

describe('where a plan opens', () => {
  it('has nothing to open on without spots', () => {
    expect(planOpening('pl_1:2026-11-19', [], ROOM)).toBeNull()
  })

  it('takes the median spot’s side, and the first spot in the venue’s order', () => {
    const opening = planOpening(
      'pl_1:2026-11-19',
      [spot(500, 400, 60, 40), spot(100, 100, 20, 30), spot(0, 0, 50, 50)],
      ROOM,
    )
    expect(opening?.side).toBe(40)
    expect(opening?.first).toEqual({ x: 530, y: 420 })
  })

  it('puts the first spot in the middle of the frame', () => {
    const opening = planOpening('k', [spot(480, 380, 40, 40)], ROOM)
    if (opening === null) throw new Error('no opening')
    const frame = { width: 358, height: 500 }
    const view = openingView(opening, frame)
    const unit = (frame.width * view.scale) / ROOM.width
    // The spot's middle (500, 400) lands on the frame's middle.
    expect(view.x + 500 * unit).toBeCloseTo(frame.width / 2)
    expect(view.y + 400 * unit).toBeCloseTo(frame.height / 2)
  })

  it('opens on the room’s start where the first spot is in its corner, with no empty space', () => {
    const opening = planOpening('k', [spot(0, 0, 40, 40)], ROOM)
    if (opening === null) throw new Error('no opening')
    expect(openingView(opening, { width: 358, height: 500 })).toMatchObject({ x: 0, y: 0 })
  })

  it('centres the room on a side it is drawn shorter than the frame', () => {
    // A 4,000 × 400 room opened at the largest zoom on a 358 × 500 frame is 358 px tall.
    const room = { x: 0, y: 0, width: 4000, height: 400 }
    const opening = planOpening('k', [spot(2000, 0, 20, 20)], room)
    if (opening === null) throw new Error('no opening')
    const view = openingView(opening, { width: 358, height: 500 })
    expect(view.scale).toBe(PLAN_ZOOM_MAX)
    expect(view.y).toBeCloseTo((500 - 358) / 2)
  })

  it('opens on the whole plan where its median spot is already a 44 px target there', () => {
    const opening = planOpening('k', [spot(0, 0, 200, 200), spot(500, 400, 200, 200)], ROOM)
    if (opening === null) throw new Error('no opening')
    const frame = { width: 358, height: 500 }
    expect(openingView(opening, frame)).toEqual(fitView(ROOM, ROOM, frame))
  })
})

describe('the opening view and the frame', () => {
  const frame = { width: 358, height: 500 }
  // A tall room is drawn taller than the frame, a wide one shorter: the hold measures the room.
  const rooms: readonly (readonly [string, typeof ROOM])[] = [
    ['a tall room', { x: 0, y: 0, width: 400, height: 1200 }],
    ['a wide room', { x: 0, y: 0, width: 4000, height: 600 }],
  ]
  for (const [what, room] of rooms) {
    it(`is already held in the frame, for ${what}`, () => {
      for (const at of [
        spot(0, 0, 20, 20),
        spot(180, 560, 20, 20),
        spot(room.width - 20, room.height - 20, 20, 20),
      ]) {
        const opening = planOpening('k', [at], room)
        if (opening === null) throw new Error('no opening')
        const view = openingView(opening, frame)
        expect(holdInFrame(view, frame, room)).toEqual(view)
      }
    })
  }

  it('lets a room drawn shorter than the frame go no further than its own height allows', () => {
    // A 4,000 × 600 room on a 358 px frame at 1× is 53.7 px tall: pushed up, its bottom edge stops
    // at the frame's middle.
    const room = { width: 4000, height: 600 }
    const held = holdInFrame({ scale: 1, x: 0, y: -1000 }, frame, room)
    expect(held.y).toBeCloseTo(frame.height / 2 - (358 * 600) / 4000)
  })
})
