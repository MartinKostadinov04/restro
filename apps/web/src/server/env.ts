// The web app's server-side settings. Read lazily, on first use, so that `next build` (which
// loads every route module) does not need them. Names only in messages, never values.
import { isLocalHost } from '@restro/core'
import { z } from 'zod'

import { PAYMENTS_ENVS } from '@/connectors/notice-types'
import type { ClientAddressSource } from './guard/bad-codes'

/**
 * The web app never declares the sealing private key: it may seal barsy credentials with the
 * worker's public key, never open them (D55; env.test.ts checks this).
 */
export const ServerEnvSchema = z.object({
  /** The app role (restro_app), never the migration owner. */
  DATABASE_URL: z.string().min(1),
  /** Signs session cookies. 32+ characters; generate with `openssl rand -base64 32`. */
  BETTER_AUTH_SECRET: z.string().min(32),
  /** The public address of this app, e.g. http://localhost:3000. Cookies and CSRF use it. */
  BETTER_AUTH_URL: z.url().optional(),
  /**
   * The address the table QR codes are printed with by default (`<this>/t/<token>`, brief S3-07),
   * when a venue has not saved a base address of its own: `http://localhost:3000` while we build,
   * the permanent domain later (P53). Falls back to BETTER_AUTH_URL. Empty counts as missing.
   */
  PUBLIC_BASE_URL: z
    .string()
    .optional()
    .transform((value) => {
      const trimmed = value?.trim()
      return trimmed === undefined || trimmed === '' ? undefined : trimmed
    }),
  /**
   * The worker's sealing PUBLIC key (base64url DER, `pnpm keys:seal`). With it the Integration tab
   * seals the barsy credentials a manager types; without it the tab explains that the operator
   * has to set up the sync keys. Empty counts as missing. Whether it is a valid key is checked
   * where it is used, so a bad value never takes the whole app down.
   */
  SEAL_PUBLIC_KEY: z
    .string()
    .optional()
    .transform((value) => {
      const trimmed = value?.trim()
      return trimmed === undefined || trimmed === '' ? undefined : trimmed
    }),
  /**
   * The worker's reveal endpoint on the private network (#70): Railway
   * `http://worker.railway.internal:8081`, Docker Compose the service name listed in the worker's
   * WORKER_PRIVATE_HOSTS (`http://worker:8081`), `http://localhost:8081` locally. The Tables screen
   * asks it for the codes it draws. Without it (or the token) the screen shows no QR codes. Empty
   * counts as missing.
   */
  WORKER_REVEAL_URL: z
    .string()
    .optional()
    .transform((value) => {
      const trimmed = value?.trim()
      return trimmed === undefined || trimmed === '' ? undefined : trimmed
    })
    .pipe(z.url({ protocol: /^https?$/ }).optional()),
  /**
   * The PIN pepper (#72, D122 §7): the key of `HMAC(pepper, tenant ‖ pin)`, by which a shared
   * device finds the person a PIN names. Web app only, 32 characters or more (checked where it is
   * used, so a bad value never takes the whole app down). Without it no PIN is made or checked.
   * Empty counts as missing. A new pepper makes every PIN unknown: each needs "New PIN".
   */
  STAFF_PIN_PEPPER: z
    .string()
    .optional()
    .transform((value) => {
      const trimmed = value?.trim()
      return trimmed === undefined || trimmed === '' ? undefined : trimmed
    }),
  /**
   * How long a shared device keeps the person after their last write (D141 12.11, #324), in
   * seconds. Unset means the three minutes core ships (`SHARED_DEVICE_IDLE_SECONDS`), which is
   * what a venue runs; only the app's own tests set it, so a spec can watch a session end without
   * waiting three minutes. Anything that is not a positive number counts as missing.
   */
  SHARED_DEVICE_IDLE_SECONDS: z
    .string()
    .optional()
    .transform((value) => {
      const seconds = Number(value?.trim())
      return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined
    }),
  /**
   * The key that seals the guests' location passes (#76, D121): HMAC-SHA256, web app only, 32
   * characters or more (checked where it is used). Without it no pass is issued, so a venue that
   * checks location takes no additions from phones. A new key ends every pass: phones locate
   * again. Empty counts as missing.
   */
  GUEST_PASS_KEY: z
    .string()
    .optional()
    .transform((value) => {
      const trimmed = value?.trim()
      return trimmed === undefined || trimmed === '' ? undefined : trimmed
    }),
  /**
   * Turnstile's secret key (#76, D119): siteverify at an on-the-bill Send and at a Pay (#110).
   * Without it every Send and Pay fails the check (fail closed). Empty counts as missing.
   */
  TURNSTILE_SECRET_KEY: z
    .string()
    .optional()
    .transform((value) => {
      const trimmed = value?.trim()
      return trimmed === undefined || trimmed === '' ? undefined : trimmed
    }),
  /**
   * The public half of the worker's Web Push key pair (#83, RR-86): Tonight subscribes a staff device
   * with it. Without it the control doesn't show. The web app never declares the private half. Whether
   * it is a valid key is read by `webPushPublicKey`, so a bad value never takes the whole app down.
   * Empty counts as missing.
   */
  VAPID_PUBLIC_KEY: z
    .string()
    .optional()
    .transform((value) => {
      const trimmed = value?.trim()
      return trimmed === undefined || trimmed === '' ? undefined : trimmed
    }),
  /**
   * The key of a guest's own booking link (#579): the worker's `GUEST_LINK_KEY`, the same value.
   * 32 to 256 characters without spaces, the worker's rule: a bad key stops the app at start-up,
   * not every booking request later. Without it a booking request is still taken, with no link:
   * the guest's emails then carry none, and no link opens. Empty counts as missing.
   */
  GUEST_LINK_KEY: z
    .string()
    .optional()
    .transform((value) => {
      const trimmed = value?.trim()
      return trimmed === undefined || trimmed === '' ? undefined : trimmed
    })
    .pipe(
      z
        .string()
        .regex(/^\S{32,256}$/, {
          error:
            'must be 32 to 256 characters without spaces (generate one with: openssl rand -base64 32).',
        })
        .optional(),
    ),
  /**
   * The folder an operator's test catalogue (`menu.json`, #895, D190) is left in for the worker,
   * on a volume both share (staging: `/data/imports`). Unset: the upload answers that this
   * environment takes none.
   */
  CATALOGUE_IMPORT_DIR: z
    .string()
    .optional()
    .transform((value) => {
      const trimmed = value?.trim()
      return trimmed === undefined || trimmed === '' ? undefined : trimmed
    }),
  /**
   * The address a signed-in person who belongs to no organisation is told to write to for an
   * invite (#474): the "No organisation yet" page shows it as a mail link. Unset or empty means the
   * page names no contact. A value that is not an e-mail address stops the app at start-up, so a
   * typo is not shown to people as a contact.
   */
  SUPPORT_EMAIL: z
    .string()
    .optional()
    .transform((value) => {
      const trimmed = value?.trim()
      return trimmed === undefined || trimmed === '' ? undefined : trimmed
    })
    .pipe(z.email().optional()),
  /**
   * The name people's passkeys are made for (#1280): this site's host, or a domain above it, so that
   * they go on working if the host's first part changes. **A passkey works for this name only, and a
   * new name makes every phone set up before it useless.** Unset means the host of BETTER_AUTH_URL,
   * except where money is real: there it must be set, or no phone can be set up (`passkeySite`).
   */
  PASSKEY_RP_ID: z
    .string()
    .optional()
    .transform((value) => {
      const trimmed = value?.trim().toLowerCase()
      return trimmed === undefined || trimmed === '' ? undefined : trimmed
    }),
  /** The bearer token the reveal endpoint expects (the worker's REVEAL_SERVICE_TOKEN). */
  REVEAL_SERVICE_TOKEN: z
    .string()
    .optional()
    .transform((value) => {
      const trimmed = value?.trim()
      return trimmed === undefined || trimmed === '' ? undefined : trimmed
    }),
})

/** The settings the server needs. */
export type ServerEnv = z.output<typeof ServerEnvSchema>

let cached: ServerEnv | undefined

/** Cloudflare's published test secrets (`1x…AA` passes, `2x…AA` fails, `3x…AA` is spent). */
export function isTurnstileTestSecret(secret: string): boolean {
  return /^[123]x0{31}AA$/.test(secret)
}

/** `PAYMENTS_ENV` as it is read everywhere: trimmed, in small letters; '' where it is unset. */
function paymentsEnvOf(source: Readonly<Record<string, string | undefined>>): string {
  return (source.PAYMENTS_ENV ?? '').trim().toLowerCase()
}

/**
 * Throws where PAYMENTS_ENV is set to none of the environments a provider may run in (#1412), naming
 * the setting, never its value: a misspelt `production` would pass as not meaning real money.
 */
export function refuseUnknownPaymentsEnv(
  source: Readonly<Record<string, string | undefined>> = process.env,
): void {
  const environment = paymentsEnvOf(source)
  if (environment === '' || (PAYMENTS_ENVS as readonly string[]).includes(environment)) return
  throw new Error(
    'Invalid setting: PAYMENTS_ENV (its values are in .env.example; or leave it unset).',
  )
}

/**
 * The settings that may never reach the environment meaning real money: under a test secret
 * every Send and Pay passes the human check with any token. `PAYMENTS_ENV` is what says so, as for
 * the payment provider's key (`checkStripeKey`): `next start` alone means nothing, since local e2e
 * and CI run it with a test secret and `PAYMENTS_ENV=test`. It reads only these two settings, not
 * through `serverEnv`, so the start-up check (`register`, #1029) needs no other setting; and
 * `serverEnv` calls it too, so the per-request check and the start-up one are the same rule.
 * Throws naming the setting, never its value.
 */
export function refuseTestValuesInProduction(
  source: Readonly<Record<string, string | undefined>> = process.env,
): void {
  refuseUnknownPaymentsEnv(source)
  if (paymentsEnvOf(source) !== 'production') return
  const secret = source.TURNSTILE_SECRET_KEY?.trim()
  if (secret !== undefined && isTurnstileTestSecret(secret)) {
    throw new Error('A test value in production for setting(s): TURNSTILE_SECRET_KEY.')
  }
}

/** What passkeys are made for and checked against. */
export interface PasskeySite {
  /** The name they belong to (the standard's RP ID). */
  readonly rpId: string
  /** The one address they may be used from. */
  readonly origin: string
}

/** A host name of letters; an IP address can't have passkeys. */
const HOST_NAME = /^(?=.{1,253}$)(?:[a-z0-9-]+\.)*[a-z][a-z0-9-]*$/

/**
 * What passkeys belong to here, or null where nobody can make one: no address of our own is set, it
 * is an IP address, or money is real and PASSKEY_RP_ID was not chosen on purpose. Throws, naming
 * the setting, when PASSKEY_RP_ID isn't this site's host or a domain above it: every phone would
 * refuse it. Read on its own, as `refuseTestValuesInProduction` is, so start-up can ask too.
 */
export function passkeySite(
  source: Readonly<Record<string, string | undefined>> = process.env,
): PasskeySite | null {
  const named = source.PASSKEY_RP_ID?.trim().toLowerCase() || undefined
  const address = source.BETTER_AUTH_URL?.trim() || undefined
  const url = address !== undefined && URL.canParse(address) ? new URL(address) : null
  if (named !== undefined) {
    const above = url !== null && named.includes('.') && url.hostname.endsWith(`.${named}`)
    if (!HOST_NAME.test(named) || (url?.hostname !== named && !above)) {
      throw new Error(
        'Invalid setting: PASSKEY_RP_ID (the host of BETTER_AUTH_URL, or a domain above it, with ' +
          'no https:// and no path; or leave it unset).',
      )
    }
  } else if (paymentsEnvOf(source) === 'production') {
    return null
  }
  if (url === null || !HOST_NAME.test(url.hostname)) return null
  return { rpId: named ?? url.hostname, origin: url.origin }
}

export function serverEnv(): ServerEnv {
  if (cached) return cached
  const parsed = ServerEnvSchema.safeParse(process.env)
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0])))]
    throw new Error(
      `Missing or invalid setting(s): ${names.join(', ')}. Copy .env.example to .env.local and ` +
        'fill them in (BETTER_AUTH_SECRET needs 32 or more characters).',
    )
  }
  refuseTestValuesInProduction(process.env)
  cached = parsed.data
  return cached
}

/**
 * Where the guest's address is read from for the wrong-code limiters (`CLIENT_ADDRESS_FROM`):
 * `cloudflare`, or `proxy` (only the last `X-Forwarded-For` entry). Unset or empty means
 * `cloudflare`, today's chain. Read on its own, not through `serverEnv`, so a caller needs no
 * secret to ask; any other value throws, naming the variable and never the value.
 */
export function clientAddressFrom(
  source: Readonly<Record<string, string | undefined>> = process.env,
): ClientAddressSource {
  const parsed = z
    .enum(['cloudflare', 'proxy'])
    .default('cloudflare')
    .safeParse(source.CLIENT_ADDRESS_FROM?.trim() || undefined)
  if (!parsed.success) {
    throw new Error(
      'Invalid setting: CLIENT_ADDRESS_FROM (use "cloudflare" or "proxy", or leave it unset).',
    )
  }
  return parsed.data
}

/** The most sites `BOOKING_FRAME_ANCESTORS` may name. */
export const MAX_BOOKING_FRAME_ANCESTORS = 3

/**
 * One origin a site may frame the booking page from: `https://` and a host name or IPv4 address (a
 * port is fine), with no path, query, `#part`, name and password, `*`, or anything else the policy
 * would read as its own syntax (`;`, quotes); plain `http://` only for this PC and the local
 * network (`isLocalHost`, the rule of the QR base address). A trailing `/` is tolerated. Returned as
 * the browser writes an origin (`URL.origin`: scheme and host in lower case, no default port).
 * No IPv6 address (`[::1]`): a policy's host-source has no form for one, so the browser would drop
 * it and the setting would quietly do nothing. A name outside ASCII is written in punycode (`xn--…`).
 */
const ORIGIN_SHAPE = /^https?:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::\d{1,5})?\/?$/i
const FrameOriginSchema = z.string().transform((text, context) => {
  let url: URL | null = null
  try {
    url = ORIGIN_SHAPE.test(text) ? new URL(text) : null
  } catch {
    url = null
  }
  const local = url !== null && isLocalHost(url.hostname)
  if (url === null || (url.protocol !== 'https:' && !(url.protocol === 'http:' && local))) {
    context.addIssue({ code: 'custom', message: 'not an origin' })
    return z.NEVER
  }
  return url.origin
})

const BookingFrameAncestorsSchema = z
  .string()
  .optional()
  .transform((value) =>
    (value ?? '')
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part !== ''),
  )
  .pipe(z.array(FrameOriginSchema))
  // The same site named twice counts once, before the limit.
  .transform((origins) => [...new Set(origins)])
  .pipe(z.array(z.string()).max(MAX_BOOKING_FRAME_ANCESTORS))

/** The last value read and what it gave, so the proxy parses the setting once, not per request. */
let frameAncestorsRead: { raw: string | undefined; origins: readonly string[] } | undefined

/**
 * The sites besides the booking page's own that may show it in a frame (#581, D178):
 * `BOOKING_FRAME_ANCESTORS`, zero to three origins separated by commas, read at run time (the image
 * is built once and configured per environment). Unset or empty means none. Read on its own, not
 * through `serverEnv`, so the proxy needs no secret to ask; `instrumentation.ts` reads it at
 * start-up, so a bad value stops the app there. The error names the variable, never the value.
 */
export function bookingFrameAncestors(
  source: Readonly<Record<string, string | undefined>> = process.env,
): readonly string[] {
  const raw = source.BOOKING_FRAME_ANCESTORS
  if (frameAncestorsRead !== undefined && frameAncestorsRead.raw === raw) {
    return frameAncestorsRead.origins
  }
  const parsed = BookingFrameAncestorsSchema.safeParse(raw)
  if (!parsed.success) {
    throw new Error(
      `Invalid setting: BOOKING_FRAME_ANCESTORS (up to ${MAX_BOOKING_FRAME_ANCESTORS} origins ` +
        'separated by commas, each https:// and a host with no path; http:// only for this PC ' +
        'and the local network; or leave it unset).',
    )
  }
  const origins = Object.freeze(parsed.data)
  frameAncestorsRead = { raw, origins }
  return origins
}

/** The key Tonight subscribes a staff device with, or undefined: unset, or not in a key's shape. */
export function webPushPublicKey(
  env: Pick<ServerEnv, 'VAPID_PUBLIC_KEY'> = serverEnv(),
): string | undefined {
  const key = env.VAPID_PUBLIC_KEY
  return key !== undefined && /^[A-Za-z0-9_-]{60,120}$/.test(key) ? key : undefined
}

/**
 * The address table QR codes use when a venue has saved none: `PUBLIC_BASE_URL`, else
 * `BETTER_AUTH_URL`, else null (a venue then has to type one). Whether it is usable is checked
 * where it is read (`readVenueQr`).
 */
export function defaultQrBaseUrl(
  env: Pick<ServerEnv, 'PUBLIC_BASE_URL' | 'BETTER_AUTH_URL'> = serverEnv(),
): string | null {
  return env.PUBLIC_BASE_URL ?? env.BETTER_AUTH_URL ?? null
}
