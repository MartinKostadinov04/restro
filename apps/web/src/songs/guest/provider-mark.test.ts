// The provider's mark is a file the guest page serves from its own public folder (D182 point 6).
// This fails when the constant points at a file that is not there, so the mark can never be a
// broken image next to the search results.
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { songSourceView } from '@restro/shell'
import { describe, expect, it } from 'vitest'

describe('the provider’s mark', () => {
  it('is a file in this app’s public folder', () => {
    const { src } = songSourceView().mark
    const file = fileURLToPath(new URL(`../../../public${src}`, import.meta.url))
    expect(existsSync(file), file).toBe(true)
    expect(readFileSync(file, 'utf8')).toMatch(/<svg/)
  })
})
