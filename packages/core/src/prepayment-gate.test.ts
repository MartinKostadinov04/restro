import { describe, expect, it } from 'vitest'

import { PREPAYMENTS_SETTING, prepaymentsAllowed } from './prepayment-gate'

describe('the platform gate on prepayments (#582)', () => {
  it('is off by default, wherever it runs', () => {
    for (const environment of ['development', 'test', 'staging', 'production', undefined]) {
      expect(prepaymentsAllowed({ PAYMENTS_ENV: environment })).toBe(false)
    }
  })

  it('opens only with the setting, outside production', () => {
    for (const environment of ['development', 'test', 'staging', ' Staging ']) {
      expect(prepaymentsAllowed({ PAYMENTS_ENV: environment, [PREPAYMENTS_SETTING]: 'true' })).toBe(
        true,
      )
    }
    expect(prepaymentsAllowed({ PAYMENTS_ENV: 'staging', [PREPAYMENTS_SETTING]: 'yes' })).toBe(
      false,
    )
  })

  it('stays shut in production, and where the environment is unset or unknown, whatever the setting', () => {
    for (const environment of ['production', 'PRODUCTION', '', 'live', undefined]) {
      expect(prepaymentsAllowed({ PAYMENTS_ENV: environment, [PREPAYMENTS_SETTING]: 'true' })).toBe(
        false,
      )
    }
  })
})
