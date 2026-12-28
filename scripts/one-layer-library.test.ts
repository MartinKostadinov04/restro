import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

// One copy of the library that keeps track of the open layers: drawers, dialogs, side sheets, menus
// and selects (#1456). Each copy keeps a list of its own, so with two, a phone drawer does not know
// that a menu is open above it: one Escape closes both and the page takes no more taps. Guardrails
// only tighten (D67): never add an allowance here.

const LIBRARY = '@radix-ui/react-dismissable-layer'

const lockfile = fileURLToPath(new URL('../pnpm-lock.yaml', import.meta.url))

/** Every version of the library that a lockfile's text names, each once. */
function versionsIn(text: string): string[] {
  const found = text.matchAll(/@radix-ui\/react-dismissable-layer@(\d[^('":\s]*)/g)
  return [...new Set([...found].map((match) => match[1] as string))].sort()
}

/** What is wrong and what to do, or null when the lockfile holds one version. */
function problemIn(text: string): string | null {
  const versions = versionsIn(text)
  if (versions.length === 1) return null
  if (versions.length === 0) {
    return `pnpm-lock.yaml names no version of ${LIBRARY}. If the library was replaced or the lockfile's format changed, make this check follow it.`
  }
  return `pnpm-lock.yaml holds ${versions.length} versions of ${LIBRARY} (${versions.join(', ')}), so a menu over a phone drawer closes both and leaves the page dead. Set the "pnpm.overrides" entry for vaul in the root package.json to the @radix-ui/react-dialog version that radix-ui uses, then run pnpm install.`
}

describe('one copy of the open-layers library', () => {
  it('is what the lockfile holds', () => {
    expect(problemIn(readFileSync(lockfile, 'utf8'))).toBeNull()
  })

  it('passes one version, however often it is named', () => {
    const text = [
      `  '${LIBRARY}@1.1.19':`,
      `  '${LIBRARY}@1.1.19(react-dom@19.3.0(react@19.3.0))(react@19.3.0)':`,
      `      '${LIBRARY}': 1.1.19(react@19.3.0)`,
    ].join('\n')
    expect(problemIn(text)).toBeNull()
  })

  it('fails on two, naming both and what to do', () => {
    const text = `  '${LIBRARY}@1.1.19':\n  '${LIBRARY}@1.1.20(react@19.3.0)':\n`
    expect(versionsIn(text)).toEqual(['1.1.19', '1.1.20'])
    expect(problemIn(text)).toContain('(1.1.19, 1.1.20)')
    expect(problemIn(text)).toContain('package.json')
  })

  it('fails when the lockfile names none, so a change of format cannot pass it', () => {
    expect(problemIn('lockfileVersion: 9.0\n')).toContain('names no version')
  })
})
