// `pnpm descriptions:baseline` is the only writer of the description baseline, and the whole point
// of it is that it cannot be used to make the problem bigger. These tests hold that: it removes an
// id a control now names, and it refuses to add one however it is run short of the lead's flag.
// The collecting run is passed in rather than performed, so the rule is tested and not the spawn.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  addedEntries,
  BASELINE_FILE,
  formatBaseline,
  nextBaseline,
  readBaseline,
  updateBaseline,
} from './description-baseline.ts'

const made: string[] = []

afterEach(() => {
  for (const directory of made.splice(0)) rmSync(directory, { recursive: true, force: true })
})

/** A repository root with the baseline file holding `ids`, or no file at all for null. */
function root(ids: string[] | null): string {
  const directory = mkdtempSync(join(tmpdir(), 'restro-baseline-test-'))
  made.push(directory)
  if (ids !== null) {
    const path = join(directory, BASELINE_FILE)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, formatBaseline(ids))
  }
  return directory
}

const read = (directory: string) => readBaseline(directory)

describe('what a collecting run means', () => {
  it('is unique and sorted, and ignores the blank lines of an empty pass', () => {
    expect(nextBaseline('rs-past\n\nord-loc-privacy\nrs-past\n  \n')).toEqual([
      'ord-loc-privacy',
      'rs-past',
    ])
  })

  it('finds what a baseline would gain, which is what is not allowed', () => {
    expect(addedEntries(['a', 'b'], ['b'])).toEqual(['a'])
    expect(addedEntries(['b'], ['a', 'b'])).toEqual([])
  })
})

describe('lowering it', () => {
  it('takes out an id a control now names', () => {
    const directory = root(['rs-past', 'rs-private'])
    const result = updateBaseline(directory, { allowIncrease: false, collected: 'rs-private\n' })
    expect(result.written).toBe(true)
    expect(read(directory)).toEqual(['rs-private'])
    expect(result.messages.join('\n')).toContain('rs-past')
  })

  it('empties it where every control names its description', () => {
    const directory = root(['rs-past'])
    expect(updateBaseline(directory, { allowIncrease: false, collected: '' }).written).toBe(true)
    expect(read(directory)).toEqual([])
  })
})

describe('raising it', () => {
  it('refuses, writes nothing, and says what it refused', () => {
    const directory = root(['rs-past'])
    const result = updateBaseline(directory, {
      allowIncrease: false,
      collected: 'rs-past\nrs-new\n',
    })
    expect(result.written).toBe(false)
    expect(read(directory)).toEqual(['rs-past'])
    expect(result.messages.join('\n')).toContain('rs-new')
    expect(result.messages.join('\n')).toContain('only shrinks')
  })

  // A new id and a fixed one in the same run is still a raise: the refusal comes first, so the
  // removal cannot be used to smuggle the addition in.
  it('refuses even where the same run would remove another', () => {
    const directory = root(['rs-past', 'rs-private'])
    const result = updateBaseline(directory, { allowIncrease: false, collected: 'rs-new\n' })
    expect(result.written).toBe(false)
    expect(read(directory)).toEqual(['rs-past', 'rs-private'])
  })

  it('needs the flag for the first file there has ever been', () => {
    const directory = root(null)
    const refused = updateBaseline(directory, { allowIncrease: false, collected: 'rs-past\n' })
    expect(refused.written).toBe(false)
    expect(refused.messages.join('\n')).toContain('--allow-increase')
    expect(read(directory)).toBeNull()
    expect(updateBaseline(directory, { allowIncrease: true, collected: 'rs-past\n' }).written).toBe(
      true,
    )
    expect(read(directory)).toEqual(['rs-past'])
  })
})

describe('the file itself', () => {
  it('is one id a line and ends with a newline, so a diff reads as what was fixed', () => {
    const directory = root(['a', 'b'])
    const text = readFileSync(join(directory, BASELINE_FILE), 'utf8')
    expect(text).toBe('[\n  "a",\n  "b"\n]\n')
  })

  it('refuses to be read as anything but a list of ids', () => {
    const directory = root([])
    writeFileSync(join(directory, BASELINE_FILE), '{"rs-past": 1}\n')
    expect(() => readBaseline(directory)).toThrow(/list of ids/)
  })
})
