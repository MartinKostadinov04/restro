// What the record of access puts around the real server code: the browser's cookies, Next.js's own
// helpers, the job queue and the log. Who is asking is not faked: a person is a real sign-in, and
// the real `getAccess` finds them by their cookie. (Only the attack tests' seed, which writes the
// world before anybody is asked, names its writer instead.) Everything a rule is read from is the
// real code, on a real Postgres as restro_app.
//
// A test of the record imports this file first, before anything that loads the server code.
import { generateKeyPairSync } from 'node:crypto'

import { vi } from 'vitest'

/**
 * The browser that asks (`asking` is false while the world is still being written), and whether the
 * environment takes prepayments for this question.
 */
const browser = vi.hoisted(() => ({ asking: false, cookie: '', takesPrepayments: false }))

vi.mock('next/headers', () => ({
  headers: async () => new Headers({ cookie: browser.cookie }),
  cookies: async () => ({
    get: (name: string) => {
      const pairs = browser.cookie.split('; ').map((pair) => pair.split('='))
      const value = pairs.find(([key]) => key === name)?.[1]
      return value === undefined ? undefined : { name, value: decodeURIComponent(value) }
    },
    set: () => undefined,
    delete: () => undefined,
  }),
}))
vi.mock('@/server/session', async (original) => {
  const real = await original<typeof import('../session')>()
  const { sessionModule } = await import('../security/attack-session')
  const now = () => (browser.asking ? real : sessionModule)
  return {
    ...real,
    getAccess: () => now().getAccess(),
    requireAccess: () => now().requireAccess(),
    requireTenant: () => now().requireTenant(),
  }
})
vi.mock('next/cache', async () => (await import('../security/attack-session')).cacheModule)
vi.mock('next-intl/server', () => {
  const words = Object.assign((key: string) => key, {
    rich: (key: string) => key,
    markup: (key: string) => key,
    raw: (key: string) => key,
    has: () => true,
  })
  return {
    getLocale: async () => 'en',
    getTranslations: async () => words,
    getMessages: async () => ({}),
    getTimeZone: async () => 'UTC',
    getNow: async () => new Date(),
    getFormatter: async () => ({
      dateTime: () => 'time',
      number: () => 'number',
      relativeTime: () => 'time',
      list: () => 'list',
    }),
  }
})
vi.mock('@/server/jobs', async () => ({
  ...(await import('../security/attack-session')).jobsModule,
  enqueueJobIn: async () => 'job-record',
  enqueuePaymentStepsIn: async () => undefined,
  closeJobProducer: async () => undefined,
}))
vi.mock('@/server/log', async () => (await import('../security/attack-session')).logModule)
// Prepayments are off in every environment but the one they are being tried in (`PREPAYMENTS_
// ALLOWED`), and closed there they answer everybody alike. For the questions about them the record
// asks as that environment does, so that the answer is about the person.
vi.mock('@/server/prepayment-terms', async (original) => {
  const real = await original<typeof import('../prepayment-terms')>()
  return {
    ...real,
    prepaymentTermsOf: async (...args: Parameters<typeof real.prepaymentTermsOf>) => {
      if (!browser.takesPrepayments) return real.prepaymentTermsOf(...args)
      const [tenantId, venue] = args
      const terms = await real.prepaymentTermsOf(tenantId, venue, {
        PAYMENTS_ENV: 'test',
        PREPAYMENTS_ALLOWED: 'true',
      })
      return { ...terms, allowed: true, payingOn: true }
    },
  }
})

export { browser }

export const PIN_PEPPER = `access-record-pepper-${'p'.repeat(32)}`

/** The settings the server code needs to reach its checks; `worker.ts` stands in for the worker. */
export function useRecordEnvironment(): void {
  process.env.GUEST_LINK_KEY ??= `access-record-guest-link-${'k'.repeat(32)}`
  process.env.WORKER_REVEAL_URL = 'http://localhost:9/access-record-no-worker'
  process.env.REVEAL_SERVICE_TOKEN = `access-record-token-${'t'.repeat(32)}`
  process.env.STAFF_PIN_PEPPER = PIN_PEPPER
  process.env.SEAL_PUBLIC_KEY = generateKeyPairSync('x25519')
    .publicKey.export({ type: 'spki', format: 'der' })
    .toString('base64url')
}

/** The platform's gate for prepayments, open or closed, for the actions that read it themselves. */
export function openPrepayments(open: boolean): void {
  browser.takesPrepayments = open
  if (open) {
    process.env.PAYMENTS_ENV = 'test'
    process.env.PREPAYMENTS_ALLOWED = 'true'
  } else {
    delete process.env.PAYMENTS_ENV
    delete process.env.PREPAYMENTS_ALLOWED
  }
}
