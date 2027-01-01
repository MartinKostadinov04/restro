// Import rules for the monorepo (CLAUDE.md "Import boundaries"; docs/architecture/stack.md,
// "Repository and boundaries"). Run with `pnpm deps:check`; CI fails on any error.
//
// Paths are relative to the repository root. Workspace packages export TypeScript source, so
// an import of '@restro/db' resolves to a file under packages/db/. A package that is not
// declared as a dependency cannot be resolved, and then dependency-cruiser reports the
// import as written ('@restro/db'). Every rule therefore matches both forms.
//
// scripts/depcruise-rules.test.ts proves that each rule below fires on a forbidden import.
// Keep the two in step: a new rule needs a new case there.

/** Node built-ins that touch the outside world. Matches 'fs', 'node:fs' and 'fs/promises'. */
const NODE_IO_BUILTINS = [
  'child_process',
  'cluster',
  'dgram',
  'dns',
  'fs',
  'http',
  'http2',
  'https',
  'net',
  'tls',
].map((name) => `^(node:)?${name}(/|$)`)

/**
 * Every connector package (CLAUDE.md "Three layers"): barsy's and those under packages/connectors/
 * (the simulated POS today, D124). Rules that keep connectors out of a layer match all of them, so
 * no connector, old or new, falls out of a guard.
 */
const CONNECTOR_PACKAGES = [
  '^packages/barsy/',
  '^@restro/barsy(/|$)',
  '^packages/connectors/',
  '^@restro/sim-pos(/|$)',
]

/**
 * Every payment provider package (D127, #104): those under packages/payments/ (the simulated
 * provider `sim-pay` and Stripe's). Only the worker calls a provider.
 */
const PAYMENT_PACKAGES = ['^packages/payments/', '^@restro/(sim-pay|stripe)(/|$)']

/**
 * The music search's provider packages (D182, #522): those under packages/music/. Deliberately
 * NOT in CONNECTOR_PACKAGES and NOT in PAYMENT_PACKAGES, and `connectors-only-from-worker`,
 * `web-no-connectors` and `payments-only-from-worker` must not be stretched to reach them
 * (D182 point 3). Those rules exist for two reasons that do not apply here: a POS write is a
 * waiter's action with a venue's real bill behind it, and a payment moves money. A music search
 * reads a public catalogue and writes nothing, and a guest is waiting for the answer, so it runs
 * server-side in the web app rather than in the worker. The rule that keeps it in its place is
 * `music-only-from-web-music-and-worker` below.
 */
const MUSIC_PACKAGES = ['^packages/music/', '^@restro/youtube(/|$)']

/**
 * A payment provider's own libraries, server SDK and browser card form alike (D126, D127). The web
 * app reaches them only through its connector folders (apps/web/src/connectors/<kind>/).
 */
const PROVIDER_LIBRARIES = ['stripe', '@stripe'].flatMap((name) => [
  `^${name}(/|$)`,
  `(^|/)node_modules/${name}/`,
])

/** Database drivers and job queues: I/O that shell and faces must never reach. */
const IO_PACKAGES = ['pg', 'pg-boss', 'postgres'].flatMap((name) => [
  `^${name}(/|$)`,
  `(^|/)node_modules/${name}/`,
])

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    // 1. Shell and faces are pure: they read a snapshot and render it (rule 4).
    {
      name: 'pure-layers-no-data-or-apps',
      severity: 'error',
      comment:
        'packages/shell and packages/faces/* must not import @restro/db, a connector, @restro/core/service, @restro/core/events, @restro/assets or anything under apps/.',
      from: { path: ['^packages/shell/', '^packages/faces/'] },
      to: {
        path: [
          '^packages/db/',
          '^@restro/db(/|$)',
          ...CONNECTOR_PACKAGES,
          '^packages/core/src/service/',
          '^@restro/core/service(/|$)',
          '^packages/core/src/events/',
          '^@restro/core/events(/|$)',
          '^packages/assets/',
          '^@restro/assets(/|$)',
          '^apps/',
          '^@restro/(web|worker)(/|$)',
        ],
      },
    },
    {
      name: 'pure-layers-no-io-builtins',
      severity: 'error',
      comment:
        'packages/shell and packages/faces/* must not use Node built-ins that do I/O (fs, net, http, child_process, ...).',
      from: { path: ['^packages/shell/', '^packages/faces/'] },
      to: { path: NODE_IO_BUILTINS },
    },
    {
      name: 'pure-layers-no-database-drivers',
      severity: 'error',
      comment: 'packages/shell and packages/faces/* must not import pg, pg-boss or postgres.',
      from: { path: ['^packages/shell/', '^packages/faces/'] },
      to: { path: IO_PACKAGES },
    },

    // 1b. A face is a pure function from a view model to markup, and the registry loads it by
    //     name (SH-04): it may use React and the shell's types and helpers, nothing else. Not
    //     even core: a face that needs a core helper asks for it to be put into the shell, so
    //     the contract between host and face stays one package wide. `$1` is the face's own
    //     folder, which it may of course import. Test files and the `test-*` helpers beside them
    //     are exempt (they use vitest, Testing Library and the shell's `testing` fixtures); the
    //     shell's `testing` folder is otherwise off limits.
    {
      name: 'faces-only-react-and-shell',
      severity: 'error',
      comment:
        'A file under packages/faces/<face>/src/ (tests and test-* helpers excepted) may import only its own package, react, react-dom (and their internals, such as react/jsx-runtime and scheduler) and @restro/shell (not @restro/shell/testing). No @restro/core, no icon or UI library, no other face: the face stays a function of its view model, and its code stays small for the guest who downloads it.',
      from: {
        path: '^packages/faces/([^/]+)/src/',
        pathNot: ['\\.test\\.[jt]sx?$', '(^|/)test-[^/]+\\.[jt]sx?$'],
      },
      to: {
        pathNot: [
          '^packages/faces/$1/',
          '^(react|react-dom|scheduler)(/|$)',
          '(^|/)node_modules/(react|react-dom|scheduler)/',
          '^packages/shell/(?!testing/)',
          '^@restro/shell(/(?!testing(/|$))|$)',
        ],
      },
    },

    // 2. One write path per kind of data (rule 1 as D122 §9 puts it): only apply() (the menu
    //    side), applyService() (the service side) and recordEvents() (the guest events, D142) may
    //    use the write side of the db package, and the package has exactly two doors. Which tables
    //    each one writes is pinned by packages/core/src/write-targets.test.ts.
    {
      name: 'db-write-only-from-core-write-paths',
      severity: 'error',
      comment:
        'Only files under packages/core/src/apply/, packages/core/src/service/ and packages/core/src/events/ may import @restro/db/write.',
      from: { pathNot: ['^packages/core/src/(apply|events|service)/', '^packages/db/'] },
      to: { path: ['^packages/db/src/write(/|\\.|$)', '^@restro/db/write(/|$)'] },
    },
    {
      name: 'db-purge-only-from-worker-purge-job',
      severity: 'error',
      comment:
        'Only the worker purge job (apps/worker/src/jobs/purge*) may import @restro/db/purge: the purge role is the only one with DELETE on venue data (D83), and nothing else may erase anything.',
      from: { pathNot: ['^apps/worker/src/jobs/purge', '^packages/db/'] },
      to: { path: ['^packages/db/src/purge(/|\\.|$)', '^@restro/db/purge(/|$)'] },
    },
    {
      name: 'db-entry-points-only',
      severity: 'error',
      comment:
        'Outside packages/db, import the database package only through its three entry points, @restro/db, @restro/db/write and @restro/db/purge (packages/db/src/index.ts, packages/db/src/write/index.ts and packages/db/src/purge/index.ts). Anything else under packages/db/src, such as the connection pool, would let code run queries outside a tenant-scoped transaction.',
      from: { pathNot: '^packages/db/' },
      to: {
        path: [
          '^packages/db/src/(?!(index|write/index|purge/index)\\.ts$)',
          '^@restro/db/src(/|$)',
        ],
      },
    },
    {
      name: 'db-read-side-no-write',
      severity: 'error',
      comment:
        'Inside packages/db/src, only files under packages/db/src/write/ or packages/db/src/purge/ may import packages/db/src/write or packages/db/src/purge: the read side (the @restro/db entry, the pool, the schema) must never reach them, or the read-only entry point could end up exposing a write or purge transaction.',
      from: { path: '^packages/db/src/', pathNot: '^packages/db/src/(write|purge)/' },
      to: { path: '^packages/db/src/(write|purge)(/|\\.|$)' },
    },

    // The service write path is server code: the worker, the guest API's route handlers and the
    // admin's server actions call it; the shell, a face or a guest page never do.
    {
      name: 'core-service-only-from-service-callers',
      severity: 'error',
      comment:
        "Only apps/worker, the web app's route handlers (apps/web/app/api/) and its server code (apps/web/src/server/, where the server actions live) may import @restro/core/service (packages/core/src/service/).",
      from: {
        pathNot: [
          '^apps/worker/',
          '^apps/web/app/api/',
          '^apps/web/src/server/',
          '^packages/core/src/service/',
        ],
      },
      to: { path: ['^packages/core/src/service/', '^@restro/core/service(/|$)'] },
    },

    // The guest events' write path (D142) is server code too: the service write path records what
    // it decided, the worker records a payment's end, and the guest API's route handlers record
    // what a phone reported. The shell, a face or a guest page never do (rule 4: a guest page
    // never reads or writes the database; it posts to the guest API).
    {
      name: 'core-events-only-from-event-callers',
      severity: 'error',
      comment:
        "Only apps/worker, the web app's route handlers (apps/web/app/api/), its server code (apps/web/src/server/) and the service write path (packages/core/src/service/) may import @restro/core/events (packages/core/src/events/).",
      from: {
        pathNot: [
          '^apps/worker/',
          '^apps/web/app/api/',
          '^apps/web/src/server/',
          '^packages/core/src/service/',
          '^packages/core/src/events/',
        ],
      },
      to: { path: ['^packages/core/src/events/', '^@restro/core/events(/|$)'] },
    },

    // The permission list (packages/core/src/access, the permissions plan §3). The pages, the menu
    // side and the worker all read it, so it stays data: no database, no network, nothing that has
    // one. And only the check that reads a person's roles may make what they hold: everybody else
    // asks a finished `Held`, `Access` or `Can`.
    {
      name: 'core-access-reads-nothing',
      severity: 'error',
      comment:
        'packages/core/src/access/ imports its own files and the list of modules (packages/core/src/modules.ts), and nothing else.',
      from: { path: ['^packages/core/src/access/'], pathNot: ['\\.test\\.ts$'] },
      to: { pathNot: ['^packages/core/src/access/', '^packages/core/src/modules\\.ts$'] },
    },
    {
      name: 'access-makers-only-from-access',
      severity: 'error',
      comment:
        'Only packages/core/src/access/ and packages/core/src/service/access/ may import the makers of Held, Access and Can (packages/core/src/access/closed.ts).',
      from: { pathNot: ['^packages/core/src/access/', '^packages/core/src/service/access/'] },
      to: { path: ['^packages/core/src/access/closed'] },
    },
    {
      name: 'passed-proof-only-from-engine',
      severity: 'error',
      comment:
        "Only the service engine may hand on a command's proof (packages/core/src/service/access/passed.ts): it has checked that command in the same transaction. service/definition.ts names its type.",
      from: {
        pathNot: [
          '^packages/core/src/service/engine\\.ts$',
          '^packages/core/src/service/definition\\.ts$',
          '^packages/core/src/service/access/.*\\.test\\.ts$',
        ],
      },
      to: { path: ['^packages/core/src/service/access/passed'] },
    },

    // 3 and 4. Connectors are called by the worker only (CLAUDE.md "Never": the web never calls a
    //    POS). These replace barsy-only-from-worker and web-no-barsy and cover every connector
    //    package (D67: a guard only tightens).
    {
      name: 'connectors-only-from-worker',
      severity: 'error',
      comment:
        'Only apps/worker may import a connector package (@restro/barsy, anything under packages/connectors/); a connector package may import itself.',
      from: { pathNot: ['^apps/worker/', '^packages/barsy/', '^packages/connectors/'] },
      to: { path: CONNECTOR_PACKAGES },
    },
    {
      name: 'web-no-connectors',
      severity: 'error',
      comment:
        'apps/web must not import a connector package. It reads what a connector reported from Postgres.',
      from: { path: '^apps/web/' },
      to: { path: CONNECTOR_PACKAGES },
    },

    // Paying (D127, #104). The worker makes every call to a payment provider; the web app only
    // checks a notice's signature and loads the provider's card form, each through its connector
    // folder; the notice route records the notice and does nothing else.
    {
      name: 'payments-only-from-worker',
      severity: 'error',
      comment:
        'Only apps/worker may import a payment provider package (anything under packages/payments/); a provider package may import itself.',
      from: { pathNot: ['^apps/worker/', '^packages/payments/'] },
      to: { path: PAYMENT_PACKAGES },
    },
    {
      name: 'web-provider-only-through-connectors',
      severity: 'error',
      comment:
        "apps/web may import a payment provider's libraries (stripe, @stripe/*) only in apps/web/src/connectors/<kind>/.",
      from: { path: '^apps/web/', pathNot: '^apps/web/src/connectors/[^/]+/' },
      to: { path: PROVIDER_LIBRARIES },
    },
    // The music search (D182, #522). Shaped like `web-provider-only-through-connectors` above:
    // two importers by path and everything else refused. `apps/web/src/music/` is the server-only
    // folder that holds the server action and reads the key; `apps/worker/` is D174's refresh job,
    // the one music call that is nobody's keystroke. Refused by this one rule: every other path
    // under apps/web (a guest page, a face's preview, a screen), packages/shell, packages/faces/*,
    // packages/core, packages/db, a connector package and a payment provider package. A face never
    // learns there is a provider at all; it is handed songs.
    {
      name: 'music-only-from-web-music-and-worker',
      severity: 'error',
      comment:
        'Only apps/web/src/music/ and apps/worker/ may import a music provider package (anything under packages/music/); a music package may import itself. Not a connector and not a payment provider (D182): never add it to CONNECTOR_PACKAGES or PAYMENT_PACKAGES instead.',
      from: { pathNot: ['^apps/web/src/music/', '^apps/worker/', '^packages/music/'] },
      to: { path: MUSIC_PACKAGES },
    },
    // The song catalogue's one writer (D173 point 4): our own record of the music service's tracks
    // is written by `packages/core/src/service/song-catalogue.ts` and called from two places only
    // — the web app's record of the song a guest just chose, and the worker's nightly refresh.
    // Shaped on `notice-route-records-only` next door: "no other caller" is a check, not a
    // sentence in a ticket. The search itself writes nothing (D174).
    {
      name: 'song-catalogue-only-from-its-two-callers',
      severity: 'error',
      comment:
        'Only apps/web/src/server/songs/ (the song a guest chose) and apps/worker/src/jobs/song-refresh* (the nightly refresh) may import the song catalogue writer, @restro/core/service/song-catalogue (packages/core/src/service/song-catalogue.ts): D173 gives the table one entry point and names its callers.',
      from: {
        pathNot: [
          '^apps/web/src/server/songs/',
          '^apps/worker/src/jobs/song-refresh',
          '^packages/core/src/service/song-catalogue',
        ],
      },
      to: {
        path: [
          '^packages/core/src/service/song-catalogue(/|\\.|$)',
          '^@restro/core/service/song-catalogue$',
        ],
      },
    },
    {
      name: 'notice-route-records-only',
      severity: 'error',
      comment:
        'The notice route (apps/web/app/api/payments/notices/) may import from @restro/core/service only its notices module (`@restro/core/service/notices`, a file or a folder, exporting `recordProviderNotice`): it stores the notice, and a worker job acts on it.',
      from: { path: '^apps/web/app/api/payments/notices/' },
      to: {
        path: ['^packages/core/src/service/', '^@restro/core/service(/|$)'],
        pathNot: ['^packages/core/src/service/notices(\\.ts$|/)', '^@restro/core/service/notices$'],
      },
    },

    // Sealed credentials (D55): the web seals with the worker's public key; only the worker
    // opens. The opening half (packages/core/src/seal/open/, `@restro/core/seal-open`) holds
    // every use of the private key, so nothing else may import it, the web app least of all.
    {
      name: 'seal-open-only-from-worker',
      severity: 'error',
      comment:
        'Only apps/worker may import @restro/core/seal-open (packages/core/src/seal/open/): opening sealed credentials needs the private key, which only the worker holds.',
      from: { pathNot: ['^apps/worker/', '^packages/core/src/seal/open/'] },
      to: { path: ['^packages/core/src/seal/open/', '^@restro/core/seal-open(/|$)'] },
    },

    // 5. Dependencies point one way: apps use packages, never the other way round.
    {
      name: 'packages-never-import-apps',
      severity: 'error',
      comment: 'Nothing under packages/ may import from apps/.',
      from: { path: '^packages/' },
      to: { path: ['^apps/', '^@restro/(web|worker)(/|$)'] },
    },
    {
      name: 'assets-no-database-or-barsy',
      severity: 'error',
      comment:
        'packages/assets (the asset store, shared by apps/web and apps/worker) must not import @restro/db, a connector or anything under apps/. The stores hold bytes and sign links; the apps own the database rows.',
      from: { path: '^packages/assets/' },
      to: {
        path: [
          '^packages/db/',
          '^@restro/db(/|$)',
          ...CONNECTOR_PACKAGES,
          '^apps/',
          '^@restro/(web|worker)(/|$)',
        ],
      },
    },

    // SH-06 (D72), the services of a face. A face's preview adapter (its `./preview` subpath, e.g.
    // `@restro/editorial-market/preview`) is a make-believe host for the admin's preview: a guest
    // page must never import it, or demo data could reach a venue's guests. And a face draws the
    // amounts the host gives it without adding them up: the money arithmetic the shell exports for
    // that adapter (`@restro/shell/money`) is for a face's `preview/` folder alone.
    {
      name: 'guest-never-imports-face-preview',
      severity: 'error',
      comment:
        'apps/web/app/m and apps/web/src/guest (the guest phone page) must not import the ./preview subpath of any face (packages/faces/*/src/preview): it is the admin-only demo host, and a guest page binds real services or none (D72).',
      from: { path: ['^apps/web/app/m/', '^apps/web/app/book/', '^apps/web/src/guest/'] },
      to: { path: ['^packages/faces/[^/]+/src/preview(/|$)', '^@restro/[^/]+/preview(/|$)'] },
    },
    {
      name: 'faces-money-math-only-in-preview',
      severity: 'error',
      comment:
        'Under packages/faces/, only a preview/ folder may import @restro/shell/money (packages/shell/src/money-math.ts): a face draws the amounts the host gives it and never adds them up (D72, rule 8).',
      from: { path: '^packages/faces/', pathNot: '(^|/)preview/' },
      to: { path: ['^packages/shell/src/money-math\\.ts$', '^@restro/shell/money(/|$)'] },
    },

    // The connector conformance kit (#65) is a test harness, like the shell's `testing` fixtures:
    // its toy POS and fault switches must never reach a connector's or an app's own code.
    {
      name: 'connector-kit-only-from-tests',
      severity: 'error',
      comment:
        'Only tests (*.test.ts) and test-* helpers may import the connector conformance kit, @restro/core/connectors/testing (packages/core/src/connectors/service/testing/); the kit may import its own files.',
      from: {
        pathNot: [
          '\\.test\\.[jt]sx?$',
          '(^|/)test-[^/]+\\.[jt]sx?$',
          '^packages/core/src/connectors/service/testing/',
        ],
      },
      to: {
        path: [
          '^packages/core/src/connectors/service/testing/',
          '^@restro/core/connectors/testing(/|$)',
        ],
      },
    },
    // The payment conformance suite (#103) likewise: it registers Vitest tests and drives a
    // provider through faults, so only a provider package's tests reach it.
    {
      name: 'payment-kit-only-from-tests',
      severity: 'error',
      comment:
        'Only tests (*.test.ts) and test-* helpers may import the payment conformance suite, @restro/core/connectors/payment-testing (packages/core/src/connectors/payment/testing/); the suite may import its own files.',
      from: {
        pathNot: [
          '\\.test\\.[jt]sx?$',
          '(^|/)test-[^/]+\\.[jt]sx?$',
          '^packages/core/src/connectors/payment/testing/',
        ],
      },
      to: {
        path: [
          '^packages/core/src/connectors/payment/testing/',
          '^@restro/core/connectors/payment-testing(/|$)',
        ],
      },
    },

    // Standings made from chosen permissions (#1269): they are access out of nothing.
    {
      name: 'access-testing-only-from-tests',
      severity: 'error',
      comment:
        'Only tests (*.test.ts) may import @restro/core/service/access-testing (packages/core/src/service/access/testing.ts): it makes access without reading any role. No test-* helper needs it, and a production file may have such a name (test-catalogue.ts).',
      from: { pathNot: '\\.test\\.[jt]sx?$' },
      to: {
        path: [
          '^packages/core/src/service/access/testing\\.ts$',
          '^@restro/core/service/access-testing(/|$)',
        ],
      },
    },
    // Roles and who holds them, written past applyService and applyOrganization (rule 1, D212).
    {
      name: 'role-rows-only-from-tests-and-seeds',
      severity: 'error',
      comment:
        'Only tests, their helpers, the end-to-end harnesses and the seed scripts may import @restro/core/role-rows-testing (packages/core/src/testing/role-rows.ts): it writes roles as the database owner. The app writes them through applyService and applyOrganization.',
      from: {
        pathNot: [
          '\\.test\\.[jt]sx?$',
          '(^|/)tests/',
          '^apps/web/src/server/access-record/',
          '^apps/web/scripts/',
          '^apps/worker/src/e2e/',
          '^packages/core/src/testing/',
        ],
      },
      to: {
        path: [
          '^packages/core/src/testing/role-rows\\.ts$',
          '^@restro/core/role-rows-testing(/|$)',
        ],
      },
    },
    // A menu write names who may make it (D212): a person through core/service, a job through the
    // system's reasons, a seed or a test through its own.
    {
      name: 'seed-authority-only-from-tests-and-seeds',
      severity: 'error',
      comment:
        'Only tests, their helpers, the end-to-end harnesses and the seed scripts may import @restro/core/seed-authority (packages/core/src/access/seed-authority.ts): it may write any menu, whoever is named. A person writes through menuAuthority (@restro/core/service), a job through @restro/core/system-authority.',
      from: {
        pathNot: [
          '\\.test\\.[jt]sx?$',
          '(^|/)tests/',
          '^apps/web/src/server/access-record/',
          '^apps/web/scripts/',
          '^apps/worker/src/e2e/',
          '^packages/core/src/testing/',
        ],
      },
      to: {
        path: [
          '^packages/core/src/access/seed-authority\\.ts$',
          '^@restro/core/seed-authority(/|$)',
        ],
      },
    },
    // An organisation, a venue and a first menu made as set-up, with nobody asked (#1273).
    {
      name: 'prepare-venue-only-from-tests-and-seeds',
      severity: 'error',
      comment:
        'Only tests, their helpers, the end-to-end harnesses and the seed scripts may import @restro/core/prepare-venue (packages/core/src/testing/prepare-venue.ts): it makes organisations, venues and first menus as set-up. The app makes them through the writers in @restro/core/apply.',
      from: {
        pathNot: [
          '\\.test\\.[jt]sx?$',
          '(^|/)tests/',
          '^apps/web/src/server/access-record/',
          '^apps/web/scripts/',
          '^apps/worker/src/e2e/',
          '^packages/core/src/testing/',
        ],
      },
      to: {
        path: [
          '^packages/core/src/testing/prepare-venue\\.ts$',
          '^@restro/core/prepare-venue(/|$)',
        ],
      },
    },
    // The two rules above see one import. A helper that brings the set-up in would carry it into the
    // app unseen, so nothing the app is built from may reach it, however many files lie between.
    {
      name: 'set-up-never-reached-from-the-app',
      severity: 'error',
      comment:
        'A file the app is built from reaches packages/core/src/testing/prepare-venue.ts or packages/core/src/access/seed-authority.ts through the files it imports: they write with nobody asked. Import what you need from a file that does not bring them in.',
      from: {
        pathNot: [
          '\\.test\\.[jt]sx?$',
          '(^|/)tests/',
          '^apps/web/src/server/access-record/',
          '^apps/web/scripts/',
          '^apps/worker/src/e2e/',
          '^packages/core/src/testing/',
          // What tests share, in the folder of what they test.
          '^packages/core/src/service/songs/test-cards\\.ts$',
          '^apps/web/src/server/security/attack-table\\.ts$',
        ],
      },
      to: {
        path: [
          '^packages/core/src/testing/prepare-venue\\.ts$',
          '^packages/core/src/access/seed-authority\\.ts$',
        ],
        reachable: true,
      },
    },
    // A new organisation has nobody in it to ask, so its writer takes the sign-up's own proof.
    {
      name: 'sign-up-proof-only-from-sign-up',
      severity: 'error',
      comment:
        'Only the sign-up (apps/web/src/server/auth.ts), tests and their set-up (packages/core/src/testing/prepare-venue.ts) may import @restro/core/sign-up (packages/core/src/access/sign-up.ts): it makes a new organisation with nobody asked. Everything in an organisation that is there asks its people: apps/web/src/server/menu-authority.ts.',
      from: {
        pathNot: [
          '\\.test\\.[jt]sx?$',
          '(^|/)tests/',
          '^apps/web/src/server/auth\\.ts$',
          '^packages/core/src/testing/prepare-venue\\.ts$',
        ],
      },
      to: {
        path: ['^packages/core/src/access/sign-up\\.ts$', '^@restro/core/sign-up(/|$)'],
      },
    },
    {
      name: 'system-authority-only-from-worker',
      severity: 'error',
      comment:
        "Only the worker's jobs and tests may import @restro/core/system-authority (packages/core/src/access/system-authority.ts): nobody's permission is asked of a job. In the web app a person always acts: apps/web/src/server/menu-authority.ts.",
      from: { pathNot: ['\\.test\\.[jt]sx?$', '(^|/)tests/', '^apps/worker/src/'] },
      to: {
        path: [
          '^packages/core/src/access/system-authority\\.ts$',
          '^@restro/core/system-authority(/|$)',
        ],
      },
    },
    {
      name: 'access-made-only-in-its-folder',
      severity: 'error',
      comment:
        "Only access/index.ts, access/testing.ts and standing.ts's own test may import packages/core/src/service/access/standing.ts: it makes access from whatever it is given. Read somebody's standing with readStanding, from packages/core/src/service/access.",
      from: {
        pathNot: '^packages/core/src/service/access/(index|testing|standing\\.test)\\.ts$',
      },
      to: { path: '^packages/core/src/service/access/standing\\.ts$' },
    },

    // The guest page (rule 4): it reads published files and nothing else. Its code (app/m and
    // src/guest) never imports the database, apply(), the asset and publish stores, or the
    // server-only helpers of the web app; it calls no server action either.
    {
      name: 'guest-page-reads-published-files-only',
      severity: 'error',
      comment:
        'apps/web/app/m and apps/web/src/guest (the guest phone page) must not import @restro/db, @restro/core/apply, @restro/core/service, @restro/core/events, @restro/assets, pg or apps/web/src/server: guest pages never read the database (rule 4).',
      from: { path: ['^apps/web/app/m/', '^apps/web/app/book/', '^apps/web/src/guest/'] },
      to: {
        path: [
          '^packages/db/',
          '^@restro/db(/|$)',
          '^packages/core/src/apply/',
          '^@restro/core/apply(/|$)',
          '^packages/core/src/service/',
          '^@restro/core/service(/|$)',
          '^packages/core/src/events/',
          '^@restro/core/events(/|$)',
          '^packages/assets/',
          '^@restro/assets(/|$)',
          '^apps/web/src/server/',
          ...IO_PACKAGES,
        ],
      },
    },

    // 5b. One folder per module (#466, D155, D161): the modules of the admin (ordering, reservations,
    //     song requests, the venue's own settings) never import one another. What two of them use
    //     sits in apps/web/src/service/; the menu (composer, design, publish, tables) is not a
    //     module and is shared ground like service/, and so is the rest of src (components, lib,
    //     server, ...). The cruiser resolves the web app's `@/` alias (tsconfig.depcruise.json, #720),
    //     so an alias import reaches the rule as an apps/web/src path; the `^@/` patterns are kept
    //     as a harmless second form. `$1` is the importing file's own module, which it may import
    //     freely. No file is excepted (#719: the reservation money dialog moved to service/).
    {
      name: 'modules-do-not-import-modules',
      severity: 'error',
      comment:
        'A file in apps/web/src/ordering, reservations, songs or venue-settings must not import a file of another of those folders. What two modules share moves to apps/web/src/service/. There is no exception.',
      from: {
        path: '^apps/web/src/(ordering|reservations|songs|venue-settings)/',
      },
      to: {
        path: [
          '^apps/web/src/(ordering|reservations|songs|venue-settings)/',
          '^@/(ordering|reservations|songs|venue-settings)/',
        ],
        pathNot: ['^apps/web/src/$1/', '^@/$1/'],
      },
    },

    // 5d. Shared ground leans on no module: apps/web/src/service/ is what two modules share, so it
    //     imports none of them (both forms, as in 5b).
    {
      name: 'service-imports-no-module',
      severity: 'error',
      comment:
        'A file in apps/web/src/service must not import apps/web/src/ordering, reservations, songs or venue-settings. If shared code needs a module, that code belongs in the module or the module part belongs in service/.',
      from: { path: '^apps/web/src/service/' },
      to: {
        path: [
          '^apps/web/src/(ordering|reservations|songs|venue-settings)/',
          '^@/(ordering|reservations|songs|venue-settings)/',
        ],
      },
    },

    // 6. No cycles, including type-only imports (tsPreCompilationDeps below).
    {
      name: 'no-circular',
      severity: 'error',
      comment: 'No circular dependencies.',
      from: {},
      to: { circular: true },
    },
  ],
  options: {
    // Look at our own code only; do not walk into installed dependencies.
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '(^|/)(\\.next|dist|coverage|playwright-report|test-results)(/|$)' },
    // Count `import type` too, so a type-only import of a forbidden module is still caught.
    tsPreCompilationDeps: true,
    // Resolve the web app's `@/` alias (apps/web/tsconfig.json: `@/*` -> `./src/*`) the way
    // TypeScript does, so a rule that names an apps/web path sees an aliased import too. The
    // file maps the alias from the repository root; it is the one alias in the repo.
    tsConfig: { fileName: 'tsconfig.depcruise.json' },
    // Resolve workspace packages through their package.json "exports" to the TypeScript source.
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default', 'types'],
      mainFields: ['module', 'main', 'types', 'typings'],
    },
    reporterOptions: {
      text: { highlightFocused: true },
    },
  },
}
