import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { grown } from './not-moved.mjs'

describe('the list of actions not moved yet', () => {
  const before = { 'a.ts': ['save', 'remove'], 'b.ts': ['open'] }

  it('may stay as it is, get shorter, or have an action move to another file', () => {
    expect(grown(before, before)).toEqual([])
    expect(grown(before, { 'a.ts': ['save'] })).toEqual([])
    expect(grown(before, { 'c.ts': ['remove', 'save', 'open'] })).toEqual([])
  })

  it('may not take a new action, not even in the place of one that left', () => {
    expect(grown(before, { ...before, 'c.ts': ['close'] })).toEqual(['close'])
    expect(grown(before, { 'a.ts': ['save', 'removeAll'], 'b.ts': ['open'] })).toEqual([
      'removeAll',
    ])
  })

  it('counts a second action of the same name', () => {
    expect(grown(before, { ...before, 'c.ts': ['open'] })).toEqual(['open'])
  })

  it('may not take a new action under the name of one that is still where it was', () => {
    const now = { 'a.ts': ['remove'], 'b.ts': ['open'], 'c.ts': ['save'] }
    const stillThere = (file: string, name: string) => file === 'a.ts' && name === 'save'
    expect(grown(before, now, stillThere)).toEqual(['save'])
    expect(grown(before, now, () => false)).toEqual([])
  })
})

// Each test starts git and Node a few times, which a busy machine takes seconds over.
describe('the command', { timeout: 30_000 }, () => {
  const script = fileURLToPath(new URL('./not-moved.mjs', import.meta.url))
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })

  /** The command against a base commit that has only these files. */
  function runAgainst(files: Record<string, string>) {
    const cwd = mkdtempSync(join(tmpdir(), 'not-moved-'))
    const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' })
    try {
      git('init', '--quiet')
      for (const [file, text] of Object.entries(files)) {
        mkdirSync(join(cwd, dirname(file)), { recursive: true })
        writeFileSync(join(cwd, file), text)
      }
      git('add', '--all')
      const who = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com']
      git(...who, 'commit', '--quiet', '--allow-empty', '--no-verify', '--message', 'base')
      return spawnSync(process.execPath, [script, 'HEAD'], { cwd, encoding: 'utf8' })
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  }
  const HERE = 'apps/web/src/server/action'

  it('starts the list only where the wrapper is new too', () => {
    expect(runAgainst({ 'README.md': '' })).toMatchObject({ status: 0 })
    const moved = runAgainst({ [`${HERE}/index.ts`]: '' })
    expect(moved.status).toBe(1)
    expect(moved.stderr).toContain('the list is gone')
  })

  it('names what is new on the list', () => {
    const grew = runAgainst({ [`${HERE}/index.ts`]: '', [`${HERE}/not-moved.json`]: '{}' })
    expect(grew.status).toBe(1)
    expect(grew.stderr).toContain('may only get shorter')
  })

  it('compares the writers of core that ask for no proof the same way', () => {
    const ACCESS = 'packages/core/src/access'
    const gone = runAgainst({ [`${ACCESS}/without-proof.test.ts`]: '' })
    expect(gone.status).toBe(1)
    expect(gone.stderr).toContain('the list is gone')
    const grew = runAgainst({ [`${ACCESS}/without-proof.json`]: '{}' })
    expect(grew.status).toBe(1)
    expect(grew.stderr).toContain(`${ACCESS}/without-proof.json may only get shorter`)
    const same = readFileSync(
      fileURLToPath(new URL(`../${ACCESS}/without-proof.json`, import.meta.url)),
      'utf8',
    )
    expect(runAgainst({ [`${ACCESS}/without-proof.json`]: same })).toMatchObject({ status: 0 })
  })

  it('fails when it cannot compare', () => {
    expect(run().status).not.toBe(0)
    expect(run('0'.repeat(40)).status).not.toBe(0)
  })
})
