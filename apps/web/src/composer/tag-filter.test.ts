import { describe, expect, it } from 'vitest'

import { activeTagIds } from './tag-filter'
import { makeTestView } from './test-view'

describe('activeTagIds', () => {
  it('lists the non-archived tags in the venue’s order', () => {
    const { view, ids } = makeTestView()
    expect(activeTagIds(view)).toEqual([ids.signature, ids.spicy, ids.local])
  })
})
