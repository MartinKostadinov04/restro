// @vitest-environment jsdom
// The print sheet's page says why it is empty (#441): "no table has a code yet" only for a venue
// with no coded table; when the venue has codes the worker could not reveal, it says so instead.
// A shared tablet never gets the sheet (lane 5 C3).
import { screen } from '@testing-library/react'
import { createTranslator } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { revealFor } from '@/server/reveal'
import { canManageIntegration } from '@/server/roles'
import { requireTenant } from '@/server/session'
import { sharedDeviceOf } from '@/server/staff/shared-device'
import { loadTablesView } from '@/server/tables/service'
import type { TablesView } from '@/server/tables/view'
import { SVG, TOKEN_A, VENUE_ID, view } from '@/tables/test-view'
import { renderWithIntl } from '@/test-utils'

import en from '../../../../../../messages/en.json'
import PrintTablesPage, { generateMetadata } from './page'

vi.mock('next-intl/server', () => ({
  getTranslations: async (namespace: string) =>
    createTranslator({ locale: 'en', messages: en, namespace: namespace as 'tables' }),
}))
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('not found')
  },
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`)
  },
}))
// The bar of a sign-in of Restro's team has its own test (team-screens.test.tsx).
vi.mock('@/components/admin/team-bar', () => ({ TeamBar: () => null }))
vi.mock('@/server/staff/shared-device', () => ({ sharedDeviceOf: vi.fn(async () => null) }))
vi.mock('@/server/reservations/load', () => ({ reservationsOffered: vi.fn(async () => true) }))
vi.mock('@/server/tonight/landing', () => ({ staffLandingVenue: vi.fn(async () => null) }))
vi.mock('@/server/assets', () => ({ getAssetStore: vi.fn() }))
vi.mock('@/server/db', () => ({ getPool: vi.fn(() => ({})) }))
// Who opens the page at the venue (D157): someone with a role there, not staff-only, so a person who
// is not an owner or admin is a manager at the venue; a shared device is still a shared device.
vi.mock('@/server/venue-viewer', async (original) => {
  const actual = await original<typeof import('@/server/venue-viewer')>()
  const { readModules } = await import('@restro/core')
  const devices = await import('@/server/staff/shared-device')
  return {
    ...actual,
    venueViewerFor: vi.fn(
      async (person: { tenantId: string; sessionId: string }, venue: { settings?: unknown }) => ({
        sharedDevice: (await devices.sharedDeviceOf(person.tenantId, person.sessionId)) !== null,
        venueRole: true,
        staffOnly: false,
        reservations: true,
        modules: readModules(venue.settings),
      }),
    ),
  }
})
vi.mock('@/server/design/service', () => ({ loadVenueLogo: vi.fn(async () => null) }))
vi.mock('@/server/env', () => ({ defaultQrBaseUrl: vi.fn(() => 'http://localhost:3000') }))
vi.mock('@/server/reveal', () => ({
  revealConfig: vi.fn(() => ({ url: undefined, token: undefined })),
  revealFor: vi.fn(() => async () => new Map()),
}))
vi.mock('@/server/roles', () => ({ canManageIntegration: vi.fn(() => true) }))
vi.mock('@/server/session', () => ({
  requireTenant: vi.fn(async () => ({
    organization: { id: 'org_1', role: 'owner' },
    user: { id: 'us_1' },
    sessionId: 'se_1',
    restroTeam: false,
  })),
}))
vi.mock('@/server/tables/service', () => ({ loadTablesView: vi.fn() }))
// The proofs the page's reads need (D212): the person may open Tables and its codes here.
vi.mock('@/server/tables/access', async () => {
  const { seedCan } = await import('@restro/core/seed-authority')
  return {
    tablesReadsOf: vi.fn(async (at: { tenantId: string; venueId: string }) => ({
      see: seedCan('tables.see', at.tenantId, at.venueId),
      codes: seedCan('codes.see', at.tenantId, at.venueId),
    })),
  }
})
vi.mock('@/server/venues', () => ({
  getVenue: vi.fn(async () => ({ id: 'vn_0123456789ABCDEFGHIJKL', name: 'Demo Club' })),
}))

const LINE = "The codes can't be shown right now."
const EMPTY = 'No table has a code yet. Tables get their codes in the Table manager.'

async function renderPage(shown: TablesView) {
  vi.mocked(loadTablesView).mockResolvedValue(shown)
  const page = await PrintTablesPage({
    params: Promise.resolve({ venueId: VENUE_ID }),
  } as Parameters<typeof PrintTablesPage>[0])
  renderWithIntl(page)
}

/** The tab's view with the one coded table drawn, as the worker's reveal makes it. */
function revealed(): TablesView {
  const base = view()
  return {
    ...base,
    halls: base.halls.map((hall) => ({
      ...hall,
      tables: hall.tables.map((row) =>
        row.hasCode
          ? { ...row, address: `http://localhost:3000/t/${TOKEN_A}`, qrSvg: SVG, shownAs: '2' }
          : row,
      ),
    })),
  }
}

/** The same venue as the worker leaves it when it cannot open a code: nothing is drawn. */
function unrevealed(): TablesView {
  const base = view()
  return {
    ...base,
    sample: null,
    halls: base.halls.map((hall) => ({
      ...hall,
      tables: hall.tables.map((row) => ({ ...row, address: null, qrSvg: null })),
    })),
  }
}

beforeEach(() => {
  vi.mocked(loadTablesView).mockReset()
  vi.mocked(canManageIntegration).mockReturnValue(true)
  vi.mocked(sharedDeviceOf).mockResolvedValue(null)
})

describe('the print page on a shared tablet (C3)', () => {
  it('sends the tablet to Tonight and reads no codes', async () => {
    vi.mocked(sharedDeviceOf).mockResolvedValue({ venueId: VENUE_ID, name: 'Bar tablet' })
    await expect(renderPage(revealed())).rejects.toThrow(
      'redirect /venues/vn_0123456789ABCDEFGHIJKL/tonight',
    )
    expect(loadTablesView).not.toHaveBeenCalled()
  })
})

describe('who the print page asks for the codes as (D211)', () => {
  it.each([true, false])('says whether the sign-in is Restro’s team: %s', async (restroTeam) => {
    const access = await requireTenant()
    vi.mocked(requireTenant).mockResolvedValue({ ...access, restroTeam })
    vi.mocked(revealFor).mockClear()
    await renderPage(revealed())
    vi.mocked(requireTenant).mockResolvedValue(access)
    const actor = { userId: 'us_1', sessionId: 'se_1', operator: restroTeam }
    expect(vi.mocked(revealFor).mock.calls.map(([, target]) => target.actor)).toEqual([actor])
    expect(vi.mocked(loadTablesView).mock.calls[0]?.[0].actor).toEqual(actor)
  })
})

describe('the print page when it has nothing to print (#441)', () => {
  it('says the codes cannot be shown, not that none exist, when the venue has coded tables', async () => {
    await renderPage(unrevealed())
    expect(screen.getByText(LINE)).toBeTruthy()
    expect(screen.queryByText(EMPTY)).toBeNull()
    expect(screen.queryByTestId('print-pages')).toBeNull()
  })

  it('keeps "no table has a code yet" for a venue with no coded table', async () => {
    await renderPage({ ...unrevealed(), coded: 0 })
    expect(screen.getByText(EMPTY)).toBeTruthy()
    expect(screen.queryByText(LINE)).toBeNull()
  })

  it('prints the cards when the codes were revealed', async () => {
    await renderPage(revealed())
    expect(loadTablesView).toHaveBeenCalledWith(
      expect.objectContaining({ canManage: true }),
      expect.anything(),
      undefined,
      expect.anything(),
    )
    expect(screen.getByText(/Click Print \/ Save as PDF/)).toBeTruthy()
    expect(screen.getByTestId('print-pages').textContent).toBe('1 code on 1 page')
    expect(screen.queryByText(LINE)).toBeNull()
    expect(screen.queryByText(EMPTY)).toBeNull()
  })
})

describe('the print page for someone who may not see the codes (S25)', () => {
  it('says the codes are for owners and admins, not that none exist or that they failed', async () => {
    vi.mocked(canManageIntegration).mockReturnValue(false)
    await renderPage({ ...unrevealed(), canManage: false })
    // The page asks for the view as someone who may not manage: the reveal is refused upstream.
    expect(loadTablesView).toHaveBeenCalledWith(
      expect.objectContaining({ canManage: false }),
      expect.anything(),
      undefined,
      expect.anything(),
    )
    // No sheet and no Print button, so no "click Print" either.
    expect(screen.queryByText(/Click Print \/ Save as PDF/)).toBeNull()
    expect(screen.getByTestId('print-codes-hidden').textContent).toBe(
      'Only owners and admins can see the codes.',
    )
    expect(screen.queryByText(LINE)).toBeNull()
    expect(screen.queryByText(EMPTY)).toBeNull()
    expect(screen.queryByTestId('print-card')).toBeNull()
  })
})

describe('the print page’s title (R4)', () => {
  it('names the sheet and the venue, so a saved PDF is named after them', async () => {
    const metadata = await generateMetadata({
      params: Promise.resolve({ venueId: VENUE_ID }),
    } as Parameters<typeof generateMetadata>[0])
    expect(metadata.title).toBe('QR codes · Demo Club')
    expect(metadata.robots).toEqual({ index: false, follow: false })
  })
})
