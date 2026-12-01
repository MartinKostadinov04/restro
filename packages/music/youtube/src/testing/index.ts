// Recorded responses, so that no test of this package — or of anything that uses it — ever calls
// the real service (#522: "No test touches the real provider").
//
// A recording is a plain JSON file under `fixtures/recordings/`, read by `loadRecording` and
// replayed in order by `recordedFetcher`. It holds the calls one operation makes, each with the
// query it expects (without the key, which is never in a fixture) and the body the service
// answered with. `recordedFetcher` refuses a call the recording does not expect and refuses a
// recording that carries a key, so a fixture cannot quietly become a live call or a leak.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { z } from 'zod'

const RecordedCallSchema = z.strictObject({
  /** `search` or `videos`: the endpoint this call goes to. */
  endpoint: z.enum(['search', 'videos']),
  /** The query parameters that must be sent, the key excluded; others may also be sent. */
  expect: z.record(z.string(), z.string()).default({}),
  status: z.number().int().min(100).max(599).default(200),
  /** The parsed body the service answered with. */
  body: z.unknown(),
})

const RecordingSchema = z.strictObject({
  /** What this recording is of, for a reader of the fixture. */
  about: z.string(),
  /** Where the shapes came from, so a reader can check them against the service's own pages. */
  source: z.string(),
  calls: z.array(RecordedCallSchema).min(1),
})

export type Recording = z.output<typeof RecordingSchema>

const FIXTURES = join(fileURLToPath(new URL('../../', import.meta.url)), 'fixtures', 'recordings')

/** Anything that looks like a key in a fixture: a fixture never holds one. */
const KEY_SHAPED = /AIza[0-9A-Za-z_-]{10,}/

/** Reads `fixtures/recordings/<name>.json` and refuses one that carries something key-shaped. */
export function loadRecording(name: string): Recording {
  const text = readFileSync(join(FIXTURES, `${name}.json`), 'utf8')
  if (KEY_SHAPED.test(text)) throw new Error(`the recording ${name} carries a key`)
  return RecordingSchema.parse(JSON.parse(text))
}

/**
 * A `fetch` that answers from the recording, in order. It checks the endpoint and every expected
 * parameter, and never reaches the network: a call the recording does not hold throws.
 */
export function recordedFetcher(recording: Recording): typeof fetch {
  let at = 0
  return (async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(input instanceof URL ? input.href : String(input))
    const expected = recording.calls[at]
    if (expected === undefined) {
      throw new Error(`the recording has no call ${at + 1} (${url.pathname})`)
    }
    at += 1
    if (!url.pathname.endsWith(`/${expected.endpoint}`)) {
      throw new Error(`call ${at} went to ${url.pathname}, not ${expected.endpoint}`)
    }
    for (const [key, value] of Object.entries(expected.expect)) {
      const sent = url.searchParams.get(key)
      if (sent !== value)
        throw new Error(`call ${at} sent ${key}=${sent ?? '(none)'}, not ${value}`)
    }
    return new Response(JSON.stringify(expected.body), {
      status: expected.status,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
}

/** How many calls of the recording were used; a test can check nothing was left over. */
export function recordingCalls(recording: Recording): number {
  return recording.calls.length
}

/** A key-shaped string for a test. Not a key, and the service is never called with it. */
export const TEST_API_KEY = 'test-key-not-a-real-one'

/** No waiting in a test: the retry's sleep is instant. */
export const noSleep = async (): Promise<void> => undefined
