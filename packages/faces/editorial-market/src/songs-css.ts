// The stylesheets of the song requests (#524): the menu's entry (`SONGS_ENTRY_CSS`, added after the
// menu's stylesheet only where the host gives a link) and the song screen (`SONGS_CSS`, added after
// EDITORIAL_CSS by songs.tsx). Their own `rm-venue…` and `sg-` classes only, each in a rule of its
// own: nothing here refines a menu rule, so the menu's stored renderings never move for it.
//
// Like css.ts it holds no colour of its own (R13): every colour is a theme variable (`--rm-*`), a
// `color-mix()` of them, `currentColor` or `transparent`. songs.test.tsx holds it to that.
//
// Motion (D109, override row 7): the only motion is a press, a small scale on a control, in answer
// to a tap. Its curve and time are the two tokens below, written once on the face root; under
// reduced motion the press is a colour change, instant. Nothing here animates a price, a state or
// a place, and nothing runs without a tap.
//
// Every control is at least 44 px high; the fields use 16 px text so a phone does not zoom into
// them. The page is one column, as wide as the phone up to 560 px, so the longest Bulgarian words
// wrap inside a 320 px screen. A request's stage is never colour alone: its words say it.

const TOKENS = `
.rm {
  --rm-ease-out: cubic-bezier(0.23, 1, 0.32, 1);
  --rm-dur-press: 140ms;
}
/* The touch lines are on the controls of these pages only, so the menu around them behaves as before. */
.rm-venuelink,
.sg-result,
.sg-btn,
.sg-quiet,
.sg-source a {
  touch-action: manipulation;
  -webkit-tap-highlight-color: transparent;
}
`

/** The menu's entry to the song screen: one quiet row between the venue bar and the first section. */
export const SONGS_ENTRY_CSS = `${TOKENS}
.rm-venuelinks {
  display: flex;
  padding: calc(14px * var(--rm-space)) 20px 0;
}
.rm-venuelink {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 44px;
  max-width: 100%;
  padding: 0 16px;
  border: 1px solid var(--rm-accent-text);
  border-radius: var(--rm-full);
  background: transparent;
  color: var(--rm-accent-text);
  font-weight: var(--rm-subheading-weight);
  text-decoration: none;
  overflow-wrap: anywhere;
  transition: transform var(--rm-dur-press) var(--rm-ease-out);
}
.rm-venuelink svg {
  flex: none;
}
.rm-venuelink:active {
  transform: scale(0.97);
}
.rm-venuelink:focus-visible {
  outline: 3px solid var(--rm-accent-text);
  outline-offset: 3px;
}
@media (prefers-reduced-motion: reduce) {
  .rm-venuelink {
    transition: none;
  }
  .rm-venuelink:active {
    transform: none;
    background: var(--rm-accent-text);
    color: var(--rm-bg);
  }
}
`

/** The song screen. */
export const SONGS_CSS = `${TOKENS}
.sg-page {
  box-sizing: border-box;
  width: 100%;
  max-width: 560px;
  margin: 0 auto;
  padding: calc(28px * var(--rm-space)) 16px calc(40px + env(safe-area-inset-bottom));
}
.sg-venue {
  margin: 0;
  color: var(--rm-muted);
  font-size: calc(14px * var(--rm-type));
  font-weight: var(--rm-nav-weight);
  letter-spacing: 0.04em;
  text-transform: uppercase;
  overflow-wrap: anywhere;
}
.sg-title {
  margin: 6px 0 0;
  font-family: var(--rm-font-heading);
  font-size: var(--rm-title-size);
  font-weight: var(--rm-heading-weight);
  line-height: var(--rm-title-leading);
  overflow-wrap: anywhere;
}
.sg-intro {
  margin: 12px 0 0;
  color: var(--rm-muted);
  overflow-wrap: anywhere;
}
.sg-stack {
  display: grid;
  gap: 16px;
  margin-top: calc(24px * var(--rm-space) + 8px);
}
.sg-panel {
  box-sizing: border-box;
  min-width: 0;
  padding: 16px;
  border: 1px solid var(--rm-border);
  border-radius: var(--rm-radius);
  background: var(--rm-surface);
  overflow-wrap: anywhere;
}
.sg-panel h2 {
  margin: 0;
  font-family: var(--rm-font-heading);
  font-size: calc(22px * var(--rm-type));
  font-weight: var(--rm-heading-weight);
  line-height: 1.2;
}
.sg-panel p {
  margin: 8px 0 0;
}
.sg-note {
  margin: 0;
  color: var(--rm-muted);
  overflow-wrap: anywhere;
}
.sg-field {
  display: grid;
  gap: 6px;
  min-width: 0;
  margin-top: 14px;
}
.sg-kinds {
  display: grid;
  gap: 12px;
  min-width: 0;
  margin: 14px 0 0;
  padding: 0;
  border: 0;
}
.sg-kinds legend {
  padding: 0;
  font-weight: var(--rm-subheading-weight);
  overflow-wrap: anywhere;
}
.sg-kind {
  display: grid;
  grid-template-columns: 24px 1fr;
  column-gap: 12px;
  align-items: start;
  min-width: 0;
}
.sg-kind input {
  grid-row: 1 / span 2;
  width: 24px;
  height: 24px;
  margin: 0;
  accent-color: var(--rm-accent-text);
}
.sg-kind input:focus-visible {
  outline: 3px solid var(--rm-accent-text);
  outline-offset: 2px;
}
.sg-kind label {
  min-height: 24px;
  font-weight: var(--rm-subheading-weight);
  overflow-wrap: anywhere;
}
.sg-panel .sg-kind p {
  margin: 2px 0 0;
}
.sg-label {
  font-weight: var(--rm-subheading-weight);
  overflow-wrap: anywhere;
}
.sg-input {
  box-sizing: border-box;
  width: 100%;
  min-height: 48px;
  padding: 10px 12px;
  border: 1px solid var(--rm-muted);
  border-radius: var(--rm-radius);
  background: var(--rm-bg);
  color: var(--rm-text);
  font: inherit;
  font-size: 16px;
}
.sg-input:disabled {
  opacity: 0.55;
}
.sg-input:focus-visible {
  outline: 3px solid var(--rm-accent-text);
  outline-offset: 2px;
}
.sg-area {
  min-height: 96px;
  resize: vertical;
}
.sg-hint {
  margin: 0;
  color: var(--rm-muted);
  font-size: calc(14px * var(--rm-type));
  overflow-wrap: anywhere;
}
.sg-results {
  margin: 8px 0 0;
  padding: 0;
  list-style: none;
}
.sg-results li + li {
  border-top: 1px solid var(--rm-border);
}
.sg-result {
  box-sizing: border-box;
  display: grid;
  gap: 2px;
  justify-items: start;
  width: 100%;
  min-height: 56px;
  padding: 8px 0;
  border: 0;
  background: transparent;
  color: var(--rm-text);
  font: inherit;
  text-align: start;
  cursor: pointer;
  transition: transform var(--rm-dur-press) var(--rm-ease-out);
}
.sg-result:active {
  transform: scale(0.97);
}
.sg-result:focus-visible {
  outline: 3px solid var(--rm-accent-text);
  outline-offset: 2px;
}
.sg-result-title {
  font-weight: var(--rm-subheading-weight);
  overflow-wrap: anywhere;
}
.sg-result-artist {
  color: var(--rm-muted);
  overflow-wrap: anywhere;
}
.sg-source {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 4px 16px;
  margin-top: 12px;
}
.sg-source a {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
}
.sg-source img {
  display: block;
  animation: none;
  max-width: 100%;
  height: auto;
}
/* The provider's two files, one per scheme, on the page's own background (no plate of ours). */
.sg-source .sg-mark-dark {
  display: none;
}
.rm[data-scheme="dark"] .sg-source .sg-mark-light {
  display: none;
}
.rm[data-scheme="dark"] .sg-source .sg-mark-dark {
  display: block;
}
@media (prefers-color-scheme: dark) {
  .rm[data-scheme="auto"] .sg-source .sg-mark-light {
    display: none;
  }
  .rm[data-scheme="auto"] .sg-source .sg-mark-dark {
    display: block;
  }
}
.sg-source a:active {
  background: color-mix(in srgb, var(--rm-text) 10%, transparent);
}
.sg-terms {
  margin: 0;
  color: var(--rm-muted);
  font-size: calc(14px * var(--rm-type));
}
.sg-terms a {
  color: inherit;
  text-decoration: underline;
  text-underline-offset: 3px;
}
/* Restro's Privacy and Terms links (#812) are 44 px wide as well as tall: "Terms" alone is narrower. */
.sg-terms [data-slot^="legal."] {
  justify-content: center;
  min-width: 44px;
}
.sg-foot {
  margin-top: calc(32px * var(--rm-space) + 8px);
}
.sg-chosen {
  margin: 0;
  font-family: var(--rm-font-heading);
  font-size: calc(22px * var(--rm-type));
  font-weight: var(--rm-heading-weight);
  line-height: 1.2;
  overflow-wrap: anywhere;
}
.sg-chosen:focus:not(:focus-visible) {
  outline: none;
}
.sg-heading {
  margin: 0;
  font-family: var(--rm-font-heading);
  font-size: calc(22px * var(--rm-type));
  font-weight: var(--rm-heading-weight);
  line-height: 1.2;
  overflow-wrap: anywhere;
}
.sg-artist {
  margin: 2px 0 0;
  color: var(--rm-muted);
  overflow-wrap: anywhere;
}
.sg-price {
  margin: 14px 0 0;
  font-weight: var(--rm-subheading-weight);
}
.sg-hold {
  margin-top: 14px;
  padding: 12px 14px;
  border-radius: var(--rm-radius);
  border: 1px solid var(--rm-accent-text);
  background: var(--rm-surface);
  color: var(--rm-text);
  overflow-wrap: anywhere;
}
.sg-hold p {
  margin: 0;
}
.sg-refusal {
  margin: 14px 0 0;
  padding: 12px 14px;
  border: 1px solid var(--rm-accent-text);
  border-radius: var(--rm-radius);
  color: var(--rm-text);
  overflow-wrap: anywhere;
}
/* The question about a changed price, where the send button was (D222). */
.sg-changed {
  margin-top: 16px;
  padding: 12px 14px;
  border: 1px solid var(--rm-accent-text);
  border-radius: var(--rm-radius);
  color: var(--rm-text);
  overflow-wrap: anywhere;
}
/* ".rm .sg-btn", not ".sg-btn" alone: the menu's ".rm button { color: inherit }" outranks one class, and
   the text then took the page's colour over the button's fill (unreadable on an ink button, #730). */
.rm .sg-btn {
  box-sizing: border-box;
  width: 100%;
  min-height: 52px;
  margin-top: 16px;
  padding: 12px 16px;
  border: 0;
  border-radius: var(--rm-pill);
  background: var(--rm-button);
  color: var(--rm-on-button);
  font: inherit;
  font-weight: var(--rm-subheading-weight);
  cursor: pointer;
  transition: transform var(--rm-dur-press) var(--rm-ease-out);
}
.sg-btn:active:not(:disabled) {
  transform: scale(0.97);
}
.sg-btn:disabled {
  opacity: 0.55;
  cursor: default;
}
.sg-btn:focus-visible {
  outline: 3px solid var(--rm-accent-text);
  outline-offset: 3px;
}
/* ".rm .sg-quiet", not ".sg-quiet" alone: the menu's ".rm button { color: inherit }" outranks one class, and
   the text then took the page's colour over the button's fill (unreadable on an ink button, #730). */
.rm .sg-quiet {
  box-sizing: border-box;
  min-height: 44px;
  margin-top: 8px;
  padding: 8px 16px;
  border: 1px solid var(--rm-accent-text);
  border-radius: var(--rm-pill);
  background: transparent;
  color: var(--rm-accent-text);
  font: inherit;
  font-weight: var(--rm-subheading-weight);
  cursor: pointer;
  transition: transform var(--rm-dur-press) var(--rm-ease-out);
}
.sg-quiet:active:not(:disabled) {
  transform: scale(0.97);
}
.sg-quiet:disabled {
  opacity: 0.55;
  cursor: default;
}
.sg-quiet:focus-visible {
  outline: 3px solid var(--rm-accent-text);
  outline-offset: 3px;
}
.sg-mine {
  display: grid;
  gap: 12px;
  margin: 12px 0 0;
  padding: 0;
  list-style: none;
}
.sg-request {
  min-width: 0;
  padding: 16px;
  border: 1px solid var(--rm-border);
  border-radius: var(--rm-radius);
  background: var(--rm-surface);
  overflow-wrap: anywhere;
}
.sg-request p {
  margin: 8px 0 0;
}
.sg-request .sg-song {
  margin: 0;
  font-weight: var(--rm-heading-weight);
}
.sg-request .sg-artist {
  margin: 2px 0 0;
}
.sg-request .sg-place {
  font-weight: var(--rm-subheading-weight);
}
.sg-request h3 {
  margin: 12px 0 0;
  font-size: calc(16px * var(--rm-type));
  font-weight: var(--rm-subheading-weight);
}
/* Tonight's queue (#528): the room's own list inside its panel, one row per request. The rows
   carry no amount, so nothing here aligns a figure. */
.sg-queue {
  display: grid;
  gap: 12px;
  margin: 12px 0 0;
  padding: 0;
  list-style: none;
}
.sg-queue-item {
  min-width: 0;
  padding: 12px 0 0;
  border-top: 1px solid var(--rm-border);
  overflow-wrap: anywhere;
}
.sg-queue-item .sg-song {
  margin: 0;
  font-weight: var(--rm-heading-weight);
}
.sg-queue-item .sg-artist {
  margin: 2px 0 0;
}
.sg-queue-item .sg-place {
  margin: 6px 0 0;
  font-weight: var(--rm-subheading-weight);
}
.sg-queue-item .sg-hint {
  margin: 4px 0 0;
}
.sg-page .sg-top-0 {
  margin-top: 0;
}
.sg-page .sg-top-8 {
  margin-top: 8px;
}
.sg-page .sg-top-14 {
  margin-top: 14px;
}
.sg-page .sg-top-16 {
  margin-top: 16px;
}
.sg-form {
  margin-top: 12px;
  min-width: 0;
}
@media (prefers-reduced-motion: reduce) {
  /* As specific as the rules they undo (.rm .sg-btn, .rm .sg-quiet), or they would lose to them. */
  .sg-result,
  .rm .sg-btn,
  .rm .sg-quiet {
    transition: none;
  }
  .sg-result:active {
    transform: none;
    background: var(--rm-accent);
    color: var(--rm-on-accent);
  }
  .sg-result:active .sg-result-artist {
    color: inherit;
  }
  .sg-btn:active:not(:disabled) {
    transform: none;
    background: var(--rm-accent-text);
    color: var(--rm-bg);
  }
  .sg-quiet:active:not(:disabled) {
    transform: none;
    background: var(--rm-accent-text);
    color: var(--rm-bg);
  }
}
`
