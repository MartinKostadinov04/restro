import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { DEMO_PEOPLE, DEMO_SCENARIO, STAGING_SIM_HOST } from './demo-club'
import {
  isMadeUpAddress,
  localDemoSeedPlan,
  readSeedNight,
  stagingDemoSeedPlan,
  stagingSummary,
} from './demo-seed-plan'

const SCRIPT = 'db:seed:demo:staging'
const compose = readFileSync(
  fileURLToPath(new URL('../../../../docker-compose.staging.yml', import.meta.url)),
  'utf8',
)

describe('the local plan is what db:seed:demo has always done', () => {
  it('points at the local simulator, records the simulated account, writes the files', () => {
    expect(localDemoSeedPlan({})).toEqual({
      club: {
        simHost: 'localhost:4010',
        paying: 'simulated_account',
        publish: 'write_files',
        wholeClub: false,
      },
      night: true,
      recordBills: true,
    })
    expect(localDemoSeedPlan({ SIM_POS_PORT: '4011' }).club.simHost).toBe('localhost:4011')
  })
})

describe('the staging plan', () => {
  it('uses staging services, fakes no payment account, and seeds the night only when asked', () => {
    expect(stagingDemoSeedPlan({ seedNight: false })).toEqual({
      club: {
        simHost: STAGING_SIM_HOST,
        paying: 'owner_connects',
        publish: 'queue_worker',
        wholeClub: true,
      },
      night: false,
      recordBills: false,
    })
    expect(stagingDemoSeedPlan({ seedNight: true }).night).toBe(true)
    expect(stagingDemoSeedPlan({ seedNight: true }).recordBills).toBe(false)
  })

  it('reads SEED_NIGHT as restro-demo-club passes it', () => {
    expect(readSeedNight({}, SCRIPT)).toBe(false)
    expect(readSeedNight({ SEED_NIGHT: 'false' }, SCRIPT)).toBe(false)
    expect(readSeedNight({ SEED_NIGHT: 'true' }, SCRIPT)).toBe(true)
    expect(() => readSeedNight({ SEED_NIGHT: 'yes' }, SCRIPT)).toThrow(/SEED_NIGHT/)
  })
})

describe('the simulator on staging (docker-compose.staging.yml)', () => {
  it('is the host the worker allows, by its service name, never localhost', () => {
    const allowed = /SIM_POS_ALLOWED_HOSTS:\s*(\S+)/.exec(compose)?.[1]
    expect(allowed).toBeDefined()
    const hosts = (allowed ?? '').split(',').map((host) => host.trim().toLowerCase())
    // The worker builds `http://<host>` and checks the hostname exactly (sim-pos `checkSimHost`).
    const hostname = new URL(`http://${STAGING_SIM_HOST}`).hostname
    expect(hosts).toContain(hostname)
    expect(hostname).not.toBe('localhost')
    expect(compose).toMatch(new RegExp(`^  ${hostname}:$`, 'm'))
  })

  it('listens on the port the instance names', () => {
    const port = new URL(`http://${STAGING_SIM_HOST}`).port
    expect(compose).toContain(`http://127.0.0.1:${port}/healthz`)
  })

  it("starts the club's scenario unless Coolify says otherwise", () => {
    expect(compose).toContain(`SIM_POS_SCENARIO: \${SIM_POS_SCENARIO:-${DEMO_SCENARIO}}`)
  })
})

describe('the staging summary', () => {
  const club = {
    sections: 7,
    articles: 40,
    tables: 30,
    codeHashes: new Map([['9', 'hash']]),
    spots: 31,
    areas: ['Зала', 'VIP'],
    published: 'queued' as const,
  }
  const people = { staff: [{ name: 'Весела', role: 'Мениджър' }], skipped: ['one'] }

  it('prints counts and the made-up sign-in addresses, and nothing that names the guest page', () => {
    const summary = stagingSummary({ venues: 1, club, people, night: null, accounts: DEMO_PEOPLE })
    expect(summary).toMatchObject({
      venues: 1,
      menuItems: 40,
      tables: 30,
      tablesWithCodes: 1,
      areas: 2,
      staff: 1,
      night: null,
      publish: 'queued',
      skipped: ['one'],
    })
    expect(summary.signIns).toEqual(DEMO_PEOPLE.map((person) => ({ email: person.email })))
    const text = JSON.stringify(summary)
    for (const word of ['/m/', 'path', 'publicId', 'tenantId', 'venueId', 'hash', 'password']) {
      expect(text).not.toContain(word)
    }
  })

  it('prints only the role of an address that could be a real person', () => {
    const summary = stagingSummary({
      venues: 1,
      club,
      people,
      night: null,
      accounts: [
        { email: 'someone@gmail.com', name: 'X', role: 'Мениджър', defaultRole: 'manager' },
      ],
    })
    expect(summary.signIns).toEqual([{ role: 'Мениджър' }])
  })

  it('counts the night when it was seeded', () => {
    const night = {
      serviceDate: '2026-11-30',
      opened: 8,
      bills: 0,
      additions: 3,
      calls: 2,
      bookings: 5,
      waiting: 2,
      blocked: 1,
      skipped: ['two'],
    }
    const summary = stagingSummary({ venues: 1, club, people, night, accounts: DEMO_PEOPLE })
    expect(summary.night).toEqual({
      opened: 8,
      additions: 3,
      calls: 2,
      bookings: 5,
      waiting: 2,
      blocked: 1,
    })
    expect(summary.skipped).toEqual(['one', 'two'])
  })
})

describe('made-up addresses', () => {
  it.each([
    ['owner@club-biad.test', true],
    ['a@example.com', true],
    ['a@mail.example.org', true],
    ['a@x.example', true],
    ['a@gmail.com', false],
    ['a@example.com.evil.bg', false],
    ['a@testing.bg', false],
    ['nobody', false],
  ])('%s is made up: %s', (email, madeUp) => {
    expect(isMadeUpAddress(email)).toBe(madeUp)
  })
})
