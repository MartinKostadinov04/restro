import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { cruise, type IConfiguration, type ICruiseResult } from 'dependency-cruiser'
import extractTSConfig from 'dependency-cruiser/config-utl/extract-ts-config'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// Proves that every rule in .dependency-cruiser.cjs fires on a forbidden import, and that a
// legitimate layout produces no violations. Each case builds a tiny fake repository in a
// temporary folder (so no violation is ever committed), runs dependency-cruiser on it with the
// real rule set, and compares the violations that come back.

const config = createRequire(import.meta.url)('../.dependency-cruiser.cjs') as IConfiguration

type Files = Record<string, string>

// The repository's own tsconfig files, copied into every fixture: .dependency-cruiser.cjs reads
// tsconfig.depcruise.json (which extends tsconfig.base.json) to resolve the web app's `@/` alias.
const repoRoot = resolve(import.meta.dirname, '..')
const tsconfigFiles = ['tsconfig.base.json', 'tsconfig.depcruise.json']

let sandbox: string
let caseNumber = 0

beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'restro-depcruise-'))
})

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true })
})

/** Writes the files to a fresh folder, cruises it, and returns "rule: from -> to" lines. */
async function violationsFor(files: Files): Promise<string[]> {
  caseNumber += 1
  const root = join(sandbox, `case-${caseNumber}`)
  mkdirSync(root, { recursive: true })
  for (const name of tsconfigFiles) copyFileSync(join(repoRoot, name), join(root, name))
  for (const [path, content] of Object.entries(files)) {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
  // What the command line does with `options.tsConfig`: parse the file, then hand the parsed
  // result to the cruiser as its transpile options (the resolver reads the `@/` alias from it).
  const tsConfigFile = join(root, 'tsconfig.depcruise.json')
  const result = await cruise(
    ['apps', 'packages'],
    {
      ...config.options,
      // The config names the file relative to the working directory; point it at the fixture's copy.
      tsConfig: { fileName: tsConfigFile },
      ruleSet: config,
      validate: true,
      baseDir: root,
      outputType: 'json',
    },
    config.options?.enhancedResolveOptions,
    { tsConfig: extractTSConfig(tsConfigFile) },
  )
  // With outputType 'json' the result arrives as a JSON string.
  const output = JSON.parse(result.output as string) as ICruiseResult
  return output.summary.violations
    .map((violation) => `${violation.rule.name}: ${violation.from} -> ${violation.to}`)
    .sort()
}

const ruleNames = (lines: string[]) => [...new Set(lines.map((line) => line.split(':')[0]))].sort()

const seenRules = new Set<string>()
async function expectRules(files: Files, expected: string[]) {
  const lines = await violationsFor(files)
  const names = ruleNames(lines)
  for (const name of names) if (name) seenRules.add(name)
  expect(names, lines.join('\n')).toEqual([...expected].sort())
  return lines
}

// Files that exist in most fixtures, so relative and package imports have something to resolve to.
const base: Files = {
  'packages/db/src/index.ts': 'export const db = 1',
  'packages/db/src/write/index.ts': 'export const write = 1',
  'packages/barsy/src/index.ts': 'export const barsy = 1',
  'packages/core/src/index.ts': 'export const core = 1',
  'packages/shell/src/index.ts': 'export const shell = 1',
  'packages/faces/some-face/src/index.ts': 'export const face = 1',
  'apps/web/app/page.ts': 'export const page = 1',
  'apps/worker/src/index.ts': 'export const worker = 1',
}

describe('allowed layout', () => {
  it('reports nothing for the imports the architecture permits', async () => {
    const lines = await violationsFor({
      ...base,
      'packages/core/src/apply/apply.ts':
        "import { write } from '@restro/db/write'\nexport const a = write",
      'packages/core/src/apply/relative.ts':
        "import { write } from '../../../db/src/write/index'\nexport const b = write",
      'packages/core/src/read.ts': "import { db } from '../../db/src/index'\nexport const c = db",
      'packages/shell/src/view.ts':
        "import { core } from '../../core/src/index'\nexport const d = core",
      'packages/faces/some-face/src/view.ts':
        "import type { shell } from '../../../shell/src/index'\nexport type E = typeof shell",
      'packages/barsy/src/client.ts': "import { barsy } from './index'\nexport const f = barsy",
      'apps/web/app/layout.ts':
        "import { core } from '../../../packages/core/src/index'\nimport { db } from '../../../packages/db/src/index'\nexport const g = [core, db]",
      'apps/worker/src/sync.ts':
        "import { barsy } from '../../../packages/barsy/src/index'\nimport '@restro/barsy'\nexport const h = barsy",
      // The db package may use its own insides; everyone else uses the entry points.
      'packages/db/src/internal/pool.ts': 'export const pool = 1',
      'packages/db/src/schema.ts': 'export const schema = 1',
      'packages/db/src/read.ts':
        "import { pool } from './internal/pool'\nimport { schema } from './schema'\nexport const r = [pool, schema]",
      'packages/db/src/write/tx.ts':
        "import { pool } from '../internal/pool'\nimport { schema } from '../schema'\nexport const tx = [pool, schema]",
      'packages/db/tests/pool.test.ts':
        "import { pool } from '../src/internal/pool'\nimport { write } from '../src/write/index'\nexport const t = [pool, write]",
      'apps/worker/src/heartbeat.ts':
        "import { db } from '@restro/db'\nimport { db as again } from '../../../packages/db/src/index'\nexport const i = [db, again]",
    })
    expect(lines).toEqual([])
  })
})

describe('rule 1: shell and faces stay pure', () => {
  it('rejects @restro/db, @restro/barsy and apps/ from the shell (as written and by path)', async () => {
    const lines = await expectRules(
      {
        ...base,
        'packages/shell/src/a.ts': "import '@restro/db'",
        'packages/shell/src/b.ts': "import '../../db/src/index'",
        'packages/shell/src/c.ts': "import '../../barsy/src/index'",
        'packages/shell/src/d.ts': "import '../../../apps/web/app/page'",
        'packages/shell/src/e.ts':
          "import type { db } from '@restro/db'\nexport type T = typeof db",
      },
      ['pure-layers-no-data-or-apps', 'connectors-only-from-worker', 'packages-never-import-apps'],
    )
    for (const file of ['a', 'b', 'c', 'd', 'e']) {
      expect(lines.some((line) => line.includes(`packages/shell/src/${file}.ts`))).toBe(true)
    }
  })

  it('rejects the same imports from a face (which the faces rule refuses too)', async () => {
    const lines = await expectRules(
      {
        ...base,
        'packages/faces/some-face/src/a.ts': "import '@restro/db'",
        'packages/faces/some-face/src/b.ts': "import '@restro/barsy'",
        'packages/faces/some-face/src/c.ts': "import '../../../../apps/web/app/page'",
      },
      [
        'faces-only-react-and-shell',
        'pure-layers-no-data-or-apps',
        'connectors-only-from-worker',
        'packages-never-import-apps',
      ],
    )
    expect(lines.filter((line) => line.startsWith('faces-only-react-and-shell'))).toHaveLength(3)
  })

  it.each([
    'fs',
    'node:fs',
    'fs/promises',
    'node:fs/promises',
    'net',
    'http',
    'https',
    'child_process',
  ])('rejects the Node built-in %s from the shell and from a face', async (builtin) => {
    const lines = await expectRules(
      {
        ...base,
        'packages/shell/src/io.ts': `import '${builtin}'`,
        'packages/faces/some-face/src/io.ts': `import '${builtin}'`,
      },
      ['faces-only-react-and-shell', 'pure-layers-no-io-builtins'],
    )
    // The shell file breaks the I/O rule; the face file breaks it and the faces rule.
    expect(lines).toHaveLength(3)
    expect(lines.filter((line) => line.startsWith('pure-layers-no-io-builtins'))).toHaveLength(2)
  })

  it.each(['pg', 'pg-boss', 'postgres'])('rejects the database package %s', async (name) => {
    await expectRules({ ...base, 'packages/shell/src/io.ts': `import '${name}'` }, [
      'pure-layers-no-database-drivers',
    ])
  })

  it('allows harmless built-ins and packages in the shell', async () => {
    await expectRules(
      {
        ...base,
        'packages/shell/src/ok.ts': "import 'node:crypto'\nimport 'node:util'\nimport 'react'",
      },
      [],
    )
  })
})

describe('rule 2: only core/apply and core/service import the db write side', () => {
  it('rejects @restro/db/write from anywhere else', async () => {
    const lines = await expectRules(
      {
        ...base,
        'packages/core/src/apply/apply.ts': "import '@restro/db/write'",
        'packages/core/src/service/apply-service.ts': "import '@restro/db/write'",
        'packages/core/src/events/record.ts': "import '@restro/db/write'",
        'packages/core/src/other.ts': "import '@restro/db/write'",
        'packages/core/src/relative.ts': "import '../../db/src/write/index'",
        'apps/web/app/action.ts': "import '@restro/db/write'",
        'apps/worker/src/job.ts': "import '../../../packages/db/src/write/index'",
      },
      ['db-write-only-from-core-write-paths'],
    )
    expect(lines).toHaveLength(4)
    expect(lines.some((line) => line.includes('packages/core/src/apply/'))).toBe(false)
    expect(lines.some((line) => line.includes('packages/core/src/service/'))).toBe(false)
    expect(lines.some((line) => line.includes('packages/core/src/events/'))).toBe(false)
  })
})

describe('the service write path is called from server code only (D122 §9)', () => {
  const service: Files = {
    ...base,
    'packages/core/src/service/index.ts': 'export const applyService = 1',
  }

  it('rejects @restro/core/service from the shell, a face, a guest page, core and the admin screens', async () => {
    const lines = await expectRules(
      {
        ...service,
        'packages/shell/src/a.ts': "import '@restro/core/service'",
        'packages/faces/some-face/src/b.ts': "import '@restro/core/service'",
        'apps/web/app/m/page.ts': "import '@restro/core/service'",
        'apps/web/src/guest/view.ts': "import '../../../../packages/core/src/service/index'",
        'packages/core/src/apply/apply.ts': "import '../service/index'",
        'apps/web/src/composer/panel.ts': "import '@restro/core/service'",
      },
      [
        'core-service-only-from-service-callers',
        'faces-only-react-and-shell',
        'guest-page-reads-published-files-only',
        'pure-layers-no-data-or-apps',
      ],
    )
    expect(
      lines.filter((line) => line.startsWith('core-service-only-from-service-callers')),
    ).toHaveLength(6)
  })

  it('allows the worker, the route handlers, the server code and core/service itself', async () => {
    await expectRules(
      {
        ...service,
        'apps/worker/src/jobs/send.ts': "import '@restro/core/service'",
        'apps/web/app/api/order/route.ts': "import '@restro/core/service'",
        'apps/web/src/server/tonight/actions.ts':
          "import '../../../../../packages/core/src/service/index'",
        'packages/core/src/service/sitting.ts': "import './index'",
      },
      [],
    )
  })
})

describe('the guest-events write path is called from server code only (D142)', () => {
  const events: Files = {
    ...base,
    'packages/core/src/events/index.ts': 'export const recordEvents = 1',
  }

  it('rejects @restro/core/events from the shell, a face, a guest page, core/apply and the admin screens', async () => {
    const lines = await expectRules(
      {
        ...events,
        'packages/shell/src/a.ts': "import '@restro/core/events'",
        'packages/faces/qr-phone/src/b.ts': "import '@restro/core/events'",
        'apps/web/app/m/page.ts': "import '@restro/core/events'",
        'apps/web/src/guest/view.ts': "import '../../../../packages/core/src/events/index'",
        'packages/core/src/apply/apply.ts': "import '../events/index'",
        'apps/web/src/composer/panel.ts': "import '@restro/core/events'",
      },
      [
        'core-events-only-from-event-callers',
        'faces-only-react-and-shell',
        'guest-page-reads-published-files-only',
        'pure-layers-no-data-or-apps',
      ],
    )
    expect(
      lines.filter((line) => line.startsWith('core-events-only-from-event-callers')),
    ).toHaveLength(6)
  })

  it('allows the worker, the route handlers, the server code, core/service and core/events itself', async () => {
    await expectRules(
      {
        ...events,
        'apps/worker/src/jobs/purge.ts': "import '@restro/core/events'",
        'apps/web/app/api/guest/events/route.ts': "import '@restro/core/events'",
        'apps/web/src/server/guest-api.ts': "import '../../../../packages/core/src/events/index'",
        'packages/core/src/service/order.ts': "import '../events/index'",
        'packages/core/src/events/kinds.ts': "import './index'",
      },
      [],
    )
  })
})

describe('rule 2b: outside packages/db only the two entry points are importable', () => {
  const inside: Files = {
    ...base,
    'packages/db/src/internal/pool.ts': 'export const pool = 1',
    'packages/db/src/schema.ts': 'export const schema = 1',
  }

  it('rejects deep imports of packages/db/src from apps and packages', async () => {
    const lines = await expectRules(
      {
        ...inside,
        'apps/worker/src/a.ts': "import '../../../packages/db/src/internal/pool'",
        'apps/web/app/b.ts': "import '../../../packages/db/src/schema'",
        'packages/core/src/c.ts': "import '../../db/src/internal/pool'",
        'packages/core/src/d.ts': "import type { schema } from '../../db/src/schema'",
      },
      ['db-entry-points-only'],
    )
    expect(lines).toHaveLength(4)
  })

  it('rejects the package-name form of a deep import', async () => {
    const lines = await expectRules(
      {
        ...inside,
        'apps/worker/src/a.ts': "import '@restro/db/src/internal/pool'",
        'packages/core/src/b.ts': "import '@restro/db/src/schema'",
        'packages/core/src/c.ts': "import '@restro/db/src'",
      },
      ['db-entry-points-only'],
    )
    expect(lines).toHaveLength(3)
  })

  it('allows both entry points, by package name and by path', async () => {
    await expectRules(
      {
        ...inside,
        'apps/worker/src/a.ts': "import '@restro/db'",
        'packages/core/src/apply/b.ts': "import '@restro/db/write'",
        'packages/core/src/apply/c.ts': "import '../../../db/src/write/index'",
        'apps/web/app/d.ts': "import '../../../packages/db/src/index'",
      },
      [],
    )
  })

  it('does not restrict code inside packages/db', async () => {
    await expectRules(
      {
        ...inside,
        'packages/db/src/read.ts': "import './internal/pool'\nimport './schema'",
        'packages/db/tests/t.test.ts': "import '../src/internal/pool'\nimport '../src/schema'",
      },
      [],
    )
  })
})

describe('rule 2c: the db read side never imports the write side', () => {
  it('rejects the read entry, the pool and the schema importing packages/db/src/write', async () => {
    const lines = await expectRules(
      {
        ...base,
        'packages/db/src/index.ts':
          "import { write } from './write/index'\nexport const db = write",
        'packages/db/src/internal/pool.ts':
          "import { write } from '../write/index'\nexport const pool = write",
        'packages/db/src/schema.ts':
          "import type { write } from './write/index'\nexport type S = typeof write",
      },
      ['db-read-side-no-write'],
    )
    expect(lines).toHaveLength(3)
    for (const file of ['index', 'internal/pool', 'schema']) {
      expect(lines.some((line) => line.includes(`packages/db/src/${file}.ts`))).toBe(true)
    }
  })

  it('allows the write side to use the pool and the schema', async () => {
    await expectRules(
      {
        ...base,
        'packages/db/src/internal/pool.ts': 'export const pool = 1',
        'packages/db/src/schema.ts': 'export const schema = 1',
        'packages/db/src/write/index.ts':
          "import { pool } from '../internal/pool'\nimport { schema } from '../schema'\nexport const write = [pool, schema]",
      },
      [],
    )
  })

  it('does not apply to tests outside src', async () => {
    await expectRules(
      { ...base, 'packages/db/tests/write.test.ts': "import '../src/write/index'" },
      [],
    )
  })
})

describe('rules 3 and 4: only the worker imports a connector', () => {
  it('rejects @restro/barsy from the web app, core and db', async () => {
    const lines = await expectRules(
      {
        ...base,
        'apps/web/app/barsy.ts': "import '@restro/barsy'",
        'apps/web/app/relative.ts': "import '../../../packages/barsy/src/index'",
        'packages/core/src/barsy.ts': "import '@restro/barsy'",
        'packages/db/src/barsy.ts': "import '@restro/barsy'",
      },
      ['connectors-only-from-worker', 'web-no-connectors'],
    )
    expect(lines.filter((line) => line.startsWith('web-no-connectors'))).toHaveLength(2)
    expect(lines.filter((line) => line.startsWith('connectors-only-from-worker'))).toHaveLength(4)
  })

  it('rejects the simulated POS from the web app, core, the shell and the assets store', async () => {
    const lines = await expectRules(
      {
        ...base,
        'packages/connectors/sim-pos/src/index.ts': 'export const sim = 1',
        'apps/web/app/sim.ts': "import '@restro/sim-pos'",
        'apps/web/src/server/relative.ts':
          "import '../../../../packages/connectors/sim-pos/src/index'",
        'packages/core/src/sim.ts': "import '@restro/sim-pos'",
        'packages/shell/src/sim.ts': "import '@restro/sim-pos/testing'",
        'packages/assets/src/sim.ts': "import '@restro/sim-pos'",
      },
      [
        'assets-no-database-or-barsy',
        'connectors-only-from-worker',
        'pure-layers-no-data-or-apps',
        'web-no-connectors',
      ],
    )
    expect(lines.filter((line) => line.startsWith('web-no-connectors'))).toHaveLength(2)
    expect(lines.filter((line) => line.startsWith('connectors-only-from-worker'))).toHaveLength(5)
  })

  it('allows the worker and the connector itself', async () => {
    await expectRules(
      {
        ...base,
        'packages/connectors/sim-pos/src/index.ts': 'export const sim = 1',
        'packages/connectors/sim-pos/src/engine.ts': "import './index'",
        'apps/worker/src/connectors.ts':
          "import '@restro/sim-pos'\nimport '../../../packages/connectors/sim-pos/src/index'",
      },
      [],
    )
  })
})

describe('paying: the worker calls the provider, the web only through its connectors (D127)', () => {
  const pay: Files = {
    ...base,
    'packages/payments/sim-pay/src/index.ts': 'export const simPay = 1',
    'packages/core/src/service/index.ts': 'export const applyService = 1',
    'packages/core/src/service/notices.ts': 'export const recordProviderNotice = 1',
  }

  it('rejects a payment provider package from the web app, core, the shell and the assets store', async () => {
    const lines = await expectRules(
      {
        ...pay,
        'apps/web/app/api/payments/notices/stripe/route.ts': "import '@restro/stripe'",
        'apps/web/src/connectors/sim-pay/form.ts':
          "import '../../../../../packages/payments/sim-pay/src/index'",
        'packages/core/src/service/pay.ts': "import '@restro/sim-pay'",
        'packages/shell/src/pay.ts': "import '@restro/stripe/browser'",
        'packages/assets/src/pay.ts': "import '@restro/sim-pay'",
      },
      ['payments-only-from-worker'],
    )
    expect(lines).toHaveLength(5)
  })

  it("rejects the provider's libraries in the web app outside its connector folders", async () => {
    const lines = await expectRules(
      {
        ...pay,
        'apps/web/app/api/payments/notices/stripe/route.ts': "import 'stripe'",
        'apps/web/src/guest/pay.tsx': "import '@stripe/stripe-js'",
        'apps/web/src/connectors/data.ts': "import '@stripe/react-stripe-js'",
      },
      ['web-provider-only-through-connectors'],
    )
    expect(lines).toHaveLength(3)
  })

  it('lets the notice route import only the notices module of core/service', async () => {
    const lines = await expectRules(
      {
        ...pay,
        'apps/web/app/api/payments/notices/stripe/route.ts':
          "import '@restro/core/service'\nimport '../../../../../../../packages/core/src/service/index'",
      },
      ['notice-route-records-only'],
    )
    expect(lines).toHaveLength(2)
  })

  it('allows the worker, a provider package itself, the connector folders and the notices module', async () => {
    await expectRules(
      {
        ...pay,
        'apps/worker/src/jobs/pay.ts':
          "import '@restro/sim-pay'\nimport '../../../../packages/payments/sim-pay/src/index'",
        'packages/payments/sim-pay/src/engine.ts': "import './index'",
        'apps/web/src/connectors/stripe/notice.ts': "import 'stripe'",
        'apps/web/src/connectors/stripe/form.tsx': "import '@stripe/react-stripe-js'",
        'apps/web/app/api/payments/notices/stripe/route.ts':
          "import '@restro/core/service/notices'\nimport '../../../../../../../packages/core/src/service/notices'\nimport '../../../../../src/connectors/stripe/notice'",
        'apps/web/app/api/order/route.ts': "import '@restro/core/service'",
        'packages/core/src/service/notices/record.ts': 'export const record = 1',
        'apps/web/app/api/payments/notices/sim-pay/route.ts':
          "import '../../../../../../../packages/core/src/service/notices/record'",
      },
      [],
    )
  })
})

describe('the music search: its own layer, two importers (D182)', () => {
  const music: Files = {
    ...base,
    'packages/music/youtube/src/index.ts': 'export const music = 1',
    'packages/core/src/service/index.ts': 'export const applyService = 1',
    'packages/payments/sim-pay/src/index.ts': 'export const simPay = 1',
  }

  it('rejects the music package from every other path of the web app, the pure layers, core, db, a connector and a payment provider', async () => {
    const lines = await expectRules(
      {
        ...music,
        // Every other path under apps/web, the guest page and a screen included.
        'apps/web/src/guest/song.tsx': "import '@restro/youtube'",
        'apps/web/src/tonight/queue.ts': "import '../../../../packages/music/youtube/src/index'",
        'apps/web/app/api/songs/route.ts': "import '@restro/youtube'",
        // Refused by name in D182 point 4.
        'packages/shell/src/song.ts': "import '@restro/youtube'",
        'packages/faces/some-face/src/song.ts': "import '@restro/youtube'",
        'packages/core/src/service/songs.ts': "import '@restro/youtube'",
        'packages/db/src/songs.ts': "import '@restro/youtube'",
        'packages/barsy/src/songs.ts': "import '@restro/youtube'",
        'packages/payments/sim-pay/src/songs.ts': "import '@restro/youtube'",
      },
      [
        'music-only-from-web-music-and-worker',
        // A face breaks its own rule as well by importing anything but react and the shell; the
        // music rule is the one this case is about, and both firing is correct.
        'faces-only-react-and-shell',
      ],
    )
    expect(
      lines.filter((line) => line.startsWith('music-only-from-web-music-and-worker')),
    ).toHaveLength(9)
  })

  it("allows the web app's music folder, the worker and the package itself", async () => {
    await expectRules(
      {
        ...music,
        'apps/web/src/music/search.ts':
          "import '@restro/youtube'\nimport '../../../../packages/music/youtube/src/index'",
        'apps/worker/src/jobs/song-refresh.ts': "import '@restro/youtube'",
        'packages/music/youtube/src/search.ts': "import './index'",
      },
      [],
    )
  })
})

describe("the song catalogue's one writer: two callers (D173, #522)", () => {
  const catalogue: Files = {
    ...base,
    'packages/core/src/service/index.ts': 'export const applyService = 1',
    'packages/core/src/service/song-catalogue.ts': 'export const recordSongs = 1',
  }

  it("rejects every other caller: the worker's other jobs, an API route and core's own service", async () => {
    const lines = await expectRules(
      {
        ...catalogue,
        'apps/worker/src/jobs/night-report.ts':
          "import '../../../../packages/core/src/service/song-catalogue'",
        'apps/web/app/api/songs/route.ts':
          "import '../../../../../packages/core/src/service/song-catalogue'",
        'packages/core/src/service/orders.ts': "import './song-catalogue'",
      },
      ['song-catalogue-only-from-its-two-callers'],
    )
    expect(lines).toHaveLength(3)
  })

  it("allows the web app's song folder, the worker's refresh job and the writer's own test", async () => {
    await expectRules(
      {
        ...catalogue,
        'apps/web/src/server/songs/catalogue.ts':
          "import '../../../../../packages/core/src/service/song-catalogue'",
        'apps/worker/src/jobs/song-refresh.ts':
          "import '../../../../packages/core/src/service/song-catalogue'",
        'packages/core/src/service/song-catalogue.test.ts': "import './song-catalogue'",
      },
      [],
    )
  })
})

describe('sealed credentials: only the worker opens them (D55)', () => {
  const seal: Files = {
    'packages/core/src/seal/index.ts': 'export const seal = 1',
    'packages/core/src/seal/open/index.ts': "import '../index'\nexport const open = 1",
  }

  it('rejects the opening half from the web app (by package name and by path), core and barsy', async () => {
    const lines = await expectRules(
      {
        ...base,
        ...seal,
        'apps/web/app/connect.ts': "import '@restro/core/seal-open'",
        'apps/web/app/relative.ts': "import '../../../packages/core/src/seal/open/index'",
        'packages/core/src/seal/credentials.ts': "import './open/index'",
        'packages/barsy/src/sync.ts': "import '@restro/core/seal-open'",
      },
      ['seal-open-only-from-worker'],
    )
    expect(lines).toHaveLength(4)
    expect(lines.filter((line) => line.includes('apps/web/'))).toHaveLength(2)
  })

  it('allows the worker, the opening half itself, and the sealing half anywhere', async () => {
    await expectRules(
      {
        ...base,
        ...seal,
        'apps/worker/src/credentials.ts': "import '@restro/core/seal-open'",
        'apps/worker/src/relative.ts': "import '../../../packages/core/src/seal/open/index'",
        'packages/core/src/seal/open/open.test.ts': "import './index'",
        'apps/web/app/seal.ts': "import '../../../packages/core/src/seal/index'",
      },
      [],
    )
  })
})

describe('rule 5: packages never import apps', () => {
  it('rejects apps/ by path and by package name', async () => {
    await expectRules(
      {
        ...base,
        'packages/core/src/a.ts': "import '../../../apps/web/app/page'",
        'packages/db/src/b.ts': "import '@restro/web'",
        'packages/barsy/src/c.ts': "import '@restro/worker'",
      },
      ['packages-never-import-apps'],
    )
  })
})

describe('rule 6: no circular dependencies', () => {
  it('rejects a cycle of two modules', async () => {
    await expectRules(
      {
        ...base,
        'packages/core/src/a.ts': "import { b } from './b'\nexport const a = b",
        'packages/core/src/b.ts': "import { a } from './a'\nexport const b = a",
      },
      ['no-circular'],
    )
  })

  it('rejects a cycle that only goes through type imports', async () => {
    await expectRules(
      {
        ...base,
        'packages/core/src/a.ts': "import type { B } from './b'\nexport type A = { b: B }",
        'packages/core/src/b.ts': "import type { A } from './a'\nexport type B = { a: A }",
      },
      ['no-circular'],
    )
  })
})

// SH-06 (D72): the services of a face.
describe("a face's preview adapter and the shell's money arithmetic", () => {
  const faceFiles: Files = {
    ...base,
    'packages/faces/some-face/src/preview/index.ts': 'export const demo = 1',
    'packages/shell/src/money-math.ts': 'export const addMinor = 1',
  }

  it("rejects a face's ./preview subpath from the guest page and its route (by package name and by path)", async () => {
    const lines = await expectRules(
      {
        ...faceFiles,
        'apps/web/src/guest/menu.ts': "import '@restro/some-face/preview'",
        'apps/web/src/guest/relative.ts':
          "import '../../../../packages/faces/some-face/src/preview/index'",
        'apps/web/app/m/[venue]/page.ts': "import '@restro/editorial-market/preview'",
        'apps/web/app/m/[venue]/relative.ts':
          "import '../../../../../packages/faces/some-face/src/preview/index'",
      },
      ['guest-never-imports-face-preview'],
    )
    expect(lines).toHaveLength(4)
  })

  it('allows the face itself on the guest page, and the preview from the admin side of the web app', async () => {
    await expectRules(
      {
        ...faceFiles,
        'apps/web/src/guest/menu.ts': "import '@restro/some-face'",
        'apps/web/src/design/panel.ts': "import '@restro/some-face/preview'",
        'apps/web/src/design/relative.ts':
          "import '../../../../packages/faces/some-face/src/preview/index'",
        'packages/faces/some-face/src/face.ts': "import './preview/index'",
      },
      [],
    )
  })

  it("rejects the shell's money arithmetic from a face outside its preview folder (by package name and by path)", async () => {
    const lines = await expectRules(
      {
        ...faceFiles,
        'packages/faces/some-face/src/bag.ts': "import '@restro/shell/money'",
        'packages/faces/some-face/src/relative.ts': "import '../../../shell/src/money-math'",
        'packages/faces/some-face/src/services/sum.test.ts': "import '@restro/shell/money'",
      },
      ['faces-money-math-only-in-preview'],
    )
    expect(lines).toHaveLength(3)
  })

  it("allows the money arithmetic in a face's preview folder, and in the shell and the apps", async () => {
    await expectRules(
      {
        ...faceFiles,
        'packages/faces/some-face/src/preview/demo.ts': "import '@restro/shell/money'",
        'packages/faces/some-face/src/preview/relative.ts':
          "import '../../../../shell/src/money-math'",
        'packages/shell/src/bag.ts': "import './money-math'",
        'apps/web/src/design/sum.ts': "import '@restro/shell/money'",
      },
      [],
    )
  })
})

describe('packages/assets: storage only, no database or barsy', () => {
  it('rejects @restro/db, @restro/barsy and a relative path into packages/db', async () => {
    await expectRules(
      {
        ...base,
        'packages/assets/src/db.ts': "import '@restro/db'",
        'packages/assets/src/barsy.ts': "import '@restro/barsy'",
        'packages/assets/src/relative-db.ts': "import '../../db/src/index'",
      },
      ['assets-no-database-or-barsy', 'connectors-only-from-worker'],
    )
  })

  it('rejects a path into apps/', async () => {
    await expectRules(
      { ...base, 'packages/assets/src/app.ts': "import '../../../apps/web/app/page'" },
      ['assets-no-database-or-barsy', 'packages-never-import-apps'],
    )
  })
})

describe('the guest page reads published files only (rule 4)', () => {
  const guestBase: Files = {
    ...base,
    'packages/assets/src/index.ts': 'export const assets = 1',
    'packages/core/src/apply/index.ts': 'export const apply = 1',
    'apps/web/src/server/db.ts': 'export const pool = 1',
  }

  it('rejects the database, apply(), the stores and the server helpers from the guest code', async () => {
    await expectRules(
      {
        ...guestBase,
        'apps/web/src/guest/db.ts': "import '@restro/db'",
        'apps/web/src/guest/apply.ts': "import '@restro/core/apply'",
        'apps/web/src/guest/assets.ts': "import '@restro/assets'",
        'apps/web/src/guest/server.ts': "import '../server/db'",
        'apps/web/app/m/[venue]/page.ts': "import '../../../src/server/db'",
        'apps/web/app/book/[...address]/page.ts': "import '../../../src/server/db'",
        'apps/web/src/guest/pg.ts': "import 'pg'",
      },
      ['guest-page-reads-published-files-only'],
    )
  })

  it('allows the shell, the face and core types in the guest code', async () => {
    await expectRules(
      {
        ...guestBase,
        'apps/web/src/guest/menu.ts':
          "import '@restro/shell'\nimport '@restro/some-face'\nimport '@restro/core'",
        'apps/web/src/server/token.ts': "import '@restro/assets'",
      },
      [],
    )
  })
})

describe('a face imports only react and the shell (SH-04)', () => {
  const faces: Files = {
    ...base,
    'packages/shell/testing/index.ts': 'export const testing = 1',
    'packages/faces/some-face/src/model.ts': 'export const model = 1',
    'packages/faces/editorial-market/src/index.ts': 'export const other = 1',
  }
  const FACE = 'packages/faces/some-face/src'

  it('rejects core, an icon library, another face and a Node built-in (as written and by path)', async () => {
    const lines = await expectRules(
      {
        ...faces,
        [`${FACE}/core.ts`]: "import '@restro/core'",
        [`${FACE}/core-by-path.ts`]: "import '../../../core/src/index'",
        [`${FACE}/icons.ts`]: "import 'lucide-react'",
        [`${FACE}/other-face.ts`]: "import '../../editorial-market/src/index'",
        [`${FACE}/other-face-by-name.ts`]: "import '@restro/editorial-market'",
        [`${FACE}/crypto.ts`]: "import 'node:crypto'",
        [`${FACE}/type-only.ts`]:
          "import type { Locale } from '@restro/core'\nexport type L = Locale",
        'packages/faces/editorial-market/src/deep.ts': "import '../../some-face/src/model'",
      },
      ['faces-only-react-and-shell'],
    )
    expect(lines).toHaveLength(8)
  })

  it('rejects the shell’s testing helpers from a face’s own code, by name and by path', async () => {
    const lines = await expectRules(
      {
        ...faces,
        [`${FACE}/by-name.ts`]: "import '@restro/shell/testing'",
        [`${FACE}/by-path.ts`]: "import '../../../shell/testing/index'",
      },
      ['faces-only-react-and-shell'],
    )
    expect(lines).toHaveLength(2)
  })

  it('allows its own files, react, react-dom (with internals), and the shell', async () => {
    await expectRules(
      {
        ...faces,
        [`${FACE}/face.ts`]:
          "import './model'\nimport { model } from './model'\nexport const face = model",
        [`${FACE}/react.ts`]:
          "import 'react'\nimport 'react/jsx-runtime'\nimport 'react-dom'\nimport 'react-dom/server'\nimport 'scheduler'",
        [`${FACE}/shell.ts`]:
          "import '@restro/shell'\nimport type { shell } from '../../../shell/src/index'\nexport type S = typeof shell",
      },
      [],
    )
  })

  it('leaves tests and test-* helpers alone, and does not look at code outside the faces', async () => {
    await expectRules(
      {
        ...faces,
        [`${FACE}/face.test.tsx`]:
          "import 'vitest'\nimport '@restro/shell/testing'\nimport '@restro/core'",
        [`${FACE}/test-views.ts`]: "import '@restro/shell/testing'\nimport '@restro/core'",
        'packages/shell/src/uses-core.ts': "import '../../core/src/index'",
        'apps/web/app/uses-icons.ts': "import 'lucide-react'\nimport '@restro/editorial-market'",
      },
      [],
    )
  })

  it('does not exempt a production file that merely has "test" in its name', async () => {
    const lines = await expectRules(
      {
        ...faces,
        [`${FACE}/contest.ts`]: "import '@restro/core'",
        [`${FACE}/latest.tsx`]: "import 'lucide-react'",
        [`${FACE}/testing.ts`]: "import '@restro/core'",
      },
      ['faces-only-react-and-shell'],
    )
    expect(lines).toHaveLength(3)
  })
})

describe('the connector conformance kit is for tests only (#65)', () => {
  const kit: Files = {
    ...base,
    'packages/core/src/connectors/service/testing/index.ts': "import './toy-pos'",
    'packages/core/src/connectors/service/testing/toy-pos.ts': 'export const toy = 1',
  }

  it('rejects the kit from a connector, an app and core, by name and by path', async () => {
    const lines = await expectRules(
      {
        ...kit,
        'packages/barsy/src/service/reader.ts': "import '@restro/core/connectors/testing'",
        'apps/worker/src/sync.ts':
          "import '../../../packages/core/src/connectors/service/testing/index'",
        'packages/core/src/connectors/service/index.ts': "import './testing/index'",
      },
      ['connector-kit-only-from-tests'],
    )
    expect(lines).toHaveLength(3)
  })

  it('allows it in tests and test-* helpers, and inside the kit itself', async () => {
    await expectRules(
      {
        ...kit,
        'packages/barsy/src/service/conformance.test.ts':
          "import '@restro/core/connectors/testing'",
        'packages/barsy/src/service/test-harness.ts':
          "import '../../../core/src/connectors/service/testing/index'",
      },
      [],
    )
  })

  it('does not exempt a production file that merely has "test" in its name', async () => {
    const lines = await expectRules(
      {
        ...kit,
        'packages/barsy/src/service/contest.ts': "import '@restro/core/connectors/testing'",
      },
      ['connector-kit-only-from-tests'],
    )
    expect(lines).toHaveLength(1)
  })
})

describe('the payment conformance suite is for tests only (#103)', () => {
  const kit: Files = {
    ...base,
    'packages/core/src/connectors/payment/testing/index.ts': "import './checks'",
    'packages/core/src/connectors/payment/testing/checks.ts': 'export const checks = 1',
    'packages/payments/sim-pay/src/index.ts': 'export const simPay = 1',
  }

  it('rejects the suite from a provider package, an app and core, by name and by path', async () => {
    const lines = await expectRules(
      {
        ...kit,
        'packages/payments/sim-pay/src/provider.ts':
          "import '@restro/core/connectors/payment-testing'",
        'apps/worker/src/jobs/pay.ts':
          "import '../../../../packages/core/src/connectors/payment/testing/index'",
        'packages/core/src/connectors/payment/index.ts': "import './testing/index'",
      },
      ['payment-kit-only-from-tests'],
    )
    expect(lines).toHaveLength(3)
  })

  it('allows it in tests and test-* helpers, and inside the suite itself', async () => {
    await expectRules(
      {
        ...kit,
        'packages/payments/sim-pay/src/conformance.test.ts':
          "import '@restro/core/connectors/payment-testing'",
        'packages/payments/sim-pay/src/testing/test-harness.ts':
          "import '../../../../core/src/connectors/payment/testing/index'",
      },
      [],
    )
  })

  it('does not exempt a production file that merely has "test" in its name', async () => {
    const lines = await expectRules(
      {
        ...kit,
        'packages/payments/sim-pay/src/contest.ts':
          "import '@restro/core/connectors/payment-testing'",
      },
      ['payment-kit-only-from-tests'],
    )
    expect(lines).toHaveLength(1)
  })
})

describe('roles written past the commands are for tests and seeds only (#1271)', () => {
  const kit: Files = {
    ...base,
    'packages/core/src/testing/role-rows.ts': 'export const roleRows = 1',
  }

  it('rejects them from the web app, the worker and core, by name and by path', async () => {
    const lines = await expectRules(
      {
        ...kit,
        'apps/web/src/server/action/contest.ts': "import '@restro/core/role-rows-testing'",
        'apps/worker/src/jobs/pay.ts': "import '../../../../packages/core/src/testing/role-rows'",
        'packages/core/src/service/staff.ts': "import '../testing/role-rows'",
      },
      ['role-rows-only-from-tests-and-seeds'],
    )
    expect(lines).toHaveLength(3)
  })

  it('allows them in tests, their helpers and the seed scripts', async () => {
    await expectRules(
      {
        ...kit,
        'apps/web/scripts/seed-club.ts': "import '@restro/core/role-rows-testing'",
        'apps/worker/src/e2e/harness.ts': "import '@restro/core/role-rows-testing'",
        'apps/worker/tests/alerts.test.ts': "import '@restro/core/role-rows-testing'",
        'packages/core/src/testing/world.ts': "import './role-rows'",
        'packages/core/src/service/staff.test.ts': "import '../testing/role-rows'",
      },
      [],
    )
  })
})

describe('who may write a menu without a person being asked (#1272)', () => {
  const kit: Files = {
    ...base,
    'packages/core/src/access/seed-authority.ts': 'export const seedAuthority = 1',
    'packages/core/src/access/system-authority.ts': 'export const systemAuthority = 1',
  }

  it('rejects the seeds’ own from the web app, the worker and core, by name and by path', async () => {
    const lines = await expectRules(
      {
        ...kit,
        'apps/web/src/server/menus.ts': "import '@restro/core/seed-authority'",
        'apps/worker/src/jobs/stock.ts':
          "import '../../../../packages/core/src/access/seed-authority'",
        'packages/core/src/apply/tags.ts': "import '../access/seed-authority'",
      },
      ['seed-authority-only-from-tests-and-seeds', 'set-up-never-reached-from-the-app'],
    )
    expect(lines.filter((line) => line.startsWith('seed-authority-'))).toHaveLength(3)
  })

  it('rejects a job’s own from the web app, its scripts and core', async () => {
    const lines = await expectRules(
      {
        ...kit,
        'apps/web/src/server/menus.ts': "import '@restro/core/system-authority'",
        'apps/web/scripts/seed-club.ts': "import '@restro/core/system-authority'",
        'packages/core/src/apply/tags.ts': "import '../access/system-authority'",
      },
      ['system-authority-only-from-worker'],
    )
    expect(lines).toHaveLength(3)
  })

  it('allows the seeds’ own in tests and seeds, and a job’s own in the worker', async () => {
    await expectRules(
      {
        ...kit,
        'apps/web/scripts/seed-club.ts': "import '@restro/core/seed-authority'",
        'apps/worker/src/e2e/harness.ts': "import '@restro/core/seed-authority'",
        'packages/core/src/apply/tags.test.ts': "import '../access/seed-authority'",
        'apps/worker/src/jobs/stock.ts': "import '@restro/core/system-authority'",
      },
      [],
    )
  })
})

describe('who may make a venue as set-up (#1273)', () => {
  const kit: Files = {
    ...base,
    'packages/core/src/testing/prepare-venue.ts': 'export const prepareVenue = 1',
  }

  it('rejects it from the web app, the worker and core, by name and by path', async () => {
    const lines = await expectRules(
      {
        ...kit,
        'apps/web/src/server/venues-actions.ts': "import '@restro/core/prepare-venue'",
        'apps/worker/src/jobs/upload.ts':
          "import '../../../../packages/core/src/testing/prepare-venue'",
        'packages/core/src/apply/provision.ts': "import '../testing/prepare-venue'",
      },
      ['prepare-venue-only-from-tests-and-seeds', 'set-up-never-reached-from-the-app'],
    )
    expect(lines.filter((line) => line.startsWith('prepare-venue-'))).toHaveLength(3)
  })

  it('rejects it through a helper, however many files lie between', async () => {
    const lines = await expectRules(
      {
        ...kit,
        'packages/core/src/testing/world.ts': "import './prepare-venue'",
        'packages/core/src/service/shared.ts': "import '../testing/world'",
        'apps/worker/src/jobs/upload.ts': "import '../../../../packages/core/src/service/shared'",
      },
      ['set-up-never-reached-from-the-app'],
    )
    expect(lines).toEqual([
      'set-up-never-reached-from-the-app: apps/worker/src/jobs/upload.ts -> packages/core/src/testing/prepare-venue.ts',
      'set-up-never-reached-from-the-app: packages/core/src/service/shared.ts -> packages/core/src/testing/prepare-venue.ts',
    ])
  })

  it('allows it in tests, their helpers and the seed scripts', async () => {
    await expectRules(
      {
        ...kit,
        'apps/web/scripts/seed-club.ts': "import '@restro/core/prepare-venue'",
        'apps/worker/src/e2e/harness.ts': "import '@restro/core/prepare-venue'",
        'apps/worker/tests/world.ts': "import '@restro/core/prepare-venue'",
        'packages/core/src/testing/world.ts': "import './prepare-venue'",
        'packages/core/src/apply/tags.test.ts': "import '../testing/prepare-venue'",
      },
      [],
    )
  })
})

describe('who may make a new organisation (#1273)', () => {
  const kit: Files = {
    ...base,
    'packages/core/src/access/sign-up.ts': 'export const signUpAuthority = 1',
  }

  it('rejects its proof from the web app, the worker, a seed and core, by name and by path', async () => {
    const lines = await expectRules(
      {
        ...kit,
        'apps/web/src/server/organization-actions.ts': "import '@restro/core/sign-up'",
        'apps/web/scripts/seed-club.ts': "import '@restro/core/sign-up'",
        'apps/worker/src/jobs/upload.ts': "import '../../../../packages/core/src/access/sign-up'",
        'packages/core/src/access/index.ts': "export * from './sign-up'",
        'packages/core/src/testing/world.ts': "import '../access/sign-up'",
      },
      ['sign-up-proof-only-from-sign-up'],
    )
    expect(lines).toHaveLength(5)
  })

  it('allows it in the sign-up, in tests and in their one set-up helper', async () => {
    await expectRules(
      {
        ...kit,
        'apps/web/src/server/auth.ts': "import '@restro/core/sign-up'",
        'apps/worker/tests/world.ts': "import '@restro/core/sign-up'",
        'packages/core/src/testing/prepare-venue.ts': "import '../access/sign-up'",
        'packages/core/src/apply/provision.test.ts': "import '../access/sign-up'",
      },
      [],
    )
  })
})

describe('access made out of nothing is for tests only (#1269)', () => {
  const kit: Files = {
    ...base,
    'packages/core/src/service/access/testing.ts': "export { standing } from './standing'",
    'packages/core/src/service/access/standing.ts': 'export const standing = 1',
  }

  it('rejects it from the web app, the worker and core, by name and by path', async () => {
    const lines = await expectRules(
      {
        ...kit,
        'apps/web/src/server/action/contest.ts': "import '@restro/core/service/access-testing'",
        'apps/worker/src/jobs/pay.ts':
          "import '../../../../packages/core/src/service/access/testing'",
        'packages/core/src/service/index.ts': "import './access/testing'",
      },
      ['access-testing-only-from-tests'],
    )
    expect(lines).toHaveLength(3)
  })

  it('rejects it from the simulated POS and from a helper, whatever their names start with', async () => {
    const lines = await expectRules(
      {
        ...kit,
        'apps/web/src/connectors/sim/test-catalogue.ts':
          "import '@restro/core/service/access-testing'",
        'apps/web/src/server/test-database.ts': "import '@restro/core/service/access-testing'",
      },
      ['access-testing-only-from-tests', 'core-service-only-from-service-callers'],
    )
    expect(lines.filter((line) => line.startsWith('access-testing-only'))).toHaveLength(2)
  })

  it('rejects the file that makes it from the rest of core, and from any other package', async () => {
    const lines = await expectRules(
      {
        ...kit,
        'packages/core/src/service/access/convert.ts': "import './standing'",
        'packages/core/src/service/bills.ts': "import './access/standing'",
        'packages/core/src/service/bills.test.ts': "import './access/standing'",
        'apps/web/src/server/action/contest.ts':
          "import '../../../../../packages/core/src/service/access/standing'",
      },
      ['access-made-only-in-its-folder'],
    )
    expect(lines).toHaveLength(4)
  })

  it('allows both where they are needed', async () => {
    await expectRules(
      {
        ...kit,
        'apps/web/src/server/action/asked.test.ts': "import '@restro/core/service/access-testing'",
        'packages/core/src/service/access/index.ts': "export { standing } from './standing'",
        'packages/core/src/service/access/standing.test.ts': "import './standing'",
      },
      [],
    )
  })
})

describe('the purge role: only the worker purge job imports @restro/db/purge (D83)', () => {
  const withPurge: Files = {
    ...base,
    'packages/db/src/purge/index.ts': 'export const purge = 1',
  }

  it('rejects @restro/db/purge from the web app, core, and the worker outside its purge job', async () => {
    const lines = await expectRules(
      {
        ...withPurge,
        'apps/web/app/action.ts': "import '@restro/db/purge'",
        'packages/core/src/apply/erase.ts': "import '@restro/db/purge'",
        'apps/worker/src/jobs/barsy.ts': "import '@restro/db/purge'",
        'apps/worker/src/sync/run.ts': "import '../../../../packages/db/src/purge/index'",
      },
      ['db-purge-only-from-worker-purge-job'],
    )
    expect(lines).toHaveLength(4)
  })

  it('allows the worker purge job, by package name and by path, and the purge side itself', async () => {
    await expectRules(
      {
        ...withPurge,
        'packages/db/src/internal/pool.ts': 'export const pool = 1',
        'packages/db/src/purge/index.ts':
          "import { pool } from '../internal/pool'\nexport const purge = pool",
        'apps/worker/src/jobs/purge.ts': "import '@restro/db/purge'",
        'apps/worker/src/jobs/purge-venue.ts': "import '../../../../packages/db/src/purge/index'",
      },
      [],
    )
  })

  it('the read side never imports the purge side either', async () => {
    const lines = await expectRules(
      {
        ...withPurge,
        'packages/db/src/index.ts':
          "import { purge } from './purge/index'\nexport const db = purge",
      },
      ['db-read-side-no-write'],
    )
    expect(lines).toHaveLength(1)
  })
})

describe("the web app's @/ alias is resolved, so rules see aliased imports (#720)", () => {
  const aliasBase: Files = {
    ...base,
    'packages/assets/src/index.ts': 'export const assets = 1',
    'packages/core/src/service/index.ts': 'export const applyService = 1',
    'apps/web/src/server/db.ts': 'export const pool = 1',
    'apps/web/src/server/orders.ts':
      "import '@restro/core/service'\nimport { pool } from './db'\nexport const orders = pool",
    'apps/web/src/guest/view.ts': 'export const view = 1',
  }

  it('rejects @/server from every guest folder (rule 4, guest-page-reads-published-files-only)', async () => {
    const lines = await expectRules(
      {
        ...aliasBase,
        'apps/web/app/m/[venue]/page.ts': "import '@/server/db'",
        'apps/web/app/book/[...address]/page.ts': "import '@/server/orders'",
        'apps/web/src/guest/server.ts': "import { pool } from '@/server/db'\nexport const p = pool",
        'apps/web/src/guest/type-only.ts':
          "import type { orders } from '@/server/orders'\nexport type T = typeof orders",
      },
      ['guest-page-reads-published-files-only'],
    )
    expect(lines).toHaveLength(4)
    for (const line of lines) expect(line).toMatch(/-> apps\/web\/src\/server\//)
  })

  it('rejects an aliased import of apps/ from the shell, a face and the assets store', async () => {
    const lines = await expectRules(
      {
        ...aliasBase,
        'packages/shell/src/a.ts': "import '@/server/db'",
        'packages/faces/some-face/src/b.ts': "import '@/server/db'",
        'packages/assets/src/c.ts': "import '@/server/db'",
        'packages/core/src/d.ts': "import '@/server/db'",
      },
      [
        'assets-no-database-or-barsy',
        'faces-only-react-and-shell',
        'packages-never-import-apps',
        'pure-layers-no-data-or-apps',
      ],
    )
    expect(lines.filter((line) => line.startsWith('packages-never-import-apps'))).toHaveLength(4)
    expect(lines.filter((line) => line.startsWith('pure-layers-no-data-or-apps'))).toHaveLength(2)
    expect(lines.filter((line) => line.startsWith('assets-no-database-or-barsy'))).toHaveLength(1)
  })

  it('sees a cycle that goes through an aliased import (no-circular)', async () => {
    await expectRules(
      {
        ...aliasBase,
        'apps/web/src/composer/a.ts': "import { b } from '@/composer/b'\nexport const a = b",
        'apps/web/src/composer/b.ts': "import { a } from './a'\nexport const b = a",
      },
      ['no-circular'],
    )
  })

  it('still allows the legal aliased imports', async () => {
    await expectRules(
      {
        ...aliasBase,
        // Server code, route handlers and admin screens use their own server code through the alias.
        'apps/web/src/server/tonight.ts':
          "import { orders } from '@/server/orders'\nexport const t = orders",
        'apps/web/app/api/order/route.ts':
          "import { orders } from '@/server/orders'\nexport const r = orders",
        'apps/web/src/composer/panel.ts':
          "import { view } from '@/guest/view'\nexport const c = view",
        // The guest code may use the alias for its own files.
        'apps/web/app/m/[venue]/page.ts':
          "import { view } from '@/guest/view'\nexport const p = view",
        'apps/web/src/guest/menu.ts': "import { view } from '@/guest/view'\nexport const m = view",
      },
      [],
    )
  })

  it('does not swallow other package imports: @restro/db and the connector rules still fire', async () => {
    await expectRules(
      {
        ...aliasBase,
        'apps/web/src/guest/db.ts': "import '@restro/db'",
        'apps/web/src/composer/barsy.ts': "import '@restro/barsy'",
      },
      ['connectors-only-from-worker', 'guest-page-reads-published-files-only', 'web-no-connectors'],
    )
  })
})

describe('one folder per module: no module imports another (#466)', () => {
  const modules: Files = {
    ...base,
    'apps/web/src/ordering/a.ts': 'export const a = 1',
    'apps/web/src/reservations/b.ts': 'export const b = 1',
    'apps/web/src/songs/c.ts': 'export const c = 1',
    'apps/web/src/venue-settings/d.ts': 'export const d = 1',
    'apps/web/src/service/shared.ts': 'export const shared = 1',
    'apps/web/src/composer/menu.ts': 'export const menu = 1',
  }

  it('allows a module to import itself, the shared folder and the menu', async () => {
    const lines = await expectRules(
      {
        ...modules,
        'apps/web/src/ordering/own.ts': "import { a } from './a'\nexport const own = a",
        'apps/web/src/ordering/own-alias.ts':
          "import { a } from '@/ordering/a'\nexport const x = a",
        'apps/web/src/reservations/shared.ts':
          "import { shared } from '../service/shared'\nimport { menu } from '@/composer/menu'\nexport const y = [shared, menu]",
      },
      [],
    )
    expect(lines).toHaveLength(0)
  })

  it('rejects an import of another module, relative or by the @/ alias', async () => {
    const lines = await expectRules(
      {
        ...modules,
        'apps/web/src/ordering/x1.ts': "import { b } from '../reservations/b'\nexport const x1 = b",
        'apps/web/src/ordering/x2.ts': "import { b } from '@/reservations/b'\nexport const x2 = b",
        'apps/web/src/reservations/x3.ts': "import { c } from '@/songs/c'\nexport const x3 = c",
        'apps/web/src/songs/x4.ts': "import { d } from '../venue-settings/d'\nexport const x4 = d",
        'apps/web/src/venue-settings/x5.ts':
          "import { a } from '@/ordering/a'\nexport const x5 = a",
      },
      ['modules-do-not-import-modules'],
    )
    expect(lines.filter((line) => line.startsWith('modules-do-not-import-modules'))).toHaveLength(5)
  })

  it('refuses the ordering action rows importing the reservation money file: no exception is left', async () => {
    const lines = await expectRules(
      {
        ...modules,
        'apps/web/src/reservations/reservation-money.tsx': 'export const money = 1',
        'apps/web/src/ordering/action-rows.tsx': [
          "import { money } from '@/reservations/reservation-money'",
          "import { money as money2 } from '../reservations/reservation-money'",
          'export const rows = [money, money2]',
        ].join('\n'),
      },
      ['modules-do-not-import-modules'],
    )
    expect(lines.filter((line) => line.startsWith('modules-do-not-import-modules'))).toHaveLength(1)
  })

  it('keeps shared ground free of modules: service/ imports none of them', async () => {
    const lines = await expectRules(
      {
        ...modules,
        'apps/web/src/service/x1.ts': "import { a } from '@/ordering/a'\nexport const x1 = a",
        'apps/web/src/service/x2.ts': "import { b } from '../reservations/b'\nexport const x2 = b",
        'apps/web/src/service/x3.ts': "import { c } from '@/songs/c'\nexport const x3 = c",
        'apps/web/src/service/x4.ts':
          "import { d } from '../venue-settings/d'\nexport const x4 = d",
      },
      ['service-imports-no-module'],
    )
    expect(lines.filter((line) => line.startsWith('service-imports-no-module'))).toHaveLength(4)
  })
})

describe('the permission list and what somebody holds', () => {
  const access: Files = {
    ...base,
    'packages/core/src/modules.ts': 'export const modules = 1',
    'packages/core/src/access/list.ts': 'export const list = 1',
    'packages/core/src/access/closed.ts':
      "import { modules } from '../modules'\nimport { list } from './list'\nexport const makeHeld = [modules, list]",
    'packages/core/src/access/index.ts': "export { makeHeld } from './closed'",
    'packages/core/src/service/access/held.ts':
      "import { makeHeld } from '../../access/closed'\nexport const held = makeHeld",
    'packages/core/src/apply/writer.ts':
      "import { makeHeld } from '../access/index'\nexport const w = makeHeld",
  }

  it('allows the list, the check that makes them, and anybody who asks through the index', async () => {
    await expectRules(access, [])
  })

  it('rejects the list reading anything: a database, a file, a package, another part of core', async () => {
    const lines = await expectRules(
      {
        ...access,
        'packages/core/src/access/db.ts':
          "import { db } from '../../../db/src/index'\nexport const a = db",
        'packages/core/src/access/file.ts':
          "import { readFileSync } from 'node:fs'\nexport const b = readFileSync",
        'packages/core/src/access/package.ts': "import '@restro/db'",
        'packages/core/src/access/part.ts':
          "import { core } from '../index'\nexport const c = core",
      },
      ['core-access-reads-nothing'],
    )
    expect(lines).toHaveLength(4)
  })

  it('rejects the makers from the rest of core, the web app and the worker', async () => {
    const lines = await expectRules(
      {
        ...access,
        'packages/core/src/apply/make.ts':
          "import { makeHeld } from '../access/closed'\nexport const a = makeHeld",
        'packages/core/src/service/grants.ts':
          "import { makeHeld } from '../access/closed'\nexport const b = makeHeld",
        'apps/web/src/server/make.ts':
          "import { makeHeld } from '../../../../packages/core/src/access/closed'\nexport const c = makeHeld",
        'apps/worker/src/make.ts':
          "import { makeHeld } from '../../../packages/core/src/access/closed'\nexport const d = makeHeld",
      },
      ['access-makers-only-from-access'],
    )
    expect(lines).toHaveLength(4)
  })

  it('lets the engine alone hand on a command’s proof: no command, writer, screen or job', async () => {
    const passed: Files = {
      ...access,
      'packages/core/src/service/access/passed.ts': 'export const proofOfCommand = 1',
      'packages/core/src/service/engine.ts':
        "import { proofOfCommand } from './access/passed'\nexport const e = proofOfCommand",
      'packages/core/src/service/definition.ts':
        "import { proofOfCommand } from './access/passed'\nexport const d = proofOfCommand",
    }
    await expectRules(passed, [])
    const lines = await expectRules(
      {
        ...passed,
        'packages/core/src/service/command.ts':
          "import { proofOfCommand } from './access/passed'\nexport const a = proofOfCommand",
        'packages/core/src/service/access/other.ts':
          "import { proofOfCommand } from './passed'\nexport const b = proofOfCommand",
        'apps/web/src/server/pass.ts':
          "import { proofOfCommand } from '../../../../packages/core/src/service/access/passed'\nexport const c = proofOfCommand",
        'apps/worker/src/pass.ts':
          "import { proofOfCommand } from '../../../packages/core/src/service/access/passed'\nexport const f = proofOfCommand",
      },
      ['passed-proof-only-from-engine'],
    )
    expect(lines).toHaveLength(4)
  })
})

describe('coverage of the rule set', () => {
  it('has a case above for every forbidden rule in the config', () => {
    const configured = (config.forbidden ?? []).map((rule) => rule.name).sort()
    expect(configured.length).toBeGreaterThanOrEqual(6)
    expect([...seenRules].sort()).toEqual(configured)
  })
})
