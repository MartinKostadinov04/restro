// What the demo seed does where it runs: on a developer's machine (`pnpm db:seed:demo`, unchanged)
// or on staging (`pnpm db:seed:demo:staging`, the "Staging demo club" workflow, #700). Both write
// the same club through the same code (`seed-demo-run.ts`); only these choices differ, and each one
// is here, with its reason, so the two runs cannot drift apart unnoticed. Pure: no I/O.
//
// What staging does differently, and why:
// - the simulated POS instance points at the `sim-pos` service by its name, not at localhost;
// - no simulated payment account: staging's worker pays through the real provider in test mode,
//   which only the owner can connect (its hosted onboarding), so the seed fakes none;
// - the published files are the worker's to write: they live on the volume web, worker and the
//   simulator share, which a GitHub runner cannot reach, so the seed queues the publish job;
// - the club is set up whole, as a real one would be: access to every module, each switched on by
//   name, the booking page open, and song requests switched on with no price set;
// - the night is only seeded when the run asks for it (`seed_night`), and the POS's bills are
//   never written as readings: the worker reads them from the simulator itself.
//
// The output rules for the public log are here too (`stagingSummary`): counts and made-up sign-in
// addresses, never the guest address (its public code is random on purpose, D68), an id, a
// password or a connection string.

import { DEMO_ORGANIZATION, type DemoPerson, demoSimHost, STAGING_SIM_HOST } from './demo-club'

/**
 * How the published files went out: written from here, or left to the worker's publish job
 * (`queued`, or `already_queued` when an identical job was still waiting).
 */
export type DemoFilesOut = 'files_written' | 'queued' | 'already_queued'

/** How the club is set up beyond what every run does. */
export interface DemoClubOptions {
  /** Where the simulated POS instance points: `host:port`. */
  readonly simHost: string
  /**
   * `simulated_account`: the venue's account with the simulated payment provider, recorded through
   * the four commands the real one uses. `owner_connects`: none; the owner connects the provider.
   */
  readonly paying: 'simulated_account' | 'owner_connects'
  /** `write_files`: the published files are written from here. `queue_worker`: the worker's job. */
  readonly publish: 'write_files' | 'queue_worker'
  /** Access to every module, each switched on by name, and the booking page open, as a real club. */
  readonly wholeClub: boolean
}

/** Everything the run decides before it starts. */
export interface DemoSeedPlan {
  readonly club: DemoClubOptions
  /** Seed tonight: open tables, sent orders in the bag, waiter calls, the book. */
  readonly night: boolean
  /** Write the simulator's bills as readings (`BILL_ID_KEY`), before any worker has read them. */
  readonly recordBills: boolean
}

/** `pnpm db:seed:demo`: what it has always done. */
export function localDemoSeedPlan(env: Record<string, string | undefined>): DemoSeedPlan {
  return {
    club: {
      simHost: demoSimHost(env),
      paying: 'simulated_account',
      publish: 'write_files',
      wholeClub: false,
    },
    night: true,
    recordBills: true,
  }
}

/** The staging demo club: the same club, set up for the services staging runs. */
export function stagingDemoSeedPlan(options: { readonly seedNight: boolean }): DemoSeedPlan {
  return {
    club: {
      simHost: STAGING_SIM_HOST,
      paying: 'owner_connects',
      publish: 'queue_worker',
      wholeClub: true,
    },
    night: options.seedNight,
    recordBills: false,
  }
}

/** The workflow's `seed_night` input, as it passes it on: `true` or `false`, nothing else. */
export function readSeedNight(env: Record<string, string | undefined>, script: string): boolean {
  const value = env.SEED_NIGHT
  if (value === 'true') return true
  if (value === 'false' || value === undefined || value === '') return false
  throw new Error(`${script} refuses to run: SEED_NIGHT must be "true" or "false".`)
}

/** The top-level names RFC 2606 and RFC 6761 keep for examples and tests: nobody can own them. */
const MADE_UP_TOP_LEVEL = ['.test', '.example', '.invalid', '.localhost']
const MADE_UP_DOMAINS = ['example.com', 'example.net', 'example.org']

/** Whether an address can belong to no real person: its domain is reserved for examples. */
export function isMadeUpAddress(email: string): boolean {
  const at = email.lastIndexOf('@')
  if (at < 1) return false
  const domain = email
    .slice(at + 1)
    .trim()
    .toLowerCase()
  return (
    MADE_UP_TOP_LEVEL.some((ending) => domain.endsWith(ending)) ||
    MADE_UP_DOMAINS.some((reserved) => domain === reserved || domain.endsWith(`.${reserved}`))
  )
}

/** What a staging run tells the public log. */
export interface StagingSummary {
  readonly level: 'info'
  readonly event: 'seed_demo_staging_done'
  readonly organization: string
  readonly venues: number
  readonly menuSections: number
  readonly menuItems: number
  readonly tables: number
  readonly tablesWithCodes: number
  readonly spots: number
  readonly areas: number
  readonly staff: number
  /** How the files go out: the worker's publish job, queued now or already waiting. */
  readonly publish: DemoFilesOut
  readonly night: null | {
    readonly opened: number
    readonly additions: number
    readonly calls: number
    readonly bookings: number
    readonly waiting: number
    readonly blocked: number
  }
  /** Who can sign in: the address where it is made up, else only the role. */
  readonly signIns: readonly ({ readonly email: string } | { readonly role: string })[]
  /** Why a step did nothing, one line each. */
  readonly skipped: readonly string[]
}

/**
 * The summary of a staging run: counts, and the sign-ins. Leaves out on purpose the guest address
 * and the venue's public code (D68), every id, and anything secret.
 */
export function stagingSummary(input: {
  readonly venues: number
  /** What `seedDemoClub` answered (the parts counted here). */
  readonly club: {
    readonly sections: number
    readonly articles: number
    readonly tables: number
    readonly codeHashes: ReadonlyMap<string, string>
    readonly spots: number
    readonly areas: readonly string[]
    readonly published: DemoFilesOut
  }
  /** What `seedDemoPeople` answered. */
  readonly people: { readonly staff: readonly unknown[]; readonly skipped: readonly string[] }
  /** What `seedDemoNight` answered, or null when no night was seeded. */
  readonly night: null | {
    readonly opened: number
    readonly additions: number
    readonly calls: number
    readonly bookings: number
    readonly waiting: number
    readonly blocked: number
    readonly skipped: readonly string[]
  }
  readonly accounts: readonly DemoPerson[]
}): StagingSummary {
  const { club, people, night } = input
  return {
    level: 'info',
    event: 'seed_demo_staging_done',
    organization: DEMO_ORGANIZATION.name,
    venues: input.venues,
    menuSections: club.sections,
    menuItems: club.articles,
    tables: club.tables,
    tablesWithCodes: club.codeHashes.size,
    spots: club.spots,
    areas: club.areas.length,
    staff: people.staff.length,
    publish: club.published,
    night:
      night === null
        ? null
        : {
            opened: night.opened,
            additions: night.additions,
            calls: night.calls,
            bookings: night.bookings,
            waiting: night.waiting,
            blocked: night.blocked,
          },
    signIns: input.accounts.map((person) =>
      isMadeUpAddress(person.email) ? { email: person.email } : { role: person.role },
    ),
    skipped: [...people.skipped, ...(night?.skipped ?? [])],
  }
}
