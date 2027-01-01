// What the reservations' reads answer when they are refused and when they break (#1257): two
// answers a screen can tell apart, since "it is not here, or not for you" is untrue of a read that
// broke (D72). Neither says anything about the cause.
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { logError } from '../log'
import { getVenue } from '../venues'
import { reservationDetailAction } from './actions'
import { loadReservationDetail } from './load'

vi.mock('../log', () => ({ logError: vi.fn() }))
vi.mock('../db', () => ({ getPool: vi.fn() }))
// The wrapper's own check says yes: what it refuses is `asked.test.ts`'s to prove.
vi.mock('@restro/core/service', async (original) => ({
  ...(await original<typeof import('@restro/core/service')>()),
  readStanding: async () => ({ access: { check: () => ({}) }, whyNot: () => [] }),
}))
vi.mock('../env', () => ({ serverEnv: vi.fn() }))
vi.mock('../prepayment-terms', () => ({ prepaymentTermsOf: vi.fn() }))
vi.mock('../session', () => ({
  requireTenant: async () => ({
    organization: { id: 'tn_1' },
    user: { id: 'us_1' },
    sessionId: 's',
  }),
}))
vi.mock('../staff/service', () => ({ personAtSharedDevice: async () => null }))
vi.mock('../staff/acting', () => ({ signedInActor: async () => ({ kind: 'user' }) }))
vi.mock('../venues', () => ({ getVenue: vi.fn() }))
vi.mock('./load', () => ({ loadReservationDetail: vi.fn() }))
vi.mock('./write', () => ({ invalidWrite: vi.fn(), performReservationWrite: vi.fn() }))

const venueId = 'vn_0123456789ABCDEFGHIJKL'
const ask = () => reservationDetailAction({ venueId, reservationId: 'rv_0123456789ABCDEFGHIJKL' })
const load = vi.mocked(loadReservationDetail)

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(getVenue).mockResolvedValue({
    id: venueId,
    settings: { modules: { ordering: true, reservations: true, song_requests: false } },
  } as never)
})

describe('a reservation’s read', () => {
  it('answers a refusal without a word of why, from the venue or the read’s own rights', async () => {
    vi.mocked(getVenue).mockResolvedValueOnce(undefined as never)
    expect(await ask()).toEqual({ ok: false })
    expect(load).not.toHaveBeenCalled()
    load.mockResolvedValueOnce({ ok: false, code: 'permission_denied' } as never)
    expect(await ask()).toEqual({ ok: false })
    expect(logError).not.toHaveBeenCalled()
  })

  it('answers a read that broke as failed, logs the error and passes none of it on', async () => {
    const error = new Error('relation "restro.secret" does not exist')
    load.mockRejectedValueOnce(error)
    expect(await ask()).toEqual({ ok: false, error: 'failed' })
    expect(logError).toHaveBeenCalledWith('reservation_detail_failed', error)
  })

  it('leaves a redirect or a 404 to the router', async () => {
    const redirect = Object.assign(new Error('redirect'), { digest: 'NEXT_REDIRECT' })
    load.mockRejectedValueOnce(redirect)
    await expect(ask()).rejects.toBe(redirect)
  })
})
