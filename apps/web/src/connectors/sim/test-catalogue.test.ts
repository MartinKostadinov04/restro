// "Load a test catalogue" (#895, D190): the route's checks and how it lands the file. No database:
// the target check and the queue are handed in; the file goes to a temporary folder of the test's.
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { type CatalogueUploadJob, isId, MAX_CATALOGUE_UPLOAD_BYTES, newId } from '@restro/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  type CatalogueUploadDependencies,
  handleCatalogueUpload,
  MENU_JSON_FILE,
} from './test-catalogue'

const ORIGIN = 'http://localhost:3000'
const INTEGRATION = newId('in')
const VENUE = newId('vn')
const TENANT = newId('tn')
const USER = 'user-operator-1'
/** A made-up package: "Test Bar", invented items and prices (D190). */
const MENU_JSON = JSON.stringify({ venue: 'Test Bar', items: [{ name: 'Test Lemonade' }] })

let importDir: string

beforeEach(async () => {
  importDir = await mkdtemp(join(tmpdir(), 'restro-test-catalogue-'))
})

afterEach(async () => {
  await rm(importDir, { recursive: true, force: true })
})

function deps(overrides: Partial<CatalogueUploadDependencies> = {}) {
  const queued: CatalogueUploadJob[] = []
  const all: CatalogueUploadDependencies = {
    signedIn: async () => ({ tenantId: TENANT, userId: USER }),
    operator: async () => true,
    offered: () => true,
    sharedDevice: async () => false,
    importDir,
    target: async () => true,
    queue: async (job) => {
      queued.push(job)
      return 'job-1'
    },
    ...overrides,
  }
  return { all, queued }
}

function upload(
  body: BodyInit | null,
  { query = `integrationId=${INTEGRATION}&venueId=${VENUE}`, headers = {} } = {},
): Request {
  return new Request(`${ORIGIN}/api/integrations/test-catalogue?${query}`, {
    method: 'POST',
    body,
    headers: { origin: ORIGIN, host: 'localhost:3000', ...headers },
    // A stream body needs this in Node's fetch.
    ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
  } as RequestInit)
}

async function errorOf(response: Response): Promise<string> {
  return ((await response.json()) as { error: string }).error
}

describe('the test catalogue upload', () => {
  it('lands the file in a folder named with a fresh id of the server, and queues the job', async () => {
    const { all, queued } = deps()
    // Whatever the request names is never the folder.
    const response = await handleCatalogueUpload(
      upload(MENU_JSON, {
        query: `integrationId=${INTEGRATION}&venueId=${VENUE}&importId=im_chosen&folder=..%2Fx`,
      }),
      all,
    )
    expect(response.status).toBe(202)
    const { importId } = (await response.json()) as { importId: string }
    expect(isId('im', importId)).toBe(true)
    expect(importId).not.toBe('im_chosen')
    expect(await readdir(importDir)).toEqual([importId])
    expect(await readFile(join(importDir, importId, MENU_JSON_FILE), 'utf8')).toBe(MENU_JSON)
    expect(queued).toEqual([
      { tenantId: TENANT, integrationId: INTEGRATION, venueId: VENUE, importId, userId: USER },
    ])
  })

  it('refuses anyone who is not an operator, before reading the file', async () => {
    const target = vi.fn(async () => true)
    const { all, queued } = deps({ operator: async () => false, target })
    const response = await handleCatalogueUpload(upload(MENU_JSON), all)
    expect(response.status).toBe(403)
    expect(await errorOf(response)).toBe('not_allowed')
    expect(target).not.toHaveBeenCalled()
    expect(queued).toEqual([])
    expect(await readdir(importDir)).toEqual([])
  })

  it('asks for the own sign-in on a shared device before who it is', async () => {
    const operator = vi.fn(async () => false)
    const { all } = deps({ sharedDevice: async () => true, operator })
    expect(await errorOf(await handleCatalogueUpload(upload(MENU_JSON), all))).toBe('own_sign_in')
    expect(operator).not.toHaveBeenCalled()
  })

  it('refuses in production, and where the deployment takes no upload', async () => {
    const production = await handleCatalogueUpload(
      upload(MENU_JSON),
      deps({ offered: () => false }).all,
    )
    expect(production.status).toBe(403)
    expect(await errorOf(production)).toBe('not_offered')
    const noFolder = await handleCatalogueUpload(
      upload(MENU_JSON),
      deps({ importDir: undefined }).all,
    )
    expect(await errorOf(noFolder)).toBe('not_offered')
    expect(await readdir(importDir)).toEqual([])
  })

  it('refuses a file over 2 MiB before it is fully written, and leaves no folder', async () => {
    const chunk = 512 * 1024
    const chunks = (MAX_CATALOGUE_UPLOAD_BYTES * 2) / chunk
    let pulled = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled === chunks) {
          controller.close()
          return
        }
        pulled += 1
        controller.enqueue(new Uint8Array(chunk).fill(0x20))
      },
    })
    const { all, queued } = deps()
    const response = await handleCatalogueUpload(upload(body), all)
    expect(response.status).toBe(413)
    expect(await errorOf(response)).toBe('too_large')
    // It stopped reading at the chunk that went over: the rest was never read.
    expect(pulled).toBeLessThan(chunks)
    expect(queued).toEqual([])
    expect(await readdir(importDir)).toEqual([])
  })

  it('refuses a body whose declared length is over 2 MiB without writing anything', async () => {
    const { all } = deps()
    const response = await handleCatalogueUpload(
      upload(MENU_JSON, { headers: { 'content-length': String(MAX_CATALOGUE_UPLOAD_BYTES + 1) } }),
      all,
    )
    expect(response.status).toBe(413)
    expect(await readdir(importDir)).toEqual([])
  })

  it('refuses a request from another site, a signed-out one and a shared device', async () => {
    const crossSite = await handleCatalogueUpload(
      upload(MENU_JSON, { headers: { origin: 'https://evil.example' } }),
      deps().all,
    )
    expect(await errorOf(crossSite)).toBe('bad_origin')
    const signedOut = await handleCatalogueUpload(
      upload(MENU_JSON),
      deps({ signedIn: async () => null }).all,
    )
    expect(signedOut.status).toBe(401)
    const shared = await handleCatalogueUpload(
      upload(MENU_JSON),
      deps({ sharedDevice: async () => true }).all,
    )
    expect(await errorOf(shared)).toBe('own_sign_in')
  })

  it('refuses ids that do not parse, and a venue this simulated POS does not serve', async () => {
    const badIds = await handleCatalogueUpload(
      upload(MENU_JSON, { query: 'integrationId=../x&venueId=vn_' }),
      deps().all,
    )
    expect(await errorOf(badIds)).toBe('not_found')
    const elsewhere = await handleCatalogueUpload(
      upload(MENU_JSON),
      deps({ target: async () => false }).all,
    )
    expect(elsewhere.status).toBe(404)
    expect(await readdir(importDir)).toEqual([])
  })

  it('removes the folder when the job is not queued: one already waiting, or no queue', async () => {
    const busy = await handleCatalogueUpload(
      upload(MENU_JSON),
      deps({ queue: async () => null }).all,
    )
    expect(busy.status).toBe(409)
    const down = await handleCatalogueUpload(
      upload(MENU_JSON),
      deps({
        queue: async () => {
          throw new Error('queue down')
        },
      }).all,
    )
    expect(down.status).toBe(503)
    const empty = await handleCatalogueUpload(upload(''), deps().all)
    expect(await errorOf(empty)).toBe('empty')
    expect(await readdir(importDir)).toEqual([])
  })
})
