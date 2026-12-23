// The list of actions that don't name their permission yet
// (apps/web/src/server/action/not-moved.json) may only get shorter. A test can't see that: it reads
// the list as it is now. So CI compares it with the commit the change is based on:
//
//   node scripts/not-moved.mjs <base commit>
//
// Compared by name, so an action may move to another file; one that is new or renamed has to be
// made with action() or route() from @/server/action instead.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const LIST = 'apps/web/src/server/action/not-moved.json'

/**
 * The names in `now` that `before` doesn't have, each as often as it is there too many.
 * @param {Record<string, string[]>} before
 * @param {Record<string, string[]>} now
 * @returns {string[]}
 */
export function grown(before, now) {
  const left = Object.values(before).flat()
  return Object.values(now)
    .flat()
    .filter((name) => {
      const at = left.indexOf(name)
      if (at === -1) return true
      left.splice(at, 1)
      return false
    })
    .sort()
}

/** @param {string[]} args */
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' })

/**
 * The list as a commit has it, or null in a commit from before the list. A commit that isn't here
 * throws: not being able to compare is never a pass.
 * @param {string} commit
 * @returns {Record<string, string[]> | null}
 */
export function listAt(commit) {
  git('cat-file', '-e', `${commit}^{commit}`)
  if (git('ls-tree', '--name-only', '--full-tree', commit, LIST).trim() === '') return null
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
    const more = grown(before, now)
    if (more.length > 0) {
      console.error(
        `::error::${LIST} may only get shorter. New on it: ${more.join(', ')}. Make them with action() or route() from @/server/action, naming the permission they need.`,
      )
      process.exit(1)
    }
    console.log(`${count} actions are not moved yet; none is new.`)
  }
}
