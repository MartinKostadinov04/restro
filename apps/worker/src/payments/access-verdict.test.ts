// The judging table of a refused access (#1290), one test per row, in the table's order.

import {
  type AccountAccess,
  type ConnectionStatus,
  type PaymentReading,
  type PlatformAccess,
  providerRef,
} from '@restro/core'
import { describe, expect, it } from 'vitest'

import { type AccessReads, judgeAccess } from './access-verdict'

const trace = { call: 'GET /thing', status: 200, requestId: 'req_1' } as const
const refusal = { answer: 'refused', code: 'no', ...trace, status: 403 } as const
const nothing = { answer: 'unknown', code: null, ...trace, status: null } as const

const control: PlatformAccess = {
  answer: 'good',
  platformRef: providerRef('acct_restro'),
  ...trace,
}
const status: ConnectionStatus = { canTakePayments: true, displayName: 'Club', missing: [] }
const account: PaymentReading<ConnectionStatus> = { complete: true, value: status }
const closed: PaymentReading<ConnectionStatus> = {
  complete: true,
  value: { ...status, canTakePayments: false, closed: true },
}
const missing: PaymentReading<ConnectionStatus> = { complete: false, reason: 'not found' }
const acting: AccountAccess = { answer: 'good', ...trace }

const judge = (reads: Partial<AccessReads>) =>
  judgeAccess({
    control,
    storedPlatformRef: 'acct_restro',
    venue: { account, acting },
    ...reads,
  })

describe('what the reads after a refused access prove (#1290)', () => {
  it('row 1: no answer about Restro itself proves nothing, whatever the venue’s account says', () => {
    expect(judge({ control: nothing })).toEqual({ kind: 'unproven' })
    expect(judge({ control: nothing, venue: { account: closed, acting } })).toEqual({
      kind: 'unproven',
    })
  })

  it('row 2: a control read without the permission for it names its call', () => {
    expect(judge({ control: { ...refusal, why: 'permission' } })).toEqual({
      kind: 'permission_missing',
      call: 'GET /thing',
      requestId: 'req_1',
    })
  })

  it('row 3: a control read refused otherwise is Restro’s key, before any venue is blamed', () => {
    const refused = { ...refusal, why: 'access' } as const
    expect(judge({ control: refused, venue: null })).toEqual({ kind: 'restro_key' })
    expect(judge({ control: refused, venue: { account: closed, acting: refused } })).toEqual({
      kind: 'restro_key',
    })
  })

  it('row 4: a key that answers as another account of Restro’s is the same fault', () => {
    expect(judge({ storedPlatformRef: 'acct_before', venue: null })).toEqual({ kind: 'restro_key' })
  })

  it('row 4: with no account stored, nothing is compared', () => {
    expect(judge({ storedPlatformRef: null })).toEqual({ kind: 'all_good' })
  })

  it('a good control read asks the venue’s account next', () => {
    expect(judge({ venue: null })).toEqual({ kind: 'ask_venue' })
  })

  it('row 5: the account’s own record says closed, whatever the acting read answers', () => {
    const refused = { ...refusal, why: 'access' } as const
    for (const answer of [refused, nothing, acting]) {
      expect(judge({ venue: { account: closed, acting: answer } })).toEqual({ kind: 'closed' })
    }
  })

  it('row 6: refused at the account, whose record is good, missing or unread', () => {
    const refused = { ...refusal, why: 'access' } as const
    for (const reading of [account, missing]) {
      expect(judge({ venue: { account: reading, acting: refused } })).toEqual({
        kind: 'access_refused',
      })
    }
  })

  it('row 7: a restricted account hands on its reading, or none where it was not read', () => {
    const refused = { ...refusal, why: 'restricted' } as const
    expect(judge({ venue: { account, acting: refused } })).toEqual({
      kind: 'restricted',
      reading: status,
    })
    expect(judge({ venue: { account: missing, acting: refused } })).toEqual({
      kind: 'restricted',
      reading: null,
    })
  })

  it('row 8: an acting read without the permission for it names its call', () => {
    expect(judge({ venue: { account, acting: { ...refusal, why: 'permission' } } })).toEqual({
      kind: 'permission_missing',
      call: 'GET /thing',
      requestId: 'req_1',
    })
  })

  it('row 9: everything answers', () => {
    expect(judge({})).toEqual({ kind: 'all_good' })
  })

  it('an acting read that says nothing proves nothing', () => {
    expect(judge({ venue: { account: missing, acting: nothing } })).toEqual({ kind: 'unproven' })
  })
})
