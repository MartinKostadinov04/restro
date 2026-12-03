// The provider's mark is a file the guest page serves from its own public folder (D182 point 6).
// This fails when the constant points at a file that is not there, so the mark can never be a
// broken image next to the search results.
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { songSourceView } from '@restro/shell'
import { describe, expect, it } from 'vitest'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

describe('the provider’s mark', () => {
  it('is a PNG in this app’s public folder, one file for each colour scheme', () => {
    const { src, srcDark } = songSourceView().mark
    for (const url of [src, srcDark]) {
      const file = fileURLToPath(new URL(`../../../public${url}`, import.meta.url))
      expect(existsSync(file), file).toBe(true)
      expect(readFileSync(file).subarray(0, 8).equals(PNG_SIGNATURE), file).toBe(true)
    }
    expect(srcDark).not.toBe(src)
  })
})
