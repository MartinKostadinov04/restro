# Filling in a menu from a file: the combined design

Written 2026-12-22 by the menu design lead (Opus). It combines two designs made the same day without sight of each other (a base by Opus, a second by Fable) with the changes Martin approved, and settles what both left open. Binding decision: D208. Checked against `staging` at a85a6970; nothing here is built or tried yet.

Words (`GLOSSARY.md`): **enrichment** is what Restro adds to an item beyond the POS's data. A **run** is one Apply of one file. On screen the feature is called "Fill in from a file" / „Попълване от файл“.

## What the person does

1. In the Studio they press **Fill in from a file** and download the list: every item on the open menu, with what it has today.
2. They fill in cells, or give the list to an AI to fill in.
3. They give back the list and the pictures together, and read what would change.
4. They press **Apply**, wait until the pictures are ready, and publish as always.

There is no step that asks what to fill in. The list always has every item and every column, and only filled cells count.

## What a file can fill in

| Field | Cells | Where it is saved |
|---|---|---|
| Description | one per language the venue has switched on | our own text (`manual`), one language at a time; the other languages keep theirs |
| Portion | one, such as `500 ml` or `0,5 л` | `manual`; over a POS's own portion, `override` with the POS's value as its basis |
| Picture | the name of a picture file | `manual` |
| Alternative text | one per language | inside the picture value |

Printed for reading only, never read back as a change: section, name, price, and whether the item has a picture. A changed name or price does nothing.

Never in the file: a POS id, sold out, hidden, ordering mode, payment mode, the internal note, allergens. An unknown column is ignored and named in the preview.

## The file

Both formats become the same rows in the browser. The server accepts only those rows, checked with Zod.

**CSV**, for a person with Excel:
- UTF-8 with a byte order mark, `;` between cells, CRLF line ends, quoted cells where needed (a description may hold line breaks).
- Each heading is a readable label in the admin's language, then its key in square brackets: `Описание, английски [description.en_US]`. The reader looks only at the key, so either interface language reads the other's file.
- Read tolerantly: `;`, `,` or tab; UTF-8 with or without the mark, UTF-16 with a mark, else Windows-1251, which is what Bulgarian Excel writes for plain "CSV".
- **A cell that begins like a formula** (`=`, `+`, `-`, `@`, tab, return: the list `nightCsv` in core already guards), **with or without `'` marks in front of it**, is written with one more leading `'`, so Excel never runs a menu text. The reader takes exactly one `'` off a cell that has one or more of them before such a character, so every text comes back as it was.
- `;` and not the comma `nightCsv` writes: this file is edited in Excel, and Excel on a Bulgarian computer splits columns at `;`.

**JSON**, for an AI or an operator: `{ format: "restro-fill", version: 1, guide, languages, items: [...] }`. `guide` is a short text that says how to fill the list and what not to change.

Keys: `code`, `section`, `name`, `price`, `description.<language>`, `portion`, `picture_now`, `picture`, `alt.<language>`. Languages are our own keys (`bg_BG`, `en_US`).

Limits: 2,000 rows, 5 MB for the list, 500 pictures, a picture as today (JPEG, PNG or WebP, up to 10 MB), a description up to 5,000 characters, an alternative text up to 300.

**The list is one menu**, the one open in the Studio, Unsorted included. An item in two sections is one row, under the first.

## Matching a row to an item

1. **The code (`nd_…`) is on this menu, and the name beside it is one of the item's names in any language** (or the name cell is empty): matched. The section and the price are not compared, so a price the POS changed since costs nothing. **When another item of the menu has the same name,** the filled section and price cells must leave only this item; if not, it is a suggestion, because the row may be about the other one.
2. **The code is on this menu but the name is another:** a suggestion. Somebody probably sorted one column alone in Excel.
3. **No code, or a code this menu does not have:** a suggestion when exactly one item has the name (spaces and case ignored), whatever the section and the price say. When several have it, the filled section and price cells (the price as the list prints it) must leave exactly one. This is the list made before a demo venue was reset.
4. **Anything else is left out,** and listed. Never a near match, never a new item.

A suggestion counts only when a person ticks it. One box ticks them all. Two rows for one item: both are left out and listed. The browser checks this over the whole list, from the items the rows were matched to, because the server sees only one batch at a time.

## The preview

The server works out every row with the rules the item sheet uses today (`planFieldSave`, `planTranslation`). Per cell the answer is one of:

- **new**: nothing there now;
- **replaces**: something else is there, and "Also replace what is already there" is ticked;
- **kept**: something else is there, and the box is not ticked;
- **same**: nothing to do;
- **cannot be used**, with the reason.

"There now" means what the item shows, wherever it comes from: a text from the POS counts as there. Descriptions are judged language by language. A portion is the same when value and unit are. Where the item shows our portion over a POS portion that is gone since, a portion from the file cannot be used: the shared rules would save it where nobody sees it.

An alternative text without a new picture needs a picture of ours on the item; over the POS's own photo it cannot be used, because saving it would freeze that photo. **When a row names a picture that is not used** (missing, failed, or kept because something is already there), its alternative text is left out too: it describes a picture the item does not get. A new picture keeps the alternative text the item has, except in the languages the file fills, and starts without a focal point: exactly what the item sheet does.

Order on the page: what needs an answer (suggestions), what cannot be used, what is replaced (now and after, side by side), what is new. Nothing on the menu changes before Apply.

If the venue publishes by itself after a sync, the preview says so: the next sync that changes the menu would publish these edits too, perhaps before the pictures are ready.

## Pictures

- The `picture` cell names a file; capital letters are ignored, and both names are brought to one Unicode form (NFC) first, because a file from a Mac may store „й“ as two characters. Two files with one name: neither is used. A file no row names is listed.
- **The browser computes each file's SHA-256 and asks the server which it already stores** (uploads of this organisation only). Those are not sent again, so a second try after a lost connection sends only the rest. For a stored picture with no phone sizes, the server queues that job again.
- The others go through today's upload route, three at a time, three tries each, while the person reads the preview. Only pictures a usable row will use are sent.
- Apply is possible when every picture has gone up or failed. A failed one offers "Try again"; applying without it is allowed and says how many are missing.
- **The shared write path does not check that an item's picture exists** (it does for a logo). The item sheet does it itself, so the run does too: the asset is this organisation's and stored.
- The result counts "Pictures ready: 60 of 87" and says to wait. After ten minutes without progress it names the items whose picture is not ready and says a publish leaves those out.

## Apply, and what is recorded

- **A run is one `job_runs` row of kind `enrichment`** with its venue and, in `details.enrichment`, our ids of the items it means to change and of the menu. Counters only; no name, text or file name is stored or logged (D190). `details` is JSON, so this needs no migration.
- **The browser sends the items in batches** of at most 25 items and 500 KB, and shows progress. The preview goes in batches of at most 100 rows and 500 KB. A server action takes 1 MB at most today, and one long request could time out halfway. Each batch names the pictures as our asset ids, by item.
- **A batch can be sent again.** An item this run already wrote counts as saved; an item that is not among the run's stored ids is refused, or Undo would never find it. After a lost connection, Apply goes on with the same run.
- **Closing a run adds to its `details` and takes the document lock.** Today's `finishJobRun` does neither: it writes `details` afresh, which would erase the item ids.
- A run left open for two hours is failed by the existing sweep, which keeps `details`: Undo still works, and a later batch is told the run is closed.
- **The server plans again from the rows.** It never takes a planned write from the browser. What the browser sends back from the preview is only what each field held (`loaded`), as the item sheet does today.
- **One item is one atomic change set** (source `manual`, the person, the run's `jb_` id). If any field it writes no longer holds what the preview showed, that item is left out as "changed since the preview", and the rest go on. `expected` in the change set makes the same check under the lock.
- **Each item's write checks, under the document lock and in the same transaction, that the run is still open** and the venue not deleted. So a late batch cannot land after an Undo.

Applying one file twice changes nothing the second time.

## Undo

- Undo closes the run if it is still open (a closed tab leaves it open), then reads what the run wrote from `events`, by the run's item ids and its job id. `events` has no index on the job, which is why the run stores the item ids.
- It goes in batches too. An Undo cut short goes on where it stopped: an item it already put back is skipped, never reported as changed since. It is refused only once an Undo of that run has finished.
- **It is offered for 60 days.** The change history is erased after 61 (`CHANGE_LOG_DAYS`), and Undo is built from it. The list of earlier uploads shows only those 60 days, and only runs that wrote something; who and how many items come from the history as well.
- Per item, field and layer it puts back the value before the run's first write, **only if the slot still holds what the run last wrote**. Otherwise the value is left alone and listed.
- Putting an `override` back uses the POS's value of today as its basis. When the POS has none now, it is left alone and listed.
- An Undo is a run of its own (kind `enrichment_undo`, `details.enrichment.undoes`), one change set per item, so the history keeps both. To have an undone upload back, upload the file again.
- Uploaded pictures stay stored. The clean-up of abandoned uploads (issue #830) must not remove a picture an event of a run names while that run can still be undone.

## Who

As the item sheet: owner or admin, own sign-in, may open this venue's Studio. Everyone else who can open the Studio, a manager included, sees no button, and the page answers as a page that does not exist.

## Tickets

| | What | Model |
|---|---|---|
| 1 | The rows, the matching and the planner, with the preview read | Opus, `high` |
| 2 | Apply, the run's record, Undo | Opus, `high` |
| 3 | Writing and reading the CSV and the JSON list | Sonnet |
| 4 | The page: download, preview, Apply, result, earlier uploads | Sonnet |
| 5 | Pictures: pairing, upload during the preview, the ready count | Sonnet |

One at a time, in this order. No new library, no migration.

## Later, on the same path

Excel (.xlsx, with the code column locked) and ZIP, each with a library Martin must approve; a tray to drag unmatched pictures onto items; names in other languages, alcohol %, dietary labels, tags; section and option texts. Not planned: pictures by web link (our server would fetch addresses others typed), pictures pasted into Excel cells (the tie to the row breaks too easily).

## What other products do

Read by the two designs on the vendors' own pages on 12-22: Shopify matches by a product code, takes pictures only as public links, and an empty cell wipes the value. Square puts a code of its own in every row. WooCommerce's Product Image Manager matches pictures by file name, with a dry run and a revert. Deliveroo lets a person drag photos onto items. This design takes Square's code, and WooCommerce's dry run and revert, and does not copy Shopify's empty cell.

## Not verified

- **How Excel on a Bulgarian computer opens this CSV.** The `;`, the mark and the Windows-1251 case are from memory. Ticket 3 tests the bytes, not Excel; Martin's walk opens one.
- How long 500 items take to apply. Batches make it visible, not faster.
- How pictures with a transparent background look on dark Styles.
