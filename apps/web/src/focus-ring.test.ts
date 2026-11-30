// The keyboard focus ring is the shared one, at full opacity (D123; WCAG 2.2 1.4.11 and 2.4.7). A ring
// drawn at a fraction of the token's opacity falls under the 3:1 the boundary needs on the light theme,
// so no source under apps/web/src may draw one. This reads the sources, so a new screen can't add one.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const SRC = fileURLToPath(new URL('.', import.meta.url))
const FAINT_RING = /ring-ring\/\d/

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sourceFiles(path)
    return /\.(ts|tsx|js|mjs)$/.test(name) ? [path] : []
  })
}

describe('the focus ring is the shared full-opacity ring', () => {
  it('no source under apps/web/src draws ring-ring at a fraction of its opacity', () => {
    const files = sourceFiles(SRC)
    expect(files.length).toBeGreaterThan(0)
    const found = files
      .filter((file) => FAINT_RING.test(readFileSync(file, 'utf8')))
      .map((file) => relative(SRC, file).replaceAll('\\', '/'))
      .sort()
    expect(found).toEqual([])
  })

  it('the shared controls draw the full ring, so the guard reads the right tokens', () => {
    const button = readFileSync(join(SRC, 'components/ui/button.tsx'), 'utf8')
    expect(button).toContain('focus-visible:ring-ring ')
  })
})
