// GET /api/venues/<vn_ id>/export?kind=sent|log&from=YYYY-MM-DD&to=YYYY-MM-DD: the two files behind
// "Export" in Tonight › Log (#87; plan `docs/deliverables/2026-10-27-settings-alerts-export-plan.md`
// §B): the sent orders, or the Log, of a range of service days, each one CSV in the end-of-night
// CSV's format (UTF-8 with a byte-order mark so Excel opens Cyrillic; amounts through the money
// module; our ids only, no POS id and no guest data). The tenant is the signed-in person's
// organisation, never the request's; a venue of another organisation, a made-up id and a venue
// with Ordering off (D155) answer 404 alike. Only somebody with `records.export` gets a file
// (403 otherwise): today, a role holding `log.view` and `night.view_full`. A range wider than what
// the venue still holds downloads what is held.
import { CURRENCIES, type Currency, idSchema } from '@restro/core'
import { nightCsv, readExportDays } from '@restro/core/service'
import { getLocale, getTranslations } from 'next-intl/server'
import { z } from 'zod'

import { toDataLocale } from '@/i18n/locales'
import { type Refusal, route } from '@/server/action'
import { getPool } from '@/server/db'
import { logExportRows, sentExportRows } from '@/server/tonight/export-csv'
import { loadLog, loadSentOrders, type NightScope } from '@/server/tonight/night-load'
import { getVenue } from '@/server/venues'

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

const Export = z.object({
  venueId: idSchema('vn'),
  kind: z.enum(['sent', 'log']),
  from: day,
  to: day,
})

/** The file's name: `restro-{venue}-{sent-orders|log}-{from}_{to}.csv`. */
function fileName(slug: string, kind: 'sent' | 'log', from: string, to: string): string {
  const what = kind === 'sent' ? 'sent-orders' : 'log'
  return `restro-${slug.replace(/[^A-Za-z0-9_-]/g, '-')}-${what}-${from}_${to}.csv`
}

function refused(why: readonly Refusal[]): Response {
  if (why.includes('failed')) return new Response('Could not make the file', { status: 500 })
  if (why.includes('not_signed_in')) return new Response('Not signed in', { status: 401 })
  // An off Ordering (D155, #461) is refused like a missing venue: Tonight and its files are gone.
  if (why.some((reason) => ['invalid', 'venue_missing', 'module_off'].includes(reason))) {
    return new Response('Not found', { status: 404 })
  }
  return new Response('Forbidden', { status: 403 })
}

export const GET = route(
  {
    permission: 'records.export',
    read: (request, { venueId }: { venueId: string }) => {
      const query = new URL(request.url).searchParams
      return { venueId, kind: query.get('kind'), from: query.get('from'), to: query.get('to') }
    },
    input: Export,
    venue: (input) => input.venueId,
    refused,
    event: 'tonight_export_csv_failed',
  },
  async ({ input: { venueId, kind, from, to }, person: { organization }, actor }) => {
    const venue = await getVenue(organization.id, venueId)
    if (!venue) return refused(['venue_missing'])
    const read = await readExportDays(getPool(), {
      tenantId: organization.id,
      venueId: venue.id,
      actor,
      from,
      to,
    })
    if (!read.ok) {
      return new Response(read.code === 'invalid_range' ? 'Not found' : 'Forbidden', {
        status: read.code === 'invalid_range' ? 404 : 403,
      })
    }
    const t = await getTranslations('tonight')
    const say = (key: string, values?: Record<string, string | number>) =>
      t(key as never, values as never)
    const locale = (await getLocale()) === 'en' ? 'en' : 'bg'
    const scope: NightScope = {
      tenantId: organization.id,
      venue,
      actor,
      sourceNone: t('source_none'),
    }
    const currency = (CURRENCIES as readonly string[]).includes(read.access.venue.currency)
      ? (read.access.venue.currency as Currency)
      : 'EUR'

    let source = scope.sourceNone
    let rows: ReturnType<typeof sentExportRows>
    if (kind === 'sent') {
      const days = []
      for (const day of read.sentDays) {
        const loaded = await loadSentOrders(scope, { day, limit: 2000 })
        if (!loaded.ok) return new Response('Forbidden', { status: 403 })
        source = loaded.frame.source
        days.push({ day, rows: loaded.list.rows })
      }
      rows = sentExportRows(days, { say, source })
    } else {
      const days = []
      for (const day of read.logDays) {
        const loaded = await loadLog(scope, { locale, day, limit: 2000 })
        if (!loaded.ok) return new Response('Forbidden', { status: 403 })
        source = loaded.frame.source
        days.push({ day, rows: loaded.log.rows })
      }
      rows = logExportRows(days, {
        say,
        source,
        currency,
        locale: toDataLocale(locale),
      })
    }
    return new Response(nightCsv(rows, currency), {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${fileName(venue.slug, kind, from, to)}"`,
        // Money and who did what: private to the venue's staff.
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    })
  },
)
