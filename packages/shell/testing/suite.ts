// `faceContractSuite(name, { manifest, render, css })`: the tests every face has to pass, in one
// call. A face's own test file calls it once, and SH-04's registry test calls it for every face
// the gallery lists, so a face cannot be listed without passing. It registers Vitest tests, so
// call it at the top level of a `*.test.ts(x)` file.
//
// It checks that
//   - the manifest passes `validateManifest` (R6, R7, R9, R11, R15);
//   - the face passes `runFaceContract` on every fixture and every channel it declares (R1–R15,
//     including the fail-closed feature slots), with no failure;
//   - when the face has the song screen (`songs` is given): the markup carries the provider's mark,
//     its link and its terms' link, which the provider's terms make a condition of showing its
//     results (D182 point 6);
//   - the stylesheet chooses no colour of its own (R13): `assertThemeOnlyCss` finds nothing;
//   - the stylesheet styles nothing outside the face's own root (no `html`, `body` or `:root`):
//     `assertFaceScopedCss` finds nothing.

import { describe, expect, it } from 'vitest'

import { buildViewModel } from '../src/build'
import { type FaceManifest, imageSlotsFor, validateManifest } from '../src/manifest'
import { SONG_SOURCE, type SongsHostProps } from '../src/songs'
import { type RenderFn, runFaceContract } from './contract'
import { assertFaceScopedCss, assertThemeOnlyCss } from './css'
import { fixtures } from './fixtures'
import { stubSongs } from './services'

/** What a face hands to the suite. */
export interface FaceContractSuiteOptions {
  /** The face's validated manifest. */
  readonly manifest: FaceManifest
  /** The face as a function from a view model to markup (`renderToStaticMarkup` of its component). */
  readonly render: RenderFn
  /** The face's whole stylesheet as one string. */
  readonly css: string
  /**
   * The face's song screen as a function from its props to markup, for a face that has one (the
   * templates the web app lists in its songs register). Given, the suite checks the provider's
   * attribution on it; absent, nothing more runs, so a face without the screen is unaffected.
   */
  readonly songs?: (props: SongsHostProps) => string | Promise<string>
}

/** The rendering of the largest fixture (300 items) is slow on a busy machine; the checks are not. */
const RENDER_TIMEOUT_MS = 60_000

/** Registers the face-contract tests for one face. */
export function faceContractSuite(name: string, options: FaceContractSuiteOptions): void {
  const { manifest, render, css, songs } = options
  describe(`${name}: the face contract`, () => {
    it('has a manifest that passes validateManifest', () => {
      const result = validateManifest(manifest)
      expect(result.ok ? [] : result.issues).toEqual([])
    })

    it(
      'passes the contract on every fixture and every channel it declares',
      async () => {
        const report = await runFaceContract(render, manifest)
        expect(report.failures).toEqual([])
        // Guards against a suite that checks nothing: every fixture is rendered on every channel.
        expect(report.renders).toBe(fixtures().length * manifest.channels.length)
      },
      RENDER_TIMEOUT_MS,
    )

    it('chooses no colour of its own: the stylesheet takes every colour from the theme (R13)', () => {
      expect(assertThemeOnlyCss(css)).toEqual([])
    })

    it('styles nothing outside its own root: no html, body or :root rules (the host owns the page)', () => {
      expect(assertFaceScopedCss(css)).toEqual([])
    })

    if (songs !== undefined) {
      it("draws the provider's mark, its link and its terms' link on the song screen (D182 point 6)", async () => {
        const first = fixtures()[0]
        if (first === undefined) throw new Error('no fixtures')
        for (const channel of manifest.channels) {
          const view = buildViewModel(first.snapshot, first.overlay, {
            ...first.context,
            channel,
            images: { ...imageSlotsFor(manifest, 1) },
          })
          const html = await songs({ view, songs: stubSongs() })
          const label = `${first.name}, ${channel}`
          const files = SONG_SOURCE.markFiles[SONG_SOURCE.mark]
          expect(html, label).toContain(`src="${files.light}"`)
          expect(html, label).toContain(`src="${files.dark}"`)
          expect(html, label).toContain(`href="${SONG_SOURCE.markHref}"`)
          expect(html, label).toContain(`href="${SONG_SOURCE.termsHref}"`)
        }
      })
    }
  })
}
