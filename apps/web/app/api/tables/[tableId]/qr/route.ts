// GET /api/tables/<tb_ id>/qr?format=png|svg: the file behind "Download PNG" and "Download SVG" in
// the Table manager (brief S3-07). The tenant is the signed-in person's organisation, never the
// request's; a table of another organisation, a table without a code and a made-up id all answer
// 404 alike, and so does somebody who may not see the venue's codes (D212). The worker reveals the
// code (#70). The logic is in src/server/tables/download.ts.
import { idSchema } from '@restro/core'
import { venueOfTable } from '@restro/core/apply'
import { z } from 'zod'

import { type Refusal, route } from '@/server/action'
import { getPool } from '@/server/db'
import { defaultQrBaseUrl } from '@/server/env'
import { revealConfig, revealFor } from '@/server/reveal'
import { getAccess } from '@/server/session'
import { buildQrDownload, parseFormat } from '@/server/tables/download'

const notFound = () => new Response('Not found', { status: 404 })

function refused(why: readonly Refusal[]): Response {
  if (why.includes('not_signed_in')) return new Response('Not signed in', { status: 401 })
  if (why.includes('failed')) return new Response('Could not make the file', { status: 500 })
  return notFound()
}

export const GET = route(
  {
    permission: 'codes.see',
    // The address names the table alone: its venue is found in the person's own organisation.
    read: async (request, { tableId }: { tableId: string }) => {
      const tenantId = (await getAccess())?.organization?.id
      if (tenantId === undefined) return refused(['not_signed_in'])
      const venueId = await venueOfTable(getPool(), tenantId, tableId)
      if (venueId === null) return notFound()
      return { venueId, tableId, format: new URL(request.url).searchParams.get('format') }
    },
    input: z.object({
      venueId: idSchema('vn'),
      tableId: idSchema('tb'),
      format: z.string().nullable(),
    }),
    venue: (input) => input.venueId,
    refused,
    event: 'table_code_download_failed',
  },
  async ({ input, can, access, person, actor }) => {
    const see = access.check('tables.see', { venueId: input.venueId })
    if (see === null) return notFound()
    const who = {
      userId: person.user.id,
      sessionId: person.sessionId,
      operator: actor.kind === 'operator',
    }
    const file = await buildQrDownload(
      {
        pool: getPool(),
        defaultBaseUrl: defaultQrBaseUrl(),
        see,
        reveal: revealFor(revealConfig(), { codes: can, actor: who }),
      },
      input.tableId,
      parseFormat(input.format),
    )
    if (!file.ok) return notFound()
    return new Response(file.body as BodyInit, {
      headers: {
        'Content-Type': file.contentType,
        'Content-Disposition': `attachment; filename="${file.filename}"`,
        // A code is private to the venue's staff until it is printed.
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    })
  },
)
