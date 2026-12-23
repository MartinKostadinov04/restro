// The pictures on their way into the store (D208, #1224), with the server and the pause stood in.
import { describe, expect, it, vi } from 'vitest'

import type { UploadOutcome } from '../composer/item-sheet-upload'
import type { FillStoredPicture } from './rows'
import { createPictureQueue, SENT_AT_ONCE, TRIES } from './upload-queue'

/** A made-up picture whose checksum is its text. */
const picture = (bytes: string, name = `${bytes}.png`) =>
  new File([bytes], name, { type: 'image/png' })

const stored = (checksum: string, ready = true): FillStoredPicture => ({
  checksum,
  assetId: `as_${checksum}`,
  ready,
})

/** Sends answer only when the test says so. */
function world(store: FillStoredPicture[] = []) {
  const sent: { name: string; answer: (outcome?: UploadOutcome) => void }[] = []
  const lookup = vi.fn(async (checksums: string[], _queue: boolean) =>
    store.filter((one) => checksums.includes(one.checksum)),
  )
  const queue = createPictureQueue({
    hash: (file) => file.text(),
    lookup,
    send: (file) =>
      new Promise((resolve) => {
        sent.push({
          name: file.name,
          answer: (outcome = { ok: true, assetId: `as_new_${file.name}` }) => resolve(outcome),
        })
      }),
    pause: async () => undefined,
  })
  const at = (key: number) => queue.states().get(key)?.at
  return { queue, sent, lookup, store, at }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

const lost: UploadOutcome = { ok: false, error: 'network' }

describe('the picture queue', () => {
  it('sends only the pictures that have an item, three at a time', async () => {
    const { queue, sent, at } = world()
    await queue.add(['a', 'b', 'c', 'd', 'e'].map((one) => picture(one)))
    expect(sent).toHaveLength(0)
    expect(at(0)).toBe('local')

    queue.want([0, 1, 2, 3])
    expect(sent.map((one) => one.name)).toEqual(['a.png', 'b.png', 'c.png'])
    expect(SENT_AT_ONCE).toBe(3)
    sent[0]?.answer()
    await settle()
    expect(sent.map((one) => one.name)).toEqual(['a.png', 'b.png', 'c.png', 'd.png'])
    expect(queue.states().get(0)).toEqual({
      at: 'stored',
      assetId: 'as_new_a.png',
      ready: false,
      found: false,
    })
    expect(at(4)).toBe('local')
  })

  it('sends nothing for files that are stored already, the same files a second time', async () => {
    const { queue, sent, at } = world([stored('a'), stored('b', false)])
    await queue.add([picture('a'), picture('b')])
    queue.want([0, 1])
    expect(sent).toHaveLength(0)
    expect(queue.states().get(0)).toMatchObject({ at: 'stored', ready: true, found: true })
    expect(at(1)).toBe('stored')
  })

  it('sends the same bytes once, and nothing again when a picture moves', async () => {
    const { queue, sent, at } = world()
    await queue.add([picture('a', 'one.png'), picture('a', 'two.png'), picture('b')])
    queue.want([0, 1])
    expect(sent).toHaveLength(1)
    queue.want([1, 0])
    sent[0]?.answer()
    await settle()
    expect([at(0), at(1)]).toEqual(['stored', 'stored'])
    queue.want([2, 0])
    sent[1]?.answer()
    await settle()
    queue.want([0, 1, 2])
    expect(sent.map((one) => one.name)).toEqual(['one.png', 'b.png'])
  })

  it('tries three times, then says why, and goes on with the rest', async () => {
    const { queue, sent, at } = world()
    await queue.add([picture('a'), picture('b')])
    queue.want([0])
    for (let attempt = 0; attempt < TRIES; attempt += 1) {
      sent[attempt]?.answer(lost)
      await settle()
    }
    expect(TRIES).toBe(3)
    expect(sent).toHaveLength(3)
    expect(queue.states().get(0)).toEqual({ at: 'failed', reason: 'network' })
    queue.want([0, 1])
    expect(sent[3]?.name).toBe('b.png')
    expect(at(1)).toBe('sending')
  })

  it('does not send a refused file again', async () => {
    const { queue, sent } = world()
    await queue.add([picture('a')])
    queue.want([0])
    sent[0]?.answer({ ok: false, error: 'too_large' })
    await settle()
    expect(sent).toHaveLength(1)
    expect(queue.states().get(0)).toEqual({ at: 'failed', reason: 'too_large' })
  })

  it('after a dropped connection goes on with the rest, and resends no stored file', async () => {
    const { queue, sent, store, at } = world()
    await queue.add(['a', 'b'].map((one) => picture(one)))
    queue.want([0, 1])
    sent[0]?.answer()
    store.push(stored('a', false))
    for (let attempt = 0; attempt < TRIES; attempt += 1) {
      sent.at(-1)?.answer(lost)
      await settle()
    }
    expect([at(0), at(1)]).toEqual(['stored', 'failed'])

    const before = sent.length
    const again = queue.retry([0, 1])
    await again
    expect(sent.slice(before).map((one) => one.name)).toEqual(['b.png'])
    // What this upload sent is not told apart as stored before it.
    expect(queue.states().get(0)).toMatchObject({ at: 'stored', found: false })
  })

  it('asks for the phone sizes without queueing them, and queues them on "Try again"', async () => {
    const { queue, store, lookup } = world([stored('a', false)])
    await queue.add([picture('a')])
    await queue.ask([0])
    expect(lookup.mock.calls.at(-1)).toEqual([['a'], false])
    expect(queue.states().get(0)).toMatchObject({ ready: false })
    store[0] = stored('a')
    await queue.ask([0])
    expect(queue.states().get(0)).toMatchObject({ ready: true })
    store[0] = stored('a', false)

    const second = world([stored('a', false)])
    await second.queue.add([picture('a')])
    await second.queue.retry([0])
    expect(second.lookup.mock.calls.at(-1)).toEqual([['a'], true])
  })

  it('says a picture failed when the server does not answer what is stored', async () => {
    const queue = createPictureQueue({
      hash: (file) => file.text(),
      lookup: async () => null,
      send: vi.fn(),
      pause: async () => undefined,
    })
    await queue.add([picture('a')])
    expect(queue.states().get(0)).toEqual({ at: 'failed', reason: 'network' })
  })

  it('starts no upload once stopped', async () => {
    const { queue, sent } = world()
    await queue.add(['a', 'b', 'c', 'd'].map((one) => picture(one)))
    queue.want([0, 1, 2, 3])
    queue.stop()
    for (const one of [...sent]) one.answer(lost)
    await settle()
    expect(sent).toHaveLength(3)
  })
})
