# Filling in a menu from a file: the combined design

Written 2026-12-22 by the menu design lead (Opus). It combines two designs made the same day without sight of each other (a base by Opus, a second by Fable). **Corrected the same day to Martin's answers,** which came after the first version: the matching is a step of its own, the person chooses the items, and Save waits for the pictures. Binding decision: D208; the answers row by row: `2026-12-22-fill-from-file-decision-log.md`; the screen Martin tried and approved: `2026-12-22-fill-from-file-sketch.html` (a made-up menu; open it in a browser). Checked against `staging` at a85a6970; the page is not built yet.

Words (`GLOSSARY.md`): **enrichment** is what Restro adds to an item beyond the POS's data. A **run** is one Save of one upload. On screen the feature is called "Fill in from a file" / „Попълване от файл“.

## What the person does

The sketch binds this: three steps on one page of the Studio, "Fill in from a file".

1. **Files.** They give a list, pictures, or both. The list may be theirs, with their own headings, or one downloaded from Restro, which has every item and what it has today.
2. **What is what.** Restro suggests what each column means, which item each picture shows and which item each row is about. They change what is wrong by choosing from a list. One item of the menu beside it shows how it will look, and changes as they choose.
3. **Which items.** A tick per item, with what it gets. They press **Save**.

Until Save is finished nothing on the menu changes: the page shows "Unsaved", Cancel throws it all away, and leaving asks first, as the Design tab does. After it, they publish as always.

## What a file can fill in

| Field | Cells | Where it is saved |
|---|---|---|
| Description | one per language the venue has switched on | our own text (`manual`), one language at a time; the other languages keep theirs |
| Portion | one, such as `500 ml` or `0,5 л` | `manual`; over a POS's own portion, `override` with the POS's value as its basis |
| Picture | the name of a picture file | `manual` |
| Alternative text | one per language | inside the picture value |

Printed for reading only, never read back as a change: section, name, price, and whether the item has a picture. A changed name or price does nothing.

Never taken from a file: a POS id, sold out, hidden, ordering mode, payment mode, the internal note, allergens. A column nobody gave a meaning is not used.

## The file

Every format becomes the same rows in the browser. The server accepts only those rows, checked with Zod.

**A list with the person's own headings** is read as well as ours, and step 2 says what each one means. The headings are the first row with text in two cells or more, so a title above them does no harm; in a list of one column, the first row with text. A row with nothing to fill in, such as a section's name on a line of its own, is not shown.

**Excel files (.xlsx, .xlsm)** are read in the person's browser by `read-excel-file` (MIT; Martin: "Yes to both"), pinned at 9.3.32 and loaded only when such a file is chosen. The first sheet that has rows counts. Tried on 12-22 in Chromium with files Excel itself saved (made up):
- texts, line breaks, bold parts, formulas (their stored result), merged cells and hidden rows all arrive; 2,000 rows of 8 columns take a tenth of a second;
- **a cell shown as `90 ml` may hold only 90,** with `ml` in its number format. The option `detailed: true` gives that format, and the reader adds its quoted text, so the list says what the person sees. Versions before 9.3.31 do not have the option;
- a date arrives as a date and is written as `22.12.2026`; a cell with an error is empty;
- an old .xls, a file locked with a password, an .xlsb and a cut-off file are refused, all with the same advice: save it as .xlsx without a password. The library cannot tell the first two apart.

Two formats are written, for whoever wants to start from the menu as it is:

**CSV**, for a person with Excel:
- UTF-8 with a byte order mark, `;` between cells, CRLF line ends, quoted cells where needed (a description may hold line breaks).
- Each heading is a readable label in the admin's language, then its key in square brackets: `Описание, английски [description.en_US]`. The reader looks only at the key, so either interface language reads the other's file.
- Read tolerantly: `;`, `,` or tab; UTF-8 with or without the mark, UTF-16 with a mark, else Windows-1251, which is what Bulgarian Excel writes for plain "CSV".
- **A cell that begins like a formula** (`=`, `+`, `-`, `@`, tab, return: the list `nightCsv` in core already guards), **with or without `'` marks in front of it**, is written with one more leading `'`, so Excel never runs a menu text. The reader takes exactly one `'` off a cell that has one or more of them before such a character, so every text comes back as it was.
- `;` and not the comma `nightCsv` writes: this file is edited in Excel, and Excel on a Bulgarian computer splits columns at `;`.

**JSON**, for an AI or an operator: `{ format: "restro-fill", version: 1, guide, languages, items: [...] }`. `guide` is a short text that says how to fill the list and what not to change.

Keys: `code`, `section`, `name`, `price`, `description.<language>`, `portion`, `picture_now`, `picture`, `alt.<language>`. Languages are our own keys (`bg_BG`, `en_US`).

Limits: 2,000 rows, 5 MB for the list, 500 pictures, a picture as today (JPEG, PNG or WebP, up to 10 MB), a description up to 5,000 characters, an alternative text up to 300.

**The list Restro writes is one menu**, the one open in the Studio, Unsorted included. An item in two sections is one row, under the first.

## Step 2: what is what

**A choice is one of three things,** and the page says which: suggested by Restro, chosen by the person, or "Restro isn't sure. Please choose." What is left without a choice is skipped, and the page counts how many still wait. One item takes one row and one picture; one field takes one column. Choosing something already taken swaps the two.

**Columns.** One of our own keys, in brackets or alone, is that column. Otherwise the heading is compared with a short list of words in Bulgarian and English (name, item, drink; description; portion, quantity; picture, photo; section, category; price; alternative text). „Код“ is "Not used": a person's own code is not Restro's. A description with no language in its heading takes the venue's main language when it is the only one; a second one waits for a choice. A heading Restro does not know is "Not used".

The meanings on offer: Restro's code, name, section, price, a description in each language the venue has switched on, portion, picture file, alternative text in each of those languages, not used. Code, name, section and price only find the item.

**Rows.**

1. **The code (`nd_…`) is on this menu, and the name beside it is one of the item's names in any language** (or the name cell is empty): that item. The section and the price are not compared, so a price the POS changed since costs nothing. **When another item of the menu has the same name,** the filled section and price cells must leave only this item; if not, the row waits for a choice, because it may be about the other one.
2. **The code is on this menu but the name is another:** the row waits for a choice. Somebody probably sorted one column alone in Excel.
3. **No code, or a code this menu does not have:** the one item with that name is suggested (spaces and case ignored), whatever the section and the price say. When several have it, the filled section and price cells (the price as the list prints it) must leave exactly one. A price that none of them has is not compared here, because a person writes it in another form ("5.00"); under rule 1, which writes without asking, it still is.
4. **No item has the name:** an item is suggested when every word of one name is in the other and that fits exactly one item, such as „Лимонада“ for „Домашна лимонада“.
5. **Anything else waits for a choice.** Two rows suggested for one item: both wait. Never a new item.

**Pictures.** A picture a row names (capital letters ignored, both names in Unicode form NFC, because a file from a Mac may store „й“ as two characters) belongs to that row's item. Any other is compared by its file name: without the extension, separators and a copy number, with the item's names in every language, and with the Bulgarian ones written in Latin letters (`src/lib/slug.ts`), by rules 3 and 4. So `mojito.jpg` and `limonada.png` are suggested, and `IMG_2041.jpg` waits. Two files with one name: both wait.

**Order and length** (the sketch has seven rows, a real list has hundreds): in each group what waits for a choice comes first, then what was suggested by a similar name (rule 4), then the rest in the file's order; 20 are shown, with "Show all". The list of items to choose from can be searched.

**The browser does the matching, the server checks it.** The page sends the item it holds for each row. The server takes any item of this menu, and refuses a row whose item is not on it.

## Step 3: which items

The server works out every row with the rules the item sheet uses today (`planFieldSave`, `planTranslation`). Per cell the answer is one of:

- **new**: nothing there now;
- **replaces**: something else is there;
- **same**: nothing to do;
- **cannot be used**, with the reason.

**An item that only gets something new starts ticked. An item where anything would be replaced starts unticked,** with now and after shown. A tick is for the whole item: an unticked one gets nothing, its new picture included (Martin saw this and approved it as drawn). An item with no change has no tick and is named under the list.

"There now" means what the item shows, wherever it comes from: a text from the POS counts as there. Descriptions are judged language by language. A portion is the same when value and unit are. Where the item shows our portion over a POS portion that is gone since, a portion from the file cannot be used: the shared rules would save it where nobody sees it.

An alternative text without a new picture needs a picture of ours on the item; over the POS's own photo it cannot be used, because saving it would freeze that photo. **When a row names a picture that is not used,** its alternative text is left out too: it describes a picture the item does not get. A new picture keeps the alternative text the item has, except in the languages the file fills, and starts without a focal point: exactly what the item sheet does.

If the venue publishes by itself after a sync, the page says so: the next sync that changes the menu publishes what was saved here too.

## Pictures

- **They go up from step 2 on,** three at a time, three tries each, through today's upload route: only those an item will use. **The browser computes each file's SHA-256 and asks the server which it already stores** (uploads of this organisation only). Those are not sent again, so a second try after a lost connection sends only the rest. For a stored picture with no phone sizes, the server queues that job again.
- **Save waits until every picture of the ticked items is ready:** stored, and its phone sizes made. It counts them ("Pictures ready: 60 of 87"), and only then writes the first item. So Publish needs no check of its own: it takes the last save, and the last save never holds an item without its picture.
- **A picture that fails, or makes no progress for ten minutes,** offers "Try again". The person can also save without those items: each is left out whole, and listed.
- **The server checks it again:** it writes an item's picture only when the asset is this organisation's, stored, and has its phone sizes. The shared write path checks none of that for an item (it does for a logo). If one is not ready, nothing of that item is written.

## Save, and what is recorded

- **A run is one `job_runs` row of kind `enrichment`** with its venue and, in `details.enrichment`, our ids of the items it means to change and of the menu. Counters only; no name, text or file name is stored or logged (D190). `details` is JSON, so this needs no migration.
- **The browser sends the items in batches** of at most 25 items and 500 KB, and shows progress. The preview goes in batches of at most 100 rows and 500 KB. A server action takes 1 MB at most today, and one long request could time out halfway. Each batch names, per row, the item the page holds for it and the picture as our asset id.
- **A batch can be sent again.** An item this run already wrote counts as saved; an item that is not among the run's stored ids is refused, or Undo would never find it. After a lost connection, Save goes on with the same run.
- **Closing a run adds to its `details` and takes the document lock.** Today's `finishJobRun` does neither: it writes `details` afresh, which would erase the item ids.
- A run left open for two hours is failed by the existing sweep, which keeps `details`: Undo still works, and a later batch is told the run is closed.
- **The server plans again from the rows.** It never takes a planned write from the browser. What the browser sends back from step 3 is only what each field held (`loaded`, the POS's value included), as the item sheet does today.
- **One item is one atomic change set** (source `manual`, the person, the run's `jb_` id). If any field it writes no longer holds what step 3 showed, that item is left out as changed since, and the rest go on. `expected` in the change set makes the same check under the lock.
- **Each item's write checks, under the document lock and in the same transaction, that the run is still open** and the venue not deleted. So a late batch cannot land after an Undo.

Saving one file twice changes nothing the second time.

The menu is half saved only for the seconds the batches take, because the pictures are waited for before. A publish in those seconds takes the items saved so far, each of them whole.

## Undo

- Undo closes the run if it is still open (a closed tab leaves it open), then reads what the run wrote from `events`, by the run's item ids and its job id. `events` has no index on the job, which is why the run stores the item ids.
- It goes in batches too. An Undo cut short goes on where it stopped: an item it already put back is skipped, never reported as changed since. It is refused only once an Undo of that run has finished.
- **It is offered for 60 days.** The change history is erased after 61 (`CHANGE_LOG_DAYS`), and Undo is built from it. The list of earlier uploads shows only those 60 days, and only runs that wrote something; who and how many items come from the history as well.
- Per item, field and layer it puts back the value before the run's first write, **only if the slot still holds what the run last wrote**. Otherwise the value is left alone and listed. So of two uploads that changed one item, the newer is undone first; the page says so.
- Putting an `override` back uses the POS's value of today as its basis. When the POS has none now, it is left alone and listed.
- An Undo is a run of its own (kind `enrichment_undo`, `details.enrichment.undoes`), one change set per item, so the history keeps both. To have an undone upload back, upload the file again.
- Uploaded pictures stay stored. The clean-up of abandoned uploads (issue #830) must not remove a picture an event of a run names while that run can still be undone.

## Who

Whoever may edit the menu by hand, with their own sign-in: the item sheet's own check (`canEditMenu`), and no rule of its own. Today that is an owner or admin. Everyone else who can open the Studio sees no button, and the page answers as a page that does not exist. Whether an owner can let a manager edit the menu is a question of its own, outside this feature; if it comes, this follows by itself.

## Tickets

| | What | Model |
|---|---|---|
| 1 | The rows, the matching and the planner, with the preview read | Opus, `high` |
| 2 | Save, the run's record, Undo | Opus, `high` |
| 3 | The files: writing and reading the lists, and the suggestions for columns, rows and pictures | Sonnet |
| 4 | The page: files, what is what, which items, Save, result, earlier uploads | Sonnet |
| 5 | Pictures: their part of step 2, uploading, and Save waiting for them | Sonnet |

One at a time, in this order. No migration. One new library, `read-excel-file`, in ticket 3.

## Later, on the same path

Dragging a picture onto an item; ZIP files, which need a library; names in other languages, alcohol %, dietary labels, tags; section and option texts. Not planned: pictures by web link (our server would fetch addresses others typed), pictures pasted into Excel cells (the tie to the row breaks too easily).

## What other products do

Read by the two designs on the vendors' own pages on 12-22: Shopify matches by a product code, takes pictures only as public links, and an empty cell wipes the value. Square puts a code of its own in every row. WooCommerce's Product Image Manager matches pictures by file name, with a dry run and a revert. Deliveroo lets a person drag photos onto items. This design takes Square's code, WooCommerce's dry run and revert, and does not copy Shopify's empty cell.

## Not verified

- **How Excel on a Bulgarian computer opens this CSV.** The `;`, the mark and the Windows-1251 case are from memory. Ticket 3 tests the bytes, not Excel; Martin's walk opens one.
- How long 500 items take to apply. Batches make it visible, not faster.
- How pictures with a transparent background look on dark Styles.
