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
  it('refuses a job while a run of its group goes, and runs other groups beside it', async () => {
    const alone = oneRunPerGroup()
    const [first, second, other, next] = [run(), run(), run(), run()]
    const running = alone(job('a'), first.go)
    expect(await alone(job('a'), second.go)).toBe(false)
    const beside = alone(job('b'), other.go)
    expect([first, second, other].map((r) => r.started)).toEqual([true, false, true])
    first.end()
    expect(await running).toBe(true)
    await tick()
    // The refused job never starts later; the next one of the group does.
    const after = alone(job('a'), next.go)
    expect([second.started, next.started]).toEqual([false, true])
    next.end()
    other.end()
    expect(await Promise.all([after, beside])).toEqual([true, true])
  })

  it('a failed run rethrows and lets the next one go', async () => {
    const alone = oneRunPerGroup()
    const [first, second] = [run(), run()]
    const failing = alone(job('a'), first.go)
    first.fail(new Error('no answer'))
    await expect(failing).rejects.toThrow('no answer')
    await tick()
    second.end()
    expect(await alone(job('a'), second.go)).toBe(true)
  })

  it('a run that throws before it returns a promise frees its group too', async () => {
    const alone = oneRunPerGroup()
    const throwing = (): Promise<void> => {
      throw new Error('no such payment')
    }
    await expect(alone(job('a'), throwing)).rejects.toThrow('no such payment')
    await tick()
    expect(await alone(job('a'), async () => {})).toBe(true)
  })

  it('a run pg-boss gave up no longer holds its group', async () => {
    const alone = oneRunPerGroup()
    const [hung, next] = [run(), run()]
    const given = job('a')
    void alone(given, hung.go)
    expect(await alone(job('a'), next.go)).toBe(false)
    given.abort()
    await tick()
    next.end()
    expect(await alone(job('a'), next.go)).toBe(true)
  })

  it('a job without a group always runs', async () => {
    const alone = oneRunPerGroup()
    const [first, second] = [run(), run()]
    const both = [alone(job(null), first.go), alone(job(null), second.go)]
    expect([first.started, second.started]).toEqual([true, true])
    first.end()
    second.end()
    await Promise.all(both)
  })
})
