'use client'

// The browser's text size over the default, for `spotLabelFit` (#492): a hostess who set her
// phone's text larger reads each name larger, so a tile holds less of it. Read once per screen (the
// plan passes it to every tile) and again when the window changes, which is when a phone's text
// size or a desktop's zoom shows itself; before the page is in a browser it is the default.
import { useSyncExternalStore } from 'react'

import { rootFontScale } from './spot-label-fit'

function subscribe(onChange: () => void): () => void {
  window.addEventListener('resize', onChange)
  return () => window.removeEventListener('resize', onChange)
}

function readScale(): number {
  return rootFontScale(getComputedStyle(document.documentElement).fontSize)
}

const DEFAULT_SCALE = () => 1

/** The root element's font size over 16 px; 1 on the server and before the page is hydrated. */
export function useRootFontScale(): number {
  return useSyncExternalStore(subscribe, readScale, DEFAULT_SCALE)
}
