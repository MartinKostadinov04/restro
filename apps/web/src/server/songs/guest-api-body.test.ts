// What a song write route answers to a body it cannot use (#1083): 413 `too_large` past the cap,
// declared or streamed, and 400 `invalid_request` for text that is not JSON, as the ordering
// routes answer them (`../guest-api.test.ts`). The cap is refused before anything else is asked of
// the database, so these need none: a pool that throws proves it. The same refusals against a real
// database, with the table's rows unmoved, are `../security/guest-songs-attack.test.ts`'s.

import type { DbPool } from '@restro/db'
import { SONG_API_MAX_BYTES } from '@restro/shell'
import { describe, expect, it } from 'vitest'

import {
  handleSongAsk,
  handleSongBuyGreeting,
  handleSongReport,
  handleSongResendGreeting,
  handleSongSupport,
  handleSongWithdraw,
  type SongsApiDeps,
} from './guest-api'

const deps: SongsApiDeps = {
  pool: {
    connect: () => {
      throw new Error('the database was asked')
    },
    query: () => {
      throw new Error('the database was asked')
    },
  } as unknown as DbPool,
}

type Handler = (request: Request, deps: SongsApiDeps) => Promise<Response>

/** Every route that reads a JSON body: the six `bodyOf` has callers in. */
const ROUTES: readonly (readonly [string, Handler])[] = [
  ['ask', handleSongAsk],
  ['support', handleSongSupport],
  ['withdraw', handleSongWithdraw],
  ['resend-greeting', handleSongResendGreeting],
  ['buy-greeting', handleSongBuyGreeting],
  ['report', handleSongReport],
]

const request = (route: string, body: BodyInit, extra: RequestInit = {}) =>
  new Request(`http://localhost/api/songs/${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    ...extra,
  })

/** The same oversize body as a stream: no content-length, so only the byte cap can stop it. */
const streamed = (route: string, text: string) =>
  request(
    route,
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text))
        controller.close()
      },
    }),
    { duplex: 'half' } as RequestInit,
  )

const BIG = JSON.stringify({ pad: 'x'.repeat(SONG_API_MAX_BYTES + 1_000) })

describe('a song write route given a body it cannot use', () => {
  for (const [route, handler] of ROUTES) {
    it(`${route}: past ${SONG_API_MAX_BYTES} bytes is 413 too_large, declared or streamed`, async () => {
      const declared = await handler(request(route, BIG), deps)
      expect(declared.status).toBe(413)
      expect(await declared.json()).toEqual({ ok: false, refusal: 'too_large' })

      const cut = await handler(streamed(route, BIG), deps)
      expect(cut.status).toBe(413)
      expect(await cut.json()).toEqual({ ok: false, refusal: 'too_large' })
    })

    it(`${route}: text that is not JSON is still 400 invalid_request`, async () => {
      const response = await handler(request(route, '{not json'), deps)
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ ok: false, refusal: 'invalid_request' })
    })

    it(`${route}: JSON the schema refuses is still 400 invalid_request`, async () => {
      const response = await handler(request(route, '{}'), deps)
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ ok: false, refusal: 'invalid_request' })
    })
  }
})
