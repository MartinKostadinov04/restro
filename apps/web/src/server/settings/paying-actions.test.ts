// Saving or clearing the venue's legal details republishes its booking file, which carries the
// privacy notice address the guest screens link (#1136): the save queues `publish-booking` in its
// own transaction, and a save of the smallest card payment alone queues nothing. The settings
// scope, the command runner and the queue are fakes here; the service command itself is
// `packages/core/src/service/booking-privacy.test.ts`'s.
import { JOB_NAMES } from '@restro/core'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const VENUE = 'vn_0123456789ABCDEFGHIJKL'
const TENANT = 'tn_0123456789ABCDEFGHIJKL'

const mocks = vi.hoisted(() => ({
  runSettingsCommand: vi.fn(),
  enqueueJobIn: vi.fn(),
}))

// Who may ask is asked.test.ts's; here every call is let through to the scope.
vi.mock('@/server/action', () => ({
  action: (_spec: unknown, work: (allowed: { input: unknown }) => unknown) => (input: unknown) =>
    work({ input }),
}))
vi.mock('./scope', () => ({
  INVALID: { ok: false, error: 'invalid' },
  refusedSettings: () => ({ ok: false, error: 'not_allowed' }),
  inSettingsScope: async (_venueId: string, work: (scope: unknown) => Promise<unknown>) =>
    work({ tenantId: TENANT, venueId: VENUE, pool: {} }),
  runSettingsCommand: mocks.runSettingsCommand,
}))
vi.mock('../jobs', () => ({ enqueueJobIn: mocks.enqueueJobIn }))
vi.mock('@/server/revalidate-venue', () => ({ revalidateVenueScreens: vi.fn() }))
vi.mock('../venues', () => ({ getVenue: vi.fn(async () => ({ currency: 'EUR' })) }))
vi.mock('@restro/core/service', async (original) => ({
  ...(await original<typeof import('@restro/core/service')>()),
  readPayingConnection: vi.fn(async () => ({ providerKind: 'sandbox' })),
}))
vi.mock('../../connectors/providers', () => ({
  providerOf: () => ({ minimumMinor: () => 50 }),
}))
vi.mock('../../connectors/notices', () => ({ paymentsEnv: vi.fn() }))
vi.mock('../../connectors/onboarding', () => ({ onboardingAddress: vi.fn() }))
vi.mock('../payments-connection', () => ({ askConnection: vi.fn() }))
vi.mock('../reveal', () => ({ revealConfig: vi.fn() }))
vi.mock('./paying-addresses', () => ({
  payingInstallation: vi.fn(),
  payingReturnAddress: vi.fn(),
}))

const { saveLegalDetailsAction, savePayingAction } = await import('./paying-actions')

const LEGAL = {
  name: 'Нощен клуб ООД',
  eik: '123456789',
  address: 'ул. Витоша 1, София',
  privacyUrl: 'https://club.example/privacy',
}

beforeEach(() => {
  mocks.runSettingsCommand.mockReset().mockResolvedValue({ ok: true })
  mocks.enqueueJobIn.mockReset().mockResolvedValue('job')
})

/** The service options the save ran its command with. */
function optionsOfTheSave() {
  expect(mocks.runSettingsCommand).toHaveBeenCalledTimes(1)
  return mocks.runSettingsCommand.mock.calls[0]?.[2] as {
    service?: { queueJobs?: (result: unknown, queue: unknown) => Promise<void> }
  }
}

describe('the booking file after a save (#1136)', () => {
  for (const [what, legalDetails] of [
    ['saving', LEGAL],
    ['clearing', null],
  ] as const) {
    it(`queues the booking file when ${what} the legal details`, async () => {
      const result = await saveLegalDetailsAction({ venueId: VENUE, legalDetails })
      expect(result).toEqual({ ok: true })
      const queueJobs = optionsOfTheSave().service?.queueJobs
      expect(queueJobs).toBeTypeOf('function')
      const queue = { transaction: true }
      await queueJobs?.({}, queue)
      expect(mocks.enqueueJobIn).toHaveBeenCalledWith(queue, JOB_NAMES.publishBooking, {
        tenantId: TENANT,
        venueId: VENUE,
      })
    })
  }

  it('queues nothing for the smallest card payment alone', async () => {
    await savePayingAction({ venueId: VENUE, changes: { minCardMinor: 200 } })
    expect(optionsOfTheSave()?.service).toBeUndefined()
  })
})
