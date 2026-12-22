import { describe, expect, it } from 'vitest'

import { oneRunPerGroup } from './one-run-per-group'

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

/** A run the test ends itself. */
function run() {
  let end = () => {}
  let fail = (_error: Error) => {}
  const over = new Promise<void>((resolve, reject) => {
    end = resolve
    fail = reject
  })
  const state = { started: false, end: () => end(), fail: (error: Error) => fail(error) }
  return Object.assign(state, {
    go: async () => {
      state.started = true
      await over
    },
  })
}

function job(groupId: string | null) {
  const controller = new AbortController()
  return { groupId, signal: controller.signal, abort: () => controller.abort() }
}

describe('oneRunPerGroup', () => {
  it('runs one job of a group at a time, in turn, and other groups beside it', async () => {
    const inTurn = oneRunPerGroup()
    const [first, second, third, other] = [run(), run(), run(), run()]
    const all = [
      inTurn(job('a'), first.go),
      inTurn(job('a'), second.go),
      inTurn(job('a'), third.go),
      inTurn(job('b'), other.go),
    ]
    await tick()
    expect([first, second, third, other].map((r) => r.started)).toEqual([true, false, false, true])
    first.end()
    await tick()
    expect([second.started, third.started]).toEqual([true, false])
    second.end()
    await tick()
    expect(third.started).toBe(true)
    third.end()
    other.end()
    await Promise.all(all)
  })

  it('a failed run rethrows and lets the next one go', async () => {
    const inTurn = oneRunPerGroup()
    const [first, second] = [run(), run()]
    const failing = inTurn(job('a'), first.go)
    const waiting = inTurn(job('a'), second.go)
    first.fail(new Error('no answer'))
    await expect(failing).rejects.toThrow('no answer')
    await tick()
    expect(second.started).toBe(true)
    second.end()
    await waiting
  })

  it('a run pg-boss gave up no longer holds its group', async () => {
    const inTurn = oneRunPerGroup()
    const [hung, next] = [run(), run()]
    const given = job('a')
    void inTurn(given, hung.go)
    const waiting = inTurn(job('a'), next.go)
    await tick()
    expect(next.started).toBe(false)
    given.abort()
    await tick()
    expect(next.started).toBe(true)
    next.end()
    await waiting
  })

  it('a job pg-boss gave up while it waited never starts', async () => {
    const inTurn = oneRunPerGroup()
    const [first, second] = [run(), run()]
    const holding = inTurn(job('a'), first.go)
    const late = job('a')
    const waiting = inTurn(late, second.go)
    late.abort()
    first.end()
    await holding
    await expect(waiting).rejects.toThrow(/while it waited/)
    expect(second.started).toBe(false)
  })

  it('a job without a group never waits', async () => {
    const inTurn = oneRunPerGroup()
    const [first, second] = [run(), run()]
    const both = [inTurn(job(null), first.go), inTurn(job(null), second.go)]
    expect([first.started, second.started]).toEqual([true, true])
    first.end()
    second.end()
    await Promise.all(both)
  })
})
