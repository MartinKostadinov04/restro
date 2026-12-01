// The music provider's brand mark, its link and the link to its terms, beside the song results
// (D182 point 6: an obligation of the provider's licence, not a feature to trim when the screen
// gets crowded). The piece itself is the shell's (`songSourceView`); this only draws it, so every
// screen that shows results draws the same one.
//
// Three things stand together and none is optional: the published mark (a constant of the guest
// surface, never a venue's asset), the mark linking out to the provider, and a link to the
// provider's terms. The line that carries the terms into ours is on our own terms page, not here.

import { songSourceView } from '@restro/shell'

export function SongSource({ termsLabel, markAlt }: { termsLabel: string; markAlt: string }) {
  const source = songSourceView()
  return (
    <div
      data-testid="song-source"
      className="mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2"
    >
      <a
        href={source.markHref}
        target="_blank"
        rel="noopener noreferrer"
        data-testid="song-source-mark"
        className="inline-flex min-h-11 items-center"
      >
        {/* biome-ignore lint/performance/noImgElement: the provider's own mark, a fixed 154 by 24 file that must not be resized or re-encoded */}
        <img
          src={source.mark.src}
          alt={markAlt}
          width={source.mark.width}
          height={source.mark.height}
        />
      </a>
      <a
        href={source.termsHref}
        target="_blank"
        rel="noopener noreferrer"
        data-testid="song-source-terms"
        className="inline-flex min-h-11 items-center text-sm text-muted-foreground underline underline-offset-4"
      >
        {termsLabel}
      </a>
    </div>
  )
}
