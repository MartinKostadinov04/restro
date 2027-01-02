// The positive control of the tenancy attack (tenancy-actions.test.ts): the same calls, made by an
// organisation's owner on its own ids. An attack refused for its shape would prove nothing, and a
// fingerprint that cannot see a write would prove nothing either; this shows both work. A call that
// moved anything gets a fresh organisation for the next one.
import { appendFileSync } from 'node:fs'

import type { DbPool } from '@restro/db'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { getPool } from '../db'
import { hasDatabase, openOwnerPool } from '../test-database'
import { asked, refusingFetch, seen } from './attack-session'
import { ATTACKS, MIXED } from './attack-table'
import {
  changedTables,
  endOpenPayments,
  fingerprint,
  removeOrgs,
  type SeededOrg,
  seedOrg,
  useAttackEnvironment,
} from './tests/attack-world'
import { WRITES_NOTHING } from './tests/writes-nothing'

vi.mock('@/server/session', async () => (await import('./attack-session')).sessionModule)
vi.mock('next/cache', async () => (await import('./attack-session')).cacheModule)
vi.mock('next/headers', async () => (await import('./attack-session')).headersModule)
vi.mock('next-intl/server', async () => (await import('./attack-session')).intlModule)
vi.mock('@/server/jobs', async () => (await import('./attack-session')).jobsModule)
vi.mock('@/server/log', async () => (await import('./attack-session')).logModule)

/** Calls that answer `invalid` on one's own ids for a reason of their own, not their shape. */
const INVALID_ON_OWN_IDS = new Set<string>([
  // 'sim' is not a POS kind the web app offers.
  'all: addInstanceAction',
  // Pay first is off at the seeded venue, so the row is not on the screen.
  'all: setItemPaymentModeAction',
  'mixed: setItemPaymentModeAction',
  // 'sim' is not a POS kind the web app offers a venue from.
  "all: createVenueAction (the victim's POS venue)",
  // The tag already exists: the id is the point of this attack.
  "mixed: createTagAction (with the victim's tag id)",
])

/**
 * What a call may log on one's own ids: the worker is not there, and one's own section can't go under
 * another. Anything else broke on the way, as for want of a key, and an attack with it shows nothing.
 */
const MAY_LOG = /the worker answered 500$|^composer_change_rejected rejected: invalid_parent$/

const TABLES = [
  ['all', ATTACKS],
  ['mixed', MIXED],
] as const

const labelOf = (table: string, entry: { readonly action: string; readonly how?: string }) =>
  `${table}: ${entry.action}${entry.how === undefined ? '' : ` (${entry.how})`}`

/** What each call of the list answers when it writes nothing. */
const ANSWERS = new Map(
  Object.entries(WRITES_NOTHING).flatMap(([answer, labels]) =>
    labels.map((label) => [label, answer] as const),
  ),
)

/** An answer, in the words of the list. */
function inShort(answer: unknown): string {
  const { ok, error, refusal } = (answer ?? {}) as Record<string, unknown>
  return ok === false ? String(error ?? refusal ?? 'refused') : 'answered'
}

describe.skipIf(!hasDatabase)("the attack calls, on the caller's own ids", () => {
  let owner: pg.Pool
  let app: DbPool
  const orgs: SeededOrg[] = []
  let org: SeededOrg

  beforeAll(async () => {
    useAttackEnvironment()
    vi.stubGlobal('fetch', refusingFetch)
    owner = openOwnerPool()
    app = getPool()
    org = await seedOrg(app, owner, 'CONTROL')
    orgs.push(org)
  }, 60_000)

  afterAll(async () => {
    vi.unstubAllGlobals()
    await removeOrgs(owner, orgs)
    await owner?.end()
  }, 120_000)

  for (const [table, entries] of TABLES) {
    for (const entry of entries) {
      const label = labelOf(table, entry)
      it(label, async () => {
        asked.person = {
          userId: org.ownerId,
          tenantId: org.tenantId,
          role: 'owner',
          sessionId: `s-${org.ownerId}`,
        }
        seen.reset()
        if (entry.needsNoOpenPayment === true) await endOpenPayments(owner, org.tenantId)
        const before = await fingerprint(owner, org.tenantId)
        let answer: unknown
        try {
          answer = await entry.call(org, org)
        } catch (error) {
          answer = { thrown: error instanceof Error ? error.message : String(error) }
        }
        const moved = changedTables(before, await fingerprint(owner, org.tenantId))
        if (process.env.ATTACK_DUMP) {
          appendFileSync(
            process.env.ATTACK_DUMP,
            `${label} => ${JSON.stringify(answer ?? null)?.slice(0, 140)} | moved=${moved} | errors=${seen.errors.join(';').slice(0, 160)}\n`,
          )
        }
        if (moved.length > 0) {
          org = await seedOrg(app, owner, 'CONTROL')
          orgs.push(org)
        }
        const refusedByShape =
          typeof answer === 'object' &&
          answer !== null &&
          (answer as { error?: unknown }).error === 'invalid' &&
          !INVALID_ON_OWN_IDS.has(label)
        expect(refusedByShape, `answered ${JSON.stringify(answer)}`).toBe(false)
        const { error, thrown } = (answer ?? {}) as { error?: unknown; thrown?: unknown }
        const broke = thrown ?? (error === 'failed' ? error : undefined)
        expect(broke, 'it broke, so it writes nothing for anybody').toBeUndefined()
        expect(seen.errors.filter((logged) => !MAY_LOG.test(logged))).toEqual([])
        expect(moved.length > 0 ? 'wrote' : inShort(answer)).toBe(ANSWERS.get(label) ?? 'wrote')
      }, 30_000)
    }
  }

  it('has every call of the list that writes nothing in the attack table', () => {
    const calls = new Set(TABLES.flatMap(([table, all]) => all.map((at) => labelOf(table, at))))
    expect([...ANSWERS.keys()].filter((label) => !calls.has(label))).toEqual([])
  })
})
