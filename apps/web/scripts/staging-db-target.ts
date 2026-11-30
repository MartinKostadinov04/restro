// `pnpm staging:db-target`: a step of the "Staging demo club" workflow (#700), run before the seed.
// It reads the staging owner's connection string (`STAGING_DATABASE_URL_OWNER`), which names the
// one database the demo seed may write, and hands on only the pooler host and the project ref
// (`STAGING_DB_POOLER_HOST`, `STAGING_DB_PROJECT_REF`) through the step's `GITHUB_ENV` file. The
// seed's process then never holds the owner's credentials, and connects as the app role only.
//
// Both values are masked first, so no later line of the public log shows them. Nothing connects.
import { appendFileSync } from 'node:fs'

import {
  STAGING_POOLER_HOST_SETTING,
  STAGING_PROJECT_REF_SETTING,
  stagingTargetOf,
} from './lib/staging-guard'

const SCRIPT = 'staging:db-target'

try {
  const githubEnv = process.env.GITHUB_ENV
  if (process.env.GITHUB_ACTIONS !== 'true' || !githubEnv) {
    throw new Error(`${SCRIPT} refuses to run: it is a step of a GitHub Actions workflow.`)
  }
  const target = stagingTargetOf(process.env.STAGING_DATABASE_URL_OWNER, SCRIPT)
  console.log(`::add-mask::${target.poolerHost}`)
  console.log(`::add-mask::${target.projectRef}`)
  appendFileSync(
    githubEnv,
    `${STAGING_POOLER_HOST_SETTING}=${target.poolerHost}\n${STAGING_PROJECT_REF_SETTING}=${target.projectRef}\n`,
  )
  console.log(`${SCRIPT}: the staging target is set.`)
} catch (error) {
  // The guard's messages name settings only; anything else is not printed at all.
  const message =
    error instanceof Error && error.message.startsWith(`${SCRIPT} refuses`)
      ? error.message
      : `${SCRIPT} failed.`
  console.error(message)
  process.exit(1)
}
