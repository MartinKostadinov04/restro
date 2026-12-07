// `pnpm descriptions:baseline`: rewrites apps/web/src/test-descriptions.baseline.json from the
// current tree.
//
//   pnpm descriptions:baseline                    removes entries; refuses to add any
//   pnpm descriptions:baseline --allow-increase   also adds entries (the lead only, for example
//                                                 when merging an older branch)
//
// The baseline only shrinks (D67). It holds the ids of controls that draw a description and do not
// name it (#1003, `apps/web/src/test-descriptions.ts`). Wire a control and run this to take its id
// out; there is no supported way to put one in. The guardrail itself never writes the file, and it
// fails on a baselined id that is wired now, so the file cannot quietly fall behind the tree.
//
// **An empty baseline does not mean the app is clean**, and the file is JSON so it cannot say so
// itself. The guardrail only sees descriptions that carry the `${htmlFor}-description` id; a muted
// paragraph with no id is invisible to it, and there were 137 of those across 44 files when this
// was written. They are #1005's, and their worklist is that ticket's list of files rather than this
// file. What this file holds is the ids the rule can see and has been told to let pass.
//
// It needs what the database tests need — `DATABASE_URL` and the rest, with `pnpm db:local`
// running — because it refuses to write unless the whole suite passed: a run with a failed file
// saw less than the tree and would take ids out that nobody fixed.
//
// How it is lowered: the web component tests are the detector, so this runs them once with
// `RESTRO_DESCRIPTIONS_COLLECT` set. In that mode the guardrail collects instead of throwing, so
// one pass sees every unnamed id rather than stopping at the first. What comes back is the whole
// truth about the tree, which is why removal needs no bookkeeping: an id the tests no longer render
// unnamed simply does not come back.
//
// Run by Node itself (native TypeScript), so: explicit ".ts" extensions, erasable syntax only.

import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const USAGE = 'Usage: pnpm descriptions:baseline [--allow-increase]'

/** Where the baseline lives, from the repository root. */
export const BASELINE_FILE = 'apps/web/src/test-descriptions.baseline.json'

/** The ids a collecting run wrote, as the baseline wants them: unique and sorted. */
export function nextBaseline(collected: string): string[] {
  const ids = collected
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
  return [...new Set(ids)].sort()
}

/** The ids `next` would add to `previous`, which is the one thing this script will not do. */
export function addedEntries(next: readonly string[], previous: readonly string[]): string[] {
  return next.filter((id) => !previous.includes(id))
}

/** The file as it is written: one id a line, so a diff reads as what was fixed. */
export function formatBaseline(ids: readonly string[]): string {
  return `${JSON.stringify(ids, null, 2)}\n`
}

/** The baseline as it stands, or null where there is no file yet. */
export function readBaseline(root: string): string[] | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(root, BASELINE_FILE), 'utf8'))
    if (!Array.isArray(parsed) || parsed.some((id) => typeof id !== 'string')) {
      throw new Error(`${BASELINE_FILE} is not a list of ids.`)
    }
    return parsed as string[]
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return null
    throw error
  }
}

export type UpdateResult = {
  /** True when the baseline file was (re)written. */
  written: boolean
  baseline: string[]
  /** Lines for the person running the script. */
  messages: string[]
}

/** Runs the web component tests in collecting mode and returns what they found. */
function collect(root: string): string {
  const directory = mkdtempSync(join(tmpdir(), 'restro-descriptions-'))
  const file = join(directory, 'ids.txt')
  writeFileSync(file, '')
  try {
    const answer = spawnSync('pnpm', ['vitest', 'run', '--project', 'apps/web', '--reporter=dot'], {
      cwd: root,
      env: { ...process.env, RESTRO_DESCRIPTIONS_COLLECT: file },
      stdio: 'inherit',
      shell: true,
    })
    if (answer.status !== 0) {
      throw new Error(
        'The web component tests did not pass, so what they collected is not the whole tree. Fix them first.',
      )
    }
    return readFileSync(file, 'utf8')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/** Rescans `root` and rewrites its baseline, unless that would add an id without permission. */
export function updateBaseline(
  root: string,
  options: { allowIncrease: boolean; collected?: string },
): UpdateResult {
  const previous = readBaseline(root)
  const next = nextBaseline(options.collected ?? collect(root))
  const added = addedEntries(next, previous ?? [])
  if (added.length > 0 && !options.allowIncrease) {
    return {
      written: false,
      baseline: previous ?? [],
      messages: [
        'Refusing to add to the description baseline (D67: it only shrinks). Not written. New:',
        ...added.map((id) => `  ${id}`),
        previous === null
          ? 'There is no baseline file yet; the first one needs --allow-increase (the lead only).'
          : 'Name the description on each of those controls instead. --allow-increase is for the lead only.',
      ],
    }
  }
  const path = join(root, BASELINE_FILE)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, formatBaseline(next))
  const gone = (previous ?? []).filter((id) => !next.includes(id))
  return {
    written: true,
    baseline: next,
    messages: [
      `Wrote ${BASELINE_FILE}: ${next.length} ids left.`,
      ...(gone.length === 0 ? [] : [`Out, now that a control names them: ${gone.join(', ')}.`]),
    ],
  }
}

function main(args: string[]): number {
  const unknown = args.filter((arg) => arg !== '--allow-increase')
  if (unknown.length > 0) {
    console.error(`Unknown argument: ${unknown.join(' ')}\n${USAGE}`)
    return 2
  }
  const root = fileURLToPath(new URL('..', import.meta.url))
  const result = updateBaseline(root, { allowIncrease: args.includes('--allow-increase') })
  for (const line of result.messages) (result.written ? console.log : console.error)(line)
  return result.written ? 0 : 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2))
}
