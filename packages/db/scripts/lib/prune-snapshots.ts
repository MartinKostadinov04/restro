// drizzle-kit keeps a full copy of the schema per migration (migrations/meta/NNNN_snapshot.json).
// `generate` compares the schema with the newest one only, and applying migrations reads none, so
// only the newest few are kept (#1354).
import { readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

export const SNAPSHOTS_KEPT = 5

/** The snapshot files in `metaDir`, lowest number first. Nothing else in the folder matches. */
export function listSnapshots(metaDir: string): string[] {
  return readdirSync(metaDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /^\d{4}_snapshot\.json$/.test(entry.name))
    .map((entry) => entry.name)
    .sort()
}

/** Deletes all but the highest-numbered snapshots and returns the names it deleted. */
export function pruneSnapshots(metaDir: string): string[] {
  const old = listSnapshots(metaDir).slice(0, -SNAPSHOTS_KEPT)
  for (const name of old) rmSync(join(metaDir, name))
  return old
}
