// The tablet's side of pairing (D153, #311): `POST /api/auth/device/pair` with the code typed on
// the `/pair` page. A Better Auth plugin endpoint, because only Better Auth makes a session and
// its signed cookie; everything it decides goes through core's commands:
//   1. the network's wrong codes so far (`pairingBadCodes`), then Better Auth's own rate limit
//      (10 a minute for this path) on top;
//   2. the code read as typed; its selector's pointer gives the organisation and venue, and none
//      is a wrong code for the network;
//   3. `device.code_try` (a guest: the tablet is nobody yet) counts a wrong code against the code
//      itself and locks it at the fifth;
//   4. right: the device's own account (a member nobody signs in as) and a session that ends only
//      when the device is removed, then `device.pair` under that session binds the device to it
//      and to the hash of a new device key;
//   5. the session's cookie and the key's cookie, both kept as long as a browser keeps one.
// The answer says only which way it went. Nothing logs the code, the key or a hash.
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
import { createAuthEndpoint } from 'better-auth/api'
import { setSessionCookie } from 'better-auth/cookies'
import { z } from 'zod'

import { getAuthDb, getPool } from './db'
import { clientAddressFrom } from './env'
import { clientNetwork } from './guard/bad-codes'
import { authModelId } from './ids'
import { logError, logWarn } from './log'
import {
  type CodePlace,
  codePlacesOf,
  DEVICE_COOKIE_MAX_AGE_SECONDS,
  DEVICE_KEY_COOKIE,
  DEVICE_SESSION_YEARS,
  deviceAccountEmail,
  deviceCodeKey,
  dropPointer,
  newDeviceKey,
  pairingBadCodes,
} from './staff/device-pairing'

/** What the tablet is told. */
export type PairAnswer =
  | { readonly ok: true }
  | {
      readonly ok: false
      readonly error: 'code_wrong' | 'code_expired' | 'code_locked' | 'too_many' | 'failed'
    }

/** The path of the endpoint under Better Auth's base path. */
export const DEVICE_PAIR_PATH = '/device/pair'

const PairBody = z.object({ code: z.string().max(40) })

export function devicePairing() {
  return {
    id: 'restro-device-pairing',
    endpoints: {
      pairDevice: createAuthEndpoint(
        DEVICE_PAIR_PATH,
        { method: 'POST', body: PairBody, requireHeaders: true },
        async (ctx) => {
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
          const [place] = await codePlacesOf(selector)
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
              await dropPointer(selector, place)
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
          const name = String(tried.details?.name ?? '')

          try {
            const user = await ctx.context.internalAdapter.createUser(
              { name, email: deviceAccountEmail(), emailVerified: false },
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
              { expiresAt },
              true,
            )
            const deviceKey = newDeviceKey()
            const paired = (
              await applyService(
                getPool(),
                {
                  type: 'device.pair',
                  deviceId,
                  codeHash,
                  credentialHash: deviceKeyHash(deviceKey),
                },
                {
                  ...at(place),
                  origin: 'staff',
                  actor: { kind: 'user', userId: user.id, sessionId: session.id },
                  jobId: newId('jb'),
                  signedInAt: new Date(session.createdAt),
                },
              )
            ).result
            if (paired.status !== 'accepted') {
              await ctx.context.internalAdapter.deleteSession(session.token)
              if (paired.code === 'code_expired') await dropPointer(selector, place)
              return answer({
                ok: false,
                error:
                  paired.code === 'code_wrong' || paired.code === 'code_expired'
                    ? paired.code
                    : 'failed',
              })
            }
            await dropPointer(selector, place)
            await setSessionCookie(ctx, { session, user }, false, {
              maxAge: DEVICE_COOKIE_MAX_AGE_SECONDS,
            })
            ctx.setCookie(DEVICE_KEY_COOKIE, deviceKey, {
              ...ctx.context.authCookies.sessionToken.attributes,
              maxAge: DEVICE_COOKIE_MAX_AGE_SECONDS,
            })
            return answer({ ok: true })
          } catch (error) {
            logError('device_pairing_failed', error)
            return answer({ ok: false, error: 'failed' })
          }
        },
      ),
    },
    rateLimit: [
      { pathMatcher: (path: string) => path === DEVICE_PAIR_PATH, window: 60, max: 10 },
    ],
  } satisfies BetterAuthPlugin
}
