# Editorial Market: the song screen and the menu's entry (#524)

An optional screen of the one face, drawn like the booking page (D105, D128), and one entry in the
menu. It is an addition to a shipped template, so the plan below covers only what is new; the
face's own type, colour and layout roles are unchanged and the song screen reuses them.

## Type roles
- Venue name: 14 px (times `--rm-type`), nav weight, uppercase, 0.04em tracking, muted. Same as the booking page.
- Page title: the face's title size, heading weight, heading font.
- Panel heading and the chosen song: 22 px (times `--rm-type`), heading weight, line-height 1.2.
- Labels and the price line: subheading weight, 16 px. Body 16 px at the page's line-height. Hints 14 px muted.
- Inputs 16 px (no zoom on a phone). Nothing below 12 px.

## Colour roles
- Page on `background`, panels and the request cards on `surface` with a `border` edge.
- Primary button: `button` on `onButton` (the face's own pair). Quiet button and the menu entry: `accentText` outline and text on `background` (3:1 edge).
- The hold wording sits in a block of its own: `surface` fill with an `accentText` edge and its text in `text` (named pairs only, nothing mixed into a colour no pair names), so it reads on any three venue colours, light and dark. Muted is never put on an accent fill.
- A refusal is `text` on a `background` panel with an `accentText` edge: never colour alone, the sentence says it.

## Layout concept
- **Entry:** one quiet row between the category rail and the first section, `rm-venuelinks`: an outlined pill with a note icon and "Ask for a song" / "Поискай песен", 44 px high. It sits outside the header band on purpose: the header has four arrangements and a band, and an extra child would move in each of them. It works with no table code: the host gives the link only where the venue has song requests on.
- **Screen:** one column, up to 560 px, 16 px gutters. Top to bottom: venue, title, one line of intro, then one panel at a time: the search (with the provider's mark and terms link at its foot), or the decision for the chosen song, then his own requests as cards.
- **Decision:** the chosen song and artist, "Choose another song", the request's price, an optional name, an optional greeting with its own price, the sentence that he joins an earlier request at the same price, the hold wording in its own tinted block, then the button carrying the total.
- **A request card** says its stage in words: card step (the host's form in `pay.form`), a place or "With the DJ now.", played, or ended with which money line is true. The hold wording stands on the card while it waits and "held, never taken, released" in the release message. Never a time.

## The one bold move
None. The song screen is a utility next to a menu; the menu's entry is one quiet pill. Everything stays calm.

## Motion roles
| Selector | Tap that starts it | Purpose | Curve | Duration |
|---|---|---|---|---|
| `.rm-venuelink` | press the entry | feedback | `--rm-ease-out` | `--rm-dur-press` |
| `.sg-result` | press a song in the results | feedback | `--rm-ease-out` | `--rm-dur-press` |
| `.sg-btn` | press the request button | feedback | `--rm-ease-out` | `--rm-dur-press` |
| `.sg-quiet` | press a quiet button (change song, wider search, withdraw) | feedback | `--rm-ease-out` | `--rm-dur-press` |

Each is `transform: scale(0.97)` while pressed; under `prefers-reduced-motion: reduce` the transition is off and the pressed state is a colour change on a named pair. Nothing animates a price, a place or a state; a request appears only when the host reads it back (D72), without motion. The tokens are written once on the face root in `songs-css.ts`.

## Coverage check (functionality file, "Ask for a song")
- Entry in the menu, with or without a table code: `venue-links.tsx`, `rm-venuelinks`, `data-slot="menu.song_requests"`.
- Off, closed, no price, cannot pay: panels and plain lines in `songs.tsx`.
- Search from three letters, choose, wider: `Search`. Provider mark, link and terms: `SongSource`, drawn whenever the search is.
- Decision, name, greeting, total, hold wording: `Decide`, `HoldRule`.
- Card step in the host's slot; waiting with a place or "With the DJ now."; withdraw; played; release message: `Mine`.
- A face without the screen: the host's "No song requests here" notice (the `off` words).

## New interface strings
The 71 strings of the `songs` block are the shell's (`stringsFor(locale).songs`, both languages): the 68 moved from the host's message files, less `decide.total` (nothing read it) and plus `search.found` (the number of songs found), the entry label and the notice for a face without the screen. The copy fixes of the move: held, never frozen (BG "запазена"); the money is "taken", never "charged" (GLOSSARY "Taken": BG "взета"); the DJ in Bulgarian words ("диджея"); lowercase "ви"; informal singular on the buttons ("Избери друга песен", "Заяви друга песен"); `cannotPay` and `refusal.paying_unavailable` say requests "can't be taken" (BG "не могат да се приемат заявки"); `refusal.already_supporting` is "You already support this request. Choose another song." / "Вече подкрепяте тази заявка. Изберете друга песен."; the search field reads "Song or artist…" / "Песен или изпълнител…". The entry: "Ask for a song" / "Поискай песен".

## Not done here
The screenshot matrix: `faces-visual.spec.ts` shoots the menu and its sheets only, not the booking page or this screen, so it cannot show the song screen without a ticket for the spec. The entry row is covered by the face's markup tests and the end-to-end walk of `songs-guest.spec.ts`.

The greeting-on-its-own panel has no separate name field, by design: a guest who wants their name read puts it in the greeting text, which the DJ checks and reads as it stands (D167, D169). This is about that panel only; the Decide panel for a chosen song keeps its optional name (above).

**Tonight's queue (#528).** Under the guest's own requests, the room's queue: each request's song, artist, place, and how many guests want it (people, never money, D166). A waiting request the guest does not already support offers one quiet "Support" button at the venue's same one price, said once above the list. A request with the DJ offers none, because it no longer moves (D164). The button stays quiet on purpose. It repeats down a long list, so it must invite and not press. No row carries an amount, and no line implies a time (D165).
