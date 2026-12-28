// A sold-out mark made in the Studio (#516): the role is checked first, the service command
// `sold_out.mark` comes via the Studio with the signed-in person and writes the tap's one Log
// entry, and only then does the menu change go through apply(). The service path and the menu
// change are fakes here; core's sold-out-mark tests run the command on Postgres, and
// ./service.test.ts the menu change.
import type { ServiceResult } from '@restro/core/service'
import type { DbPool } from '@restro/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const applyService = vi.hoisted(() => vi.fn())
const setItemsSoldOut = vi.hoisted(() => vi.fn())
const signedInActor = vi.hoisted(() => vi.fn())
// The authority the menu change gets is only who it was made for.
const menuAuthority = vi.hoisted(() => vi.fn((madeFor: unknown) => ({ madeFor })))
vi.mock('@restro/core/service', () => ({ applyService, menuAuthority }))
vi.mock('./service', () => ({ setItemsSoldOut }))
vi.mock('../staff/acting', () => ({ signedInActor }))
vi.mock('../log', () => ({ logError: vi.fn() }))

import { markSoldOutInStudio, type StudioSoldOutScope } from './studio'

const TENANT = 'tn_0123456789ABCDEFGHIJKL'
const VENUE = 'vn_0123456789ABCDEFGHIJKL'
const ITEMS = ['nd_0123456789ABCDEFGHIJKL', 'nd_1123456789ABCDEFGHIJKL']
const scope: StudioSoldOutScope = {
  pool: {} as DbPool,
  tenantId: TENANT,
  venueId: VENUE as StudioSoldOutScope['venueId'],
  userId: 'u1',
  sessionId: 's1',
  account: 'user:u1',
  canMark: true,
}
const services = { enqueue: vi.fn(async () => 'job-1') }
const ok = { ok: true as const, changed: 2, liveQueued: true }
const answers = (result: { status: 'accepted' } | { status: 'refused'; code: string }) => {
  const full: ServiceResult =
    result.status === 'accepted'
      ? { actionId: null, ref: null, details: { items: 2, soldOut: true }, ...result }
      : ({ actionId: null, details: {}, ...result } as ServiceResult)
  applyService.mockResolvedValueOnce({ result: full })
}

beforeEach(() => {
  signedInActor.mockResolvedValue({ kind: 'user', userId: 'u1', sessionId: 's1' })
})

afterEach(() => {
  applyService.mockReset()
  setItemsSoldOut.mockReset()
})

describe('a sold-out mark made in the Studio', () => {
  it('writes nothing for a role that may not mark', async () => {
    const result = await markSoldOutInStudio({ ...scope, canMark: false }, services, {
      itemIds: ITEMS,
      soldOut: true,
    })
    expect(result).toEqual({ ok: false, error: 'not_allowed' })
    expect(applyService).not.toHaveBeenCalled()
    expect(setItemsSoldOut).not.toHaveBeenCalled()
  })

  it('logs the whole tap via the Studio as the person, then marks the items', async () => {
    answers({ status: 'accepted' })
    setItemsSoldOut.mockResolvedValueOnce(ok)
    const result = await markSoldOutInStudio(scope, services, { itemIds: ITEMS, soldOut: true })
    expect(result).toEqual(ok)
    const [, command, context] = applyService.mock.calls[0] ?? []
    expect(command).toEqual({ type: 'sold_out.mark', itemIds: ITEMS, soldOut: true })
    expect(context).toMatchObject({
      tenantId: TENANT,
      venueId: VENUE,
      origin: 'staff',
      via: 'studio',
      actor: { kind: 'user', userId: 'u1', sessionId: 's1' },
    })
    expect(context.jobId).toMatch(/^jb_/)
    const [soldOutScope, , input] = setItemsSoldOut.mock.calls[0] ?? []
    expect(soldOutScope).toMatchObject({ venueId: VENUE, actor: 'user:u1', canMark: true })
    // Core asks the same person again, inside the menu write (D212).
    expect(soldOutScope.authority).toMatchObject({
      madeFor: { tenantId: TENANT, venueId: VENUE, actor: context.actor },
    })
    expect(input).toEqual({ itemIds: ITEMS, soldOut: true })
    expect(applyService.mock.invocationCallOrder[0]).toBeLessThan(
      setItemsSoldOut.mock.invocationCallOrder[0] ?? 0,
    )
  })

  it('logs the tap as Restro’s team when the sign-in acts as the team', async () => {
    const team = { kind: 'operator', userId: 'u1', sessionId: 's1' }
    signedInActor.mockResolvedValue(team)
    answers({ status: 'accepted' })
    setItemsSoldOut.mockResolvedValueOnce(ok)
    await markSoldOutInStudio(scope, services, { itemIds: ITEMS, soldOut: true })
    expect(signedInActor).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT, userId: 'u1', sessionId: 's1' }),
    )
    expect(applyService.mock.calls[0]?.[2]).toMatchObject({ actor: team })
  })

  it('takes the mark off the same way', async () => {
    answers({ status: 'accepted' })
    setItemsSoldOut.mockResolvedValueOnce(ok)
    await markSoldOutInStudio(scope, services, { itemIds: [ITEMS[0] as string], soldOut: false })
    expect(applyService.mock.calls[0]?.[1]).toEqual({
      type: 'sold_out.mark',
      itemIds: [ITEMS[0]],
      soldOut: false,
    })
  })

  it('writes no menu change when the command refuses, and says why in the Studio’s words', async () => {
    for (const [code, error] of [
      ['pin_required', 'not_allowed'],
      ['permission_denied', 'not_allowed'],
      ['venue_archived', 'not_found'],
      ['invalid_command', 'invalid'],
      ['busy', 'failed'],
    ] as const) {
      answers({ status: 'refused', code })
      const result = await markSoldOutInStudio(scope, services, { itemIds: ITEMS, soldOut: true })
      expect(result, code).toEqual({ ok: false, error })
    }
    expect(setItemsSoldOut).not.toHaveBeenCalled()
  })

  it('passes a failed menu change on as the failure it is', async () => {
    answers({ status: 'accepted' })
    setItemsSoldOut.mockResolvedValueOnce({ ok: false, error: 'rejected' })
    const result = await markSoldOutInStudio(scope, services, { itemIds: ITEMS, soldOut: true })
    expect(result).toEqual({ ok: false, error: 'rejected' })
  })
})
