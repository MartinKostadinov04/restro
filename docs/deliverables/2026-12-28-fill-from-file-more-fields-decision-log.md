# Decision log: more fields in the bulk upload

Made by: the branching manager (Opus), 2026-12-28. Martin answered nine questions in the branching manager's chat, and eight follow-up points later the same day, after reading a proposal by a Fable agent ("one import service, one list of fields, a step that matches columns to fields"). This log extends the one of 2026-12-22 (`2026-12-22-fill-from-file-decision-log.md`).

Only D-numbers bind; this log is the index to them. Statuses: firm, later, on request, out, open. The decision that carries these answers is [D220](../decisions/D220.md); nothing here is built yet.

The spec is issue #1441.

## 1. What Martin decided

| # | Decision | Why | Status | Recorded in |
|---|---|---|---|---|
| 1.1 | **The menu's structure:** the POS menu comes in first, and the venue then cleans it, reorders it and adds to it; a refresh from the POS keeps that work. Sections can be added, renamed, removed and merged. | "if we have spirits as one category i can make a category for each alcohol and move each item inside its new category and the mapper keeps it consisten upon each api request for menu refresh from the pos right?" | firm; done in the Studio, not by the file (1.9) | [D220](../decisions/D220.md) |
| 1.2 | **Allergens may come from a file.** | "the job of the import is to upload information not to guarantee its followed, thats the persons job". | firm; changes D208 ("Allergens never come from a file") | [D220](../decisions/D220.md) |
| 1.3 | **Labels and tags come in one column,** several in a cell with a separator. One the venue does not have yet is added to its list and put on the item. | "in one column and seperated with a comma or any other seperator that you find suitable, platform records the labelels/tags if absent from the current list and imports them as an attribute to the item". | firm | [D220](../decisions/D220.md) |
| 1.4 | **Names:** a file may fill in Restro's own name of an item. The POS's name is never edited and shows when the own name is empty. Prices come only from the POS. | "you always have system name comming from the pos. and you have also display name. if display name is empty its system name. System-received variables are uneditable, and you edit the display ones. of course anything price related only has system-received variable". | firm; widens D208's list of fields | [D220](../decisions/D220.md) |
| 1.5 | **Options** (sizes, extras) work like allergens and tags: one column with a separator, their translations too. | "options work the same way as allergens and tags, one column with seperator, translations come there as well". | firm | [D220](../decisions/D220.md) |
| 1.6 | The template may be a real Excel file, written with the library `write-excel-file`. | "ok". | firm, after a check that it opens well in Excel on a Bulgarian computer | [D220](../decisions/D220.md) |
| 1.7 | The internal note stays out of the file. | "out". | out | [D220](../decisions/D220.md) |
| 1.8 | A value put on an item stays until a person changes or deletes it. | "once we have put an attribute towards a system-received item it sits there until altered/deleted?" The question had been about something else: remembering which column is which field (2.4). | firm; already so | D208 |
| 1.9 | **Moving and merging are done in the Studio:** tick items, or select all, and move them to a section. To merge, select all, move, then hide or delete the empty section. The file's Section column is for reference only. | "we can add select function and select all and that will do for both. there is no clear merge but we can do the same with select/select all". Martin did not name the file's Section column; that it moves nothing is the lead's reading, told to Martin. | firm; the reading told to Martin, not contradicted | [D220](../decisions/D220.md) |
| 1.10 | **An extra check step in the import for allergens:** a word Restro does not know gets a suggestion ("Did you mean ...?"). If the suggestion is wrong, the person's own choice replaces the word. | "we can have a job that reviews for wrong spelled allergens, and asks if we have meant a particular one (all in a extra step form the import) and if not we overwrite the option". The lead reads "overwrite" as: choose another of the 14, or leave it out. | firm; the reading told to Martin, not contradicted | [D220](../decisions/D220.md) |
| 1.11 | **New tags are listed in the same step,** before Save. | "yes in a step around 2." | firm | [D220](../decisions/D220.md) |
| 1.12 | **One way in.** Translations are columns of the same file and the same import, as close as possible to the import of every other attribute. No separate list for a translator. | "i think there should be one way in general so we dont confuse people and it should be as close to the general attribute mass import as possible so we dont steepen the learning curve." | firm | [D220](../decisions/D220.md) |
| 1.13 | **Options come from the POS;** a file only names and translates them. | "well, thats actually correct, options come from the pos". | firm | [D220](../decisions/D220.md) |
| 1.14 | **Translation is per attribute, not per word,** and Restro does not remember how columns were matched last time. | "we dont translate words - we translate attributes. dont burder yourself with more work around this". | firm; remembering is out | [D220](../decisions/D220.md) |
| 1.15 | **Two files, one upload:** the menu downloaded from Restro and filled in, or the person's own list in any format. Both go through the same page and the same steps. | "having both for now is ok". D208 already works this way. | firm | D208, [D220](../decisions/D220.md) |
| 1.16 | **The template (version 2) is approved.** The lead asked for column changes, said that none would be taken as approval, and Martin named none. | The answer above. | firm | [D220](../decisions/D220.md) |
| 1.17 | **The plan is approved:** last questions, spec, tickets, build, check of the whole. Building starts after the weekly usage resets on 31 December. | "Approve the plan". | firm | [D220](../decisions/D220.md) |
| 1.18 | **A filled cell is the full list** of an item's allergens, or of its labels and tags. An item that would lose one starts unticked and shows what goes away. | "yes" to the lead's recommendation (closes 2.2). | firm | [D220](../decisions/D220.md) |
| 1.19 | **The person cannot go on from the check step until every unknown word is settled.** This replaces the lead's proposal that only that item is left unsaved. | "you cant continue until you settle all". The lead reads choosing "leave it out" as settling a word (1.10). | firm | [D220](../decisions/D220.md) |
| 1.20 | **A tag without a translation is not shown, and carries a warning that its translation is missing.** | "until translation is done it does not show and there is warning on the tag that translation i missing". Its reach: 1.22. | firm | [D220](../decisions/D220.md) |
| 1.21 | **The names of kinds of information (size, options) are translated by Restro,** not by the venue or a file; the values under them (small, large) are translated by the venue. The template gets no column for option groups. | "everything has internationalisation, the different attribute types such as size, options are restros's job to have them populated with transaltions not the particular attributes themselves such as small-malka but size-razmer". | firm; a heading Restro does not know: 1.23 | [D220](../decisions/D220.md) |
| 1.22 | **An untranslated tag is hidden only in the languages it has no name in.** Bulgarian guests still see "Люто". It holds for every tag, not only for tags from a file. | "yes" to the lead's recommendation (closes the open reach in 1.20). | firm | [D220](../decisions/D220.md) |
| 1.23 | **A column Restro does not know can become a new attribute** while the person matches columns. | "during the import mapping a column can become a new attribute - that should settle this". It was the answer to a question about a heading of options from the POS that Restro cannot translate; that heading is no column, so the lead applies the same idea there: the venue gives its translation once, in the list of attributes. | firm; the reading for the POS's headings told to Martin; who sees it: 1.26 | [D220](../decisions/D220.md) |
| 1.24 | **Restro never guesses which option a name belongs to.** When the numbers differ (three sizes in the POS, two names in the cell), the check step shows both side by side and the person matches them before going on. | "yes" to the lead's recommendation (closes 2.4). | firm | [D220](../decisions/D220.md) |
| 1.25 | **Who may do it is a permission set.** | "working with the structure and editing names, adding pictures, etc is a permission set ." The lead reads: the file asks the permission for filling in from a file and, for each kind of information, the permission that kind asks everywhere else; a column the person may not change is shown as not allowed and is left out. | firm; the reading told to Martin, not contradicted | [D220](../decisions/D220.md) |
| 1.26 | **Guests see a new attribute once the menu is published.** | "they see it once it gets published". The lead had recommended starting as "only staff see it"; that stays as a choice the person can make. | firm | [D220](../decisions/D220.md) |

## 2. What the lead proposes, shown on the template (version 2)

| # | Proposal | Why | Status | Recorded in |
|---|---|---|---|---|
| 2.1 | In the labels column, a word that is one of the six dietary labels becomes that label; any other word becomes a tag. | The six labels are a fixed list in the code. | firm; on the approved template (1.16), the lead's call | [D220](../decisions/D220.md) |
| 2.2 | A filled cell states the item's whole list of allergens, or of labels and tags. An item that would lose one starts unticked. | D208's rule for every other field. | firm (1.18) | [D220](../decisions/D220.md) |
| 2.3 | The separator is a semicolon. Allergens, labels and tags also accept a comma; options do not. | An option can be "0,5 L". | firm; on the approved template (1.16), the lead's call | [D220](../decisions/D220.md) |
| 2.4 | Options have one column per language, in the same order as the grey column "Options from the POS". A cell with a different number of options is shown in the check step. | The same pattern as every other translated attribute (1.12). | firm (1.24) | [D220](../decisions/D220.md) |

## 3. Still open

Nothing. The lead's readings in 1.9, 1.10, 1.23 and 1.25 were told to Martin on 2026-12-28 and not contradicted.

Closed since: a new tag from a file is saved in the menu's main language and translated once, in the venue's tag list (told to Martin, not contradicted); the name of a group of options is not in the file (1.21, 1.23).

## 4. Facts checked in the code on 2026-12-28

- A refresh never moves back an item that was placed by hand (`setPlacement` with `onlyIfUnplaced`, `packages/core/src/apply/apply.ts`).
- A section that comes from a POS category can be hidden, not deleted (D92); a section the venue made can be deleted.
- A new item in the POS lands in the section of its own POS category, so a person moves it on.
- The Studio has ticks and "select all" on item lists, but they lead only to setting how several items are paid, and show only where that can be set (`apps/web/src/composer/item-toolbar.tsx`, D217). There is no action to move ticked items, and none to merge sections.
- No screen for renaming options was found in the Studio.
- The barsy connector reads the POS's languages for item names, section names and descriptions, and maps barsy's language keys to ours (`packages/barsy/src/mapping/text.ts`, `catalogue.ts`). The name of a group of options comes without a language. A single option takes its name, with its languages, from its own article in the POS.
- An option belongs to one item in our model (`mapCombo` in `catalogue.ts`), so a new name in one row changes only that item.
- The barsy connector already reads allergens from the POS's text and lists the words it does not know (`parseAllergenText`); the file's check step can use the same reader if it moves out of the connector.
- A new attribute has a place on the guest's page already, and none in the venue's own data. The published file can carry fields beyond the standard ones, with their names per language (`field_types`), and the guest's page shows them on the item. But every field comes from one fixed list in the code (`packages/core/src/templates/venue-menu.ts`), and a write to a field outside it is refused, so a venue cannot add one today.
