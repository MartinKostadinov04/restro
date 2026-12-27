import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

// Staging's database publishes no port, and each service is given only its own settings (D216). This
// test reads docker-compose.staging.yml as it stands and fails when the database publishes a port or
// joins another network, when a service is handed a setting it must not hold, or when a secret is new
// and not yet placed in every service. Guardrails only tighten (D67): a new line here means a service
// gets less, never more.

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const text = readFileSync(join(repoRoot, 'docker-compose.staging.yml'), 'utf8')

type Yaml = string | Yaml[] | { [key: string]: Yaml }

/**
 * Reads the part of YAML the Compose file uses: maps, lists and one-line values, indented by two
 * spaces. Anything else (an anchor, a merge, a folded text, a tab) fails the test instead of being
 * passed over, so the file cannot say something this test does not see.
 */
function readYaml(source: string): Yaml {
  const lines = source
    .split('\n')
    .filter((line) => line.trim() !== '' && !line.trimStart().startsWith('#'))
    .map((line) => ({ indent: line.length - line.trimStart().length, words: line.trim() }))
  let at = 0

  const scalar = (words: string): Yaml => {
    if (/^[&*|>!{%@`]/.test(words) || words.includes(' #')) throw new Error(`Not read: ${words}`)
    const quoted = /^'([^']*)'$/.exec(words) ?? /^"([^"\\]*)"$/.exec(words)
    if (quoted) return quoted[1] ?? ''
    const list = /^\[([^[\]'"]*)\]$/.exec(words)
    if (list) return (list[1] ?? '').split(',').map((item) => item.trim())
    if (/^['"[]/.test(words)) throw new Error(`Not read: ${words}`)
    return words
  }

  const block = (indent: number): Yaml => {
    const first = lines[at]
    if (first?.indent !== indent) throw new Error(`Unexpected indent: ${first?.words ?? 'the end'}`)
    if (first.words.startsWith('- ')) {
      const items: Yaml[] = []
      for (let line = lines[at]; line?.indent === indent; line = lines[at]) {
        if (!line.words.startsWith('- ')) throw new Error(`Not read: ${line.words}`)
        at += 1
        items.push(scalar(line.words.slice(2)))
      }
      return items
    }
    const map: { [key: string]: Yaml } = {}
    for (let line = lines[at]; line?.indent === indent; line = lines[at]) {
      const pair = /^([\w.-]+):(?: +(.+))?$/.exec(line.words)
      const key = pair?.[1]
      if (!pair || key === undefined) throw new Error(`Not read: ${line.words}`)
      if (Object.hasOwn(map, key)) throw new Error(`Said twice: ${key}`)
      at += 1
      const next = lines[at]
      if (pair[2] !== undefined) map[key] = scalar(pair[2])
      else map[key] = next && next.indent > indent ? block(next.indent) : ''
    }
    return map
  }

  const whole = block(0)
  if (at !== lines.length) throw new Error(`Not read: ${lines[at]?.words ?? ''}`)
  return whole
}

function map(value: Yaml | undefined): { [key: string]: Yaml } {
  if (value === undefined || typeof value === 'string' || Array.isArray(value)) {
    throw new Error('A map was expected.')
  }
  return value
}

const compose = map(readYaml(text))
const services = map(compose['services'])
const service = (name: string) => map(services[name])

/** What a service holds in place of a setting it must not have. */
const NONE = 'not-for-this-service'

const LOGIN = (role: string, password: string) =>
  `postgres://${role}:\${${password}:?}@restro-db:5432/restro`
const APP = LOGIN('restro_app', 'DATABASE_APP_PASSWORD')
const PURGE = LOGIN('restro_purge', 'DATABASE_PURGE_PASSWORD')
const BACKUP = LOGIN('restro_backup', 'DATABASE_BACKUP_PASSWORD')

/** Every database setting a service names, with its exact value. */
const DATABASE_SETTINGS: Record<string, Record<string, string>> = {
  web: {
    DATABASE_URL: APP,
    DATABASE_URL_OWNER: NONE,
    DATABASE_URL_PURGE: NONE,
    DATABASE_URL_BACKUP: NONE,
    DATABASE_SUPERUSER_PASSWORD: NONE,
    DATABASE_OWNER_PASSWORD: NONE,
    DATABASE_PURGE_PASSWORD: NONE,
    DATABASE_BACKUP_PASSWORD: NONE,
    DATABASE_COPY_FROM: NONE,
  },
  worker: {
    DATABASE_URL: APP,
    DATABASE_URL_OWNER: NONE,
    DATABASE_URL_PURGE: PURGE,
    DATABASE_URL_BACKUP: BACKUP,
    DATABASE_SUPERUSER_PASSWORD: NONE,
    DATABASE_OWNER_PASSWORD: NONE,
    DATABASE_COPY_FROM: NONE,
  },
  'sim-pos': {
    DATABASE_URL: NONE,
    DATABASE_URL_OWNER: NONE,
    DATABASE_URL_PURGE: NONE,
    DATABASE_URL_BACKUP: NONE,
    DATABASE_SUPERUSER_PASSWORD: NONE,
    DATABASE_OWNER_PASSWORD: NONE,
    DATABASE_APP_PASSWORD: NONE,
    DATABASE_PURGE_PASSWORD: NONE,
    DATABASE_BACKUP_PASSWORD: NONE,
    DATABASE_COPY_FROM: NONE,
  },
  database: {
    POSTGRES_USER: 'postgres',
    POSTGRES_PASSWORD: '${DATABASE_SUPERUSER_PASSWORD:?}',
    DATABASE_OWNER_PASSWORD: '${DATABASE_OWNER_PASSWORD:?}',
    POSTGRES_INITDB_ARGS:
      '--encoding=UTF8 --locale=C --locale-provider=builtin --builtin-locale=C.UTF-8',
    DATABASE_APP_PASSWORD: NONE,
    DATABASE_PURGE_PASSWORD: NONE,
    DATABASE_BACKUP_PASSWORD: NONE,
    DATABASE_URL: NONE,
    DATABASE_URL_OWNER: NONE,
    DATABASE_URL_PURGE: NONE,
    DATABASE_URL_BACKUP: NONE,
    DATABASE_COPY_FROM: NONE,
  },
  'database-update': {
    DATABASE_URL_OWNER: LOGIN('restro_owner', 'DATABASE_OWNER_PASSWORD'),
    DATABASE_SUPERUSER_PASSWORD: NONE,
    DATABASE_URL: NONE,
    DATABASE_URL_PURGE: NONE,
    DATABASE_URL_BACKUP: NONE,
    DATABASE_APP_PASSWORD: '${DATABASE_APP_PASSWORD:?}',
    DATABASE_PURGE_PASSWORD: '${DATABASE_PURGE_PASSWORD:?}',
    DATABASE_BACKUP_PASSWORD: '${DATABASE_BACKUP_PASSWORD:?}',
    DATABASE_APP_PASSWORD_ROTATE: '${DATABASE_APP_PASSWORD_ROTATE:-}',
    DATABASE_PURGE_PASSWORD_ROTATE: '${DATABASE_PURGE_PASSWORD_ROTATE:-}',
    DATABASE_BACKUP_PASSWORD_ROTATE: '${DATABASE_BACKUP_PASSWORD_ROTATE:-}',
    DATABASE_COPY_FROM: '${DATABASE_COPY_FROM:-}',
    DATABASE_START_EMPTY: '${DATABASE_START_EMPTY:-}',
  },
}

const ABOUT_THE_DATABASE = /DATABASE|POSTGRES|^PG/

/**
 * The variables of the file that are no secret: public values, addresses, names and switches. Every
 * other variable is a secret, so a new one fails the tests below until somebody places it.
 */
const NOT_SECRET = [
  // Carried to every phone, or the public half of a pair.
  'NEXT_PUBLIC_CDN_BASE_URL',
  'NEXT_PUBLIC_TURNSTILE_SITE_KEY',
  'NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY',
  'SEAL_PUBLIC_KEY',
  'VAPID_PUBLIC_KEY',
  // A public certificate. docker/start.sh stops a container that is given anything else under it.
  'SUPABASE_CA_CERT',
  // Addresses.
  'BETTER_AUTH_URL',
  'PUBLIC_BASE_URL',
  'BOOKING_FRAME_ANCESTORS',
  'BARSY_PRODUCTION_HOSTS',
  'VAPID_SUBJECT',
  'SUPPORT_EMAIL',
  'RECEIPT_FROM_ADDRESS',
  'GUEST_EMAIL_FROM_ADDRESS',
  'R2_BACKUP_ENDPOINT',
  // Names that open nothing without the key beside them.
  'TELEGRAM_TEAM_CHAT_ID',
  'R2_ACCOUNT_ID',
  'R2_BACKUP_BUCKET',
  // Switches.
  'BACKUP_STORE',
  'SIM_POS_SCENARIO',
  'DATABASE_START_EMPTY',
  'DATABASE_APP_PASSWORD_ROTATE',
  'DATABASE_PURGE_PASSWORD_ROTATE',
  'DATABASE_BACKUP_PASSWORD_ROTATE',
]

/** The secrets each service reads, and so keeps. Every other secret is masked in it. */
const KEEPS: Record<string, string[]> = {
  web: [
    'DATABASE_APP_PASSWORD',
    'BETTER_AUTH_SECRET',
    'REVEAL_SERVICE_TOKEN',
    'STAFF_PIN_PEPPER',
    'GUEST_PASS_KEY',
    'TURNSTILE_SECRET_KEY',
    'STRIPE_NOTICE_SECRET',
    'GUEST_LINK_KEY',
    'MUSIC_SEARCH_API_KEY',
  ],
  worker: [
    'DATABASE_APP_PASSWORD',
    'DATABASE_PURGE_PASSWORD',
    'DATABASE_BACKUP_PASSWORD',
    'SEAL_PRIVATE_KEY',
    'REVEAL_SERVICE_TOKEN',
    'BILL_ID_KEY',
    'STRIPE_SECRET_KEY',
    'STRIPE_REFUND_KEY',
    'TELEGRAM_BOT_TOKEN',
    'HEALTHCHECKS_PING_URL',
    'VAPID_PRIVATE_KEY',
    'RESEND_API_KEY',
    'GUEST_LINK_KEY',
    'MUSIC_SEARCH_API_KEY',
    'R2_BACKUP_ACCESS_KEY_ID',
    'R2_BACKUP_SECRET_ACCESS_KEY',
    'SIM_POS_CONTROL_TOKEN',
  ],
  'sim-pos': ['SIM_POS_CONTROL_TOKEN'],
  // The superuser's password, under the Postgres image's own name for it.
  database: ['DATABASE_SUPERUSER_PASSWORD', 'DATABASE_OWNER_PASSWORD'],
  'database-update': [
    'DATABASE_OWNER_PASSWORD',
    'DATABASE_APP_PASSWORD',
    'DATABASE_PURGE_PASSWORD',
    'DATABASE_BACKUP_PASSWORD',
    'DATABASE_COPY_FROM',
  ],
}

/** The variables a text of the file reads: `${NAME…}`. */
const variables = (words: string) =>
  new Set([...words.matchAll(/\$\{?(\w+)/g)].map((match) => match[1] ?? ''))
const READ = variables(text.replace(/^ *#.*$/gm, ''))
const SECRETS = [...READ].filter((name) => !NOT_SECRET.includes(name)).sort()

describe('the staging Compose file (D216)', () => {
  it('has the five services this test knows', () => {
    expect(Object.keys(services).sort()).toEqual(Object.keys(DATABASE_SETTINGS).sort())
    expect(Object.keys(services).sort()).toEqual(Object.keys(KEEPS).sort())
  })

  it.each(Object.keys(DATABASE_SETTINGS))(
    'publishes no port of %s and shares no network',
    (name) => {
      for (const key of [
        'ports',
        'network_mode',
        'extends',
        'env_file',
        'secrets',
        'links',
        'pid',
      ]) {
        expect(service(name), key).not.toHaveProperty(key)
      }
    },
  )

  it('gives the database one network of its own, which the simulated POS is not put on', () => {
    expect(map(compose['networks'])).toEqual({ database: { internal: 'true' } })
    expect(service('database')['networks']).toEqual({ database: { aliases: ['restro-db'] } })
    for (const name of ['web', 'worker', 'database-update']) {
      expect(service(name)['networks'], name).toEqual(['default', 'database'])
    }
    expect(service('sim-pos')).not.toHaveProperty('networks')
    expect(service('database')['command']).toContain('listen_addresses=restro-db')
    expect(service('database')['command']).toContain('hba_file=/etc/restro/pg_hba.conf')
  })

  it.each(Object.entries(DATABASE_SETTINGS))(
    'hands %s its own database settings only',
    (name, expected) => {
      const environment = map(service(name)['environment'])
      const named = Object.fromEntries(
        Object.entries(environment).filter(
          ([key, value]) => ABOUT_THE_DATABASE.test(key) || ABOUT_THE_DATABASE.test(String(value)),
        ),
      )
      expect(named).toEqual(expected)
    },
  )

  it('calls nothing public that is named like a secret, and nothing that is gone', () => {
    expect(NOT_SECRET.filter((name) => !READ.has(name))).toEqual([])
    expect(
      NOT_SECRET.filter((name) =>
        /SECRET|PRIVATE|TOKEN|PASSWORD$|^(?!.*PUBLI[CS]).*KEY/.test(name),
      ),
    ).toEqual([])
  })

  it.each(Object.entries(KEEPS))(
    'gives %s its own secrets and masks every other',
    (name, keeps) => {
      const environment = map(service(name)['environment'])
      const reads = variables(Object.values(environment).join('\n'))
      // A secret is placed when the service reads it, or holds the mask under its name.
      const placed = SECRETS.map((secret) => [
        secret,
        environment[secret] === NONE ? 'masked' : reads.has(secret) ? 'kept' : 'not placed',
      ])
      expect(Object.fromEntries(placed)).toEqual(
        Object.fromEntries(
          SECRETS.map((secret) => [secret, keeps.includes(secret) ? 'kept' : 'masked']),
        ),
      )
      // Masked under its own name and read under another is still read.
      expect([...reads].filter((read) => SECRETS.includes(read)).sort()).toEqual([...keeps].sort())
    },
  )

  it('reads a secret in a service’s environment only, never in a build', () => {
    for (const name of Object.keys(services)) {
      const { environment: _, ...rest } = service(name)
      const read = variables(JSON.stringify(rest))
      expect(
        [...read].filter((variable) => SECRETS.includes(variable)),
        name,
      ).toEqual([])
    }
  })

  it('starts web and worker only after the database step has succeeded', () => {
    for (const name of ['web', 'worker']) {
      expect(map(service(name)['depends_on']), name).toMatchObject({
        database: { condition: 'service_healthy' },
        'database-update': { condition: 'service_completed_successfully' },
      })
    }
    expect(service('database-update')['restart']).toBe('no')
    expect(service('database-update')).not.toHaveProperty('command')
    expect(service('database')['restart']).toBe('unless-stopped')
    expect(service('database')['volumes']).toEqual(['restro-database:/var/lib/postgresql/data'])
  })

  it('never fills the demo club by itself', () => {
    expect(text).not.toContain('RESTRO_DEMO_TARGET')
    expect(text).not.toContain('restro-demo-club')
    expect(text).not.toContain('seed-demo')
  })

  it('has every setting it reads in .env.example, and no value there for a new secret', () => {
    const example = readFileSync(join(repoRoot, '.env.example'), 'utf8')
    expect([...READ].filter((name) => !new RegExp(`^#? ?${name}=`, 'm').test(example))).toEqual([])
    for (const name of [
      'DATABASE_SUPERUSER_PASSWORD',
      'DATABASE_OWNER_PASSWORD',
      'DATABASE_COPY_FROM',
    ]) {
      expect(example, name).toMatch(new RegExp(`^# ${name}=$`, 'm'))
    }
  })

  it('lets the superuser in from inside its own container only', () => {
    const rules = readFileSync(join(repoRoot, 'docker/database/pg_hba.conf'), 'utf8')
      .split('\n')
      .filter((line) => line !== '' && !line.startsWith('#'))
      .map((line) => line.split(/\s+/).join(' '))
    expect(rules).toEqual([
      'local all all trust',
      'host all restro_owner samenet scram-sha-256',
      'host restro restro_app,restro_purge,restro_backup samenet scram-sha-256',
    ])
  })
})
