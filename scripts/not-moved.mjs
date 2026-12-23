// The list of actions that don't name their permission yet
// (apps/web/src/server/action/not-moved.json) may only get shorter. A test can't see that: it reads
// the list as it is now. So CI compares it with the commit the change is based on:
//
//   node scripts/not-moved.mjs <base commit>
//
// An action may move to another file, so one that is new to a file counts as moved when the same name
// has left the list and its old file. One that is new or renamed has to be made with action() or
// route() from @/server/action instead.
//
// What this can't see: it knows an action by its name only. Delete an action on the list and add an
// unrelated one of the same name in another file, and that counts as a move: the new one is on the
// list, without a permission, and CI stays green. Only somebody who reads the change can tell.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const HOME = 'apps/web/src/server/action'
const LIST = `${HOME}/not-moved.json`

/**
 * The names in `now` that are neither in `before` nor moved from another file of it, each as often as
 * it is there too many.
 * @param {Record<string, string[]>} before
 * @param {Record<string, string[]>} now
 * @param {(file: string, name: string) => boolean} [stillThere] whether a file still has an action
 *   that left the list: that one was moved to the wrapper, so its name is not free for another
 * @returns {string[]}
 */
export function grown(before, now, stillThere = () => false) {
  /** @param {Record<string, string[]>} list @param {Record<string, string[]>} other */
  const without = (list, other) =>
    Object.entries(list).flatMap(([file, names]) =>
      names.filter((name) => !other[file]?.includes(name)).map((name) => ({ file, name })),
    )
  const left = without(before, now).filter(({ file, name }) => !stillThere(file, name))
  return without(now, before)
    .filter(({ name }) => {
      const at = left.findIndex((one) => one.name === name)
      if (at !== -1) left.splice(at, 1)
      return at === -1
    })
    .map(({ name }) => name)
    .sort()
}

/**
 * Whether a file of the web app still exports an action by this name.
 * @param {string} file
 * @param {string} name
 */
function exportsStill(file, name) {
  const path = new URL(`../apps/web/${file}`, import.meta.url)
  const word = name.split(' ')[0]
  return (
    existsSync(path) && new RegExp(`^export .*\\b${word}\\b`, 'm').test(readFileSync(path, 'utf8'))
  )
}

/** @param {string[]} args */
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' })

/**
 * The list as a commit has it, or null in a commit from before the wrapper. A commit that isn't here
 * throws, and so does one with the wrapper and no list: not being able to compare is never a pass.
 * @param {string} commit
 * @returns {Record<string, string[]> | null}
 */
export function listAt(commit) {
  git('cat-file', '-e', `${commit}^{commit}`)
  /** @param {string} path */
  const has = (path) => git('ls-tree', '--name-only', '--full-tree', commit, path).trim() !== ''
  if (!has(LIST)) {
    if (has(`${HOME}/index.ts`)) throw new Error(`${commit} has the wrapper, but the list is gone`)
    return null
  }
  return JSON.parse(git('show', `${commit}:${LIST}`))
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const base = process.argv[2]
  if (!base) throw new Error('Name the commit to compare with: node scripts/not-moved.mjs <commit>')
  const before = listAt(base)
  const now = JSON.parse(readFileSync(new URL(`../${LIST}`, import.meta.url), 'utf8'))
  const count = Object.values(now).flat().length
  if (before === null) {
    console.log(`${base} has no list yet: this change starts it, with ${count} actions.`)
  } else {
    const more = grown(before, now, exportsStill)
    if (more.length > 0) {
      console.error(
        `::error::${LIST} may only get shorter. New on it: ${more.join(', ')}. Make them with action() or route() from @/server/action, naming the permission they need.`,
      )
      process.exit(1)
    }
    console.log(`${count} actions are not moved yet; none is new.`)
  }
}
