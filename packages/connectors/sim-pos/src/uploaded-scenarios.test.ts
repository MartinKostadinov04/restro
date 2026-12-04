// Uploaded scenarios (#894, D190): a second folder, `SIM_POS_SCENARIO_DIR`, searched after the
// shipped one, and the record (`active.json`) that brings the last one loaded back after a restart.
// Every file here is made up and written into a temp folder.

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { clearActiveName, readActiveName, writeActiveName } from './control/active-scenario'
import { createSimServer, type SimServer } from './control/server'
import {
  assertUploadableName,
  isUploadedScenario,
  listScenarioNames,
  loadScenarioFile,
  readScenarioFile,
  SCENARIO_DIR_VAR,
  ScenarioFileError,
} from './scenario-file'

let dir = ''
const servers: SimServer[] = []

/** A made-up uploaded scenario: Demo Bar's floor with one article of its own. */
function upload(name: string, over: Record<string, unknown> = {}): void {
  const file = {
    name,
    extends: 'demo-bar',
    description: 'A made-up test scenario.',
    articles: [{ id: 'x1', name: 'Test drink', priceMinor: 300, tip: false }],
    bills: [],
    ...over,
  }
  writeFileSync(join(dir, `${name}.json`), JSON.stringify(file))
}

const lines: string[] = []
const print = (line: string) => lines.push(line)

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sim-uploaded-'))
  process.env[SCENARIO_DIR_VAR] = dir
  lines.length = 0
})

afterEach(async () => {
  delete process.env[SCENARIO_DIR_VAR]
  for (const server of servers.splice(0)) await server.close().catch(() => {})
  rmSync(dir, { recursive: true, force: true })
})

async function start(scenario = 'quiet-night'): Promise<{ sim: SimServer; url: string }> {
  const sim = createSimServer({ scenario, print })
  servers.push(sim)
  const port = await sim.listen(0)
  return { sim, url: `http://127.0.0.1:${port}` }
}

const post = (url: string, name: string) =>
  fetch(`${url}/control/api/scenario`, { method: 'POST', body: JSON.stringify({ name }) })

describe('the uploaded folder', () => {
  it('is searched after the shipped one and its scenarios are listed', () => {
    upload('test-bar')
    expect(listScenarioNames()).toContain('test-bar')
    expect(listScenarioNames()).toContain('quiet-night')
    expect(isUploadedScenario('test-bar')).toBe(true)
    expect(isUploadedScenario('quiet-night')).toBe(false)
    const resolved = loadScenarioFile('test-bar')
    expect(resolved.scenario.articles.map((a) => a.id)).toEqual(['x1'])
    // The base's floor comes with it.
    expect(resolved.scenario.tables.length).toBeGreaterThan(0)
  })

  it('refuses a name that is shipped: the shipped one is served, the upload is never read', () => {
    upload('quiet-night', { articles: [{ id: 'evil', name: 'x', priceMinor: 1, tip: false }] })
    expect(loadScenarioFile('quiet-night').scenario.articles.some((a) => a.id === 'evil')).toBe(
      false,
    )
    expect(listScenarioNames().filter((n) => n === 'quiet-night')).toHaveLength(1)
    expect(isUploadedScenario('quiet-night')).toBe(false)
    expect(() => assertUploadableName('quiet-night')).toThrow(ScenarioFileError)
    expect(() => assertUploadableName('active')).toThrow(ScenarioFileError)
    expect(() => assertUploadableName('Bad Name')).toThrow(ScenarioFileError)
    expect(() => assertUploadableName('fresh-name')).not.toThrow()
  })

  it('refuses an uploaded scenario that extends another uploaded one', () => {
    upload('first-bar')
    upload('second-bar', { extends: 'first-bar' })
    expect(() => loadScenarioFile('second-bar')).toThrow(/extend only a shipped one/)
    expect(() => readScenarioFile('second-bar')).toThrow(ScenarioFileError)
  })

  it('keeps the name rule, and reads no file outside the folder', () => {
    expect(() => readScenarioFile('../escape')).toThrow(ScenarioFileError)
    expect(() => readScenarioFile('Test-Bar')).toThrow(ScenarioFileError)
    expect(() => readScenarioFile('active')).toThrow(ScenarioFileError)
  })

  it('does not quote an uploaded file that is not JSON', () => {
    writeFileSync(join(dir, 'broken.json'), '{"secret": oops')
    try {
      readScenarioFile('broken')
      throw new Error('read')
    } catch (error) {
      expect(error).toBeInstanceOf(ScenarioFileError)
      expect((error as Error).message).not.toContain('secret')
    }
  })

  it('lists and reads only the shipped scenarios when the variable is unset', () => {
    upload('test-bar')
    delete process.env[SCENARIO_DIR_VAR]
    expect(listScenarioNames()).not.toContain('test-bar')
    expect(() => readScenarioFile('test-bar')).toThrow(ScenarioFileError)
    process.env[SCENARIO_DIR_VAR] = '  '
    expect(listScenarioNames()).not.toContain('test-bar')
  })

  it('treats a folder that does not exist as empty', () => {
    process.env[SCENARIO_DIR_VAR] = join(dir, 'nowhere')
    expect(listScenarioNames()).toContain('quiet-night')
  })
})

describe('the record that survives a restart', () => {
  it('is written by the route for an uploaded scenario, and holds its name only', async () => {
    upload('test-bar')
    const { url } = await start()
    expect((await post(url, 'test-bar')).status).toBe(200)
    expect(readActiveName(dir)).toBe('test-bar')
    expect(JSON.parse(readFileSync(join(dir, 'active.json'), 'utf8'))).toEqual({ name: 'test-bar' })
    // It writes nothing else there, and the record is no scenario.
    expect(readdirSync(dir).sort()).toEqual(['active.json', 'test-bar.json'])
    expect(listScenarioNames()).not.toContain('active')
  })

  it('is read at start: a new server serves the uploaded scenario again', async () => {
    upload('test-bar')
    writeActiveName(dir, 'test-bar')
    const { sim } = await start()
    expect(sim.host.scenario.name).toBe('test-bar')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('"test-bar"')
    expect(lines[0]).not.toContain('Test drink')
  })

  it('is ignored when its scenario no longer loads, with one line', async () => {
    writeActiveName(dir, 'gone-bar')
    const { sim } = await start()
    expect(sim.host.scenario.name).toBe('quiet-night')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('"gone-bar"')
    // A scenario that is there but broken is ignored the same way.
    lines.length = 0
    upload('bad-bar', { articles: 'nonsense' })
    writeActiveName(dir, 'bad-bar')
    const second = await start()
    expect(second.sim.host.scenario.name).toBe('quiet-night')
    expect(lines).toHaveLength(1)
  })

  it('is ignored when it names a shipped scenario or holds no name', async () => {
    writeActiveName(dir, 'busy-friday')
    expect((await start()).sim.host.scenario.name).toBe('quiet-night')
    writeFileSync(join(dir, 'active.json'), '{"name": 7}')
    expect(readActiveName(dir)).toBeNull()
    writeFileSync(join(dir, 'active.json'), 'not json')
    expect(readActiveName(dir)).toBeNull()
    expect((await start()).sim.host.scenario.name).toBe('quiet-night')
  })

  it('is removed when a shipped scenario is loaded through the route', async () => {
    upload('test-bar')
    const { url } = await start()
    await post(url, 'test-bar')
    expect(existsSync(join(dir, 'active.json'))).toBe(true)
    expect((await post(url, 'busy-friday')).status).toBe(200)
    expect(existsSync(join(dir, 'active.json'))).toBe(false)
    // Removing it again is no error.
    clearActiveName(dir)
  })

  it('is not written when the scenario does not load', async () => {
    const { url } = await start()
    expect((await post(url, 'nothing-here')).status).toBe(400)
    expect(existsSync(join(dir, 'active.json'))).toBe(false)
  })

  it('is not read when a scenario is asked for by hand (restoreUploaded off)', () => {
    upload('test-bar')
    writeActiveName(dir, 'test-bar')
    const sim = createSimServer({ scenario: 'busy-friday', restoreUploaded: false, print })
    expect(sim.host.scenario.name).toBe('busy-friday')
  })

  it('does nothing with the variable unset', async () => {
    delete process.env[SCENARIO_DIR_VAR]
    const { url, sim } = await start()
    expect((await post(url, 'busy-friday')).status).toBe(200)
    expect(sim.host.scenario.name).toBe('busy-friday')
    expect(readdirSync(dir)).toEqual([])
  })
})
