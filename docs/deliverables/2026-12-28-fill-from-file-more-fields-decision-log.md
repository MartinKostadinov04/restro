# Decision log: more fields in the bulk upload

Made by: the branching manager (Opus), 2026-12-28. Martin answered nine questions in the branching manager's chat, after reading a proposal by a Fable agent ("one import service, one list of fields, a step that matches columns to fields"). This log extends the one of 2026-12-22 (`2026-12-22-fill-from-file-decision-log.md`).

Only D-numbers bind; this log is the index to them. Statuses: firm, later, on request, out, open. Nothing here is built or folded into a decision yet: D208 stays in force until a decision changes it.

## 1. What Martin decided

| # | Decision | Why | Status | Recorded in |
|---|---|---|---|---|
| 1.1 | **The menu's structure:** the POS menu comes in first, and the venue then cleans it, reorders it and adds to it; a refresh from the POS keeps that work. Sections can be added, renamed, removed and merged. | "if we have spirits as one category i can make a category for each alcohol and move each item inside its new category and the mapper keeps it consisten upon each api request for menu refresh from the pos right?" | firm as the intent; whether a file may do it is open (3.1) | here |
| 1.2 | **Allergens may come from a file.** | "the job of the import is to upload information not to guarantee its followed, thats the persons job". | firm; changes D208 ("Allergens never come from a file") | here |
| 1.3 | **Labels and tags come in one column,** several in a cell with a separator. One the venue does not have yet is added to its list and put on the item. | "in one column and seperated with a comma or any other seperator that you find suitable, platform records the labelels/tags if absent from the current list and imports them as an attribute to the item". | firm | here |
| 1.4 | **Names:** a file may fill in Restro's own name of an item. The POS's name is never edited and shows when the own name is empty. Prices come only from the POS. | "you always have system name comming from the pos. and you have also display name. if display name is empty its system name. System-received variables are uneditable, and you edit the display ones. of course anything price related only has system-received variable". | firm; widens D208's list of fields | here |
| 1.5 | **Options** (sizes, extras) work like allergens and tags: one column with a separator, their translations too. | "options work the same way as allergens and tags, one column with seperator, translations come there as well". | firm | here |
| 1.6 | The template may be a real Excel file, written with the library `write-excel-file`. | "ok". | firm, after a check that it opens well in Excel on a Bulgarian computer | here |
| 1.7 | The internal note stays out of the file. | "out". | out | here |
| 1.8 | A value put on an item stays until a person changes or deletes it. | "once we have put an attribute towards a system-received item it sits there until altered/deleted?" The question had been about something else: remembering which column is which field (2.4). | firm; already so | D208 |

## 2. What the lead proposes, to be shown on the template

| # | Proposal | Why | Status |
|---|---|---|---|
| 2.1 | A word that is not one of the 14 EU allergens is shown to the person and not saved as an allergen. | The list is fixed by law and in the code (`packages/core/src/allergens.ts`). | open |
| 2.2 | In the labels column, a word that is one of the six dietary labels becomes that label; any other word becomes a tag. New tags are listed before Save. | The six labels are a fixed list in the code; a typing mistake would otherwise make a new tag unseen. | open |
| 2.3 | A filled cell states the item's whole list of allergens or labels. An item that would lose one starts unticked. | D208's rule for every other field. | open |
| 2.4 | Restro remembers which column went to which field and suggests the same next time. | It saves repeating the matching step for the same kind of file. It never touches saved values. | open |
| 2.5 | On a venue with a POS, options in a file only name and translate the options the POS sent; their number and prices stay the POS's. | 1.4, and the POS rules (D64, D92). | open |

## 3. Still open with Martin

| # | Question | Recommendation |
|---|---|---|
| 3.1 | May a "Section" column move items and create missing sections? D208 says a file never moves an item. | Yes, with its own preview and Undo. Never deletes a section. |
| 3.2 | A separate list for a translator (original on the left, translation on the right, texts only), beside the language columns in the main file? | Yes, both, with the same matching, preview and Undo. |

## 4. Facts checked in the code on 2026-12-28

- A refresh never moves back an item that was placed by hand (`setPlacement` with `onlyIfUnplaced`, `packages/core/src/apply/apply.ts`).
- A section that comes from a POS category can be hidden, not deleted (D92); a section the venue made can be deleted.
- A new item in the POS lands in the section of its own POS category, so a person moves it on.
- No "merge sections" action and no move of many ticked items at once was found in the Studio.
- No screen for renaming options was found in the Studio.
