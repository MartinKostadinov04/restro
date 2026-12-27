import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { listSnapshots, pruneSnapshots } from './prune-snapshots.ts'

let folder: string

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'restro-snapshots-'))
})

afterEach(() => {
  rmSync(folder, { recursive: true, force: true })
})

function write(...names: string[]) {
  for (const name of names) writeFileSync(join(folder, name), '{}')
}

const snapshot = (number: number) => `${String(number).padStart(4, '0')}_snapshot.json`

describe('pruneSnapshots', () => {
  it('keeps the five highest numbers and returns the ones it deleted', () => {
    // Written newest first, so the order of creation does not stand in for the number.
    write(...[11, 10, 9, 8, 7, 3, 1].map(snapshot))

    expect(pruneSnapshots(folder)).toEqual([snapshot(1), snapshot(3)])
    expect(listSnapshots(folder)).toEqual([7, 8, 9, 10, 11].map(snapshot))
  })

  it('deletes nothing when there are five or fewer', () => {
    write(...[0, 1, 2, 3, 4].map(snapshot))

    expect(pruneSnapshots(folder)).toEqual([])
    expect(listSnapshots(folder)).toHaveLength(5)
  })

  it('touches no other file or folder', () => {
    const others = [
      '_journal.json',
      '0000_first.sql',
      '0000_snapshot.json.bak',
      '000_snapshot.json',
      'old_0000_snapshot.json',
    ]
    write(...others, ...[1, 2, 3, 4, 5, 6].map(snapshot))
    mkdirSync(join(folder, snapshot(0)))

    expect(pruneSnapshots(folder)).toEqual([snapshot(1)])
    expect(readdirSync(folder).sort()).toEqual(
      [...others, ...[0, 2, 3, 4, 5, 6].map(snapshot)].sort(),
    )
  })
})
