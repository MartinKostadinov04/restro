// POST /api/assets: upload one image (multipart form, field `file`). The tenant is the signed-in
// person's, never taken from the request. A route handler, not a server action, because actions
// cap the body at 1 MB by default and images may be 10 MB. A picture belongs to no venue, so a
// permission that uses pictures at any one of them lets somebody in. The logic is in
// src/server/assets/upload-handler.ts.
import { type AssetId, JOB_NAMES, type TenantId } from '@restro/core'
import { z } from 'zod'

import { route } from '@/server/action'
import { getAssetStore } from '@/server/assets'
import { failure, handleUpload, isSameOrigin, refusedUpload } from '@/server/assets/upload-handler'
import { getPool } from '@/server/db'
import { enqueueJob } from '@/server/jobs'
import { pictureAuthorityOf } from '@/server/menu-authority'
import { personRecord } from '@/server/restro-record'

export const POST = route(
  {
    permission: 'menu.item_photo',
    alternative: ['menu.section_layout', 'design.edit', 'menu.fill_from_file'],
    anywhere: true,
    // The body is read only once the person may store it.
    read: (request) => (isSameOrigin(request) ? {} : failure('bad_origin')),
    input: z.object({}),
    refused: refusedUpload,
    event: 'asset_upload_failed',
  },
  ({ request, person }) =>
    handleUpload(request, {
      tenantId: person.organization.id,
      author: async (tenantId) => {
        const signIn = { tenantId, userId: person.user.id, sessionId: person.sessionId }
        const { actor } = await personRecord(signIn)
        return { actor, authority: await pictureAuthorityOf(signIn) }
      },
      pool: getPool(),
      store: getAssetStore,
      // The phone-sized webp variants are made by the worker.
      queueVariants: (tenantId, assetId) =>
        enqueueJob(JOB_NAMES.assetVariants, {
          tenantId: tenantId as TenantId,
          assetId: assetId as AssetId,
        }),
    }),
)
