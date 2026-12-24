import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { backupKey, LocalBackupStore } from '@restro/assets'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { latestBackup } from './latest-backup'

let root: string
let store: LocalBackupStore

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'restro-latest-backup-'))
  store = new LocalBackupStore({ rootDir: root })
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('the newest dump, for a restore', () => {
  it('is the one taken last, in whatever order the store lists them', async () => {
    const days = ['2026-12-09T02:00:00Z', '2026-12-10T02:00:00Z', '2026-11-30T23:00:00Z']
    for (const [index, day] of days.entries()) {
      await store.put(backupKey(new Date(day)), new Uint8Array([index]))
    }
    const { key, bytes } = await latestBackup(store)
    expect(key).toBe(backupKey(new Date('2026-12-10T02:00:00Z')))
    expect(Array.from(bytes)).toEqual([1])
  })

  it('is an older one when it is named, and fails for a name the store does not hold', async () => {
    const older = backupKey(new Date('2026-12-09T02:00:00Z'))
    await store.put(older, new Uint8Array([7]))
    await store.put(backupKey(new Date('2026-12-10T02:00:00Z')), new Uint8Array([8]))
    const name = older.slice(older.lastIndexOf('/') + 1)
    expect(Array.from((await latestBackup(store, name)).bytes)).toEqual([7])
    await expect(latestBackup(store, 'other.dump')).rejects.toThrow(
      'holds no dump called other.dump',
    )
  })

  it('fails when there is none, instead of answering an empty file', async () => {
    await expect(latestBackup(store)).rejects.toThrow('the backup store holds no dump')
  })
})
