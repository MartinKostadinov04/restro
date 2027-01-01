// What Tonight's reads answer when they are refused and when they break (#1254): two answers a
// screen can tell apart, since "it is not here, or not for you" is untrue of a read that broke
// (D72). Neither says anything about the cause.
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { logError } from '../log'
import { opensScreenAt } from '../venue-viewer'
import { sentOrderDetailAction } from './night-actions'
import { loadSentOrderDetail } from './night-load'
import { paymentDetailAction } from './payment-actions'
import { loadPaymentDetail } from './payment-load'

/** What stands in the way of the action's own permission; nothing unless a test says so. */
const inTheWay = vi.hoisted(() => ({ why: [] as string[] }))

vi.mock('@restro/core/service', async (original) => ({
  ...(await original<object>()),
  readStanding: async () => ({
    access: { check: () => (inTheWay.why.length === 0 ? {} : null) },
    whyNot: () => inTheWay.why,
  }),
}))
vi.mock('../db', () => ({ getPool: () => ({}) }))
vi.mock('next-intl/server', () => ({
  getTranslations: async () => (key: string) => key,
  getLocale: async () => 'en',
}))
vi.mock('../log', () => ({ logError: vi.fn() }))
vi.mock('../session', () => ({
  requireTenant: async () => ({
    organization: { id: 'tn_1' },
    user: { id: 'us_1' },
    sessionId: 's',
  }),
}))
vi.mock('../staff/service', () => ({
  rememberedAtSharedDevice: async () => null,
  identifyAtSharedDevice: vi.fn(),
}))
vi.mock('../staff/acting', () => ({ signedInActor: async () => ({ kind: 'user' }) }))
vi.mock('../venue-viewer', () => ({ opensScreenAt: vi.fn(), venuePersonOf: () => ({}) }))
vi.mock('../venues', () => ({ getVenue: async (_tenant: string, id: string) => ({ id }) }))
vi.mock('./night-load', () => ({
  loadLog: vi.fn(),
  loadSentOrderDetail: vi.fn(),
  loadSentOrders: vi.fn(),
}))
vi.mock('./payment-load', () => ({ loadNightPayments: vi.fn(), loadPaymentDetail: vi.fn() }))

const venueId = 'vn_0123456789ABCDEFGHIJKL'
const READS = [
  {
    name: 'one sent order',
    event: 'tonight_sent_order_failed',
    ask: () => sentOrderDetailAction({ venueId, sentOrderId: 'so_0123456789ABCDEFGHIJKL' }),
    load: vi.mocked(loadSentOrderDetail),
  },
  {
    name: 'one payment',
    event: 'tonight_payment_failed',
    ask: () => paymentDetailAction({ venueId, paymentId: 'py_0123456789ABCDEFGHIJKL' }),
    load: vi.mocked(loadPaymentDetail),
  },
] as const

beforeEach(() => {
  vi.clearAllMocks()
  inTheWay.why = []
  vi.mocked(opensScreenAt).mockResolvedValue(true)
})

describe.each(READS)('$name', ({ ask, event, load }) => {
  it('answers a refusal without a word of why, from the check, the screen’s rule or the read’s own', async () => {
    inTheWay.why = ['not_allowed']
    expect(await ask()).toEqual({ ok: false })
    inTheWay.why = []
    vi.mocked(opensScreenAt).mockResolvedValueOnce(false)
    expect(await ask()).toEqual({ ok: false })
    expect(load).not.toHaveBeenCalled()
    load.mockResolvedValueOnce({ ok: false, code: 'permission_denied' })
    expect(await ask()).toEqual({ ok: false })
    expect(logError).not.toHaveBeenCalled()
  })

  it('answers a read that broke as failed, logs the error and passes none of it on', async () => {
    const error = new Error('relation "restro.secret" does not exist')
    load.mockRejectedValueOnce(error)
    expect(await ask()).toEqual({ ok: false, error: 'failed' })
    expect(logError).toHaveBeenCalledWith(event, error)
  })

  it('leaves a redirect or a 404 to the router', async () => {
    const redirect = Object.assign(new Error('redirect'), { digest: 'NEXT_REDIRECT' })
    load.mockRejectedValueOnce(redirect)
    await expect(ask()).rejects.toBe(redirect)
  })
})
