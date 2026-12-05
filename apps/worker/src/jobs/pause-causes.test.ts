// The probe's causes are two of the pause causes that have words (#921).
import { pauseCauseOf } from '@restro/core'
import { describe, expect, it } from 'vitest'

import { PROBE_CAUSES } from './connection'

describe('the probe’s pause causes', () => {
  it('each have words of their own', () => {
    for (const cause of Object.values(PROBE_CAUSES)) expect(pauseCauseOf(cause)).toBe(cause)
  })
})
