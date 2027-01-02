// The tablet's side of pairing (D153, #311): `POST /api/auth/device/pair` with the code typed on
// the `/pair` page. A Better Auth plugin endpoint, because only Better Auth makes a session and
// its signed cookie; everything it decides goes through core's commands:
//   1. the network's wrong codes so far (`pairingBadCodes`), then Better Auth's own rate limit
//      (10 a minute for this path) on top;
//   2. the code read as typed; its selector's pointer gives the organisation and venue, and none
//      is a wrong code for the network;
//   3. `device.code_try` (a guest: the tablet is nobody yet) counts a wrong code against the code
//      itself and locks it at the fifth, and refuses everything `device.pair` would refuse about
//      the code as it stands: wrong, expired, locked, cancelled, or its device already shared
//      (#873). Nothing is made before this step says yes;
//   4. right: the device's own account (a member nobody signs in as) and a session that ends only
//      when the device is removed, then `device.pair` (still a guest's: the code is the proof)
//      binds the device to that account and session and to the hash of a new device key;
//   5. the session's cookie and the key's cookie, both kept as long as a browser keeps one.
// The answer says only which way it went. Nothing logs the code, the key or a hash.
//
// Only the page's own script may pair: a request from another site, or not JSON, is refused before
// anything is read (a login CSRF would pair the victim's browser as the attacker's tablet).
//
// A known limitation, tracked in #935: steps 3 and 4 are not one transaction (Better Auth makes
// the account and session on its own pool), so a pairing can still be refused after its account
// was made when, in the few milliseconds between them, (a) the code's five minutes run out,
// (b) the owner cancels it, (c) another tablet pairs the same code, (d) wrong tries from elsewhere
// lock it, (e) the venue is binned or taken offline, or the pairing answers `busy`, or (f)
// something throws after the account was made. Such a pairing deletes its session; its account
// and membership stay (the app deletes no account, D83), inert: a device's name and domain, no
// session and no device row.
//
// Every other request to Better Auth's API (`/api/auth/*`) from a device's account must carry the
// live device's key too, as the pages' check asks (`getAccess`), or the account is signed out and
// the request refused: a copied session token alone reaches nothing there either.
import { newId } from '@restro/core'
import {
  applyService,
  deviceCodeHash,
  deviceCodeSelector,
  deviceKeyHash,
  normalizeDeviceCode,
} from '@restro/core/service'
import { authMember } from '@restro/db'
import type { BetterAuthPlugin } from 'better-auth'
import {
  APIError,
  createAuthEndpoint,
  createAuthMiddleware,
  formCsrfMiddleware,
} from 'better-auth/api'
import { setSessionCookie } from 'better-auth/cookies'
import { z } from 'zod'

import { getAuthDb, getPool } from './db'
import { clientAddressFrom } from './env'
import { clientNetwork } from './guard/bad-codes'
import { authModelId } from './ids'
import { logError, logWarn } from './log'
import { Alerts, endAlertsHere } from './staff/alerts-here'
import type { CodePlace } from './staff/code-pointers'
import {
  DEVICE_ACCOUNT_NAME,
  DEVICE_COOKIE_MAX_AGE_SECONDS,
  DEVICE_SESSION_YEARS,
  deviceAccountEmail,
  deviceAccountHolds,
  deviceCodeKey,
  deviceKeyCookieName,
  deviceKeyOf,
  isDeviceAccountEmail,
  newDeviceKey,
  pairingBadCodes,
  signOutDeviceAccount,
  tabletCodes,
} from './staff/device-pairing'
import { signedInHere } from './staff/signed-in-here'

/** What the tablet is told. */
export type PairAnswer =
  | { readonly ok: true }
  | {
      readonly ok: false
      readonly error: 'code_wrong' | 'code_expired' | 'code_locked' | 'too_many' | 'failed'
    }

/** The path of the endpoint under Better Auth's base path. */
export const DEVICE_PAIR_PATH = '/device/pair'

/** The code, and this browser's alerts: they end for whoever was signed in on it until now. */
const PairBody = z.object({ code: z.string().max(40), alerts: Alerts.optional() })

/** Better Auth's paths a device's account may call without its key: pairing, and signing out. */
const KEYLESS_PATHS: ReadonlySet<string> = new Set([DEVICE_PAIR_PATH, '/sign-out'])

/**
 * True when a pairing request is not the page's own script: another site's (by the browser's
 * `Sec-Fetch-Site`, or an `Origin` that isn't ours), or not JSON (a plain form, which any site can
 * post without asking). Better Auth's own form check (`formCsrfMiddleware`) runs before this too;
 * this one holds wherever that one is switched off (tests).
 */
export function crossSitePairing(
  headers: Headers,
  isTrustedOrigin: (origin: string) => boolean,
): boolean {
  const site = headers.get('sec-fetch-site')
  if (site !== null && site !== 'same-origin') return true
  const origin = headers.get('origin')
  if (origin !== null && (origin === 'null' || !isTrustedOrigin(origin))) return true
  const type = (headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase()
  return type !== 'application/json'
}

export function devicePairing() {
  return {
    id: 'restro-device-pairing',
    endpoints: {
      pairDevice: createAuthEndpoint(
        DEVICE_PAIR_PATH,
        {
          method: 'POST',
          body: PairBody,
          requireHeaders: true,
          // A body other than JSON is refused (415) before it is read: a plain form from any site.
          metadata: { allowedMediaTypes: ['application/json'] },
          use: [formCsrfMiddleware],
        },
        async (ctx) => {
          if (
            crossSitePairing(ctx.headers ?? new Headers(), (origin) =>
              ctx.context.isTrustedOrigin(origin),
            )
          ) {
            throw new APIError('FORBIDDEN', { message: 'cross_site' })
          }
          const answer = (value: PairAnswer) => ctx.json(value)
          const network = clientNetwork(ctx.headers ?? new Headers(), clientAddressFrom())
          if (pairingBadCodes.check(network).kind !== 'ok') {
            return answer({ ok: false, error: 'too_many' })
          }
          const wrong = (error: 'code_wrong' | 'code_expired' | 'code_locked' = 'code_wrong') => {
            const counted = pairingBadCodes.recordWrong(network)
            if (counted.blockedNow) logWarn('device_pairing_network_blocked')
            return answer({ ok: false, error: counted.verdict.kind === 'ok' ? error : 'too_many' })
          }

          const code = normalizeDeviceCode(ctx.body.code)
          if (code === null) return wrong()
          const selector = deviceCodeSelector(code)
          const [place] = await tabletCodes.placesOf(selector)
          if (place === undefined) return wrong()
          const key = deviceCodeKey()
          const codeHash = deviceCodeHash(key, code)

          const at = (where: CodePlace) => ({ tenantId: where.tenantId, venueId: where.venueId })
          const tried = (
            await applyService(
              getPool(),
              { type: 'device.code_try', selector, codeHash },
              { ...at(place), origin: 'guest', actor: { kind: 'guest' }, jobId: newId('jb') },
            )
          ).result
          if (tried.status !== 'accepted') {
            if (tried.code === 'code_locked' || tried.code === 'code_expired') {
              await tabletCodes.drop(selector, place)
            }
            if (
              tried.code === 'code_wrong' ||
              tried.code === 'code_locked' ||
              tried.code === 'code_expired'
            ) {
              return wrong(tried.code)
            }
            return answer({ ok: false, error: 'failed' })
          }
          const deviceId = String(tried.details?.deviceId ?? '')

          // The attempt's session, once made: deleted again if the pairing doesn't go through.
          let attempt: string | null = null
          const dropAttempt = async () => {
            if (attempt === null) return
            await ctx.context.internalAdapter.deleteSession(attempt)
            attempt = null
          }
          try {
            const { alerts } = ctx.body
            const before = alerts === undefined ? null : await signedInHere(ctx)
            const user = await ctx.context.internalAdapter.createUser(
              { name: DEVICE_ACCOUNT_NAME, email: deviceAccountEmail(), emailVerified: false },
              { method: 'device-pairing' },
            )
            await getAuthDb()
              .insert(authMember)
              .values({
                id: authModelId('member'),
                organizationId: place.tenantId,
                userId: user.id,
                role: 'member',
              })
            const expiresAt = new Date()
            expiresAt.setFullYear(expiresAt.getFullYear() + DEVICE_SESSION_YEARS)
            const session = await ctx.context.internalAdapter.createSession(
              user.id,
              false,
              { expiresAt, madeBy: 'tablet' },
              true,
            )
            attempt = session.token
            const deviceKey = newDeviceKey()
            const paired = (
              await applyService(
                getPool(),
                {
                  type: 'device.pair',
                  deviceId,
                  codeHash,
                  credentialHash: deviceKeyHash(deviceKey),
                  accountUserId: user.id,
                  sessionId: session.id,
                },
                { ...at(place), origin: 'guest', actor: { kind: 'guest' }, jobId: newId('jb') },
              )
            ).result
            if (paired.status !== 'accepted') {
              await dropAttempt()
              if (paired.code === 'code_expired') await tabletCodes.drop(selector, place)
              return answer({
                ok: false,
                error:
                  paired.code === 'code_wrong' || paired.code === 'code_expired'
                    ? paired.code
                    : 'failed',
              })
            }
            await tabletCodes.drop(selector, place)
            await setSessionCookie(ctx, { session, user }, false, {
              maxAge: DEVICE_COOKIE_MAX_AGE_SECONDS,
            })
            // `__Host-` where cookies are secure: Secure, path `/` and no Domain, so no other host
            // of the domain can set or shadow the key.
            const secure = ctx.context.authCookies.sessionToken.attributes.secure === true
            ctx.setCookie(deviceKeyCookieName(secure), deviceKey, {
              path: '/',
              httpOnly: true,
              sameSite: 'lax',
              secure,
              maxAge: DEVICE_COOKIE_MAX_AGE_SECONDS,
            })
            if (before !== null && alerts !== undefined) await endAlertsHere(before, alerts)
            return answer({ ok: true })
          } catch (error) {
            logError('device_pairing_failed', error)
            try {
              await dropAttempt()
            } catch (cleanup) {
              logError('device_pairing_cleanup_failed', cleanup)
            }
            return answer({ ok: false, error: 'failed' })
          }
        },
      ),
    },
    hooks: {
      before: [
        {
          // Requests over HTTP only: server code calls Better Auth after `getAccess` checked the same.
          matcher: (ctx) => ctx.request !== undefined && !KEYLESS_PATHS.has(ctx.path ?? ''),
          handler: createAuthMiddleware(async (ctx) => {
            const cookie = ctx.context.authCookies.sessionToken
            const token = await ctx.getSignedCookie(cookie.name, ctx.context.secret)
            if (!token) return
            const found = await ctx.context.internalAdapter.findSession(token)
            if (found === null || !isDeviceAccountEmail(found.user.email)) return
            const session = found.session as typeof found.session & {
              activeOrganizationId?: string | null
            }
            const holds = await deviceAccountHolds({
              tenantId: session.activeOrganizationId ?? null,
              userId: found.user.id,
              sessionId: session.id,
              deviceKey: deviceKeyOf(
                (name) => ctx.getCookie(name) ?? undefined,
                cookie.attributes.secure === true,
              ),
            })
            if (holds) return
            await signOutDeviceAccount(found.user.id)
            throw new APIError('UNAUTHORIZED', { message: 'device_key_required' })
          }),
        },
      ],
    },
    rateLimit: [{ pathMatcher: (path: string) => path === DEVICE_PAIR_PATH, window: 60, max: 10 }],
  } satisfies BetterAuthPlugin
}
