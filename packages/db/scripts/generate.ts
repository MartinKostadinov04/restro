// `pnpm db:generate`: drizzle-kit generate, with whatever arguments follow (`--custom`,
// `--name=...`), then the old snapshots are pruned (scripts/lib/prune-snapshots.ts).
//
// It prunes only when drizzle-kit wrote a new snapshot. A run with nothing to migrate must leave
// the folder as it found it: CI runs this script and fails on any change under migrations/, also
// when a merge has left one snapshot more than is kept. A prompt with no terminal writes nothing
// and exits 0, so the exit code alone does not say a migration was generated.
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { listSnapshots, pruneSnapshots } from './lib/prune-snapshots.ts'

const packageDir = fileURLToPath(new URL('..', import.meta.url))
const metaDir = join(packageDir, 'migrations', 'meta')
// Run with Node itself: the `drizzle-kit` command is a .cmd shim on Windows, which needs a shell.
const drizzleKit = join(
  dirname(createRequire(import.meta.url).resolve('drizzle-kit')),
  'bin.cjs',
)

const before = new Set(listSnapshots(metaDir))
const { status, error } = spawnSync(
  process.execPath,
  [drizzleKit, 'generate', ...process.argv.slice(2)],
  { cwd: packageDir, stdio: 'inherit' },
)
if (error) throw error
if (status !== 0) process.exit(status ?? 1)

if (listSnapshots(metaDir).some((name) => !before.has(name))) {
  const pruned = pruneSnapshots(metaDir)
  if (pruned.length > 0) console.log(`Pruned old snapshots: ${pruned.join(', ')}`)
}
