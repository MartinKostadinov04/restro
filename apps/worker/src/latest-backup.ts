// `node dist/latest-backup.js`, in the worker's container: writes the newest database dump of the
// backup store to its output, for the restore in docs/runbooks/db-restore.md. It reads the store
// with the worker's own backup settings and opens no database.
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

import {
  type BackupObject,
  type BackupStore,
  backupStoreConfig,
  createBackupStore,
} from '@restro/assets'

/** The newest dump of `store`. Fails when there is none. */
export async function latestBackup(
  store: Pick<BackupStore, 'list' | 'get'>,
): Promise<{ key: string; bytes: Uint8Array }> {
  // A key carries the time its dump was taken (`backupKey`), so the last one by name is the newest.
  const newest = (await store.list()).reduce<BackupObject | null>(
    (last, object) => (last === null || object.key > last.key ? object : last),
    null,
  )
  const bytes = newest === null ? null : await store.get(newest.key)
  if (newest === null || bytes === null) throw new Error('the backup store holds no dump')
  return { key: newest.key, bytes }
}

async function main(): Promise<void> {
  if (process.stdout.isTTY) throw new Error('send the dump on with | , it is not text')
  const { key, bytes } = await latestBackup(await createBackupStore(backupStoreConfig(process.env)))
  console.error(`latest-backup: ${key}, ${bytes.byteLength} bytes`)
  await pipeline([bytes], process.stdout)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(`latest-backup: ${error instanceof Error ? error.message : 'failed'}`)
    process.exitCode = 1
  })
}
