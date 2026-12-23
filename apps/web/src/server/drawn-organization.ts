// Five actions change something of the organisation itself and name no venue: a saved Style, the
// systems it uses, a new instance, its name or address name, a new venue. The organisation is the
// session's, so a page left open in another tab after the person moved on would save into the
// wrong one (#1226). Each therefore sends the organisation it was drawn in. That id only refuses:
// it never chooses where anything is saved.
import { z } from 'zod'

/** The organisation the form was drawn in; an id of Better Auth's, which has no prefix. */
export const DrawnOrganizationId = z.string().min(1).max(200)

export const OTHER_ORGANIZATION = { ok: false, error: 'other_organization' } as const

/** The answer when the session is in another organisation by now: nothing was saved. */
export type OtherOrganization = typeof OTHER_ORGANIZATION
