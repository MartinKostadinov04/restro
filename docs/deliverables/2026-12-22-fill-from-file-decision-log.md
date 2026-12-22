# Decision log: filling in a menu from a file (D208)

Made by: the menu design lead (Opus), 2026-12-22. Martin was asked in the lead's chat, which passed the answers on word for word. The design had been approved as a whole ("Yes, build it") before any of these questions was put to Martin; they were asked after Martin noticed ("i didnt get any grilling").

Only D-numbers bind; this log is the index to them. Statuses: firm, later, on request, out, open.

## 1. What Martin decided

| # | Decision | Why | Status | Recorded in |
|---|---|---|---|---|
| 1.1 | Fill in the items a menu already has from a file. | "Yes, build it", to the combined design. | firm | D208 |
| 1.2 | **Who may use it:** whoever may edit the menu, with no rule of its own. | Asked whether it stays with owners and admins, with a manager who has the texts ready while the owner is away as the example: "its a permission to edit the menu and that should fall inside". | firm | D208 |
| 1.3 | **What is what is a step of its own,** for the pictures and for every other field: Restro suggests, the person moves what is wrong, and one item of the menu beside it shows the result. | Asked only about pictures without a list; the answer is wider: "suggestions and reordering should be a step, both for pictures and the rest of the attributes with a menu item as an exmple on the side". | firm | D208 |
| 1.4 | **The person chooses which items are filled in.** This replaces one "Also replace what is already there" for the whole file. | "no clue what do yoy mean by this - but yes you should be able to choose which items from your menu do you want to be enriched". | firm | D208 |
| 1.5 | **Publishing takes the last save,** as in the Design tab: no block, and no "Publish without them" button. This replaces the lead's recommendation that publishing waits. | "publishing works with the last save every time - treat it with the same logic as what you have for the designer". | firm | D208 |
| 1.6 | **The page is the sketch:** three steps, choosing from a list, the example beside it, a tick per item. | Asked "After trying the sketch: is this how you want the matching to work?": "Yes, like this". | firm | D208 |
| 1.7 | An item that would lose something it has starts unticked, and an unticked item does not get its new picture either. | The lead pointed out the picture and suggested unticking only the replaced text. The answer was to the sketch as drawn. | firm | D208 |
| 1.8 | **A person may bring an Excel file (.xlsx),** read with one new library, `read-excel-file`. | Asked "may we add this library, and shall I start the questions for the Menu permissions?", after hearing that it is small and free, reads the file on the person's own computer, is never loaded by guests, cannot open old .xls files and had not been tried yet: "Yes to both". | firm | D208, #1222 |
| 1.9 | Dragging a picture onto an item. | Choosing from a list is enough for now, and works on a phone. | later | D208 |

## 2. What the lead decided

Not Martin's words; reported to Martin rather than asked.

| # | Decision | Why | Status | Recorded in |
|---|---|---|---|---|
| 2.1 | Save waits until the pictures of the ticked items are ready, and an item whose picture is not ready is not written. | It is what makes 1.5 safe: the last save never holds an item without its picture. | firm | D208, #1221, #1224 |
| 2.2 | A similar name is suggested when it fits exactly one item. This replaces "never a near match". | A person now sees every match before it counts. | firm | D208, #1222 |
| 2.3 | A row whose code and name disagree, or two rows for one item, wait for a choice. | Sorting one column alone in Excel moves every code onto a wrong row. | firm | D208, #1220 |
| 2.4 | Long lists show what waits for a choice first, then 20 rows with "Show all", and the item list can be searched. | The sketch has seven rows; a real list has hundreds. | firm | #1223 |

## 3. Decided elsewhere

"Edit the menu" as a permission an owner can give a manager: Martin wants it as a group that opens into single permissions for the composer and the designer. It is a feature of its own, with its own questions and log. Row 1.2 makes this feature follow it.
