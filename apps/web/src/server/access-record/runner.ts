// Asks everybody every question of some areas, on the real server code, and holds the answers
// against the files in `answers/`. A test of the record is one call of `recordOf`; they are
// several files so that CI asks them side by side.
//
// An intended change of an answer: run the tests with `-u` and commit the lines that moved.
//   DATABASE_URL_OWNER=… pnpm vitest run --project apps/web apps/web/src/server/access-record -u
import { fileURLToPath } from 'node:url'

import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { getPool } from '../db'
import { asked, seen } from '../security/attack-session'
import { endOpenPayments } from '../security/tests/attack-world'
import { hasDatabase, openOwnerPool, useTestServerEnvironment } from '../test-database'
import { type Outcome, outcomeOf, outcomeOfError, sectionOf } from './answer'
import { browser, openPrepayments, useRecordEnvironment } from './fakes'
import { keepOutside, OneTransaction } from './one-transaction'
import { type Area, commandLines, PHONE_CODE_POINTER, type Question, questions } from './questions'
import { recordFetch } from './worker'
import { type Person, type RecordWorld, removeRecordWorld, seedRecordWorld } from './world'

const LEGEND = `# Who gets what today. Made by the access record's tests from the running code: see runner.ts.
# Each line is: how they got in | who | what they were answered.
# "everybody" is every person in the record, nobody signed in included. "signed in earlier" and
# "one old permission" have a line only where the answer differs from the plain sign-in, or from
# a role with nothing in it. "ok, but" is held against what the organisation's owner is shown.
# "tablet with a PIN" is a tablet marked from an owner's sign-in. Whoever is asked on a paired one
# too has a line for it only where the answer differs from the marked one's.
`

/** The two minutes before midnight in UTC: the world's night would end while it is being asked. */
const NEAR_MIDNIGHT_MS = 120_000

async function waitPastMidnight(): Promise<void> {
  const day = 24 * 60 * 60 * 1000
  const left = day - (Date.now() % day)
  if (left < NEAR_MIDNIGHT_MS) await new Promise((done) => setTimeout(done, left + 1000))
}

/** One person's answer to one question, with everything it wrote taken back. */
async function ask(
  one: OneTransaction,
  question: Question,
  person: RecordWorld['people'][number],
): Promise<Outcome> {
  browser.cookie = person.cookie
  // Who is asking is the cookie's to say. The attack tests' calls read only the organisation the
  // form was drawn in from here.
  asked.person = { userId: person.userId, tenantId: person.drawnIn, role: '', sessionId: '' }
  openPrepayments(question.takesPrepayments === true)
  // Wrong PINs are counted for each organisation: one person's never close the door for the next.
  Reflect.deleteProperty(globalThis, '__restroPinGuard')
  try {
    return await one.takeBack(async () => {
      // No code may be found for the one the record types: the other test files share the
      // database, and one of theirs with the same first three characters, or the pointer it left
      // behind for a venue that is gone, would change the answer.
      await new pg.Pool().query('delete from restro.auth_verification where identifier = $1', [
        PHONE_CODE_POINTER,
      ])
      // Taken back with the rest: the next question finds the payment open again. A pool made here
      // is the one transaction's, like the app's own, and opens no connection.
      if (question.needsNoOpenPayment === true) {
        await endOpenPayments(new pg.Pool(), person.world.tenantId)
      }
      try {
        return await outcomeOf(await question.call(person))
      } catch (error) {
        return outcomeOfError(error)
      }
    })
  } finally {
    seen.reset()
  }
}

/** The record's world for the tests of one `describe`, and the way to ask somebody in it. */
export function openRecordWorld(): {
  readonly world: () => RecordWorld
  readonly ask: (question: Question, person: Person) => Promise<Outcome>
} {
  let owner: pg.Pool
  let world: RecordWorld
  let one: OneTransaction

  beforeAll(async () => {
    useTestServerEnvironment()
    useRecordEnvironment()
    vi.stubGlobal('fetch', recordFetch)
    await waitPastMidnight()
    owner = keepOutside(openOwnerPool())
    world = await seedRecordWorld(getPool(), owner)
    browser.asking = true
    one = new OneTransaction(process.env.DATABASE_URL ?? '')
    await one.open()
  }, 180_000)

  afterAll(async () => {
    await one?.close()
    if (world !== undefined) await removeRecordWorld(owner, world)
    await owner?.end()
    vi.unstubAllGlobals()
  })

  return { world: () => world, ask: (question, person) => ask(one, question, person) }
}

/** The tests of some areas of the record. */
export function recordOf(...areas: readonly Area[]): void {
  describe.skipIf(!hasDatabase)('the record of who gets what today', () => {
    const { world, ask } = openRecordWorld()

    it.each(areas)(
      '%s',
      async (area) => {
        const { people } = world()
        const [anybody] = people
        if (anybody === undefined) throw new Error('nobody to ask')
        const sections: string[] = []
        for (const question of questions(anybody).filter((q) => q.area === area)) {
          const answers = []
          for (const person of people) {
            answers.push({ person, outcome: await ask(question, person) })
          }
          const heading = question.how ? `${question.name} (${question.how})` : question.name
          sections.push(sectionOf(heading, answers))
        }
        if (area === 'other-ways-in')
          sections.push(`## Commands of the service engine\n${commandLines().join('\n')}`)
        sections.sort()
        const file = fileURLToPath(new URL(`./answers/${area}.txt`, import.meta.url))
        await expect(`${[LEGEND, ...sections].join('\n\n')}\n`).toMatchFileSnapshot(file)
      },
      600_000,
    )
  })
}
