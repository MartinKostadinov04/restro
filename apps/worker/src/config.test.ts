import { generateSealKeyPair } from '@restro/core/seal-open'
import { describe, expect, it } from 'vitest'

import { ConfigError, DEFAULT_HEALTH_PORT, loadConfig, requireSealKeys } from './config'

const URL = 'postgres://restro_app:s3cret-pw@localhost:54329/restro'
/** What the alerts' settings are when none is set (#83). */
const NO_ALERTS = { telegramToken: null, teamChatId: null, healthchecksUrl: null, vapid: null }
/** A made-up bot token in the shape Telegram's BotFather gives. */
const BOT_TOKEN = `123456789:${'A'.repeat(35)}`
/** An obviously fake reveal token, long enough for the 32-character minimum. */
const REVEAL_TOKEN = `test-reveal-token-${'x'.repeat(24)}`

/** The lines of the error `loadConfig` throws for `env`. */
function problemsOf(env: Record<string, string | undefined>, defaultWorkerId?: () => string) {
  let error: unknown
  try {
    loadConfig(env, defaultWorkerId)
  } catch (caught) {
    error = caught
  }
  expect(error).toBeInstanceOf(ConfigError)
  const [heading, ...lines] = (error as Error).message.split('\n')
  expect(heading).toBe('Invalid worker configuration:')
  return lines.map((line) => line.replace(/^- /, ''))
}

describe('loadConfig', () => {
  it('applies the defaults', () => {
    expect(loadConfig({ DATABASE_URL: URL }, () => 'my-host')).toEqual({
      databaseUrl: URL,
      purgeDatabaseUrl: null,
      backup: null,
      workerId: 'my-host',
      healthPort: DEFAULT_HEALTH_PORT,
      logLevel: 'info',
      prettyLogs: true,
      seal: null,
      barsy: { env: 'development', allowedHostSuffixes: ['.barsyonline.com'], productionHosts: [] },
      sim: { env: 'development', allowHosts: [] },
      privateHosts: [],
      // Local files under the repository's .local/assets unless told otherwise.
      assets: { kind: 'local', dir: expect.stringMatching(/\.local[\\/]assets$/) },
      // And the publish store under .local/cdn.
      publish: { kind: 'local', dir: expect.stringMatching(/\.local[\\/]cdn$/) },
      revealToken: null,
      billIdKey: null,
      catalogueUpload: null,
      posSync: true,
      send: true,
      alerts: NO_ALERTS,
      receiptEmail: null,
      guestEmail: null,
      guestLink: null,
    })
    expect(DEFAULT_HEALTH_PORT).toBe(8081)
  })

  it('reads every setting', () => {
    expect(
      loadConfig({
        DATABASE_URL: ` ${URL} `,
        DATABASE_URL_PURGE: ' postgres://restro_purge:secret@localhost:5432/restro ',
        WORKER_ID: ' worker-a ',
        WORKER_HEALTH_PORT: '9090',
        LOG_LEVEL: 'DEBUG',
        NODE_ENV: 'production',
        ASSET_STORE: 'local',
        LOCAL_ASSET_DIR: '/data/assets',
        PUBLISH_STORE: 'local',
        LOCAL_PUBLISH_DIR: '/data/cdn',
        BARSY_ENV: ' Staging ',
        BARSY_ALLOWED_HOST_SUFFIXES: '.barsyonline.com, .barsy.test',
        BARSY_PRODUCTION_HOSTS: 'club.barsyonline.com,https://Other.barsyonline.com/',
        SIM_POS_ALLOWED_HOSTS: 'Demo.Restro.test, sim.staging.example',
        WORKER_PRIVATE_HOSTS: ' Worker , restro-worker ',
        REVEAL_SERVICE_TOKEN: ` ${REVEAL_TOKEN} `,
        BILL_ID_KEY: ` ${'k'.repeat(40)} `,
        WORKER_POS_SYNC: ' OFF ',
        WORKER_SEND: ' On ',
      }),
    ).toEqual({
      databaseUrl: URL,
      purgeDatabaseUrl: 'postgres://restro_purge:secret@localhost:5432/restro',
      backup: null,
      workerId: 'worker-a',
      healthPort: 9090,
      logLevel: 'debug',
      prettyLogs: false,
      seal: null,
      barsy: {
        env: 'staging',
        allowedHostSuffixes: ['.barsyonline.com', '.barsy.test'],
        productionHosts: ['club.barsyonline.com', 'other.barsyonline.com'],
      },
      // NODE_ENV is production here, so the simulated POS is refused whatever BARSY_ENV says.
      sim: { env: 'production', allowHosts: ['demo.restro.test', 'sim.staging.example'] },
      privateHosts: ['worker', 'restro-worker'],
      assets: { kind: 'local', dir: expect.stringMatching(/assets$/) },
      publish: { kind: 'local', dir: expect.stringMatching(/cdn$/) },
      revealToken: REVEAL_TOKEN,
      billIdKey: 'k'.repeat(40),
      catalogueUpload: null,
      posSync: false,
      send: true,
      alerts: NO_ALERTS,
      receiptEmail: null,
      guestEmail: null,
      guestLink: null,
    })
    // Unset, the Send follows the sync.
    expect(loadConfig({ DATABASE_URL: URL, WORKER_POS_SYNC: 'off' }).send).toBe(false)
  })

  it('reads the backup’s settings only where the backup role is set (ticket #320)', () => {
    // Without DATABASE_URL_BACKUP the store's variables are ignored, even wrong ones.
    expect(loadConfig({ DATABASE_URL: URL, BACKUP_STORE: 's3' }).backup).toBeNull()
    const backup = loadConfig({
      DATABASE_URL: URL,
      DATABASE_URL_BACKUP: ' postgres://restro_backup:pw-for-backup@localhost:54329/restro ',
      LOCAL_BACKUP_DIR: '/data/backups',
      PG_DUMP_PATH: ' /usr/lib/postgresql/17/bin/pg_dump ',
    }).backup
    expect(backup).toEqual({
      databaseUrl: 'postgres://restro_backup:pw-for-backup@localhost:54329/restro',
      store: { kind: 'local', dir: expect.stringMatching(/backups$/) },
      pgDumpPath: '/usr/lib/postgresql/17/bin/pg_dump',
    })
  })

  it('passes the dumps’ own key and endpoint through, and not the asset store’s', () => {
    const base = {
      DATABASE_URL: URL,
      DATABASE_URL_BACKUP: 'postgres://restro_backup:pw-for-backup@localhost:54329/restro',
      BACKUP_STORE: 'r2',
      R2_ACCOUNT_ID: '0123456789abcdef',
      R2_BACKUP_BUCKET: 'restro-backups-staging',
      PUBLISH_STORE: 'local',
      ASSET_STORE: 'local',
    }
    const backup = loadConfig({
      ...base,
      R2_BACKUP_ACCESS_KEY_ID: 'AKIABACKUPFAKE0',
      R2_BACKUP_SECRET_ACCESS_KEY: 'backup-not-a-real-secret',
    }).backup
    expect(backup?.store).toEqual({
      kind: 'r2',
      accessKeyId: 'AKIABACKUPFAKE0',
      secretAccessKey: 'backup-not-a-real-secret',
      bucket: 'restro-backups-staging',
      endpoint: 'https://0123456789abcdef.eu.r2.cloudflarestorage.com',
    })
    // The asset store's key does not stand in for the dumps' key.
    const lines = problemsOf({
      ...base,
      R2_ACCESS_KEY_ID: 'AKIAFAKEFAKEFAKE',
      R2_SECRET_ACCESS_KEY: 'not-a-real-secret-key',
    })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('R2_BACKUP_ACCESS_KEY_ID')
    expect(lines[0]).not.toContain('AKIAFAKEFAKEFAKE')
  })

  it('treats blank store settings, as compose passes them, as unset', () => {
    const blank = {
      DATABASE_URL: URL,
      DATABASE_URL_BACKUP: 'postgres://restro_backup:pw-for-backup@localhost:54329/restro',
      BACKUP_STORE: 'r2',
      R2_ACCOUNT_ID: '0123456789abcdef',
      R2_BACKUP_BUCKET: 'restro-backups-staging',
      R2_BACKUP_ACCESS_KEY_ID: 'AKIABACKUPFAKE0',
      R2_BACKUP_SECRET_ACCESS_KEY: 'backup-not-a-real-secret',
      R2_BACKUP_ENDPOINT: '',
      ASSET_STORE: 'local',
      PUBLISH_STORE: 'local',
      R2_ENDPOINT: '  ',
      LOCAL_ASSET_DIR: '',
      LOCAL_PUBLISH_DIR: '',
    }
    expect(loadConfig(blank).backup?.store).toMatchObject({
      kind: 'r2',
      endpoint: 'https://0123456789abcdef.eu.r2.cloudflarestorage.com',
    })
    const lines = problemsOf({ ...blank, R2_BACKUP_ENDPOINT: 'http://example.invalid' })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('R2_BACKUP_ENDPOINT')
    expect(lines[0]).not.toContain('example.invalid')
  })

  it('names the backup variables that are wrong, never their values', () => {
    const lines = problemsOf({
      DATABASE_URL: URL,
      DATABASE_URL_BACKUP: 'postgres://restro_backup:pw-for-backup@localhost/restro',
      NODE_ENV: 'production',
      ASSET_STORE: 'local',
      PUBLISH_STORE: 'local',
    })
    expect(lines).toEqual(['BACKUP_STORE must be set to "local" or "r2" in production.'])
    const wrong = problemsOf({
      DATABASE_URL: URL,
      DATABASE_URL_BACKUP: 'mysql://user:pw-for-backup@host/db',
    })
    expect(wrong).toEqual(['DATABASE_URL_BACKUP must be a postgres:// or postgresql:// URL.'])
  })

  it('reads the alerts’ settings (#83) and keeps the secrets out of the errors', () => {
    const vapid = {
      VAPID_PUBLIC_KEY: `B${'p'.repeat(86)}`,
      VAPID_PRIVATE_KEY: 'q'.repeat(43),
      VAPID_SUBJECT: 'mailto:ops@restro.example',
    }
    expect(
      loadConfig({
        DATABASE_URL: URL,
        TELEGRAM_BOT_TOKEN: ` ${BOT_TOKEN} `,
        TELEGRAM_TEAM_CHAT_ID: ' -1001234567890 ',
        HEALTHCHECKS_PING_URL: ' https://hc-ping.com/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee ',
        ...vapid,
      }).alerts,
    ).toEqual({
      telegramToken: BOT_TOKEN,
      teamChatId: '-1001234567890',
      healthchecksUrl: 'https://hc-ping.com/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      vapid: {
        publicKey: vapid.VAPID_PUBLIC_KEY,
        privateKey: vapid.VAPID_PRIVATE_KEY,
        subject: vapid.VAPID_SUBJECT,
      },
    })

    const lines = problemsOf({
      DATABASE_URL: URL,
      TELEGRAM_BOT_TOKEN: 'not-a-token-s3cret',
      TELEGRAM_TEAM_CHAT_ID: 'my-chat',
      HEALTHCHECKS_PING_URL: 'http://hc-ping.com/plain',
      VAPID_PUBLIC_KEY: vapid.VAPID_PUBLIC_KEY,
    })
    expect(lines.map((line) => line.split(' ')[0])).toEqual([
      'TELEGRAM_BOT_TOKEN',
      'TELEGRAM_TEAM_CHAT_ID',
      'HEALTHCHECKS_PING_URL',
      'VAPID_PRIVATE_KEY',
      'VAPID_SUBJECT',
    ])
    expect(lines.join('\n')).not.toMatch(/s3cret|my-chat|plain/)
  })

  it('reads no Web Push keys as off: unset or blank, nothing pushed, nothing refused (RR-86)', () => {
    expect(loadConfig({ DATABASE_URL: URL }).alerts?.vapid).toBeNull()
    expect(loadConfig({ DATABASE_URL: URL, VAPID_PUBLIC_KEY: '' }).alerts?.vapid).toBeNull()
  })

  it('reads the receipt email settings (#186): the address switches it on and needs the key, the key alone does not', () => {
    const key = `re_${'k'.repeat(30)}`
    const from = 'receipts@mail.restro.example'
    expect(
      loadConfig({
        DATABASE_URL: URL,
        RESEND_API_KEY: ` ${key} `,
        RECEIPT_FROM_ADDRESS: ` ${from} `,
      }).receiptEmail,
    ).toEqual({ apiKey: key, fromAddress: from })
    const names = (env: Record<string, string>) =>
      problemsOf({ DATABASE_URL: URL, ...env }).map((line) => line.split(' ')[0])
    // The key alone is the stack's email key for other mail: receipts stay off.
    expect(loadConfig({ DATABASE_URL: URL, RESEND_API_KEY: key }).receiptEmail).toBeNull()
    expect(names({ RECEIPT_FROM_ADDRESS: from })).toEqual(['RESEND_API_KEY'])
    const lines = problemsOf({
      DATABASE_URL: URL,
      RESEND_API_KEY: 'sk-s3cret-not-a-resend-key',
      RECEIPT_FROM_ADDRESS: 'not-an-address-s3cret',
    })
    expect(lines.map((line) => line.split(' ')[0])).toEqual([
      'RESEND_API_KEY',
      'RECEIPT_FROM_ADDRESS',
    ])
    expect(lines.join('\n')).not.toMatch(/s3cret/)
  })

  it('reads the guest email settings (#576): their own address switches them on and needs the key', () => {
    const key = `re_${'k'.repeat(30)}`
    const from = 'reservations@mail.restro.example'
    const config = loadConfig({
      DATABASE_URL: URL,
      RESEND_API_KEY: ` ${key} `,
      GUEST_EMAIL_FROM_ADDRESS: ` ${from} `,
    })
    expect(config.guestEmail).toEqual({ apiKey: key, fromAddress: from })
    // Each kind of email has its own address: one does not switch the other on.
    expect(config.receiptEmail).toBeNull()
    expect(
      loadConfig({ DATABASE_URL: URL, RESEND_API_KEY: key, RECEIPT_FROM_ADDRESS: from }).guestEmail,
    ).toBeNull()
    expect(loadConfig({ DATABASE_URL: URL, GUEST_EMAIL_FROM_ADDRESS: ' ' }).guestEmail).toBeNull()
    const lines = problemsOf({ DATABASE_URL: URL, GUEST_EMAIL_FROM_ADDRESS: from })
    expect(lines.map((line) => line.split(' ')[0])).toEqual(['RESEND_API_KEY'])
    expect(lines.join('\n')).toMatch(/GUEST_EMAIL_FROM_ADDRESS/)
    const bad = problemsOf({
      DATABASE_URL: URL,
      RESEND_API_KEY: key,
      GUEST_EMAIL_FROM_ADDRESS: 'not-an-address-s3cret',
    })
    expect(bad.map((line) => line.split(' ')[0])).toEqual(['GUEST_EMAIL_FROM_ADDRESS'])
    expect(bad.join('\n')).not.toMatch(/s3cret/)
  })

  it('reads the guest link (#579): the key needs the guest pages’ address, and is never echoed', () => {
    const key = `s3cret${'k'.repeat(30)}`
    const config = loadConfig({
      DATABASE_URL: URL,
      GUEST_LINK_KEY: ` ${key} `,
      PUBLIC_BASE_URL: 'https://menu.restro.example/',
    })
    expect(config.guestLink).toEqual({ key, baseUrl: 'https://menu.restro.example' })
    expect(loadConfig({ DATABASE_URL: URL, PUBLIC_BASE_URL: 'https://x.example' }).guestLink).toBe(
      null,
    )
    const missing = problemsOf({ DATABASE_URL: URL, GUEST_LINK_KEY: key })
    expect(missing.map((line) => line.split(' ')[0])).toEqual(['PUBLIC_BASE_URL'])
    const short = problemsOf({
      DATABASE_URL: URL,
      GUEST_LINK_KEY: 's3cret-short',
      PUBLIC_BASE_URL: 'http://menu.example',
    })
    expect(short.map((line) => line.split(' ')[0])).toEqual(['GUEST_LINK_KEY', 'PUBLIC_BASE_URL'])
    expect([...missing, ...short].join('\n')).not.toMatch(/s3cret/)
    // The local network's plain http, as the QR codes have it (.env.example).
    expect(
      loadConfig({
        DATABASE_URL: URL,
        GUEST_LINK_KEY: key,
        PUBLIC_BASE_URL: 'http://192.168.1.20:3000',
      }).guestLink,
    ).toEqual({ key, baseUrl: 'http://192.168.1.20:3000' })
  })

  it('refuses the simulated POS in production, by NODE_ENV or by BARSY_ENV, and nowhere else', () => {
    const stores = {
      ASSET_STORE: 'local',
      LOCAL_ASSET_DIR: '/data/assets',
      PUBLISH_STORE: 'local',
      LOCAL_PUBLISH_DIR: '/data/cdn',
    }
    expect(loadConfig({ DATABASE_URL: URL, NODE_ENV: 'production', ...stores }).sim.env).toBe(
      'production',
    )
    expect(loadConfig({ DATABASE_URL: URL, BARSY_ENV: 'production' }).sim.env).toBe('production')
    expect(loadConfig({ DATABASE_URL: URL, BARSY_ENV: 'staging' }).sim.env).toBe('staging')
    expect(loadConfig({ DATABASE_URL: URL, BARSY_ENV: 'test' }).sim.env).toBe('test')
    expect(loadConfig({ DATABASE_URL: URL }).sim).toEqual({ env: 'development', allowHosts: [] })
  })

  it('takes test catalogues only with an import folder, and the control token when set (#895)', () => {
    expect(loadConfig({ DATABASE_URL: URL, SIM_POS_CONTROL_TOKEN: 'tok' }).catalogueUpload).toBe(
      null,
    )
    expect(
      loadConfig({ DATABASE_URL: URL, CATALOGUE_IMPORT_DIR: ' /data/imports ' }).catalogueUpload,
    ).toEqual({ importDir: '/data/imports', controlToken: null })
    expect(
      loadConfig({
        DATABASE_URL: URL,
        CATALOGUE_IMPORT_DIR: '/data/imports',
        SIM_POS_CONTROL_TOKEN: ' tok ',
      }).catalogueUpload,
    ).toEqual({ importDir: '/data/imports', controlToken: 'tok' })
  })

  it('refuses a short reveal token or bill-id key and an unknown WORKER_POS_SYNC, without repeating them', () => {
    const lines = problemsOf({
      DATABASE_URL: URL,
      REVEAL_SERVICE_TOKEN: 'short-token',
      BILL_ID_KEY: 'short-key',
      WORKER_POS_SYNC: 'sometimes',
    })
    expect(lines.map((line) => line.split(' ')[0])).toEqual([
      'REVEAL_SERVICE_TOKEN',
      'BILL_ID_KEY',
      'WORKER_POS_SYNC',
    ])
    expect(lines.join('\n')).not.toMatch(/short-token|short-key|sometimes/)
  })

  it('refuses unusable barsy and asset settings by name, without repeating the values', () => {
    expect(problemsOf({ DATABASE_URL: URL, BARSY_ENV: 'live' })).toEqual([
      'BARSY_ENV must be one of: development, test, staging, production.',
    ])
    const problems = problemsOf({
      DATABASE_URL: URL,
      BARSY_ALLOWED_HOST_SUFFIXES: 'barsyonline.com',
      BARSY_PRODUCTION_HOSTS: 'http://club.example/path?token=s3cret',
    })
    expect(problems).toEqual([
      'BARSY_ALLOWED_HOST_SUFFIXES must be a comma-separated list of host suffixes that start with a dot, e.g. .barsyonline.com.',
      'BARSY_PRODUCTION_HOSTS must be a comma-separated list of bare host names (no scheme, port or path).',
    ])
    expect(problems.join('\n')).not.toContain('s3cret')
  })

  it('production needs an asset store, and R2 needs its settings', () => {
    expect(problemsOf({ DATABASE_URL: URL, NODE_ENV: 'production' })).toEqual([
      'ASSET_STORE must be set to "local" or "r2" in production.',
    ])
    const r2 = problemsOf({ DATABASE_URL: URL, ASSET_STORE: 'r2', R2_BUCKET: 'bucket-secret-name' })
    expect(r2).toHaveLength(1)
    expect(r2[0]).toContain('R2_ACCOUNT_ID')
    expect(r2[0]).not.toContain('bucket-secret-name')
  })

  it('production needs a publish store too, and R2 needs its public bucket', () => {
    expect(problemsOf({ DATABASE_URL: URL, NODE_ENV: 'production', ASSET_STORE: 'local' })).toEqual(
      ['PUBLISH_STORE must be set to "local" or "r2" in production.'],
    )
    const r2 = problemsOf({
      DATABASE_URL: URL,
      PUBLISH_STORE: 'r2',
      R2_ACCOUNT_ID: '0123456789abcdef',
      R2_ACCESS_KEY_ID: 'AKIAFAKEFAKEFAKE',
      R2_SECRET_ACCESS_KEY: 'not-a-real-secret-key',
    })
    expect(r2).toHaveLength(1)
    expect(r2[0]).toContain('R2_PUBLIC_BUCKET')
    expect(r2[0]).not.toContain('AKIAFAKEFAKEFAKE')
  })

  it('accepts postgresql:// too', () => {
    expect(() => loadConfig({ DATABASE_URL: 'postgresql://u:p@h/db' })).not.toThrow()
  })

  it('treats blank optional settings as unset', () => {
    expect(
      loadConfig(
        { DATABASE_URL: URL, WORKER_ID: '  ', WORKER_HEALTH_PORT: '', LOG_LEVEL: ' ' },
        () => 'my-host',
      ),
    ).toMatchObject({ workerId: 'my-host', healthPort: DEFAULT_HEALTH_PORT, logLevel: 'info' })
  })

  it('reads WORKER_PRIVATE_HOSTS as exact single-label names, and refuses anything with a dot, scheme or port', () => {
    expect(loadConfig({ DATABASE_URL: URL, WORKER_PRIVATE_HOSTS: 'worker' }).privateHosts).toEqual([
      'worker',
    ])
    expect(loadConfig({ DATABASE_URL: URL, WORKER_PRIVATE_HOSTS: ' ' }).privateHosts).toEqual([])
    for (const value of [
      'worker.example.com',
      'restro.synexcloud.com',
      'worker:8081',
      'http://worker',
      'worker,-bad',
      'wor ker',
      'worker.',
    ]) {
      expect(problemsOf({ DATABASE_URL: URL, WORKER_PRIVATE_HOSTS: value })).toEqual([
        'WORKER_PRIVATE_HOSTS must be a comma-separated list of single-label host names, such as a Docker Compose service name (no dot, scheme or port).',
      ])
    }
  })

  it('logs JSON on staging and production by the environment label, without NODE_ENV=production', () => {
    // A staging worker runs without NODE_ENV=production (that would refuse the simulated POS), so
    // its label switches the logs to JSON: pino-pretty is a dev dependency, not in the image.
    const staging = loadConfig({ DATABASE_URL: URL, BARSY_ENV: 'staging' })
    expect(staging.prettyLogs).toBe(false)
    expect(staging.sim.env).toBe('staging')
    expect(loadConfig({ DATABASE_URL: URL, BARSY_ENV: 'production' }).prettyLogs).toBe(false)
    expect(loadConfig({ DATABASE_URL: URL, BARSY_ENV: 'development' }).prettyLogs).toBe(true)
    expect(loadConfig({ DATABASE_URL: URL, BARSY_ENV: 'test' }).prettyLogs).toBe(true)
  })

  it('ignores variables it does not know, and any NODE_ENV but production means pretty logs', () => {
    const base = { DATABASE_URL: URL, SOMETHING_ELSE: 'x' }
    expect(loadConfig(base).prettyLogs).toBe(true)
    expect(loadConfig({ ...base, NODE_ENV: 'development' }).prettyLogs).toBe(true)
    expect(loadConfig({ ...base, NODE_ENV: 'test' }).prettyLogs).toBe(true)
    expect(
      loadConfig({
        ...base,
        NODE_ENV: 'production',
        ASSET_STORE: 'local',
        PUBLISH_STORE: 'local',
      }).prettyLogs,
    ).toBe(false)
  })

  it('names every problem and never repeats the connection string', () => {
    const bad = 'mysql://restro_app:s3cret-pw@localhost/restro'
    const problems = problemsOf({
      DATABASE_URL: bad,
      WORKER_HEALTH_PORT: '70000',
      LOG_LEVEL: 'loud',
    })
    expect(problems).toEqual([
      'DATABASE_URL must be a postgres:// or postgresql:// URL.',
      'WORKER_HEALTH_PORT must be a whole number from 1 to 65535.',
      'LOG_LEVEL must be one of: fatal, error, warn, info, debug, trace, silent.',
    ])
    expect(problems.join('\n')).not.toContain('s3cret-pw')
  })

  it('requires DATABASE_URL, with one problem line whether it is missing or blank', () => {
    const expected = [
      'DATABASE_URL is not set. It is the connection string of the app role restro_app ' +
        '(local: see .env.example).',
    ]
    expect(problemsOf({})).toEqual(expected)
    expect(problemsOf({ DATABASE_URL: '' })).toEqual(expected)
    expect(problemsOf({ DATABASE_URL: '   ' })).toEqual(expected)
  })

  it('reports problems in several variables at once', () => {
    const problems = problemsOf({ WORKER_ID: 'x'.repeat(129), WORKER_HEALTH_PORT: 'abc' })
    expect(problems.map((line) => line.split(' ')[0])).toEqual([
      'DATABASE_URL',
      'WORKER_ID',
      'WORKER_HEALTH_PORT',
    ])
  })

  it.each(['0', '-1', '80.5', 'abc', '65536', '1e3', '0x50', '9'.repeat(400)])(
    'rejects WORKER_HEALTH_PORT=%s',
    (port) => {
      expect(problemsOf({ DATABASE_URL: URL, WORKER_HEALTH_PORT: port })).toEqual([
        'WORKER_HEALTH_PORT must be a whole number from 1 to 65535.',
      ])
    },
  )

  it.each(['1', '8081', '65535', ' 443 '])('accepts WORKER_HEALTH_PORT=%s', (port) => {
    expect(loadConfig({ DATABASE_URL: URL, WORKER_HEALTH_PORT: port }).healthPort).toBe(
      Number(port),
    )
  })

  it.each(['FATAL', 'Error', ' warn ', 'silent'])('accepts LOG_LEVEL=%s', (level) => {
    expect(loadConfig({ DATABASE_URL: URL, LOG_LEVEL: level }).logLevel).toBe(
      level.trim().toLowerCase(),
    )
  })

  it('rejects an over-long WORKER_ID without repeating it', () => {
    const id = `id-${'x'.repeat(129)}`
    const problems = problemsOf({ DATABASE_URL: URL, WORKER_ID: id })
    expect(problems).toEqual(['WORKER_ID must be 1 to 128 characters.'])
    expect(problems.join('\n')).not.toContain(id)
  })

  it('rejects a default worker id that is empty or too long', () => {
    expect(problemsOf({ DATABASE_URL: URL }, () => '')).toEqual([
      'WORKER_ID must be 1 to 128 characters.',
    ])
    expect(problemsOf({ DATABASE_URL: URL }, () => 'h'.repeat(129))).toEqual([
      'WORKER_ID must be 1 to 128 characters.',
    ])
  })

  it('does not ask for the default worker id when WORKER_ID is set', () => {
    const config = loadConfig({ DATABASE_URL: URL, WORKER_ID: 'w1' }, () => {
      throw new Error('should not be called')
    })
    expect(config.workerId).toBe('w1')
  })

  describe('SEAL_PUBLIC_KEY and SEAL_PRIVATE_KEY', () => {
    const keys = generateSealKeyPair()
    const other = generateSealKeyPair()
    const base = { DATABASE_URL: URL }

    it('reads the pair as KeyObjects that belong together', () => {
      const config = loadConfig({
        ...base,
        SEAL_PUBLIC_KEY: ` ${keys.publicKey} `,
        SEAL_PRIVATE_KEY: keys.privateKey,
      })
      expect(config.seal?.publicKey.type).toBe('public')
      expect(config.seal?.privateKey.type).toBe('private')
      expect(config.seal?.privateKey.asymmetricKeyType).toBe('x25519')
      expect(requireSealKeys(config)).toBe(config.seal)
      // Logging the config can never print the private key.
      expect(JSON.stringify(config)).not.toContain(keys.privateKey)
    })

    it('is optional until the sync jobs need it (requireSealKeys)', () => {
      const config = loadConfig({ ...base, SEAL_PUBLIC_KEY: '', SEAL_PRIVATE_KEY: '  ' })
      expect(config.seal).toBeNull()
      expect(() => requireSealKeys(config)).toThrow(ConfigError)
      expect(() => requireSealKeys(config)).toThrow(/SEAL_PRIVATE_KEY is not set/)
    })

    it('needs both halves, of one pair, in the right formats, and never repeats a key', () => {
      expect(problemsOf({ ...base, SEAL_PUBLIC_KEY: keys.publicKey })).toEqual([
        'SEAL_PRIVATE_KEY is not set. It goes with SEAL_PUBLIC_KEY (pnpm keys:seal).',
      ])
      expect(problemsOf({ ...base, SEAL_PRIVATE_KEY: keys.privateKey })).toEqual([
        'SEAL_PUBLIC_KEY is not set. It goes with SEAL_PRIVATE_KEY (pnpm keys:seal).',
      ])
      const mismatched = problemsOf({
        ...base,
        SEAL_PUBLIC_KEY: keys.publicKey,
        SEAL_PRIVATE_KEY: other.privateKey,
      })
      expect(mismatched).toEqual(['SEAL_PRIVATE_KEY is not the private half of SEAL_PUBLIC_KEY.'])
      const swapped = problemsOf({
        ...base,
        SEAL_PUBLIC_KEY: keys.privateKey,
        SEAL_PRIVATE_KEY: keys.publicKey,
      })
      expect(swapped.map((line) => line.split(' ')[0])).toEqual([
        'SEAL_PUBLIC_KEY',
        'SEAL_PRIVATE_KEY',
      ])
      for (const line of [...mismatched, ...swapped]) {
        for (const key of [keys.publicKey, keys.privateKey, other.privateKey]) {
          expect(line).not.toContain(key)
        }
      }
    })
  })

  it('never repeats a value in its messages, whatever the variable', () => {
    const secret = 's3cret-value'
    const lines = problemsOf({
      DATABASE_URL: `mysql://u:${secret}@h/db`,
      WORKER_ID: secret.repeat(20),
      WORKER_HEALTH_PORT: secret,
      LOG_LEVEL: secret,
      SEAL_PUBLIC_KEY: secret,
      SEAL_PRIVATE_KEY: secret,
    })
    expect(lines).toHaveLength(6)
    expect(lines.join('\n')).not.toContain(secret)
  })
})
