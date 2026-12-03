import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

// No image files under docs/ (#593, Martin 12-03). Screenshots from walks and reviews go in the
// agent's scratchpad, never the public repo; a deliverable states in words what a picture showed.
// #789 removed the last ones, so this test fails on any image file tracked under docs/: by its
// extension, or by its first bytes when the extension hides it. A diagram is Mermaid inside the
// Markdown, not an image file. Guardrails only tighten (D67): never add an allowance here.

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

/** Image extensions, compared in lower case. */
const IMAGE_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'jfif',
  'gif',
  'webp',
  'avif',
  'heic',
  'heif',
  'bmp',
  'tif',
  'tiff',
  'ico',
  'svg',
])

/** The first bytes of the common raster formats, for an image saved under another extension. */
const MAGIC: readonly (readonly number[])[] = [
  [0x89, 0x50, 0x4e, 0x47], // PNG
  [0xff, 0xd8, 0xff], // JPEG
  [0x47, 0x49, 0x46, 0x38], // GIF
]

function hasImageExtension(path: string): boolean {
  const dot = path.lastIndexOf('.')
  if (dot < 0 || dot < path.lastIndexOf('/')) return false
  return IMAGE_EXTENSIONS.has(path.slice(dot + 1).toLowerCase())
}

function startsLikeImage(bytes: Uint8Array): boolean {
  if (MAGIC.some((sig) => sig.every((b, i) => bytes[i] === b))) return true
  // WebP: "RIFF" .... "WEBP"
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to))
  return bytes.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP'
}

function trackedDocsFiles(): string[] {
  const out = execFileSync('git', ['ls-files', '-z', '--', 'docs'], { cwd: repoRoot })
  return out.toString('utf8').split('\0').filter(Boolean)
}

describe('no image files under docs/', () => {
  it('tracks none', () => {
    const files = trackedDocsFiles()
    expect(files.length).toBeGreaterThan(0)
    const images = files.filter((file) => {
      if (hasImageExtension(file)) return true
      if (file.endsWith('.md')) return false
      return startsLikeImage(readFileSync(join(repoRoot, file)).subarray(0, 16))
    })
    expect(images, 'image files under docs/: move them to your scratchpad (#593)').toEqual([])
  })

  it('knows an image by its extension, in any case', () => {
    expect(hasImageExtension('docs/reviews/walk/shot.PNG')).toBe(true)
    expect(hasImageExtension('docs/a/b.jpeg')).toBe(true)
    expect(hasImageExtension('docs/a/diagram.svg')).toBe(true)
    expect(hasImageExtension('docs/a/notes.md')).toBe(false)
    expect(hasImageExtension('docs/a.png/notes')).toBe(false)
    expect(hasImageExtension('docs/guides/snapshot.json')).toBe(false)
  })

  it('knows an image by its first bytes', () => {
    expect(startsLikeImage(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]))).toBe(true)
    expect(startsLikeImage(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]))).toBe(true)
    const webp = new TextEncoder().encode('RIFF\0\0\0\0WEBPVP8 ')
    expect(startsLikeImage(webp)).toBe(true)
    expect(startsLikeImage(new TextEncoder().encode('{"menu": []}'))).toBe(false)
  })
})
