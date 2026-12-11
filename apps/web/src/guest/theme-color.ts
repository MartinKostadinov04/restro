// The phone's status-bar colour on a guest page (T91, #816): the venue's own published background,
// never a constant. The page is a static shell that learns the venue's look only once the browser
// has read the published files (rule 4), so the colour cannot go in the server's `viewport`
// export; it is set here, from the view the shell built, once the menu is loaded.
import type { ViewTheme } from '@restro/shell'
import { useEffect } from 'react'

/** One `<meta name="theme-color">`: the colour, and the colour scheme it is for (or every one). */
export interface ThemeColorMeta {
  readonly media: string | null
  readonly color: string
}

const LIGHT = '(prefers-color-scheme: light)'
const DARK = '(prefers-color-scheme: dark)'

/**
 * The status-bar colours for a venue's look. A venue that follows the phone (`auto`) gets one per
 * colour scheme, so the bar matches the page the guest sees; a fixed scheme gets the one colour.
 */
export function themeColorMetas(theme: ViewTheme): readonly ThemeColorMeta[] {
  switch (theme.scheme) {
    case 'light':
      return [{ media: null, color: theme.colors.background }]
    case 'dark':
      return [{ media: null, color: theme.colorsDark.background }]
    case 'auto':
      return [
        { media: LIGHT, color: theme.colors.background },
        { media: DARK, color: theme.colorsDark.background },
      ]
  }
}

/** Marks the tags this hook owns, so it never touches a `theme-color` it did not write. */
const OWNED = 'data-venue-theme-color'

/**
 * Puts the venue's status-bar colours in the page's `<head>` while the page shows that venue,
 * and takes them out again when it leaves. Nothing until the menu is loaded (`theme` null).
 */
export function useVenueThemeColor(theme: ViewTheme | null): void {
  const metas = theme === null ? null : themeColorMetas(theme)
  // A string key, so a new view model with the same colours does not rewrite the tags.
  const key = metas === null ? '' : JSON.stringify(metas)
  useEffect(() => {
    if (key === '') return
    const written = (JSON.parse(key) as ThemeColorMeta[]).map(({ media, color }) => {
      const meta = document.createElement('meta')
      meta.setAttribute('name', 'theme-color')
      meta.setAttribute('content', color)
      if (media !== null) meta.setAttribute('media', media)
      meta.setAttribute(OWNED, '')
      document.head.append(meta)
      return meta
    })
    return () => {
      for (const meta of written) meta.remove()
    }
  }, [key])
}
