'use client'
// How a song payment's money rows name its song request (#796): the song's title and artist, a
// free-standing greeting as a greeting, and a song whose row has expired (D174) by the payment's
// number. Never the guest's name and never a table: a song payment has neither.
import { useTranslations } from 'next-intl'

import type { SongView } from '@/server/tonight/payment-view'

/** The words that name a song payment's song request. */
export function useSongName(): (song: SongView, paymentNumber: string) => string {
  const t = useTranslations('tonight')
  return (song, paymentNumber) => {
    if (song.greeting) return t('sq_name_gr')
    if (song.title === null) return t('sq_name_none', { n: paymentNumber })
    // A song with no artist is named by its title alone, with no dangling dash.
    if (song.artist === null || song.artist === '') return t('sq_name_title', { title: song.title })
    return t('sq_name', { title: song.title, artist: song.artist })
  }
}
