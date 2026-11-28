import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { classifyFile, classifyFiles } from './ci-classify.mjs'

const CODE_AND_DOCS = { code: true, docs: true }
const DOCS_ONLY = { code: false, docs: true }
const CODE_ONLY = { code: true, docs: false }

describe('classifyFile', () => {
  it('runs the code gate for the fixture the unit tests read (#593)', () => {
    // load-compat.test.ts and look.test.ts read it; only the code gate's `unit` job runs them.
    expect(classifyFile('docs/guides/shell-handoff/barsy-demo-snapshot.json')).toEqual(
      CODE_AND_DOCS,
    )
  })

  it('runs both gates for any non-Markdown file under docs/', () => {
    expect(classifyFile('docs/deliverables/a.html')).toEqual(CODE_AND_DOCS)
    expect(classifyFile('docs/x/y.json')).toEqual(CODE_AND_DOCS)
  })

  it('runs the code gate for the one Markdown guide the app serves', () => {
    expect(classifyFile('docs/guides/qr-links.md')).toEqual(CODE_AND_DOCS)
    expect(classifyFile('docs/guides/other.md')).toEqual(DOCS_ONLY)
  })

  it('runs the code gate for every guide the app serves, so a new guide cannot fall back to docs only', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../apps/web/src/server/guides.ts', import.meta.url)),
      'utf8',
    )
    const map = /const GUIDES = \{([^}]*)\}/.exec(source)?.[1] ?? ''
    const files = [...map.matchAll(/:\s*'([^']+\.md)'/g)].map((match) => match[1])
    expect(files).toContain('qr-links.md')
    for (const file of files) {
      expect(classifyFile(`docs/guides/${file}`)).toEqual(CODE_AND_DOCS)
    }
  })

  it('keeps Markdown docs-only, under docs/ or anywhere else', () => {
    expect(classifyFile('docs/x.md')).toEqual(DOCS_ONLY)
    expect(classifyFile('README.md')).toEqual(DOCS_ONLY)
    expect(classifyFile('apps/web/CLAUDE.md')).toEqual(DOCS_ONLY)
  })

  it('keeps everything under .claude/ docs-only', () => {
    expect(classifyFile('.claude/skills/a/SKILL.md')).toEqual(DOCS_ONLY)
    expect(classifyFile('.claude/settings.json')).toEqual(DOCS_ONLY)
  })

  it('treats everything else as code', () => {
    expect(classifyFile('apps/web/src/a.ts')).toEqual(CODE_ONLY)
    expect(classifyFile('.github/workflows/ci.yml')).toEqual(CODE_ONLY)
    expect(classifyFile('documents/a.json')).toEqual(CODE_ONLY)
  })
})

describe('classifyFiles', () => {
  it('combines the files of a change', () => {
    expect(classifyFiles(['docs/x.md', 'README.md'])).toEqual(DOCS_ONLY)
    expect(classifyFiles(['docs/x.md', 'apps/web/src/a.ts'])).toEqual(CODE_AND_DOCS)
    expect(classifyFiles(['apps/web/src/a.ts', 'packages/db/b.ts'])).toEqual(CODE_ONLY)
  })

  it('runs everything when there is no file list', () => {
    expect(classifyFiles([])).toEqual(CODE_AND_DOCS)
    expect(classifyFiles([''])).toEqual(CODE_AND_DOCS)
  })
})

describe('the command line the workflow calls', () => {
  const run = (input: string) =>
    spawnSync(process.execPath, [fileURLToPath(new URL('./ci-classify.mjs', import.meta.url))], {
      input,
      encoding: 'utf8',
    })

  it('prints the outputs for a change to the fixture alone', () => {
    const result = run('docs/guides/shell-handoff/barsy-demo-snapshot.json\n')
    expect(result.status).toBe(0)
    expect(result.stdout.trim()).toBe('code=true docs=true')
  })

  it('prints docs only for Markdown alone', () => {
    expect(run('docs/x.md\n.claude/skills/a/SKILL.md\n').stdout.trim()).toBe('code=false docs=true')
  })
})
