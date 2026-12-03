// Zod at the boundary (conventions): every response of the music service is parsed before a line
// of our code reads it. Both schemas are deliberately loose about fields we do not ask for and
// strict about the ones we do: the `fields` mask we send trims the answer, and a service that adds
// a property must not fail a guest's search.
//
// Shapes from the service's own reference pages, read 2026-11-30:
//   https://developers.google.com/youtube/v3/docs/search/list
//   https://developers.google.com/youtube/v3/docs/videos/list
import { z } from 'zod'

/** The provider's own video id (eleven characters of its alphabet). */
const ProviderRef = z.string().regex(/^[\w-]{11}$/)

/**
 * `search.list` with `fields=nextPageToken,items(id/videoId)`: the search snippet classifies
 * nothing (the metadata research, §1), so we ask for the ids alone and read the details in the
 * second call. An item without a video id is dropped rather than refused: the service may answer
 * with a channel or a playlist id if `type` is ever widened.
 */
export const SearchResponseSchema = z.looseObject({
  nextPageToken: z.string().max(512).optional(),
  items: z.array(
    z.looseObject({ id: z.looseObject({ videoId: ProviderRef.optional() }).optional() }),
  ),
})
export type SearchResponse = z.output<typeof SearchResponseSchema>

/** `contentDetails.regionRestriction`: the countries the recording may and may not be seen in. */
const RegionRestrictionSchema = z.looseObject({
  allowed: z.array(z.string().max(8)).optional(),
  blocked: z.array(z.string().max(8)).optional(),
})

/** One thumbnail of the service's set; only its https address interests us. */
const ThumbnailSchema = z.looseObject({ url: z.string().max(2000).optional() })

/**
 * `videos.list` with `part=snippet,contentDetails`. Everything that decides whether a result is a
 * song a guest may ask for: the category, whether it is a live broadcast, its length and where it
 * may be seen. Nothing here is a Restro judgement about the song (D173).
 */
export const VideosResponseSchema = z.looseObject({
  items: z.array(
    z.looseObject({
      id: ProviderRef,
      snippet: z
        .looseObject({
          title: z.string().max(1000).optional(),
          channelTitle: z.string().max(1000).optional(),
          categoryId: z.string().max(16).optional(),
          liveBroadcastContent: z.string().max(32).optional(),
          thumbnails: z
            .looseObject({
              high: ThumbnailSchema.optional(),
              medium: ThumbnailSchema.optional(),
              default: ThumbnailSchema.optional(),
            })
            .optional(),
        })
        .optional(),
      contentDetails: z
        .looseObject({
          duration: z.string().max(64).optional(),
          regionRestriction: RegionRestrictionSchema.optional(),
        })
        .optional(),
    }),
  ),
})
export type VideosResponse = z.output<typeof VideosResponseSchema>

/** The service's error envelope, from which only its own reason code is read. */
export const ErrorResponseSchema = z.looseObject({
  error: z
    .looseObject({
      details: z.array(z.looseObject({ reason: z.string().optional() })).optional(),
      errors: z.array(z.looseObject({ reason: z.string().optional() })).optional(),
    })
    .optional(),
})
