// Save waiting for its pictures (D208, #1224): when it stops asking, and which rows it sends. Time,
// the page and the server are stood in.
import { describe, expect, it } from 'vitest'

import type { PictureState, PictureStates } from './upload-queue'
import {
  ASK_EVERY_MS,
  picturesNow,
  readyRows,
  STUCK_AFTER_MS,
  type WaitDeps,
  waitForPictures,
} from './wait'

const stored = (ready: boolean): PictureState => ({
  at: 'stored',
  assetId: 'as_1',
  ready,
  found: false,
})

function world(first: PictureState[]) {
  const states = new Map(first.map((state, key) => [key, state]))
  let time = 0
  let hidden = false
  let show: () => void = () => undefined
  const asked: number[] = []
  const controller = new AbortController()
  /** What happens during a pause, by the time it ends. */
  const world = {
    states,
    asked,
    controller,
    tick: (_time: number): unknown => undefined,
    hide: () => {
      hidden = true
    },
    show: (later = 0) => {
      time += later
      hidden = false
      show()
    },
    time: () => time,
  }
  const keys = first.map((_, key) => key)
  const deps: WaitDeps = {
    look: () => picturesNow(states, keys),
    ask: async () => {
      asked.push(time)
    },
    now: () => time,
    pause: async (ms) => {
      time += ms
      world.tick(time)
    },
    hidden: () => hidden,
    shown: (signal) =>
      new Promise((resolve) => {
        show = resolve
        signal.addEventListener('abort', () => resolve())
      }),
  }
  return { ...world, world, deps, run: () => waitForPictures(deps, controller.signal) }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('waiting for pictures', () => {
  it('stops when all are ready, asking every three seconds until then', async () => {
    const { world: at, states, asked, run } = world([stored(false), stored(true)])
    at.tick = (time) => {
      if (time >= 3 * ASK_EVERY_MS) states.set(0, stored(true))
    }
    expect(await run()).toBe('ready')
    expect(asked).toEqual([0, 3_000, 6_000])
  })

  it('asks nothing while the page is hidden, goes on when shown, and can be cancelled', async () => {
    const { world: at, states, asked, run, controller } = world([stored(false)])
    at.hide()
    const end = run()
    await settle()
    expect(asked).toEqual([])
    states.set(0, stored(true))
    // Longer than the ten minutes: they start again when the page is shown.
    at.show(2 * STUCK_AFTER_MS)
    expect(await end).toBe('ready')

    const other = world([stored(false)])
    other.hide()
    const cancelled = other.run()
    other.controller.abort()
    expect(await cancelled).toBe('stopped')
    expect(other.asked).toEqual([])
    expect(controller.signal.aborted).toBe(false)
  })

  it('gives up after ten minutes without progress, not ten minutes in all', async () => {
    const still = world([stored(false)])
    expect(await still.run()).toBe('stuck')
    expect(still.time()).toBe(STUCK_AFTER_MS)

    const slow = world([stored(false), stored(false)])
    slow.world.tick = (time) => {
      if (time >= STUCK_AFTER_MS - ASK_EVERY_MS) slow.states.set(0, stored(true))
    }
    expect(await slow.run()).toBe('stuck')
    expect(slow.time()).toBeGreaterThanOrEqual(2 * STUCK_AFTER_MS - ASK_EVERY_MS)
  })

  it('is stuck at once when one failed and nothing else is going', async () => {
    const { run, time } = world([{ at: 'failed', reason: 'network' }, stored(true)])
    expect(await run()).toBe('stuck')
    expect(time()).toBe(0)
  })

  it('leaves no pause running once cancelled', async () => {
    const at = world([{ at: 'sending' }])
    at.world.tick = () => at.controller.abort()
    expect(await at.run()).toBe('stopped')
    expect(at.time()).toBe(ASK_EVERY_MS)
  })
})

describe('the rows to send', () => {
  const states: PictureStates = new Map<number, PictureState>([
    [0, stored(true)],
    [1, stored(false)],
    [2, { at: 'failed', reason: 'network' }],
    [3, stored(false)],
  ])
  const row = (itemId: string) => ({ itemId, cells: { 'description.en_US': 'Text' } })

  it('hold back the whole item whose new picture is not ready, its texts too', () => {
    const { rows, held } = readyRows(
      [
        { row: row('nd_ready'), picture: { key: 0, changes: true } },
        { row: row('nd_sizes'), picture: { key: 1, changes: true } },
        { row: row('nd_failed'), picture: { key: 2, changes: true } },
        { row: row('nd_same'), picture: { key: 3, changes: false } },
        { row: row('nd_text') },
      ],
      states,
    )
    expect(held).toEqual(['nd_sizes', 'nd_failed'])
    expect(rows).toEqual([
      { ...row('nd_ready'), asset: 'as_1' },
      { ...row('nd_same'), asset: 'as_1' },
      row('nd_text'),
    ])
  })
})
