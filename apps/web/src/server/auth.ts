// Better Auth: email + password sign-in, and the `organization` plugin where an organisation IS a
// tenant. Created lazily (`getAuth()`), because the settings it needs are absent while
// `next build` loads the route modules.
//
// What is deliberately switched off or narrowed:
// - Sign-up (the admin is invite-only; the first owner comes from `pnpm db:seed:dev` or, later,
//   an operator) and every endpoint the browser does not use over HTTP.
// - Rate limits by an address a client chooses: Better Auth reads only the address the app's own
//   limiters read (`auth-client-address.ts`, #867).
// - Organisation creation by users: `allowUserToCreateOrganization: false` refuses it for anyone
//   signed in; server code can still create one by passing a `userId` (that is how the seed does).
// - Deleting rows: the app role has no DELETE on users, organisations or members (see
//   packages/db/src/table-access.ts).
import { newId } from '@restro/core'
import { provisionTenant } from '@restro/core/apply'
import { applyOrganization, FRESH_SIGN_IN_MINUTES } from '@restro/core/service'
import { signUpAuthority } from '@restro/core/sign-up'
import { type BetterAuthPlugin, betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { nextCookies } from 'better-auth/next-js'
import { organization } from 'better-auth/plugins'

import { AUTH_IP_ADDRESS, countingByClientNetwork } from './auth-client-address'
import { AUTH_COOKIE_PREFIX } from './cookie-prefix'
import { authSchema, getAuthDb, getPool } from './db'
import { devicePairing } from './device-pairing-plugin'
import { clientAddressFrom, serverEnv } from './env'
import { authModelId } from './ids'
import { logError } from './log'
import { ownPhones } from './own-phones-plugin'
import { firstOrganizationOf } from './staff/leaving'

/**
 * Paths of Better Auth's HTTP API that the admin does not offer (server code is unaffected). The
 * browser uses only sign-in, sign-out, its session, tablet pairing and people's own phones; everything else is closed,
 * here or in `CLOSED_HTTP_PREFIXES`. A test holds both lists against the library's own endpoints.
 */
const DISABLED_HTTP_PATHS = [
  '/sign-up/email',
  '/sign-in/social',
  '/link-social',
  '/unlink-account',
  '/delete-user',
  '/delete-user/callback',
  '/change-email',
  // A rename would change the name on past Log entries (names are read at display time, D122 §7).
  '/update-user',
  // Restro's code writes what it needs of a session itself; the browser changes nothing in one.
  '/update-session',
  '/list-sessions',
  '/revoke-session',
  '/revoke-sessions',
  '/revoke-other-sessions',
  '/list-accounts',
  '/account-info',
  '/get-access-token',
  '/refresh-token',
  '/change-password',
  '/verify-password',
  '/request-password-reset',
  '/reset-password',
  '/send-verification-email',
  '/verify-email',
  '/ok',
  '/error',
  '/organization/create',
  '/organization/update',
  '/organization/delete',
  '/organization/check-slug',
  '/organization/invite-member',
  '/organization/cancel-invitation',
  '/organization/accept-invitation',
  '/organization/reject-invitation',
  '/organization/remove-member',
  '/organization/update-member-role',
  '/organization/leave',
  // Switching organisation goes through `switchOrganization` alone, which refuses a shared device
  // (step 0's S1): over HTTP a tablet could leave its device row behind and become a full sign-in.
  '/organization/set-active',
  // Nor any that reads (#1252): the browser calls none, and Better Auth asks only whether the
  // membership row is there, which it still is for somebody who left.
  '/organization/get-organization',
  '/organization/get-full-organization',
  '/organization/list',
  '/organization/get-invitation',
  '/organization/list-invitations',
  '/organization/list-user-invitations',
  '/organization/get-active-member',
  '/organization/get-active-member-role',
  '/organization/list-members',
  '/organization/has-permission',
]

/**
 * The closed paths that end in a parameter (`/callback/:id`, `/reset-password/:token`), by how they
 * begin: `disabledPaths` compares whole paths, so one with a parameter listed there closes nothing.
 */
const CLOSED_HTTP_PREFIXES = ['/callback/', '/reset-password/']

/** Answers those as Better Auth answers a disabled path. */
const closedPrefixes = {
  id: 'closed-prefixes',
  onRequest: async (request, ctx) => {
    const base = new URL(ctx.baseURL).pathname.replace(/\/+$/, '')
    const { pathname } = new URL(request.url)
    return CLOSED_HTTP_PREFIXES.some((prefix) => pathname.startsWith(`${base}${prefix}`))
      ? { response: new Response('Not Found', { status: 404 }) }
      : undefined
  },
} satisfies BetterAuthPlugin

/**
 * A person's own session (D122 §7; #72): signed in for up to 30 days from the password, never
 * stretched by use; "fresh" for 15 minutes, after which Restro's settings changes
 * (`freshSignIn` commands) ask for the password again.
 */
export const SESSION_OPTIONS = {
  expiresIn: 30 * 24 * 60 * 60,
  disableSessionRefresh: true,
  freshAge: FRESH_SIGN_IN_MINUTES * 60,
  additionalFields: {
    // How the session was made (D212), kept on its row only: no request sets it and no answer
    // of Better Auth's carries it.
    madeBy: { type: 'string', required: false, input: false, returned: false },
    // The passkey it was made with (#1280); `accountOf` asks on every request whether that one counts.
    passkeyId: { type: 'string', required: false, input: false, returned: false },
  },
} as const

/** How long a person's name may be in the staff list. */
const MAX_PERSON_NAME_LENGTH = 60

/** Better Auth's own path of the password sign-in; the other way in is a passkey (`ownPhones`). */
const PASSWORD_SIGN_IN_PATH = '/sign-in/email'

/** `scripts: true` leaves out the Next.js cookie plugin, which only works inside a request. */
export function createAuth({ scripts = false }: { scripts?: boolean } = {}) {
  const env = serverEnv()
  const db = getAuthDb()

  // The rate limits count per client network, read as the app's own limiters read it (#867).
  const auth = betterAuth({
    appName: 'Restro',
    secret: env.BETTER_AUTH_SECRET,
    ...(env.BETTER_AUTH_URL ? { baseURL: env.BETTER_AUTH_URL } : {}),
    database: drizzleAdapter(db, { provider: 'pg', schema: authSchema }),
    emailAndPassword: { enabled: true, disableSignUp: true, minPasswordLength: 8 },
    rateLimit: { enabled: true },
    session: SESSION_OPTIONS,
    disabledPaths: DISABLED_HTTP_PATHS,
    advanced: {
      cookiePrefix: AUTH_COOKIE_PREFIX,
      ipAddress: AUTH_IP_ADDRESS,
      database: { generateId: ({ model }) => authModelId(model) },
    },
    databaseHooks: {
      session: {
        create: {
          // A new session starts in the person's first organisation (the one they joined first),
          // of those they have not left (#1252); a sign-in of Restro's team starts in none (D211).
          // The row says how the session was made (D212): the maker names it, as a tablet's
          // pairing and a passkey do, or the path does. Made any other way, it stays empty and counts for
          // nothing that asks how.
          before: async (session, context) => ({
            data: {
              ...session,
              activeOrganizationId: await firstOrganizationOf(session.userId),
              madeBy:
                session.madeBy ?? (context?.path === PASSWORD_SIGN_IN_PATH ? 'password' : null),
            },
          }),
        },
      },
    },
    plugins: [
      organization({
        allowUserToCreateOrganization: false,
        disableOrganizationDeletion: true,
        organizationHooks: {
          // The organisation id is the tenant id: create the matching `restro.tenants` row
          // through core (inside a write transaction scoped to that tenant). Whoever it was made for
          // is its first owner: a person with the organisation's Owner role (D212). The word Better
          // Auth writes on the membership decides nothing.
          afterCreateOrganization: async ({ organization, user }) => {
            try {
              await provisionTenant(getPool(), signUpAuthority(organization.id), organization.name)
              const owner = await applyOrganization(
                getPool(),
                {
                  type: 'owner.first',
                  userId: user.id,
                  displayName: user.name.trim().slice(0, MAX_PERSON_NAME_LENGTH).trim() || 'Owner',
                },
                {
                  tenantId: organization.id,
                  origin: 'worker',
                  actor: { kind: 'system' },
                  jobId: newId('jb'),
                },
              )
              if (owner.status === 'refused')
                throw new Error(`the first owner was not made: ${owner.code}`)
            } catch (error) {
              logError('tenant_provision_failed', error)
              throw error
            }
          },
        },
      }),
      // A bar tablet pairs with the owner's one-time code (D153, #311): `/device/pair`.
      devicePairing(),
      // People's own phones (#1280): `/phone/…` and `/passkey/…`.
      ownPhones(),
      closedPrefixes,
      // Must be last: lets server actions that call `auth.api` set cookies.
      ...(scripts ? [] : [nextCookies()]),
    ],
  })
  return countingByClientNetwork(auth, clientAddressFrom())
}

export type Auth = ReturnType<typeof createAuth>

const globals = globalThis as typeof globalThis & { __restroAuth?: Auth }

/** The Better Auth instance (one per process, kept across Next.js hot reloads). */
export function getAuth(): Auth {
  globals.__restroAuth ??= createAuth()
  return globals.__restroAuth
}
