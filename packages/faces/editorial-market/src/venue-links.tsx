// The menu's entries to the venue's other pages (#524): today one, "Ask for a song", a link to the
// venue's song screen. The host gives the path (`venueLinks.songRequests`) only where the venue has
// song requests on, so the face draws nothing for an absent link and never guesses an address. The
// entry names no table: it is the same with or without a table code (D170, row 1.24).

import type { FaceHostProps, SongStrings } from '@restro/shell'

import { NoteIcon } from './icons'

/** A path of the host's own (`/m/…`): never another site, never a script. */
const OWN_PATH = /^\/(?![/\\])[^\s\\]*$/

/** True when the host gave a link the face draws. */
export function hasSongEntry(links: FaceHostProps['venueLinks']): boolean {
  const path = links?.songRequests
  return path !== undefined && OWN_PATH.test(path)
}

export function VenueLinks({
  links,
  words,
}: {
  readonly links: FaceHostProps['venueLinks']
  readonly words: Pick<SongStrings, 'entry'>
}) {
  const path = links?.songRequests
  if (path === undefined || !OWN_PATH.test(path)) return null
  return (
    <div className="rm-venuelinks">
      <a className="rm-venuelink" data-slot="menu.song_requests" href={path}>
        <NoteIcon />
        <span>{words.entry}</span>
      </a>
    </div>
  )
}
