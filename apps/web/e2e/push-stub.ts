// The browser's push APIs for the specs that switch alerts on: headless Chromium has no push service.
import type { BrowserContext } from '@playwright/test'
import pg from 'pg'

const P256DH = `B${'q'.repeat(86)}`
const AUTH = 'a'.repeat(22)

/** The browser's push APIs, stubbed before any page runs. */
export async function stubPush(
  context: BrowserContext,
  options: { permission: string; endpoint: string },
): Promise<void> {
  await context.addInitScript(
    ({ permission, endpoint, p256dh, auth }) => {
      const store = window.sessionStorage
      const read = (key: string, fallback: string) => store.getItem(key) ?? fallback
      const held = () => {
        if (read('push.held', '0') !== '1') return null
        return {
          endpoint,
          options: { applicationServerKey: null },
          toJSON: () => ({ endpoint, expirationTime: null, keys: { p256dh, auth } }),
          unsubscribe: async () => {
            store.setItem('push.held', '0')
            return true
          },
        }
      }
      const registration = {
        pushManager: {
          getSubscription: async () => held(),
          subscribe: async () => {
            store.setItem('push.held', '1')
            return held()
          },
        },
      }
      Object.defineProperty(window, 'Notification', {
        configurable: true,
        value: {
          get permission() {
            return read('push.permission', permission)
          },
          requestPermission: async () => {
            store.setItem('push.permission', 'granted')
            return 'granted'
          },
        },
      })
      Object.defineProperty(window, 'PushManager', { configurable: true, value: class {} })
      Object.defineProperty(navigator, 'serviceWorker', {
        configurable: true,
        value: {
          register: async (url: string, opts: { scope: string }) => {
            store.setItem('push.registered', `${url} ${opts.scope}`)
            return registration
          },
          getRegistration: async () => registration,
          ready: Promise.resolve(registration),
        },
      })
    },
    { ...options, p256dh: P256DH, auth: AUTH },
  )
}

/** Whose alerts are sent to an address, and since when they no longer are. */
export async function rowOf(endpoint: string) {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL_OWNER, max: 1 })
  try {
    const { rows } = await pool.query<{ email: string; revoked_at: Date | null }>(
      `select u.email, s.revoked_at from restro.push_subscriptions s
         join restro.auth_user u on u.id = s.user_id where s.endpoint = $1`,
      [endpoint],
    )
    return rows
  } finally {
    await pool.end()
  }
}

export const endpointFor = (name: string) =>
  `https://fcm.googleapis.com/fcm/send/${name}-${Date.now()}-${'x'.repeat(30)}`
