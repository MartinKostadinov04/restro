// `node dist/latest-backup.js [name]`, in the worker's container: writes the newest database dump of
// the backup store, or the one named, to its output, for the restore in docs/runbooks/db-restore.md.
// It reads the store with the worker's own backup settings and opens no database.
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

import {
  type BackupObject,
  type BackupStore,
  backupStoreConfig,
  createBackupStore,
} from '@restro/assets'

/** The newest dump of `store`, or the one called `name`. Fails when there is none. */
export async function latestBackup(
  store: Pick<BackupStore, 'list' | 'get'>,
  name?: string,
): Promise<{ key: string; bytes: Uint8Array }> {
  // A key carries the time its dump was taken (`backupKey`), so the last one by name is the newest.
  const wanted = (await store.list()).filter(
    ({ key }) => name === undefined || key === name || key.endsWith(`/${name}`),
  )
  const newest = wanted.reduce<BackupObject | null>(
    (last, object) => (last === null || object.key > last.key ? object : last),
    null,
  )
  const bytes = newest === null ? null : await store.get(newest.key)
  if (newest === null || bytes === null) {
    throw new Error(`the backup store holds no dump${name === undefined ? '' : ` called ${name}`}`)
  }
  return { key: newest.key, bytes }
}

async function main(): Promise<void> {
  if (process.stdout.isTTY) throw new Error('send the dump on with | , it is not text')
  const { key, bytes } = await latestBackup(
    await createBackupStore(backupStoreConfig(process.env)),
    process.argv[2],
  )
  console.error(`latest-backup: ${key}, ${bytes.byteLength} bytes`)
  await pipeline([bytes], process.stdout)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(`latest-backup: ${error instanceof Error ? error.message : 'failed'}`)
    process.exitCode = 1
  })
}
