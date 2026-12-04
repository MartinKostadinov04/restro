// The one record the simulator keeps in the folder of uploaded scenarios (D190, #894): the name of
// the uploaded scenario loaded last, so a restart serves it again. Nothing else is ever written
// there. The record holds a scenario's name and nothing of its content.

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { ACTIVE_FILE_NAME } from '../scenario-file'

const NAME = /^[a-z][a-z0-9-]{0,40}$/

const recordPath = (dir: string) => join(dir, `${ACTIVE_FILE_NAME}.json`)

/** The remembered scenario's name, or null when there is no record or it does not hold a name. */
export function readActiveName(dir: string): string | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(recordPath(dir), 'utf8'))
  } catch {
    return null
  }
  const name = (parsed as { name?: unknown } | null)?.name
  return typeof name === 'string' && NAME.test(name) ? name : null
}

/** Records the name. Written whole and moved into place, so a crash never leaves half a record. */
export function writeActiveName(dir: string, name: string): void {
  mkdirSync(dir, { recursive: true })
  const temp = join(dir, `.${ACTIVE_FILE_NAME}.tmp`)
  writeFileSync(temp, `${JSON.stringify({ name })}\n`, 'utf8')
  renameSync(temp, recordPath(dir))
}

/** Removes the record (no error when there is none). */
export function clearActiveName(dir: string): void {
  rmSync(recordPath(dir), { force: true })
}
