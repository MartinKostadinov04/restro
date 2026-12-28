// The service path imports no connector (`service/no-outbound.test.ts`), so it keeps its own list of
// the refusal codes it stores as a payment's reason. This checks, from the connector's side, that the
// two are the same: a code added to the contract alone would be stored with no name in the service.
import { describe, expect, it } from 'vitest'

import { PROVIDER_REFUSAL_REASONS } from '../../service/end-reasons'
import { PAYMENT_REFUSAL_CODES } from './schemas'

describe('the refusal codes the service stores', () => {
  it('are the ones of the connector contract, one for one', () => {
    expect([...PROVIDER_REFUSAL_REASONS]).toEqual([...PAYMENT_REFUSAL_CODES])
  })
})
