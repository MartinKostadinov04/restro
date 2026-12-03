// The club's own website's shape (#609): one https:// origin with no path, as the browser writes it.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import {
  VENUE_WEBSITES_MAX,
  VenueWebsitesSchema,
  WebsiteOriginSchema,
  websiteOriginOf,
} from './website-origin'

describe('websiteOriginOf', () => {
  it.each([
    ['https://club.example', 'https://club.example'],
    ['https://club.example/', 'https://club.example'],
    ['  HTTPS://WWW.Club.Example  ', 'https://www.club.example'],
    ['https://club.example:443', 'https://club.example'],
    ['https://club.example:8443', 'https://club.example:8443'],
    ['https://127.0.0.1:3105', 'https://127.0.0.1:3105'],
    ['https://клуб.bg', 'https://xn--90ard6a.bg'],
  ])('reads %s as %s', (text, origin) => {
    expect(websiteOriginOf(text)).toBe(origin)
  })

  it.each([
    'http://club.example',
    'club.example',
    'www.club.example',
    'https://club.example/book',
    'https://club.example//',
    'https://club.example?x=1',
    'https://club.example#top',
    'https://club.example/#',
    'https://user:secret@club.example',
    'https://*.club.example',
    'https://[::1]',
    'https://club.example:99999',
    'https://club.example.',
    "https://club.example'",
    'https://club.example;',
    'https://club example',
    'ftp://club.example',
    '',
    `https://${'a'.repeat(300)}.example`,
  ])('refuses %s', (text) => {
    expect(websiteOriginOf(text)).toBeNull()
  })

  it('gives back an origin that reads as itself, with nothing a policy would read as its own', () => {
    fc.assert(
      fc.property(fc.string(), (text) => {
        const origin = websiteOriginOf(`https://${text}`)
        if (origin === null) return
        expect(websiteOriginOf(origin)).toBe(origin)
        expect(origin).toMatch(/^https:\/\/[a-z0-9.-]+(?::\d+)?$/)
      }),
    )
  })
})

describe('the schemas', () => {
  it('give back the origin', () => {
    expect(WebsiteOriginSchema.parse('https://Club.example/')).toBe('https://club.example')
    expect(WebsiteOriginSchema.safeParse('https://club.example/book').success).toBe(false)
  })

  it('keep none to three websites, each once', () => {
    expect(VenueWebsitesSchema.parse([])).toEqual([])
    const three = ['https://a.example', 'https://b.example', 'https://c.example']
    expect(VENUE_WEBSITES_MAX).toBe(3)
    expect(VenueWebsitesSchema.parse(three)).toEqual(three)
    expect(VenueWebsitesSchema.safeParse([...three, 'https://d.example']).success).toBe(false)
    expect(VenueWebsitesSchema.safeParse(['https://a.example', 'https://A.example/']).success).toBe(
      false,
    )
  })
})
