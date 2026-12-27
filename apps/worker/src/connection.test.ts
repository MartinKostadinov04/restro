import { describe, expect, it } from 'vitest'

import { APP_POOL_MAX, QUEUE_LISTEN_CONNECTIONS, QUEUE_POOL_MAX } from './connection'

describe('pool sizes', () => {
  it('keep the whole worker at five connections or fewer (a hosted session pooler has a small limit)', () => {
    // The listening connection is outside both pools (#1202).
    expect(APP_POOL_MAX + QUEUE_POOL_MAX + QUEUE_LISTEN_CONNECTIONS).toBeLessThanOrEqual(5)
  })
})
