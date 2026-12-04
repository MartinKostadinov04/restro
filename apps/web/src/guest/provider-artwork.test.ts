// The provider's artwork is theirs and stays byte-for-byte as published (#726, D67): a guardrail on
// the two files of the "developed with YouTube" mark. If the provider reissues it, this fails and
// someone downloads the latest from their brand site and updates the hashes with the source note.
// Source: https://developers.google.com/static/youtube/images/developed-with-youtube-lowercase-{dark,light}.png
// (branding guidelines page last updated 2025-08-20), downloaded 2026-12-03, unmodified.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { SONG_SOURCE } from '@restro/shell'
import { describe, expect, it } from 'vitest'

const PUBLIC = join(__dirname, '..', '..', 'public')
const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** Google names a file after the logo's own ink colour, not the background it is for. */
const ARTWORK = {
  'developed-with-youtube-dark.png': {
    ink: [40, 40, 40],
    sha256: '62743c8e938652b8563da7a1a75522a7e14b71a96f57b78a88e5b436d796d8e4',
  },
  'developed-with-youtube-light.png': {
    ink: [255, 255, 255],
    sha256: '046128e042fa7f0ae95fca11ad8c912b6753b7190f678ff84bccb8b89115d2a3',
  },
} as const

function fileOf(url: string): Buffer {
  return readFileSync(join(PUBLIC, url))
}

describe('the provider artwork', () => {
  for (const [name, expected] of Object.entries(ARTWORK)) {
    it(`${name} is the provider's published PNG, unmodified`, () => {
      const bytes = fileOf(`provider/${name}`)
      expect(bytes.subarray(0, 8).equals(SIGNATURE)).toBe(true)
      expect(bytes.readUInt32BE(16)).toBe(700)
      expect(bytes.readUInt32BE(20)).toBe(250)
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(expected.sha256)
    })
  }

  it('draws the light scheme with the near-black wordmark and the dark scheme with the white one', () => {
    const files = SONG_SOURCE.markFiles[SONG_SOURCE.mark]
    const inkOf = (url: string) => {
      const name = url.split('/').pop() as keyof typeof ARTWORK
      return ARTWORK[name].ink
    }
    expect(inkOf(files.light)).toEqual([40, 40, 40])
    expect(inkOf(files.dark)).toEqual([255, 255, 255])
    // The same pairing by name: white on white is the trap this pins.
    expect(files.light).toMatch(/-dark\.png$/)
    expect(files.dark).toMatch(/-light\.png$/)
  })

  it('has the files the mark names', () => {
    const files = SONG_SOURCE.markFiles[SONG_SOURCE.mark]
    expect(fileOf(files.light).length).toBeGreaterThan(0)
    expect(fileOf(files.dark).length).toBeGreaterThan(0)
  })
})
