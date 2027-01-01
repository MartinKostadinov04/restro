import { defineConfig } from 'tsup'

export default defineConfig({
  // The worker, and the commands run beside it: the one that hands out the newest dump
  // (docs/runbooks/db-restore.md), and the one that makes the photo variants again (#835).
  entry: ['src/index.ts', 'src/latest-backup.ts', 'src/variants/backfill-cli.ts'],
  format: ['esm'],
  platform: 'node',
  target: 'node24',
  clean: true,
  sourcemap: true,
  // Workspace packages export TypeScript source (see docs/guides/local-development.md, "Workspace packages"),
  // so they are compiled into the worker bundle. npm dependencies stay external: tsup leaves
  // out everything in the worker's package.json `dependencies`, including the ones only
  // @restro/db imports (`pg`, `drizzle-orm`), which is why the worker declares them.
  noExternal: [/^@restro\//],
  // The AWS SDK that @restro/assets imports (its R2 stores) is not declared here, so it is bundled
  // with the package. Decided (#821, T58): it stays that way. It runs bundled, the bundle carries
  // the version the assets package is tested with, and the worker declares only what must stay
  // external.
  // Development-only: logger.ts imports it on demand, and production images may not have it.
  external: ['pino-pretty'],
})
