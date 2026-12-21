// The worker's settings, read once at start from environment variables. Values are validated
// here and nowhere else (with Zod, like every other boundary); an invalid or missing setting
// stops the process before anything opens a connection. Error messages name the variable, never
// its value (DATABASE_URL carries a password): every problem is "<VARIABLE> <what is wrong>",
// built from the schema's own path and the fixed text written below, not from the input.
import type { KeyObject } from 'node:crypto'
import { hostname } from 'node:os'

import {
  type AssetStoreConfig,
  AssetStoreConfigError,
  assetStoreConfig,
  type BackupStoreConfig,
  BackupStoreConfigError,
  backupStoreConfig,
  type PublishStoreConfig,
  PublishStoreConfigError,
  publishStoreConfig,
} from '@restro/assets'
import { BARSY_ENVS, type BarsyEnv, parseAllowedHosts } from '@restro/barsy'
import { parseSealPublicKey } from '@restro/core/seal'
import { isSealKeyPair, parseSealPrivateKey } from '@restro/core/seal-open'
import type { SimEnv } from '@restro/sim-pos'
import { z } from 'zod'

import type { GuestLinkConfig } from './guest-email/link'

/** Port of the health endpoint when WORKER_HEALTH_PORT is not set. */
export const DEFAULT_HEALTH_PORT = 8081

/** The levels pino knows, plus 'silent'. */
export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const
export type LogLevel = (typeof LOG_LEVELS)[number]

const MAX_WORKER_ID_LENGTH = 128

export interface WorkerConfig {
  /** Connection string of the app role `restro_app` (never the migration owner). */
  readonly databaseUrl: string
  /**
   * Connection string of the purge role `restro_purge` (D83), the only role with DELETE on venue
   * data, or null when DATABASE_URL_PURGE is not set: the purge job is then not registered.
   * Never the app role, never the owner.
   */
  readonly purgeDatabaseUrl: string | null
  /**
   * The database backup (ticket #320), or null when DATABASE_URL_BACKUP is not set: the `db-backup`
   * job is then not registered. Holds a connection string: never logged.
   */
  readonly backup?: BackupConfig | null
  /** Identifies this process in `restro.worker_heartbeats`. */
  readonly workerId: string
  /** TCP port of `GET /health`. `0` picks a free port (tests only; the environment cannot set it). */
  readonly healthPort: number
  readonly logLevel: LogLevel
  /**
   * True: human-readable log lines (development). False: one JSON object per line, whenever
   * NODE_ENV is `production` or the deployment's environment label (BARSY_ENV) is `staging` or
   * `production` (a staging worker runs without NODE_ENV=production, see `sim` below).
   */
  readonly prettyLogs: boolean
  /**
   * The key pair that opens sealed barsy credentials (SEAL_PUBLIC_KEY + SEAL_PRIVATE_KEY), or
   * null when neither is set. Barsy sync jobs need it: see {@link requireSealKeys}. KeyObjects,
   * not text, so logging the config could never print the private key.
   */
  readonly seal: SealKeys | null
  /** Which barsy installations this process may talk to (CLAUDE.md rule 9). */
  readonly barsy: BarsyPolicy
  /** Which simulated POS hosts this process may talk to, and whether it may at all (#71). */
  readonly sim: SimPolicy
  /**
   * Host names the internal endpoints (reveal, Telegram link, payment connection) answer besides
   * `localhost` and `*.railway.internal`: WORKER_PRIVATE_HOSTS, exact single-label names such as
   * a Docker Compose service's (`worker`). Empty when unset.
   */
  readonly privateHosts: readonly string[]
  /** Where barsy photos are stored: the same store the web app reads (`@restro/assets`). */
  readonly assets: AssetStoreConfig
  /** Where published menus and photo variants go: the store the `/cdn` route (later the CDN) serves. */
  readonly publish: PublishStoreConfig
  /**
   * The bearer token the web app's server presents to the reveal endpoint (REVEAL_SERVICE_TOKEN,
   * #70), or null: the endpoint is then off. Needs the seal keys too.
   */
  readonly revealToken: string | null
  /**
   * The key of a reading's bill and line ids (BILL_ID_KEY, #74), or null: the table readings are
   * then not registered.
   */
  readonly billIdKey: string | null
  /**
   * False (WORKER_POS_SYNC=off): no POS sync job is registered even with the seal keys set. For
   * a worker that holds the keys only to seal and reveal table codes (the end-to-end tests).
   */
  readonly posSync: boolean
  /**
   * True: the Send jobs run (`order-send` and its sweep, #77), which add sent orders to a POS as a
   * waiter would (rule 7). WORKER_SEND, on or off; unset follows WORKER_POS_SYNC. The end-to-end
   * tests turn it on with the sync off, against the simulated POS only.
   */
  readonly send: boolean
  /**
   * How alerts reach people (#83). Always set by {@link loadConfig}; optional in the type so a
   * test's hand-written configuration need not name it. Never logged: it holds secrets.
   */
  readonly alerts?: AlertsConfig
  /**
   * The email service the venue's electronic receipt goes through (#186), or null: no receipt file
   * is emailed. RECEIPT_FROM_ADDRESS switches receipt emails on; RESEND_API_KEY is the stack's one
   * email key (it will serve login links and the digest too) and is needed only when that is set.
   * Never logged: a secret.
   */
  readonly receiptEmail?: EmailServiceConfig | null
  /**
   * The email service every other guest email goes through (#576): a reservation's news, from the
   * venue's name. GUEST_EMAIL_FROM_ADDRESS switches them on and needs RESEND_API_KEY; null: no
   * guest is emailed about his reservation (one warning at start). Never logged: a secret.
   */
  readonly guestEmail?: EmailServiceConfig | null
  /**
   * What a guest email's own link to his booking is made with (#579): GUEST_LINK_KEY (the web
   * app's, the same value) and PUBLIC_BASE_URL (the guest pages' address). Null without both: the
   * emails carry no link. The key is a secret, never logged.
   */
  readonly guestLink?: GuestLinkConfig | null
  /**
   * An operator's test catalogue upload (#895, D190): the folder the web app leaves each upload's
   * `menu.json` in (CATALOGUE_IMPORT_DIR, a volume both share) and the simulator's control token
   * (SIM_POS_CONTROL_TOKEN), or null without the folder: the `catalogue-upload` job is then not
   * registered. Optional in the type so a test's hand-written configuration need not name it. The
   * token is a secret, never logged.
   */
  readonly catalogueUpload?: CatalogueUploadConfig | null
}

/** Where an uploaded test catalogue waits, and how the simulator is told to load it (#895). */
export interface CatalogueUploadConfig {
  readonly importDir: string
  /** The simulator's control token, or null for a simulator that asks for none (local only). */
  readonly controlToken: string | null
}

/** How the worker writes a guest's own booking link (#579): `guest-email/link.ts`. */
export type { GuestLinkConfig }

/** How the database is backed up (ticket #320; D103). */
export interface BackupConfig {
  /** Connection string of the backup role `restro_backup`, which can read every row. A secret. */
  readonly databaseUrl: string
  /** Where the dumps are kept: a private bucket of their own on R2, or a folder in development. */
  readonly store: BackupStoreConfig
  /** The `pg_dump` to run (PG_DUMP_PATH), or null for the one on the PATH. */
  readonly pgDumpPath: string | null
}

/** Where a guest email is sent from: a receipt file (#186; D127), or any other (#576). */
export interface EmailServiceConfig {
  /** The email service's API key. A secret. */
  readonly apiKey: string
  /** An address on the sending domain verified with the service; the venue's name is its display name. */
  readonly fromAddress: string
}

/**
 * Where alerts go (#83; D120, D122 §7). Every part is optional: without the bot token nothing is
 * sent to Telegram and no Done is heard; without the VAPID keys nothing is pushed; without the
 * Healthchecks address Restro pings no watchdog.
 */
export interface AlertsConfig {
  /**
   * The bot's token (TELEGRAM_BOT_TOKEN), also what Telegram links are signed with. A secret: never
   * logged, never in a URL we log.
   */
  readonly telegramToken: string | null
  /** The Restro team's own chat (TELEGRAM_TEAM_CHAT_ID), negative for a group. */
  readonly teamChatId: string | null
  /** The address Restro pings every minute (HEALTHCHECKS_PING_URL); the watchdog is outside. */
  readonly healthchecksUrl: string | null
  /** The Web Push identity of this Restro (VAPID_*), or null: nothing is pushed. */
  readonly vapid: VapidKeys | null
}

/** The Web Push application server keys (RFC 8292). */
export interface VapidKeys {
  readonly publicKey: string
  readonly privateKey: string
  /** A `mailto:` or `https:` address the push services can reach us at. */
  readonly subject: string
}

/**
 * The barsy host rules of this environment. An integration's host is checked against them before
 * the client is built (apps/worker/src/sync/host-policy.ts).
 */
export interface BarsyPolicy {
  /** `development`, `test`, `staging` or `production` (BARSY_ENV). */
  readonly env: BarsyEnv
  /** A host must end with one of these (each starts with a dot): default `.barsyonline.com`. */
  readonly allowedHostSuffixes: readonly string[]
  /** Hosts of live venues: every environment except `production` refuses them. */
  readonly productionHosts: readonly string[]
}

/**
 * The simulated POS's rules in this environment (#71; test-POS design §7 risk 3). `env` is
 * `production` when NODE_ENV or the deployment's environment label says so (the same label the host
 * rules above use), and then the worker refuses every `sim`
 * instance: nothing real is ever pointed at a simulator, and no simulator at production. Outside
 * production only a local host (localhost, 127.0.0.1, ::1, *.localhost, *.test) and the hosts
 * listed in SIM_POS_ALLOWED_HOSTS (a staging demo's own host) are accepted.
 */
export interface SimPolicy {
  readonly env: SimEnv
  readonly allowHosts: readonly string[]
}

/** Default of BARSY_ALLOWED_HOST_SUFFIXES. */
export const DEFAULT_BARSY_HOST_SUFFIXES = ['.barsyonline.com'] as const

/** The worker's sealing key pair. */
export interface SealKeys {
  readonly publicKey: KeyObject
  readonly privateKey: KeyObject
}

/** Thrown by {@link loadConfig}; the message lists every problem found. */
export class ConfigError extends Error {
  constructor(problems: readonly string[]) {
    super(`Invalid worker configuration:\n- ${problems.join('\n- ')}`)
    this.name = 'ConfigError'
  }
}

function isPostgresUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value)
    return protocol === 'postgres:' || protocol === 'postgresql:'
  } catch {
    return false
  }
}

/** A variable left empty counts as unset, so its default applies. */
function unsetWhenBlank(value: unknown): unknown {
  return typeof value === 'string' && value.trim() === '' ? undefined : value
}

const NOT_SET =
  'is not set. It is the connection string of the app role restro_app (local: see .env.example).'
const NOT_A_POSTGRES_URL = 'must be a postgres:// or postgresql:// URL.'
const BAD_WORKER_ID = `must be 1 to ${MAX_WORKER_ID_LENGTH} characters.`
const BAD_PORT = 'must be a whole number from 1 to 65535.'
const BAD_LOG_LEVEL = `must be one of: ${LOG_LEVELS.join(', ')}.`
const BAD_SEAL_PUBLIC_KEY =
  'must be base64url DER (SPKI) of an X25519 public key. Generate a pair with pnpm keys:seal.'
const BAD_SEAL_PRIVATE_KEY =
  'must be base64url DER (PKCS8) of an X25519 private key. Generate a pair with pnpm keys:seal.'
const SEAL_PUBLIC_KEY_MISSING = 'is not set. It goes with SEAL_PRIVATE_KEY (pnpm keys:seal).'
const SEAL_PRIVATE_KEY_MISSING = 'is not set. It goes with SEAL_PUBLIC_KEY (pnpm keys:seal).'
const SEAL_KEYS_DO_NOT_MATCH = 'is not the private half of SEAL_PUBLIC_KEY.'
const BAD_BARSY_ENV = `must be one of: ${BARSY_ENVS.join(', ')}.`
const BAD_HOST_SUFFIXES =
  'must be a comma-separated list of host suffixes that start with a dot, e.g. .barsyonline.com.'
const BAD_PRODUCTION_HOSTS =
  'must be a comma-separated list of bare host names (no scheme, port or path).'
const BAD_PRIVATE_HOSTS =
  'must be a comma-separated list of single-label host names, such as a Docker Compose service name (no dot, scheme or port).'
const BAD_REVEAL_TOKEN =
  'must be 32 to 256 characters without spaces (generate one with: openssl rand -base64 32).'
const BAD_BILL_ID_KEY =
  'must be 32 to 256 characters without spaces (generate one with: openssl rand -base64 32).'
const BAD_GUEST_LINK_KEY =
  'must be 32 to 256 characters without spaces (generate one with: openssl rand -base64 32).'
const BAD_PUBLIC_BASE_URL =
  'must be an https:// address (http:// only for this PC and the local network).'
const PUBLIC_BASE_URL_MISSING = 'is not set. The guest link (GUEST_LINK_KEY) needs it.'
const BAD_POS_SYNC = 'must be on or off.'
const BAD_TELEGRAM_TOKEN = 'must be the bot token BotFather gave (digits, a colon, then letters).'
const BAD_TELEGRAM_CHAT = 'must be a Telegram chat id: digits, with a minus sign for a group.'
const BAD_HEALTHCHECKS_URL = 'must be an https:// address.'
const BAD_RESEND_KEY = 'must be a Resend API key (it starts with re_).'
const BAD_FROM_ADDRESS = 'must be one email address on the sending domain verified with Resend.'
const RESEND_KEY_MISSING = 'is not set. Receipt emails (RECEIPT_FROM_ADDRESS) need it.'
/** One address on the verified sending domain (RECEIPT_FROM_ADDRESS, GUEST_EMAIL_FROM_ADDRESS). */
const fromAddress = () =>
  z.preprocess(
    unsetWhenBlank,
    z
      .string()
      .trim()
      .max(254)
      .pipe(z.email({ error: BAD_FROM_ADDRESS }))
      .optional(),
  )
const RESEND_KEY_MISSING_FOR_GUESTS = 'is not set. Guest emails (GUEST_EMAIL_FROM_ADDRESS) need it.'
const BAD_VAPID_PUBLIC_KEY =
  'must be a base64url public key (pnpm exec web-push generate-vapid-keys).'
const BAD_VAPID_PRIVATE_KEY = 'must be a base64url private key. It goes with VAPID_PUBLIC_KEY.'
const VAPID_PRIVATE_KEY_MISSING = 'is not set. It goes with VAPID_PUBLIC_KEY.'
const VAPID_PUBLIC_KEY_MISSING = 'is not set. It goes with VAPID_PRIVATE_KEY.'
const BAD_VAPID_SUBJECT = 'must be a mailto: or https: address. It goes with the VAPID keys.'

const HOST_SUFFIX = /^\.[a-z0-9-]+(?:\.[a-z0-9-]+)+$/
/** One DNS label: never a public domain, which always has a dot. */
const SINGLE_LABEL_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

/** A comma-separated list; blank means unset (undefined). */
function commaList(value: unknown): string[] | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  return value
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry !== '')
}

/** An optional key variable: blank is unset (null); otherwise it must parse, or one issue. */
function sealKeySchema(parse: (text: string) => KeyObject, message: string) {
  return z.preprocess(
    unsetWhenBlank,
    z
      .string()
      .optional()
      .transform((value, ctx): KeyObject | null => {
        if (value === undefined) return null
        try {
          return parse(value)
        } catch {
          ctx.addIssue({ code: 'custom', message })
          return z.NEVER
        }
      }),
  )
}

/**
 * The schema of the environment. Its keys are the variable names, so an issue's path names the
 * variable; every message is a continuation of that name (see {@link describeIssue}). Variables
 * not listed here are ignored.
 */
function environmentSchema(defaultWorkerId: () => string) {
  return z
    .object({
      DATABASE_URL: z
        .string({ error: NOT_SET })
        .trim()
        .min(1, { error: NOT_SET, abort: true })
        .refine(isPostgresUrl, { error: NOT_A_POSTGRES_URL }),
      DATABASE_URL_PURGE: z.preprocess(
        unsetWhenBlank,
        z.string().trim().refine(isPostgresUrl, { error: NOT_A_POSTGRES_URL }).optional(),
      ),
      DATABASE_URL_BACKUP: z.preprocess(
        unsetWhenBlank,
        z.string().trim().refine(isPostgresUrl, { error: NOT_A_POSTGRES_URL }).optional(),
      ),
      PG_DUMP_PATH: z.preprocess(unsetWhenBlank, z.string().trim().optional()),
      // Passed on to @restro/assets (backupStoreConfig). The dumps have their own key and endpoint;
      // only R2_ACCOUNT_ID is shared with the asset store (it names the account, it grants nothing).
      BACKUP_STORE: z.preprocess(unsetWhenBlank, z.string().optional()),
      LOCAL_BACKUP_DIR: z.preprocess(unsetWhenBlank, z.string().optional()),
      R2_BACKUP_BUCKET: z.preprocess(unsetWhenBlank, z.string().optional()),
      R2_BACKUP_ACCESS_KEY_ID: z.preprocess(unsetWhenBlank, z.string().optional()),
      R2_BACKUP_SECRET_ACCESS_KEY: z.preprocess(unsetWhenBlank, z.string().optional()),
      R2_BACKUP_ENDPOINT: z.preprocess(unsetWhenBlank, z.string().optional()),
      WORKER_ID: z
        .string()
        .optional()
        .transform((value) => value?.trim() || defaultWorkerId())
        .pipe(z.string().min(1, BAD_WORKER_ID).max(MAX_WORKER_ID_LENGTH, BAD_WORKER_ID)),
      WORKER_HEALTH_PORT: z.preprocess(
        unsetWhenBlank,
        z
          .string()
          .trim()
          .refine((value) => /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 65535, {
            error: BAD_PORT,
          })
          .transform(Number)
          .default(DEFAULT_HEALTH_PORT),
      ),
      LOG_LEVEL: z.preprocess(
        unsetWhenBlank,
        z
          .string()
          .trim()
          .toLowerCase()
          .pipe(z.enum(LOG_LEVELS, { error: BAD_LOG_LEVEL }))
          .default('info'),
      ),
      NODE_ENV: z.string().optional(),
      BARSY_ENV: z.preprocess(
        unsetWhenBlank,
        z
          .string()
          .trim()
          .toLowerCase()
          .pipe(z.enum(BARSY_ENVS, { error: BAD_BARSY_ENV }))
          .default('development'),
      ),
      BARSY_ALLOWED_HOST_SUFFIXES: z.preprocess(commaList, z.array(z.string()).optional()),
      BARSY_PRODUCTION_HOSTS: z.preprocess(commaList, z.array(z.string()).optional()),
      SIM_POS_ALLOWED_HOSTS: z.preprocess(commaList, z.array(z.string()).optional()),
      SIM_POS_CONTROL_TOKEN: z.preprocess(unsetWhenBlank, z.string().trim().min(1).optional()),
      CATALOGUE_IMPORT_DIR: z.preprocess(unsetWhenBlank, z.string().trim().min(1).optional()),
      WORKER_PRIVATE_HOSTS: z.preprocess(commaList, z.array(z.string()).optional()),
      // Passed on to @restro/assets (assetStoreConfig), which names the problems itself.
      ASSET_STORE: z.preprocess(unsetWhenBlank, z.string().optional()),
      LOCAL_ASSET_DIR: z.preprocess(unsetWhenBlank, z.string().optional()),
      R2_ACCOUNT_ID: z.preprocess(unsetWhenBlank, z.string().optional()),
      R2_ACCESS_KEY_ID: z.preprocess(unsetWhenBlank, z.string().optional()),
      R2_SECRET_ACCESS_KEY: z.preprocess(unsetWhenBlank, z.string().optional()),
      R2_BUCKET: z.preprocess(unsetWhenBlank, z.string().optional()),
      R2_ENDPOINT: z.preprocess(unsetWhenBlank, z.string().optional()),
      // Passed on to @restro/assets (publishStoreConfig); R2_* above are shared with the asset store.
      PUBLISH_STORE: z.preprocess(unsetWhenBlank, z.string().optional()),
      LOCAL_PUBLISH_DIR: z.preprocess(unsetWhenBlank, z.string().optional()),
      R2_PUBLIC_BUCKET: z.preprocess(unsetWhenBlank, z.string().optional()),
      SEAL_PUBLIC_KEY: sealKeySchema(parseSealPublicKey, BAD_SEAL_PUBLIC_KEY),
      SEAL_PRIVATE_KEY: sealKeySchema(parseSealPrivateKey, BAD_SEAL_PRIVATE_KEY),
      REVEAL_SERVICE_TOKEN: z.preprocess(
        unsetWhenBlank,
        z
          .string()
          .trim()
          .regex(/^\S{32,256}$/, { error: BAD_REVEAL_TOKEN })
          .optional(),
      ),
      BILL_ID_KEY: z.preprocess(
        unsetWhenBlank,
        z
          .string()
          .trim()
          .regex(/^\S{32,256}$/, { error: BAD_BILL_ID_KEY })
          .optional(),
      ),
      GUEST_LINK_KEY: z.preprocess(
        unsetWhenBlank,
        z
          .string()
          .trim()
          .regex(/^\S{32,256}$/, { error: BAD_GUEST_LINK_KEY })
          .optional(),
      ),
      PUBLIC_BASE_URL: z.preprocess(
        unsetWhenBlank,
        z
          .string()
          .trim()
          // The web app's rule for the same value: plain http only for this PC and the local
          // network (the QR codes of a phone on the same Wi-Fi, .env.example).
          .regex(
            /^(https:\/\/[^\s/]+|http:\/\/(localhost|127\.0\.0\.1|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(:\d+)?)\/?$/,
            { error: BAD_PUBLIC_BASE_URL },
          )
          .optional(),
      ),
      WORKER_POS_SYNC: z.preprocess(
        unsetWhenBlank,
        z
          .string()
          .trim()
          .toLowerCase()
          .pipe(z.enum(['on', 'off'], { error: BAD_POS_SYNC }))
          .default('on'),
      ),
      TELEGRAM_BOT_TOKEN: z.preprocess(
        unsetWhenBlank,
        z
          .string()
          .trim()
          .regex(/^[0-9]{5,20}:[A-Za-z0-9_-]{30,80}$/, { error: BAD_TELEGRAM_TOKEN })
          .optional(),
      ),
      TELEGRAM_TEAM_CHAT_ID: z.preprocess(
        unsetWhenBlank,
        z
          .string()
          .trim()
          .regex(/^-?[0-9]{1,20}$/, { error: BAD_TELEGRAM_CHAT })
          .optional(),
      ),
      HEALTHCHECKS_PING_URL: z.preprocess(
        unsetWhenBlank,
        z
          .string()
          .trim()
          .regex(/^https:\/\/[^\s]+$/, { error: BAD_HEALTHCHECKS_URL })
          .optional(),
      ),
      VAPID_PUBLIC_KEY: z.preprocess(
        unsetWhenBlank,
        z
          .string()
          .trim()
          .regex(/^[A-Za-z0-9_-]{60,120}$/, { error: BAD_VAPID_PUBLIC_KEY })
          .optional(),
      ),
      VAPID_PRIVATE_KEY: z.preprocess(
        unsetWhenBlank,
        z
          .string()
          .trim()
          .regex(/^[A-Za-z0-9_-]{30,80}$/, { error: BAD_VAPID_PRIVATE_KEY })
          .optional(),
      ),
      VAPID_SUBJECT: z.preprocess(
        unsetWhenBlank,
        z
          .string()
          .trim()
          .regex(/^(mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s]+)$/, { error: BAD_VAPID_SUBJECT })
          .optional(),
      ),
      RESEND_API_KEY: z.preprocess(
        unsetWhenBlank,
        z
          .string()
          .trim()
          .regex(/^re_[A-Za-z0-9_-]{8,200}$/, { error: BAD_RESEND_KEY })
          .optional(),
      ),
      RECEIPT_FROM_ADDRESS: fromAddress(),
      GUEST_EMAIL_FROM_ADDRESS: fromAddress(),
      WORKER_SEND: z.preprocess(
        unsetWhenBlank,
        z
          .string()
          .trim()
          .toLowerCase()
          .pipe(z.enum(['on', 'off'], { error: BAD_POS_SYNC }))
          .optional(),
      ),
    })
    .superRefine((env, ctx) => {
      const issue = (variable: string, message: string) =>
        ctx.addIssue({ code: 'custom', path: [variable], message })
      const { SEAL_PUBLIC_KEY: publicKey, SEAL_PRIVATE_KEY: privateKey } = env
      if (publicKey !== null && privateKey === null) {
        issue('SEAL_PRIVATE_KEY', SEAL_PRIVATE_KEY_MISSING)
      }
      if (publicKey === null && privateKey !== null) {
        issue('SEAL_PUBLIC_KEY', SEAL_PUBLIC_KEY_MISSING)
      }
      if (publicKey !== null && privateKey !== null && !isSealKeyPair(publicKey, privateKey)) {
        issue('SEAL_PRIVATE_KEY', SEAL_KEYS_DO_NOT_MATCH)
      }
      if (env.VAPID_PUBLIC_KEY !== undefined && env.VAPID_PRIVATE_KEY === undefined) {
        issue('VAPID_PRIVATE_KEY', VAPID_PRIVATE_KEY_MISSING)
      }
      if (env.VAPID_PUBLIC_KEY === undefined && env.VAPID_PRIVATE_KEY !== undefined) {
        issue('VAPID_PUBLIC_KEY', VAPID_PUBLIC_KEY_MISSING)
      }
      if (env.VAPID_PUBLIC_KEY !== undefined && env.VAPID_SUBJECT === undefined) {
        issue('VAPID_SUBJECT', BAD_VAPID_SUBJECT)
      }
      if (env.RESEND_API_KEY === undefined && env.RECEIPT_FROM_ADDRESS !== undefined) {
        issue('RESEND_API_KEY', RESEND_KEY_MISSING)
      } else if (env.RESEND_API_KEY === undefined && env.GUEST_EMAIL_FROM_ADDRESS !== undefined) {
        issue('RESEND_API_KEY', RESEND_KEY_MISSING_FOR_GUESTS)
      }
      if (env.GUEST_LINK_KEY !== undefined && env.PUBLIC_BASE_URL === undefined) {
        issue('PUBLIC_BASE_URL', PUBLIC_BASE_URL_MISSING)
      }
      if (env.WORKER_PRIVATE_HOSTS?.some((host) => !SINGLE_LABEL_HOST.test(host))) {
        issue('WORKER_PRIVATE_HOSTS', BAD_PRIVATE_HOSTS)
      }
      if (env.BARSY_ALLOWED_HOST_SUFFIXES?.some((suffix) => !HOST_SUFFIX.test(suffix))) {
        issue('BARSY_ALLOWED_HOST_SUFFIXES', BAD_HOST_SUFFIXES)
      }
      try {
        parseAllowedHosts(env.BARSY_PRODUCTION_HOSTS)
      } catch {
        issue('BARSY_PRODUCTION_HOSTS', BAD_PRODUCTION_HOSTS)
      }
    })
    .transform((env, ctx): WorkerConfig => {
      let assets: AssetStoreConfig
      try {
        assets = assetStoreConfig({
          NODE_ENV: env.NODE_ENV,
          ASSET_STORE: env.ASSET_STORE,
          LOCAL_ASSET_DIR: env.LOCAL_ASSET_DIR,
          R2_ACCOUNT_ID: env.R2_ACCOUNT_ID,
          R2_ACCESS_KEY_ID: env.R2_ACCESS_KEY_ID,
          R2_SECRET_ACCESS_KEY: env.R2_SECRET_ACCESS_KEY,
          R2_BUCKET: env.R2_BUCKET,
          R2_ENDPOINT: env.R2_ENDPOINT,
        })
      } catch (error) {
        // Its messages name variables, never values.
        const message =
          error instanceof AssetStoreConfigError
            ? error.message.replace(/^ASSET_STORE /, '')
            : 'is not usable.'
        ctx.addIssue({ code: 'custom', path: ['ASSET_STORE'], message })
        return z.NEVER
      }
      let publish: PublishStoreConfig
      try {
        publish = publishStoreConfig({
          NODE_ENV: env.NODE_ENV,
          PUBLISH_STORE: env.PUBLISH_STORE,
          LOCAL_PUBLISH_DIR: env.LOCAL_PUBLISH_DIR,
          R2_ACCOUNT_ID: env.R2_ACCOUNT_ID,
          R2_ACCESS_KEY_ID: env.R2_ACCESS_KEY_ID,
          R2_SECRET_ACCESS_KEY: env.R2_SECRET_ACCESS_KEY,
          R2_PUBLIC_BUCKET: env.R2_PUBLIC_BUCKET,
          R2_ENDPOINT: env.R2_ENDPOINT,
        })
      } catch (error) {
        const message =
          error instanceof PublishStoreConfigError
            ? error.message.replace(/^PUBLISH_STORE /, '')
            : 'is not usable.'
        ctx.addIssue({ code: 'custom', path: ['PUBLISH_STORE'], message })
        return z.NEVER
      }
      // The backup's store is read only where the backup runs; elsewhere its variables are ignored.
      let backup: BackupConfig | null = null
      if (env.DATABASE_URL_BACKUP !== undefined) {
        try {
          backup = {
            databaseUrl: env.DATABASE_URL_BACKUP,
            store: backupStoreConfig({
              NODE_ENV: env.NODE_ENV,
              BACKUP_STORE: env.BACKUP_STORE,
              LOCAL_BACKUP_DIR: env.LOCAL_BACKUP_DIR,
              R2_ACCOUNT_ID: env.R2_ACCOUNT_ID,
              R2_BACKUP_ACCESS_KEY_ID: env.R2_BACKUP_ACCESS_KEY_ID,
              R2_BACKUP_SECRET_ACCESS_KEY: env.R2_BACKUP_SECRET_ACCESS_KEY,
              R2_BACKUP_BUCKET: env.R2_BACKUP_BUCKET,
              R2_BACKUP_ENDPOINT: env.R2_BACKUP_ENDPOINT,
            }),
            pgDumpPath: env.PG_DUMP_PATH ?? null,
          }
        } catch (error) {
          const message =
            error instanceof BackupStoreConfigError
              ? error.message.replace(/^BACKUP_STORE /, '')
              : 'is not usable.'
          ctx.addIssue({ code: 'custom', path: ['BACKUP_STORE'], message })
          return z.NEVER
        }
      }
      // The deployment's environment label: the host rules and the simulated POS's policy share it.
      const label = env.BARSY_ENV
      // A deployed worker logs JSON. Staging runs without NODE_ENV=production (that would refuse the
      // simulated POS below), so its label counts too; pino-pretty is a dev dependency only.
      const deployed =
        env.NODE_ENV === 'production' || label === 'staging' || label === 'production'
      return {
        databaseUrl: env.DATABASE_URL,
        purgeDatabaseUrl: env.DATABASE_URL_PURGE ?? null,
        backup,
        workerId: env.WORKER_ID,
        healthPort: env.WORKER_HEALTH_PORT,
        logLevel: env.LOG_LEVEL,
        prettyLogs: !deployed,
        seal:
          env.SEAL_PUBLIC_KEY !== null && env.SEAL_PRIVATE_KEY !== null
            ? { publicKey: env.SEAL_PUBLIC_KEY, privateKey: env.SEAL_PRIVATE_KEY }
            : null,
        barsy: {
          env: label,
          allowedHostSuffixes: env.BARSY_ALLOWED_HOST_SUFFIXES ?? [...DEFAULT_BARSY_HOST_SUFFIXES],
          productionHosts: parseAllowedHosts(env.BARSY_PRODUCTION_HOSTS),
        },
        sim: {
          env: env.NODE_ENV === 'production' ? 'production' : label,
          allowHosts: env.SIM_POS_ALLOWED_HOSTS ?? [],
        },
        privateHosts: env.WORKER_PRIVATE_HOSTS ?? [],
        assets,
        publish,
        revealToken: env.REVEAL_SERVICE_TOKEN ?? null,
        billIdKey: env.BILL_ID_KEY ?? null,
        posSync: env.WORKER_POS_SYNC === 'on',
        send: (env.WORKER_SEND ?? env.WORKER_POS_SYNC) === 'on',
        receiptEmail:
          env.RESEND_API_KEY !== undefined && env.RECEIPT_FROM_ADDRESS !== undefined
            ? { apiKey: env.RESEND_API_KEY, fromAddress: env.RECEIPT_FROM_ADDRESS }
            : null,
        guestEmail:
          env.RESEND_API_KEY !== undefined && env.GUEST_EMAIL_FROM_ADDRESS !== undefined
            ? { apiKey: env.RESEND_API_KEY, fromAddress: env.GUEST_EMAIL_FROM_ADDRESS }
            : null,
        guestLink:
          env.GUEST_LINK_KEY !== undefined && env.PUBLIC_BASE_URL !== undefined
            ? { key: env.GUEST_LINK_KEY, baseUrl: env.PUBLIC_BASE_URL.replace(/\/$/, '') }
            : null,
        catalogueUpload:
          env.CATALOGUE_IMPORT_DIR === undefined
            ? null
            : {
                importDir: env.CATALOGUE_IMPORT_DIR,
                controlToken: env.SIM_POS_CONTROL_TOKEN ?? null,
              },
        alerts: {
          telegramToken: env.TELEGRAM_BOT_TOKEN ?? null,
          teamChatId: env.TELEGRAM_TEAM_CHAT_ID ?? null,
          healthchecksUrl: env.HEALTHCHECKS_PING_URL ?? null,
          vapid:
            env.VAPID_PUBLIC_KEY !== undefined &&
            env.VAPID_PRIVATE_KEY !== undefined &&
            env.VAPID_SUBJECT !== undefined
              ? {
                  publicKey: env.VAPID_PUBLIC_KEY,
                  privateKey: env.VAPID_PRIVATE_KEY,
                  subject: env.VAPID_SUBJECT,
                }
              : null,
        },
      }
    })
}

/** "<VARIABLE> <message>": the variable from the schema path, the text fixed above. */
function describeIssue(issue: z.core.$ZodIssue): string {
  return `${issue.path.join('.')} ${issue.message}`
}

/**
 * Reads the configuration from `env`.
 *
 * | Variable | Meaning | Default |
 * |---|---|---|
 * | `DATABASE_URL` | postgres:// URL of the app role `restro_app` | required |
 * | `DATABASE_URL_PURGE` | postgres:// URL of the purge role `restro_purge` (D83); without it no purge job runs | unset |
 * | `DATABASE_URL_BACKUP` | postgres:// URL of the backup role `restro_backup` (ticket #320); without it no `db-backup` job runs | unset |
 * | `BACKUP_STORE`, `LOCAL_BACKUP_DIR`, `R2_BACKUP_BUCKET`, `R2_BACKUP_ACCESS_KEY_ID`, `R2_BACKUP_SECRET_ACCESS_KEY`, `R2_BACKUP_ENDPOINT` | where the dumps go and the key that reaches them (see @restro/assets); read only with `DATABASE_URL_BACKUP` | local in development |
 * | `PG_DUMP_PATH` | the `pg_dump` to run; its major version must be the database's or newer | the PATH's |
 * | `WORKER_ID` | name of this process in `worker_heartbeats` | the host name |
 * | `WORKER_HEALTH_PORT` | port of `GET /health` | 8081 |
 * | `LOG_LEVEL` | fatal, error, warn, info, debug, trace or silent | info |
 * | `NODE_ENV` | `production` switches the logs to JSON, refuses the simulated POS and makes the stores explicit | pretty logs |
 * | `SEAL_PUBLIC_KEY` | base64url DER (SPKI) X25519 public key; set with the private key | unset |
 * | `SEAL_PRIVATE_KEY` | base64url DER (PKCS8) X25519 private key; worker only | unset |
 * | `BARSY_ENV` | development, test, staging or production (the host rules below); staging and production also switch the logs to JSON | development |
 * | `BARSY_ALLOWED_HOST_SUFFIXES` | comma-separated; an integration host must end with one | .barsyonline.com |
 * | `BARSY_PRODUCTION_HOSTS` | comma-separated hosts of live venues; every env but production refuses them | none |
 * | `WORKER_PRIVATE_HOSTS` | comma-separated single-label names the internal endpoints also answer (Docker Compose: the worker's service name); `localhost` and `*.railway.internal` always | none |
 * | `SIM_POS_ALLOWED_HOSTS` | comma-separated hosts a staging demo's simulated POS runs on; local hosts are always allowed; production refuses a `sim` instance outright | none |
 * | `CATALOGUE_IMPORT_DIR` | the folder the web app leaves an operator's uploaded test catalogue in (#895; the same volume as the web app's); without it no `catalogue-upload` job runs | unset |
 * | `SIM_POS_CONTROL_TOKEN` | the simulator's control token, sent when a test catalogue is loaded into it (#895) | unset |
 * | `ASSET_STORE`, `LOCAL_ASSET_DIR`, `R2_*` | where barsy photos go (see @restro/assets) | local in development |
 * | `REVEAL_SERVICE_TOKEN` | bearer token of the reveal endpoint (32+ characters); without it the endpoint is off | unset |
 * | `BILL_ID_KEY` | key of a reading's `rd_` and `bn_` ids (32+ characters, #74); without it no table reading runs | unset |
 * | `WORKER_POS_SYNC` | `off` registers no POS sync job even with the seal keys (end-to-end tests) | on |
 * | `WORKER_SEND` | `on` or `off`: the Send jobs (#77), which add sent orders to a POS | as `WORKER_POS_SYNC` |
 * | `TELEGRAM_BOT_TOKEN` | the alerts bot's token (#83); without it nothing goes to Telegram | unset |
 * | `TELEGRAM_TEAM_CHAT_ID` | the Restro team's Telegram chat; without it the team is not messaged | unset |
 * | `HEALTHCHECKS_PING_URL` | the https address pinged every minute (the outside watchdog) | unset |
 * | `RESEND_API_KEY`, `RECEIPT_FROM_ADDRESS` | the email service for the venue's electronic receipt ; RECEIPT_FROM_ADDRESS switches receipt emails on and needs the key; without it no receipt file is emailed (#186) | unset |
 * | `GUEST_EMAIL_FROM_ADDRESS` | the address every other guest email is sent from (a reservation's news, #576), under the venue's name; switches them on and needs `RESEND_API_KEY`; without it no guest is emailed and the worker warns once | unset |
 * | `GUEST_LINK_KEY`, `PUBLIC_BASE_URL` | the key of a guest's own booking link (#579, the web app's same value; 32+ characters) and the guest pages' https address; the key needs the address; without the key the guest emails carry no link | unset |
 * | `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | Web Push identity (all three, or none) | unset |
 */
export function loadConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  defaultWorkerId: () => string = hostname,
): WorkerConfig {
  const result = environmentSchema(defaultWorkerId).safeParse(env)
  if (!result.success) throw new ConfigError(result.error.issues.map(describeIssue))
  return result.data
}

/**
 * The sealing key pair, for the barsy sync jobs (S2-03b calls this when it registers them, so a
 * worker without the keys stops at start instead of failing on the first pull).
 */
export function requireSealKeys(config: WorkerConfig): SealKeys {
  if (config.seal === null) {
    throw new ConfigError([
      'SEAL_PRIVATE_KEY is not set. The worker needs SEAL_PUBLIC_KEY and SEAL_PRIVATE_KEY to ' +
        'open barsy credentials (generate a pair with pnpm keys:seal).',
    ])
  }
  return config.seal
}
