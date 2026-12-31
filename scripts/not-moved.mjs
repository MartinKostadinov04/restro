// Two lists may only get shorter: the actions that don't name their permission yet
// (apps/web/src/server/action/not-moved.json), and the writers of core that don't ask for a proof of
// it yet (packages/core/src/access/without-proof.json). A test can't see that: it reads a list as it
// is now. So CI compares them with the commit the change is based on:
//
//   node scripts/not-moved.mjs <base commit>
//
// A line may move to another file, so one that is new to a file counts as moved when the same name
// has left the list and its old file. An action that is new or renamed has to be made with action()
// or route() from @/server/action instead, and a writer has to take its proof.
//
// What this can't see: it knows a line by its name only. Delete an action on the list and add an
// unrelated one of the same name in another file, and that counts as a move: the new one is on the
// list, without a permission, and CI stays green. Only somebody who reads the change can tell.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

/**
 * @typedef {object} List
 * @property {string} list where it is
 * @property {string} since a file as old as the list: with it and no list, the list was deleted
 * @property {string} files the folder its files are named from
 * @property {string} what what its lines are
 * @property {string} instead what to do instead of adding one
 */

/** @type {readonly List[]} */
const LISTS = [
  {
    list: 'apps/web/src/server/action/not-moved.json',
    since: 'apps/web/src/server/action/index.ts',
    files: 'apps/web',
    what: 'actions',
    instead:
      'Make them with action() or route() from @/server/action, naming the permission they need.',
  },
  {
    list: 'packages/core/src/access/without-proof.json',
    since: 'packages/core/src/access/without-proof.test.ts',
    files: 'packages/core/src',
    what: 'writers',
    instead: 'Let them take the proof of the permission they need, and check it as they write.',
  },
]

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
 * Whether a file still exports something by this name.
 * @param {string} files
 * @param {string} file
 * @param {string} name
 */
function exportsStill(files, file, name) {
  const path = new URL(`../${files}/${file}`, import.meta.url)
  const word = name.split(' ')[0]
  return (
    existsSync(path) && new RegExp(`^export .*\\b${word}\\b`, 'm').test(readFileSync(path, 'utf8'))
  )
}

/** @param {string[]} args */
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' })

/**
 * A list as a commit has it, or null in a commit from before the list. A commit that isn't here
 * throws, and so does one where only the list is gone: not being able to compare is never a pass.
 * @param {string} commit
 * @param {List} which
 * @returns {Record<string, string[]> | null}
 */
export function listAt(commit, { list, since }) {
  git('cat-file', '-e', `${commit}^{commit}`)
  /** @param {string} path */
  const has = (path) => git('ls-tree', '--name-only', '--full-tree', commit, path).trim() !== ''
  if (!has(list)) {
    if (has(since)) throw new Error(`${commit} has ${since}, but the list is gone`)
    return null
  }
  return JSON.parse(git('show', `${commit}:${list}`))
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const base = process.argv[2]
  if (!base) throw new Error('Name the commit to compare with: node scripts/not-moved.mjs <commit>')
  let grew = false
  for (const one of LISTS) {
    const { list, files, what, instead } = one
    const before = listAt(base, one)
    const now = JSON.parse(readFileSync(new URL(`../${list}`, import.meta.url), 'utf8'))
    const count = Object.values(now).flat().length
    if (before === null) {
      console.log(`${base} has no ${list} yet: this change starts it, with ${count} ${what}.`)
      continue
    }
    const more = grown(before, now, (file, name) => exportsStill(files, file, name))
    if (more.length > 0) {
      grew = true
      console.error(
        `::error::${list} may only get shorter. New on it: ${more.join(', ')}. ${instead}`,
      )
    } else {
      console.log(`${list}: ${count} ${what} left; none is new.`)
    }
  }
  if (grew) process.exit(1)
}
