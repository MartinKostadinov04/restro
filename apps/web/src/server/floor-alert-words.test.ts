// The floor's notifications (#960) are worded twice: by the worker's alert words (core, no
// next-intl) and by the web app's messages (`tables.newTables`, `tables.gone.line`, which #961's
// Table manager line uses). This pins them to the same words, after the venue's name the alert
// path adds.
import { alertMessage } from '@restro/core/service'
import { createTranslator } from 'next-intl'
import { describe, expect, it } from 'vitest'

import bg from '../../messages/bg.json'
import en from '../../messages/en.json'

const SOURCE = 'barsy'
const VENUE = 'Club'

const messageOf = (locale: 'bg' | 'en', key: 'newTables' | 'gone.line', count: number) =>
  createTranslator({ locale, messages: locale === 'bg' ? bg : en, namespace: 'tables' })(key, {
    count,
    source: SOURCE,
  })

const alertOf = (locale: 'bg' | 'en', kind: string, count: number) =>
  alertMessage(
    { kind, details: { count, integrationId: 'in_x' } },
    { locale, venueName: VENUE, tableLabel: null, source: SOURCE },
    'new',
    'push',
  )

describe('the floor’s notifications (#960)', () => {
  for (const locale of ['en', 'bg'] as const) {
    for (const count of [1, 2, 5, 79]) {
      it(`say the web app's words in ${locale} for ${count}`, () => {
        expect(alertOf(locale, 'floor_tables_new', count)).toEqual({
          title: `${VENUE}: ${messageOf(locale, 'newTables', count)}`,
          body: '',
        })
        expect(alertOf(locale, 'floor_tables_gone', count)).toEqual({
          title: `${VENUE}: ${messageOf(locale, 'gone.line', count)}`,
          body: '',
        })
      })
    }
  }
})
