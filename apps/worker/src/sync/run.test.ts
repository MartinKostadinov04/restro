// A sync run says its outcome in fixed codes (#955): a failed run stores the code of its failure
// and nothing of the error, so no POS id, status or raw reason reaches `job_runs.details`.

import { BarsyAuthError } from '@restro/barsy'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const apply = vi.hoisted(() => ({
  startJobRun: vi.fn(),
  finishJobRun: vi.fn(),
  updateIntegration: vi.fn(),
}))
vi.mock('@restro/core/apply', () => apply)

import { SyncError } from './errors'
import { SYNC_NOTE } from './note-codes'
import { failureCodeOf, trackedRun } from './run'

const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() }
const env = {
  pool: {} as never,
  log: log as never,
  now: () => new Date('2026-12-15T10:00:00Z'),
}
const target = {
  tenantId: 'tn_x',
  integrationId: 'in_x',
  venueId: 'vn_x',
  kind: 'barsy_full_pull',
  reason: 'sync' as const,
  failure: 'codes' as const,
}

/** What the run stored when it finished. */
const finished = () => {
  expect(apply.finishJobRun).toHaveBeenCalledTimes(1)
  return apply.finishJobRun.mock.calls[0]?.[3] as {
    status: string
    summary?: string
    notes?: string[]
    noteCodes?: { code: string; count?: number }[]
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  apply.startJobRun.mockResolvedValue({ id: 'jb_x' })
  apply.finishJobRun.mockResolvedValue(null)
  apply.updateIntegration.mockResolvedValue(null)
})

describe('trackedRun: what a finished run says', () => {
  it('stores the note codes a body reports, with their counts', async () => {
    await trackedRun(env, target, async () => ({
      counters: { failed_pages: 1 },
      noteCodes: [
        { code: SYNC_NOTE.deletionCheckPagesFailed },
        { code: SYNC_NOTE.fullReadDeferred, count: 60 },
      ],
    }))
    const input = finished()
    expect(input.status).toBe('completed')
    expect(input.noteCodes).toEqual([
      { code: 'deletion_check_pages_failed' },
      { code: 'full_read_deferred', count: 60 },
    ])
  })

  it('still stores the text notes of a run that has no codes (publish, pictures)', async () => {
    await trackedRun(env, { ...target, kind: 'asset_fetch' }, async () => ({
      notes: ['obsolete: changed'],
    }))
    const input = finished()
    expect(input.summary).toBe('obsolete: changed')
    expect(input.noteCodes).toBeUndefined()
  })
})

describe('trackedRun: why a run failed', () => {
  const fails = async (error: Error) => {
    await trackedRun(env, target, async () => {
      throw error
    }).catch(() => undefined)
    return finished()
  }

  it('says credentials_refused for a POS that refused them, and logs the status only', async () => {
    const auth = new BarsyAuthError(
      { method: 'Venues_getlist', bid: '90210', requestId: null, durationMs: 1 },
      401,
    )
    await expect(
      trackedRun(env, target, async () => {
        throw auth
      }),
    ).resolves.toBeUndefined()
    const input = finished()
    expect(input.status).toBe('failed')
    expect(input.noteCodes).toEqual([{ code: 'credentials_refused' }])
    expect(input.summary).toBeFalsy()
    expect(JSON.stringify(input)).not.toMatch(/90210|401|Venues_getlist/)
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ status: 401 }),
      'the POS refused the credentials',
    )
    expect(apply.updateIntegration).toHaveBeenCalledWith(
      env.pool,
      expect.objectContaining({ tenantId: 'tn_x', purpose: 'edit' }),
      'in_x',
      expect.objectContaining({ statusDetail: 'wrong_credentials' }),
    )
  })

  it.each([
    ['integration_not_found', 'integration_not_found'],
    ['no_credentials', 'no_credentials'],
    ['credentials_unreadable', 'credentials_unreadable'],
    ['host_refused', 'host_refused'],
  ] as const)('says %s for the SyncError of that name', async (code, said) => {
    const input = await fails(new SyncError(code, 'barsy venue 90210 at secret.example.com'))
    expect(input.status).toBe('failed')
    expect(input.noteCodes).toEqual([{ code: said }])
    expect(input.summary).toBeFalsy()
    expect(JSON.stringify(input)).not.toMatch(/90210|secret/)
  })

  it('tells the three ways a venue is not mapped apart by the error field, not its text', async () => {
    // The same message text for all three: only the field differs.
    const message = 'This venue is not mapped.'
    for (const [reason, said] of [
      [undefined, 'venue_not_mapped'],
      ['not_linked', 'venue_not_mapped'],
      ['roots_unknown', 'menu_roots_unknown'],
      ['roots_missing', 'menu_roots_missing'],
    ] as const) {
      expect(
        failureCodeOf(new SyncError('venue_not_mapped', message, reason ? { reason } : undefined)),
      ).toBe(said)
    }
  })

  it('says run_failed for any other error, and still rethrows it', async () => {
    const boom = new Error('connection to db.internal:5432 refused, barsy id 90210')
    await expect(
      trackedRun(env, target, async () => {
        throw boom
      }),
    ).rejects.toBe(boom)
    const input = finished()
    expect(input.status).toBe('failed')
    expect(input.noteCodes).toEqual([{ code: 'run_failed' }])
    expect(input.summary).toBeFalsy()
    expect(JSON.stringify(input)).not.toMatch(/db\.internal|90210/)
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: boom }),
      'a sync run failed',
    )
  })

  it('marks a refused host and unreadable credentials on the integration, as before', async () => {
    await fails(new SyncError('host_refused', 'x'))
    expect(apply.updateIntegration).toHaveBeenCalledWith(
      env.pool,
      expect.objectContaining({ tenantId: 'tn_x', purpose: 'edit' }),
      'in_x',
      expect.objectContaining({ status: 'error', statusDetail: 'host_refused' }),
    )
  })
})

describe('trackedRun: a run without failure codes keeps its text, as before', () => {
  const plain = {
    tenantId: 'tn_x',
    integrationId: 'in_x',
    kind: 'publish_menu',
    reason: 'publish' as const,
  }

  it('writes the credentials line for a refusing POS, and no code', async () => {
    const auth = new BarsyAuthError(
      { method: 'Venues_getlist', bid: '90210', requestId: null, durationMs: 1 },
      401,
    )
    await trackedRun(env, plain, async () => {
      throw auth
    })
    const input = finished()
    expect(input.status).toBe('failed')
    expect(input.summary).toBe('barsy refused the credentials (HTTP 401)')
    expect(input.noteCodes).toBeUndefined()
  })

  it("writes a SyncError's message", async () => {
    await trackedRun(env, plain, async () => {
      throw new SyncError('no_credentials', 'the integration has no credentials')
    })
    const input = finished()
    expect(input.summary).toBe('the integration has no credentials')
    expect(input.noteCodes).toBeUndefined()
  })

  it('writes the summarized error for any other error, and rethrows it', async () => {
    const boom = new Error('the publish folder is not writable')
    await expect(
      trackedRun(env, plain, async () => {
        throw boom
      }),
    ).rejects.toBe(boom)
    const input = finished()
    expect(input.summary).toContain('the publish folder is not writable')
    expect(input.noteCodes).toBeUndefined()
  })
})
