// The fakes an attack test puts around the real server code: who is asking (session), the job
// queue, the page cache and the Next.js request helpers. Everything else is the real code on a real
// Postgres as restro_app. A test wires them with:
//
//   vi.mock('@/server/session', async () => (await import('./attack-session')).sessionModule)
//
// and so on. The state is one plain object, so a test switches person between calls.
import type { ActorFacts } from '@restro/core/service'

export interface AskedPerson {
  readonly userId: string
  readonly tenantId: string
  readonly role: string
  /** The Better Auth session id: what a shared device is known by. */
  readonly sessionId: string
  /** When the password was typed; now unless a test asks for an older sign-in (D122 §7). */
  readonly signedInAt?: Date
  /** A sign-in of Restro's team (D211). */
  readonly restroTeam?: boolean
  /** What `getAccess` read of the sign-in; the code under test reads it itself when left out. */
  readonly facts?: ActorFacts
}

export const asked: { person: AskedPerson | null } = { person: null }

/** Everything the code under attack tried to reach outside itself. */
export const seen = {
  jobs: [] as { name: string; data: unknown }[],
  fetches: [] as string[],
  errors: [] as string[],
  warnings: [] as Record<string, string | number>[],
  infos: [] as Record<string, string | number>[],
  revalidated: [] as string[],
  reset(): void {
    seen.jobs.length = 0
    seen.fetches.length = 0
    seen.errors.length = 0
    seen.warnings.length = 0
    seen.infos.length = 0
    seen.revalidated.length = 0
  },
}

function access() {
  const person = asked.person
  if (person === null) return null
  return {
    user: {
      id: person.userId,
      name: 'Attack person',
      email: `${person.userId}@example.test`,
    },
    sessionId: person.sessionId,
    signedInAt: person.signedInAt ?? new Date(),
    organizations: [],
    organization: {
      id: person.tenantId,
      name: 'Attack organisation',
      slug: 'attack-organisation',
      role: person.role,
    },
    restroTeam: person.restroTeam ?? false,
    facts: person.facts,
  }
}

export const sessionModule = {
  LOGIN_PATH: '/login',
  getAccess: async () => access(),
  requireAccess: async () => {
    const found = access()
    if (found === null) throw new Error('NEXT_REDIRECT_LOGIN')
    return found
  },
  requireTenant: async () => {
    const found = access()
    if (found === null) throw new Error('NEXT_REDIRECT_LOGIN')
    return found
  },
}

export const cacheModule = {
  revalidatePath: (path: string) => {
    seen.revalidated.push(path)
  },
}

export const jobsModule = {
  enqueueJob: async (name: string, data: unknown) => {
    seen.jobs.push({ name, data })
    return 'job-attack'
  },
  /** A job in the caller's own transaction: seen the same, and nothing runs on the transaction. */
  enqueueJobIn: async (_db: unknown, name: string, data: unknown) => {
    seen.jobs.push({ name, data })
    return 'job-attack'
  },
  /** The steps a booking's or a song's command owes: without it every such write would fail, refused or not. */
  enqueuePaymentStepsIn: async (
    _db: unknown,
    owed: { readonly paymentSteps: readonly unknown[] },
  ) => {
    for (const step of owed.paymentSteps) seen.jobs.push({ name: 'payment-prepare', data: step })
  },
  JOB_NAMES: {},
}

export const logModule = {
  logError: (...parts: unknown[]) => {
    seen.errors.push(
      parts.map((part) => (part instanceof Error ? part.message : String(part))).join(' '),
    )
  },
  logWarn: (event: string, fields: Record<string, string | number> = {}) => {
    seen.warnings.push({ event, ...fields })
  },
  logInfo: (event: string, fields: Record<string, string | number> = {}) => {
    seen.infos.push({ event, ...fields })
  },
}

export const headersModule = {
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined, set: () => undefined }),
}

export const intlModule = {
  getLocale: async () => 'en',
  getTranslations: async () => (key: string) => key,
}

/** A `fetch` that records and refuses: no attack test reaches a third party or the worker. */
export const refusingFetch = async (input: unknown): Promise<Response> => {
  seen.fetches.push(String(input))
  return new Response('refused by the attack test', { status: 500 })
}
