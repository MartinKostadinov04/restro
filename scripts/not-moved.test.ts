import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { grown } from './not-moved.mjs'

describe('the list of actions not moved yet', () => {
  const before = { 'a.ts': ['save', 'remove'], 'b.ts': ['open'] }

  it('may stay as it is, get shorter, or have an action move to another file', () => {
    expect(grown(before, before)).toEqual([])
    expect(grown(before, { 'a.ts': ['save'] })).toEqual([])
    expect(grown(before, { 'c.ts': ['remove', 'save', 'open'] })).toEqual([])
  })

  it('may not take a new action, not even in the place of one that left', () => {
    expect(grown(before, { ...before, 'c.ts': ['close'] })).toEqual(['close'])
    expect(grown(before, { 'a.ts': ['save', 'removeAll'], 'b.ts': ['open'] })).toEqual([
      'removeAll',
    ])
  })

  it('counts a second action of the same name', () => {
    expect(grown(before, { ...before, 'c.ts': ['open'] })).toEqual(['open'])
  })
})

describe('the command', () => {
  const script = fileURLToPath(new URL('./not-moved.mjs', import.meta.url))
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })

  it('fails when it cannot compare', () => {
    expect(run().status).not.toBe(0)
    expect(run('0'.repeat(40)).status).not.toBe(0)
  })
})
