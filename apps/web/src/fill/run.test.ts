import { describe, expect, it, vi } from 'vitest'

import type { FillRowResult } from '@/server/fill/save'

import type { FillCell } from './rows'

import {
  BATCH_BYTES,
  nextBatch,
  previewAll,
  type SaveActions,
  type SaveRun,
  saveRun,
  summaryOf,
  undoRun,
} from './run'

type Row = { itemId: string }
const rows = (count: number): Row[] =>
  Array.from({ length: count }, (_, at) => ({ itemId: `nd_${at}` }))
const savedOf = (batch: Row[]): FillRowResult[] =>
  batch.map(({ itemId }) => ({ kind: 'saved', itemId, written: [] }) as unknown as FillRowResult)

describe('the batches', () => {
  it('hold so many rows and so many bytes, and always one row', () => {
    expect(nextBatch(rows(60), 0, 25)).toHaveLength(25)
    expect(nextBatch(rows(60), 50, 25)).toHaveLength(10)
    const big = [1, 2, 3].map(() => ({ text: 'x'.repeat(BATCH_BYTES * 0.6) }))
    expect(nextBatch(big, 0, 25)).toHaveLength(1)
  })

  it('preview every row, and nothing when one batch fails', async () => {
    const send = vi.fn(async (batch: Row[]) => ({ ok: true as const, rows: batch }))
    expect(await previewAll(rows(150), send)).toHaveLength(150)
    expect(send).toHaveBeenCalledTimes(2)
    send.mockRejectedValueOnce(new Error('gone'))
    expect(await previewAll(rows(150), send)).toBeNull()
  })
})

describe('Save', () => {
  const start = (run: Row[]): SaveRun<Row> => ({ rows: run, runId: null, answers: [] })

  it('goes on with the same run after an answer is lost', async () => {
    let calls = 0
    const actions: SaveActions<Row> = {
      start: vi.fn(async (all) => ({ ok: true as const, runId: 'jb_1', rows: all, made: [] })),
      save: vi.fn(async (_runId, batch) => {
        calls += 1
        if (calls === 2) throw new Error('offline')
        return { ok: true as const, rows: savedOf(batch) }
      }),
      finish: vi.fn(async () => ({ ok: true })),
    }
    const first = await saveRun(start(rows(60)), actions, () => undefined)
    expect(first.end).toBe('stopped')
    expect(first.run.answers).toHaveLength(25)
    expect(actions.finish).not.toHaveBeenCalled()

    const second = await saveRun(first.run, actions, () => undefined)
    expect(second.end).toBe('finished')
    expect(actions.start).toHaveBeenCalledTimes(1)
    expect(vi.mocked(actions.save).mock.calls.map((call) => call[1][0]?.itemId)).toEqual([
      'nd_0',
      'nd_25',
      'nd_25',
      'nd_50',
    ])
    expect(summaryOf(second.run).saved).toBe(60)
    expect(actions.finish).toHaveBeenCalledWith('jb_1')
  })

  it('goes on with the rows as the start answered them: with the keys of what was made', async () => {
    const made = [{ key: `attr_${'a'.repeat(24)}` as const, name: 'Grape' }]
    const keyed = rows(30).map(({ itemId }) => ({ itemId: `${itemId}_keyed` }))
    const actions: SaveActions<Row> = {
      start: vi.fn(async () => ({ ok: true as const, runId: 'jb_1', rows: keyed, made })),
      save: vi
        .fn(async (_runId: string, batch: Row[]) => ({ ok: true as const, rows: savedOf(batch) }))
        .mockRejectedValueOnce(new Error('offline')),
      finish: vi.fn(async () => ({ ok: true })),
    }
    const stopped = await saveRun(start(rows(30)), actions, () => undefined)
    expect(stopped.end).toBe('stopped')
    const { run, end } = await saveRun(stopped.run, actions, () => undefined)
    expect(end).toBe('finished')
    // Going on makes nothing again.
    expect(actions.start).toHaveBeenCalledTimes(1)
    expect(vi.mocked(actions.save).mock.calls.flatMap(([, batch]) => batch.slice(0, 1))).toEqual([
      keyed[0],
      keyed[0],
      keyed[25],
    ])
    expect(run.made).toEqual(made)
  })

  it('calls a made attribute empty when its cell was not written, whatever else was', () => {
    const key = `attr_${'a'.repeat(24)}` as const
    const run = (written: FillCell[]) => ({
      rows: [{ itemId: 'nd_0', cells: { description: 'x', [`${key}.en_US`]: 'y' } }],
      runId: 'jb_1',
      answers: [{ kind: 'saved' as const, itemId: 'nd_0', written }],
      made: [{ key, name: 'Grape' }],
    })
    expect(summaryOf(run(['description.en_US'])).emptied).toEqual(['Grape'])
    expect(summaryOf(run([`${key}.en_US`])).emptied).toEqual([])
  })

  it('counts what the answers say, and stops at a closed run', async () => {
    const answers: FillRowResult[] = [
      {
        kind: 'saved',
        itemId: 'nd_0',
        written: [],
        notAllowed: true,
        archivedTags: ['Old', 'Gone'],
      },
      { kind: 'unchanged', itemId: 'nd_1', notAllowed: true, archivedTags: ['gone'] },
      { kind: 'left_out', itemId: 'nd_2', reason: 'changed_since' },
      { kind: 'left_out', itemId: 'nd_3', reason: 'item_gone' },
      { kind: 'left_out', itemId: 'nd_4', reason: 'refused' },
      { kind: 'saved', itemId: 'nd_5', written: [] },
      { kind: 'left_out', itemId: null, reason: 'run_closed' },
    ]
    const run = { rows: rows(7), runId: 'jb_1', answers }
    // The preview said of one tag that it is archived; the other was archived since.
    const shown = [{ key: 'old', words: 'OLD', items: 1 }]
    expect(summaryOf(run, (itemId) => itemId === 'nd_5', shown)).toEqual({
      archivedTags: ['Gone'],
      emptied: [],
      saved: 1,
      savedSections: 1,
      notAllowed: ['nd_0', 'nd_1'],
      changed: ['nd_2'],
      gone: ['nd_3'],
      refused: ['nd_4'],
      notReady: [],
      closed: true,
    })
  })
})

describe('Undo', () => {
  it('goes on from the last batch answered when pressed again', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        restored: 25,
        restoredSections: 0,
        left: [],
        emptied: [],
        next: 25,
      })
      .mockRejectedValueOnce(new Error('offline'))
    const stopped = await undoRun(undefined, send, () => undefined)
    expect(stopped).toMatchObject({ status: 'failed', handled: 25, restored: 25 })

    send.mockResolvedValueOnce({
      ok: true,
      restored: 4,
      restoredSections: 2,
      left: [
        { itemId: 'nd_9', fieldKey: 'portion', reason: 'changed_since', name: 'Soup' },
        { itemId: 'nd_8', fieldKey: 'name', reason: 'not_allowed', name: 'Cake' },
      ],
      emptied: [],
      next: null,
    })
    const done = await undoRun(stopped, send, () => undefined)
    expect(send.mock.calls.map((call) => call[0])).toEqual([0, 25, 25])
    expect(done).toMatchObject({ status: 'done', restored: 29, restoredSections: 2 })
    expect([...done.left.values()]).toEqual(['Soup'])
    expect([...done.notAllowed.values()]).toEqual(['Cake'])
  })

  it('says an upload was already undone', async () => {
    const send = async () => ({ ok: false as const, error: 'already_undone' })
    expect((await undoRun(undefined, send, () => undefined)).status).toBe('already')
  })
})
