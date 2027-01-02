// The write-target guard (D122 §9; spec #64 Implementation Decisions 3; ticket #66). Two write
// paths share the write side of the db package (`db-write-only-from-core-write-paths`): `apply()`
// in core/apply writes the menu side, `applyService()` in core/service the service side. This
// static check pins which tables each one may name, so neither drifts into the other's tables.
// Only tightens (D67): a new target for core/service is added to SERVICE_WRITE_TARGETS by the
// ticket that writes it, and never a menu-side table.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const srcRoot = fileURLToPath(new URL('.', import.meta.url))
const applyRoot = join(srcRoot, 'apply')
const serviceRoot = join(srcRoot, 'service')
const eventsRoot = join(srcRoot, 'events')

/**
 * The service side: the Drizzle exports and Postgres names of the tables only `applyService`
 * writes (migrations 0028 and 0030). `tables.code_generation` belongs here too (see below).
 */
const SERVICE_TABLES: Readonly<Record<string, string>> = {
  sittings: 'sittings',
  tableOrders: 'table_orders',
  sentOrders: 'sent_orders',
  sentOrderNotes: 'sent_order_notes',
  locks: 'locks',
  billReadings: 'bill_readings',
  logEntries: 'log_entries',
  waiterCalls: 'waiter_calls',
  alerts: 'alerts',
  pauses: 'pauses',
  serviceDays: 'service_days',
  staffMembers: 'staff_members',
  venueRoles: 'venue_roles',
  staffAssignments: 'staff_assignments',
  roles: 'roles',
  roleAssignments: 'role_assignments',
  sharedDevices: 'shared_devices',
  devicePairingCodes: 'device_pairing_codes',
  personPhones: 'person_phones',
  personPhoneCodes: 'person_phone_codes',
  pushSubscriptions: 'push_subscriptions',
  operators: 'operators',
  // Paying (D127, #104): no code writes them yet; the tickets that do add them to
  // SERVICE_WRITE_TARGETS.
  payments: 'payments',
  paymentLines: 'payment_lines',
  paymentHolds: 'payment_holds',
  paymentSteps: 'payment_steps',
  paymentRefunds: 'payment_refunds',
  paymentAccounts: 'payment_accounts',
  providerNotices: 'provider_notices',
  // Reservations (#323): the plan and its spots, the venue's spot kinds, the reservations and the
  // spots they hold, the guest records and the private notes about them, the venue's reservation
  // settings and the record of each night. Service data (D122 §9), written by `applyService` and
  // by nothing else.
  floorPlans: 'floor_plans',
  spots: 'spots',
  venueSpotKinds: 'venue_spot_kinds',
  reservations: 'reservations',
  reservationSpots: 'reservation_spots',
  guests: 'guests',
  guestPrivateNotes: 'guest_private_notes',
  reservationSettings: 'reservation_settings',
  reservationNights: 'reservation_nights',
  // What each item sold on a closed night (#359), written by the day's close.
  nightItems: 'night_items',
  // Song requests (#521): the venue's prices and settings, the night's door, the requests, each
  // guest's `song_supports` row of one, the awaiting-play set and the same-song cooldown. Service
  // data with no layer (D122 §9), written by `applyService` and by nothing else.
  songPrices: 'song_prices',
  songSettings: 'song_settings',
  songNights: 'song_nights',
  songRequests: 'song_requests',
  songSupports: 'song_supports',
  songAwaiting: 'song_awaiting',
  songCooldowns: 'song_cooldowns',
  // Restro's own record of the music service's tracks (D173): the third kind of row rule 1 covers,
  // a cache of an outside system's own objects. Written by `song-catalogue.ts` alone (#522), which
  // is why it is in SERVICE_WRITE_TARGETS below and not in SONG_TABLES.
  songs: 'songs',
  // What one venue's guests have spent of the platform's daily music-search ration (#963): a
  // counter of the search layer's own, keyed by the venue and the service's quota day. Written by
  // `music-share.ts` alone, like `songs` by its own writer, which is why it is in
  // SERVICE_WRITE_TARGETS below and not in SONG_TABLES.
  musicVenueSearches: 'music_venue_searches',
}

/**
 * The reservation tables: written by core/service and nowhere else in the repo (#323). A
 * reservation is service data with no layer (D122 §9), so the menu write path never names one, and
 * no screen, worker job or connector writes one either.
 */
const RESERVATION_TABLES = [
  'floorPlans',
  'spots',
  'venueSpotKinds',
  'reservations',
  'reservationSpots',
  'guests',
  'guestPrivateNotes',
  'reservationSettings',
  'reservationNights',
] as const

/**
 * The song-request tables: written by core/service and nowhere else in the repo (#521). A song
 * request is service data with no layer (D122 §9), so the menu write path never names one, and no
 * screen, worker job or connector writes one either. `songs` is deliberately not here: it has its
 * own writer beside the notice one (D173 §3), with its own test below and its own
 * dependency-cruiser rule, `song-catalogue-only-from-its-two-callers` (#522).
 */
const SONG_TABLES = [
  'songPrices',
  'songSettings',
  'songNights',
  'songRequests',
  'songSupports',
  'songAwaiting',
  'songCooldowns',
] as const

/** The paying tables: written by core/service and nowhere else in the repo (#104). */
const PAYING_TABLES = [
  'payments',
  'paymentLines',
  'paymentHolds',
  'paymentSteps',
  'paymentRefunds',
  'paymentAccounts',
  'providerNotices',
] as const

const repoRoot = join(srcRoot, '..', '..', '..')

/**
 * What core/service may write, by Drizzle export (only ever names from SERVICE_TABLES, plus
 * `venueTables` for `code_generation` alone). #69's machinery writes the table's order (its
 * version and ring of action ids), the lease rows and the Log; #71's floor commands write the
 * pause of a vanished table; each later command adds the tables it writes (#70: `venueTables`, for
 * the re-issue's code generation; #72: the staff side, i.e. people, roles, assignments and shared
 * devices, never `operators`; #73: the sittings; #74: the readings of a table's bill; #75: the
 * alert of a table's order rate trip, to Restro's admin team; #108: the provider's notices and a
 * payment's refund and dispute; #81: the waiter calls; #77: the sent orders and their notes; #110:
 * a payment's lines and its provider steps).
 */
const SERVICE_WRITE_TARGETS: readonly string[] = [
  'sittings',
  'sentOrders',
  'sentOrderNotes',
  'billReadings',
  'tableOrders',
  'locks',
  'logEntries',
  'pauses',
  'venueTables',
  'staffMembers',
  'roles',
  'roleAssignments',
  'sharedDevices',
  // #311: a bar tablet's one-time pairing codes (issued, tried, used, cancelled, locked).
  'devicePairingCodes',
  // #1280: a person's own phones and the one-time codes for them.
  'personPhones',
  'personPhoneCodes',
  'alerts',
  'waiterCalls',
  // #83: a signed-in account registers an installed device for Web Push; the worker ends one the
  // push service refused.
  'pushSubscriptions',
  // #108: the notice route stores a provider's notice, the worker marks it handled and records
  // the payment's refund and dispute as read back.
  'providerNotices',
  'payments',
  // #110: the pay commands write a payment's lines (greyed while it isn't final) and the steps
  // recorded `attempting` before each provider call.
  'paymentLines',
  'paymentSteps',
  // #543: a group payment's holds, one per guest's card.
  'paymentHolds',
  // #222: a refund the venue made in its provider's dashboard, and its storno.
  'paymentRefunds',
  // #109: a venue's payment account: connect, read back, lose, disconnect.
  // #112: the provider breaker pauses and lifts paying at a venue account.
  'paymentAccounts',
  // #84: the end of a service day keeps its totals.
  'serviceDays',
  // #359: and what each item sold that night.
  'nightItems',
  // #323: the reservations side. Every one of them is written by a command of
  // `reservations/commands.ts` and by nothing else in the repo.
  'floorPlans',
  'spots',
  'venueSpotKinds',
  'reservations',
  'reservationSpots',
  'guests',
  'guestPrivateNotes',
  'reservationSettings',
  'reservationNights',
  // #521: the song-request side. Every one of them is written by a command of
  // `songs/commands.ts` and by nothing else in the repo. `songs` itself is not here: SR-2 (#522)
  // adds the music search's own module, which D173 §3 puts beside the notice writer.
  'songPrices',
  'songSettings',
  'songNights',
  'songRequests',
  'songSupports',
  'songAwaiting',
  'songCooldowns',
  // #522: Restro's own record of the music service's tracks (D173) — the third kind of row rule 1
  // covers. Written by `song-catalogue.ts` beside the notice writer, never by a command of
  // `songs/commands.ts`, and by nothing else in the repo (the test below, and the
  // dependency-cruiser rule `song-catalogue-only-from-its-two-callers`).
  'songs',
  // #963: a venue's share of the platform's daily music-search ration. Written by
  // `music-share.ts` and by nothing else in the repo (the test below), never by a command of
  // `songs/commands.ts`: it is the search layer's own counter, not a row of a venue's night.
  'musicVenueSearches',
]

/**
 * The one exception to "Better Auth's rows are the web app's" (#1280, agreed by the lead on
 * 2 January 2027): the command that saves a person's own phone makes the account it signs in with,
 * its one membership and its passkey in the same transaction, and whatever ends the phone ends the
 * passkey. Only these two files, and only these tables.
 */
const PHONE_ACCOUNT_WRITES: Readonly<Record<string, readonly string[]>> = {
  'service/phone-codes.ts': ['authUser', 'authMember', 'authPasskey'],
  'service/own-phones.ts': ['authUser', 'authPasskey'],
}

function sourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      return ['node_modules', '.next', 'dist', 'e2e', 'tests'].includes(entry.name)
        ? []
        : sourceFiles(path)
    }
    return /\.tsx?$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name) ? [path] : []
  })
}

/** The table each Drizzle write in the text targets: `.insert(x)`, `.update(x)`, `.delete(x)`. */
function drizzleWriteTargets(text: string): string[] {
  return [...text.matchAll(/\.(?:insert|update|delete)\(\s*([A-Za-z_$][\w$]*)\s*\)/g)].map(
    (match) => match[1] ?? '',
  )
}

/** The tables raw SQL in the text writes: `insert into restro.x`, `update restro.x`, `delete from restro.x`. */
function sqlWriteTargets(text: string): string[] {
  return [
    ...text.matchAll(/\b(?:insert\s+into|update|delete\s+from)\s+"?restro"?\."?([a-z_]+)"?/gi),
  ].map((match) => (match[1] ?? '').toLowerCase())
}

/** Every name the text imports from the db package's read or write side. */
function dbImports(text: string): string[] {
  const names: string[] = []
  for (const match of text.matchAll(
    /import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+['"]@restro\/db(?:\/write)?['"]/g,
  )) {
    for (const part of (match[1] ?? '').split(',')) {
      const name = part
        .replace(/^\s*type\s+/, '')
        .split(/\s+as\s+/)[0]
        ?.trim()
      if (name) names.push(name)
    }
  }
  return names
}

/** The text without `//` line comments and block comments (words in them name nothing). */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
}

/** The tables that say who somebody is and what they may do. */
const STAFF_TABLES = [
  'staff_members',
  'venue_roles',
  'staff_assignments',
  'roles',
  'role_assignments',
  'shared_devices',
  'device_pairing_codes',
  'person_phones',
  'person_phone_codes',
  'operators',
]

/** The staff tables the text names in raw SQL, and any import of `core/src/service`. */
function staffReads(source: string): string[] {
  const text = stripComments(source)
  return [
    ...[...text.matchAll(/"?\brestro"?\s*\.\s*"?([a-z_]+)"?/gi)]
      .map((match) => (match[1] ?? '').toLowerCase())
      .filter((name) => STAFF_TABLES.includes(name)),
    ...[
      ...text.matchAll(
        /(?:from|import)\s*\(?\s*['"]((?:\.\.?|@restro\/core)\/service(?:\/[^'"]*)?)['"]/g,
      ),
    ].map((match) => match[1] ?? ''),
  ]
}

const rel = (file: string) => relative(srcRoot, file).replaceAll('\\', '/')

describe('the write-target guard', () => {
  const applyFiles = sourceFiles(applyRoot)
  const serviceFiles = sourceFiles(serviceRoot)

  it('finds the menu write path (the guard is looking at real files)', () => {
    expect(applyFiles.length).toBeGreaterThan(10)
    expect(
      applyFiles.some((file) => drizzleWriteTargets(readFileSync(file, 'utf8')).length > 0),
    ).toBe(true)
  })

  // Everybody else writes in one organisation at a time. A second one that writes in several is for
  // the lead to agree to first.
  it('only a person’s own passkey is written in several organisations at once', () => {
    const found = sourceFiles(srcRoot)
      .filter((file) => dbImports(readFileSync(file, 'utf8')).includes('withTenantsWrite'))
      .map(rel)
    expect(found).toEqual(['service/organization/my-passkey.ts'])
  })

  it('core/apply imports no service table from the db package', () => {
    const found = applyFiles.flatMap((file) =>
      dbImports(readFileSync(file, 'utf8'))
        .filter((name) => Object.hasOwn(SERVICE_TABLES, name))
        .map((name) => `${rel(file)}: ${name}`),
    )
    expect(found).toEqual([])
  })

  // Who may write is decided by the authority handed in (the permissions plan, §4): `core/apply`
  // asks it and never looks the person up, neither in raw SQL nor through core/service.
  it('core/apply reads no staff table and reaches for no core/service', () => {
    const found = applyFiles.flatMap((file) =>
      staffReads(readFileSync(file, 'utf8')).map((name) => `${rel(file)}: ${name}`),
    )
    expect(found).toEqual([])
    expect(staffReads('sql`select 1 from restro.role_assignments a`')).toEqual(['role_assignments'])
    expect(staffReads('sql`join "restro"."staff_members" on true`')).toEqual(['staff_members'])
    expect(staffReads("import { standingIn } from '../service/access/authority'")).toEqual([
      '../service/access/authority',
    ])
    expect(staffReads('// reads restro.roles\n/* restro.operators */')).toEqual([])
  })

  it('core/apply writes no service table, by Drizzle or by SQL', () => {
    const serviceNames = new Set(Object.values(SERVICE_TABLES))
    const found = applyFiles.flatMap((file) => {
      const text = readFileSync(file, 'utf8')
      return [
        ...drizzleWriteTargets(text).filter((name) => Object.hasOwn(SERVICE_TABLES, name)),
        ...sqlWriteTargets(text).filter((name) => serviceNames.has(name)),
      ].map((name) => `${rel(file)}: ${name}`)
    })
    expect(found).toEqual([])
  })

  it("core/apply never names a table's code generation (applyService re-issues codes)", () => {
    const found = applyFiles
      .filter((file) => /codeGeneration|code_generation/.test(readFileSync(file, 'utf8')))
      .map(rel)
    expect(found).toEqual([])
  })

  it('core/service writes only its declared targets, all on the service side', () => {
    for (const target of SERVICE_WRITE_TARGETS) {
      expect(Object.hasOwn(SERVICE_TABLES, target) || target === 'venueTables', target).toBe(true)
    }
    const allowed = new Set(SERVICE_WRITE_TARGETS)
    const allowedSql = new Set(
      SERVICE_WRITE_TARGETS.map(
        (name) => SERVICE_TABLES[name] ?? (name === 'venueTables' ? 'tables' : name),
      ),
    )
    const found = serviceFiles.flatMap((file) => {
      const text = readFileSync(file, 'utf8')
      return [
        ...drizzleWriteTargets(text).filter(
          (name) => !allowed.has(name) && !PHONE_ACCOUNT_WRITES[rel(file)]?.includes(name),
        ),
        ...sqlWriteTargets(text).filter((name) => !allowedSql.has(name)),
      ].map((name) => `${rel(file)}: ${name}`)
    })
    expect(found).toEqual([])
  })

  it('nothing outside core/service writes a paying table, anywhere in the repo', () => {
    const drizzleNames = new Set<string>(PAYING_TABLES)
    const sqlNames = new Set(PAYING_TABLES.map((name) => SERVICE_TABLES[name]))
    const files = ['apps', 'packages'].flatMap((top) => sourceFiles(join(repoRoot, top)))
    expect(files.length).toBeGreaterThan(100)
    const outside = (dir: string) => (file: string) => !file.startsWith(dir + sep)
    const found = files
      .filter(outside(serviceRoot))
      .filter(outside(join(repoRoot, 'packages', 'db')))
      .flatMap((file) => {
        const text = readFileSync(file, 'utf8')
        return [
          ...drizzleWriteTargets(text).filter((name) => drizzleNames.has(name)),
          ...sqlWriteTargets(text).filter((name) => sqlNames.has(name)),
        ].map((name) => `${relative(repoRoot, file).replaceAll(sep, '/')}: ${name}`)
      })
    expect(found).toEqual([])
  })

  it('nothing outside core/service writes a reservation table, anywhere in the repo', () => {
    const drizzleNames = new Set<string>(RESERVATION_TABLES)
    const sqlNames = new Set(RESERVATION_TABLES.map((name) => SERVICE_TABLES[name]))
    const files = ['apps', 'packages'].flatMap((top) => sourceFiles(join(repoRoot, top)))
    expect(files.length).toBeGreaterThan(100)
    const outside = (dir: string) => (file: string) => !file.startsWith(dir + sep)
    const found = files
      .filter(outside(serviceRoot))
      .filter(outside(join(repoRoot, 'packages', 'db')))
      .flatMap((file) => {
        const text = readFileSync(file, 'utf8')
        return [
          ...drizzleWriteTargets(text).filter((name) => drizzleNames.has(name)),
          ...sqlWriteTargets(text).filter((name) => sqlNames.has(name)),
        ].map((name) => `${relative(repoRoot, file).replaceAll(sep, '/')}: ${name}`)
      })
    expect(found).toEqual([])
  })

  it('nothing outside core/service writes a song-request table, anywhere in the repo', () => {
    const drizzleNames = new Set<string>(SONG_TABLES)
    const sqlNames = new Set(SONG_TABLES.map((name) => SERVICE_TABLES[name]))
    const files = ['apps', 'packages'].flatMap((top) => sourceFiles(join(repoRoot, top)))
    expect(files.length).toBeGreaterThan(100)
    const outside = (dir: string) => (file: string) => !file.startsWith(dir + sep)
    const found = files
      .filter(outside(serviceRoot))
      .filter(outside(join(repoRoot, 'packages', 'db')))
      .flatMap((file) => {
        const text = readFileSync(file, 'utf8')
        return [
          ...drizzleWriteTargets(text).filter((name) => drizzleNames.has(name)),
          ...sqlWriteTargets(text).filter((name) => sqlNames.has(name)),
        ].map((name) => `${relative(repoRoot, file).replaceAll(sep, '/')}: ${name}`)
      })
    expect(found).toEqual([])
  })

  // D173 point 3: the catalogue has one entry point, and it is not `applyService`. The guard is
  // the same shape as the paying and reservation ones above, with the allowed file narrowed from a
  // folder to the single module: a second writer anywhere in the repo fails here, and who may
  // *call* that module is pinned by dependency-cruiser
  // (`song-catalogue-only-from-its-two-callers`). Only tightens (D67).
  //
  // Erasing is not writing here, as it is not for any other service table: the purge job drops a
  // row nothing refers to any more, through its own role and its own `deleteRows` (#522; D83,
  // D174 point 4), and `packages/db`'s `table-access.ts` holds which role may delete from what.
  it('only `song-catalogue.ts` writes `songs`, anywhere in the repo (#522, D173)', () => {
    const writer = join(serviceRoot, 'song-catalogue.ts')
    expect(existsSync(writer)).toBe(true)
    expect(drizzleWriteTargets(readFileSync(writer, 'utf8'))).toContain('songs')
    const files = ['apps', 'packages'].flatMap((top) => sourceFiles(join(repoRoot, top)))
    const found = files
      .filter((file) => file !== writer)
      .filter((file) => !file.startsWith(join(repoRoot, 'packages', 'db') + sep))
      .flatMap((file) => {
        const text = readFileSync(file, 'utf8')
        return [
          ...drizzleWriteTargets(text).filter((name) => name === 'songs'),
          ...sqlWriteTargets(text).filter((name) => name === 'songs'),
        ].map((name) => `${relative(repoRoot, file).replaceAll(sep, '/')}: ${name}`)
      })
    expect(found).toEqual([])
  })

  // #963: the per-venue share of the music-search ration has one writer too, pinned the same way
  // as the catalogue's above — a counter that two writers increment is a counter that counts
  // nothing. Who may *call* it is `core-service-only-from-service-callers`. Only tightens (D67).
  it('only `music-share.ts` writes `music_venue_searches`, anywhere in the repo (#963)', () => {
    const writer = join(serviceRoot, 'music-share.ts')
    expect(existsSync(writer)).toBe(true)
    expect(drizzleWriteTargets(readFileSync(writer, 'utf8'))).toContain('musicVenueSearches')
    const files = ['apps', 'packages'].flatMap((top) => sourceFiles(join(repoRoot, top)))
    const found = files
      .filter((file) => file !== writer)
      .filter((file) => !file.startsWith(join(repoRoot, 'packages', 'db') + sep))
      .flatMap((file) => {
        const text = readFileSync(file, 'utf8')
        return [
          ...drizzleWriteTargets(text).filter((name) => name === 'musicVenueSearches'),
          ...sqlWriteTargets(text).filter((name) => name === 'music_venue_searches'),
        ].map((name) => `${relative(repoRoot, file).replaceAll(sep, '/')}: ${name}`)
      })
    expect(found).toEqual([])
  })

  // The catalogue is a cache of the service's own objects and nothing more (D173 point 1): the
  // writer takes the service's answer and writes no venue's, no guest's and no night's row.
  it('the catalogue writer names no tenant table and no song request (D173)', () => {
    const text = stripComments(readFileSync(join(serviceRoot, 'song-catalogue.ts'), 'utf8'))
    const named = [...drizzleWriteTargets(text), ...dbImports(text)].filter(
      (name) => /^[a-z]/.test(name) && name !== 'songs' && name !== 'withSystem',
    )
    expect(named).toEqual([])
  })

  it('no song module imports a connector or a payment provider (rule 7, D127)', () => {
    const songFiles = sourceFiles(join(serviceRoot, 'songs'))
    expect(songFiles.length).toBeGreaterThan(2)
    const found = songFiles
      .filter((file) =>
        /from\s+['"](?:@restro\/(?:barsy|stripe)|[^'"]*connectors)/.test(
          readFileSync(file, 'utf8'),
        ),
      )
      .map(rel)
    expect(found).toEqual([])
  })

  it('no song module names a table, a sitting or a bill (D170: a request has no table)', () => {
    const songFiles = sourceFiles(join(serviceRoot, 'songs'))
    const found = songFiles.flatMap((file) => {
      const text = stripComments(readFileSync(file, 'utf8'))
      return [
        ...drizzleWriteTargets(text).filter((name) =>
          ['venueTables', 'sittings', 'billReadings', 'tableOrders', 'sentOrders'].includes(name),
        ),
        ...dbImports(text).filter((name) =>
          ['venueTables', 'sittings', 'billReadings', 'tableOrders', 'sentOrders'].includes(name),
        ),
      ].map((name) => `${rel(file)}: ${name}`)
    })
    expect(found).toEqual([])
  })

  it('no reservation module imports a connector or a payment provider (D134, rule 7)', () => {
    const reservationFiles = sourceFiles(join(serviceRoot, 'reservations'))
    expect(reservationFiles.length).toBeGreaterThan(5)
    const found = reservationFiles
      .filter((file) =>
        /from\s+['"](?:@restro\/(?:barsy|stripe)|[^'"]*connectors)/.test(
          readFileSync(file, 'utf8'),
        ),
      )
      .map(rel)
    expect(found).toEqual([])
  })

  it('core/service touches no column of `tables` but code_generation', () => {
    const found = serviceFiles.flatMap((file) => {
      const text = readFileSync(file, 'utf8')
      return [...text.matchAll(/\.update\(\s*venueTables\s*\)\s*\.set\(\s*\{([^}]*)\}/g)]
        .flatMap((match) =>
          (match[1] ?? '')
            .split(',')
            .map((part) => part.split(':')[0]?.trim() ?? '')
            .filter((key) => key !== '' && key !== 'codeGeneration' && key !== 'updatedAt'),
        )
        .map((key) => `${rel(file)}: tables.${key}`)
    })
    expect(found).toEqual([])
  })

  it('catches a write it is meant to catch (self-test on text)', () => {
    expect(drizzleWriteTargets('await tx.insert(sentOrders).values({})')).toEqual(['sentOrders'])
    expect(sqlWriteTargets('insert into restro.log_entries (seq) values (1)')).toEqual([
      'log_entries',
    ])
    expect(sqlWriteTargets('UPDATE "restro"."sittings" SET x = 1')).toEqual(['sittings'])
    expect(dbImports("import { type Venue, sittings as s, venues } from '@restro/db'")).toEqual([
      'Venue',
      'sittings',
      'venues',
    ])
  })
})

// The guest events (D142; ticket #335). A third write path shares the write side of the db
// package: `recordEvents()` in core/events writes `guest_events` and nothing else, and nothing
// else in the repo writes `guest_events`. Only tightens (D67).
describe('the guest-events write path', () => {
  const eventsFiles = sourceFiles(eventsRoot)
  const applyFiles = sourceFiles(applyRoot)
  const serviceFiles = sourceFiles(serviceRoot)

  it('finds the write path (the guard is looking at real files)', () => {
    expect(eventsFiles.length).toBeGreaterThan(1)
    expect(
      eventsFiles.some((file) => drizzleWriteTargets(readFileSync(file, 'utf8')).length > 0),
    ).toBe(true)
  })

  it('core/events writes `guestEvents` and nothing else', () => {
    const found = eventsFiles.flatMap((file) => {
      const text = readFileSync(file, 'utf8')
      return [
        ...drizzleWriteTargets(text).filter((name) => name !== 'guestEvents'),
        ...sqlWriteTargets(text).filter((name) => name !== 'guest_events'),
      ].map((name) => `${rel(file)}: ${name}`)
    })
    expect(found).toEqual([])
  })

  // D103, corrected 11-09: the guest-events module "never joins core tables", so it can move to an
  // edge ingest. This is a source check, and it is only as strong as its three patterns say: the
  // module names no db export but the table (a Drizzle table is the only way a join reaches
  // another table, and tables are the camelCase exports; PascalCase ones are types), uses no join
  // method or keyword, and its raw SQL names no `restro.` table but its own. The database-side
  // guarantee is the foreign-key test in packages/db/tests/table-areas.test.ts. Today the module
  // only inserts, so this holds trivially; it fails the day a read of it reaches into the core.
  it('core/events names no table but its own and joins nothing (D103)', () => {
    const found = eventsFiles.flatMap((file) => {
      const text = stripComments(readFileSync(file, 'utf8'))
      const tables = dbImports(text).filter((name) => /^[a-z]/.test(name) && name !== 'guestEvents')
      const joins = [...text.matchAll(/\b(?:inner|left|right|full|cross)?join\s*\(|\bjoin\b/gi)]
      const sqlNames = [...text.matchAll(/\brestro\s*\.\s*"?([a-z_]+)"?/gi)]
        .map((match) => (match[1] ?? '').toLowerCase())
        .filter((name) => name !== 'guest_events')
      return [
        ...tables.map((name) => `${rel(file)}: imports ${name}`),
        ...joins.map((match) => `${rel(file)}: ${match[0]}`),
        ...sqlNames.map((name) => `${rel(file)}: names restro.${name}`),
      ]
    })
    expect(found).toEqual([])
  })

  it('catches a core table, a join and a core table in raw SQL in the events module', () => {
    const bad = stripComments(
      [
        "import { guestEvents, venues } from '@restro/db'",
        'await tx.select().from(guestEvents).innerJoin(venues, eq(a, b))',
        'await tx.execute(sql`select 1 from restro.tables`)',
      ].join('\n'),
    )
    expect(dbImports(bad).filter((name) => /^[a-z]/.test(name) && name !== 'guestEvents')).toEqual([
      'venues',
    ])
    expect(/\b(?:inner|left|right|full|cross)?join\s*\(|\bjoin\b/i.test(bad)).toBe(true)
    expect(/\brestro\s*\.\s*"?(?!guest_events)[a-z_]+/i.test(bad)).toBe(true)
    // Words in comments do not count.
    expect(
      stripComments('// never joins core tables\n/* join restro.venues */ const a = 1'),
    ).not.toMatch(/join|restro/)
  })

  it('neither core/apply nor core/service names the table itself', () => {
    const found = [...applyFiles, ...serviceFiles]
      .filter((file) => /guestEvents|guest_events/.test(readFileSync(file, 'utf8')))
      .map(rel)
    expect(found).toEqual([])
  })

  it('nothing outside core/events writes `guest_events`, anywhere in the repo', () => {
    const files = ['apps', 'packages'].flatMap((top) => sourceFiles(join(repoRoot, top)))
    expect(files.length).toBeGreaterThan(100)
    const outside = (dir: string) => (file: string) => !file.startsWith(dir + sep)
    const found = files
      .filter(outside(eventsRoot))
      .filter(outside(join(repoRoot, 'packages', 'db')))
      .flatMap((file) => {
        const text = readFileSync(file, 'utf8')
        return [
          ...drizzleWriteTargets(text).filter((name) => name === 'guestEvents'),
          ...sqlWriteTargets(text).filter((name) => name === 'guest_events'),
        ].map((name) => `${relative(repoRoot, file).replaceAll(sep, '/')}: ${name}`)
      })
    expect(found).toEqual([])
  })
})
