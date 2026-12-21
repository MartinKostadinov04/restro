# Reservations v1: the full feature list

Reservations area chat, 12-21. This is everything the Reservations module does in `staging` today. It is built from the two specs (part 1, the staff tool, #321; part 2, the booking page and prepayments, #322) and their closed tickets, checked against the code in `packages/core/src/service/reservations/`, `apps/web/src/reservations/` and the booking page. Where the build moved away from a spec's first wording, this file follows the build.

Reservations is a module a venue switches on (D155). It lives in the platform layer: a reservation never reaches a POS (D134). Every write goes through `applyService`, and every one is recorded in the Log.

## 1. The night's list (Venue › Reservations)

- **Three views** sit in one tab bar: the night's list, the floor plan and Guests. The screen opens on the list.
- **One night at a time.** A night runs from the venue's opening hour to the end of its service day. You can step to any night, past or future.
- **Sorted by arrival time.** Each row shows the time, name, party size, spots, status and notes, plus the prepayment state where there is one.
- **Filter chips:** All, Late, Requested, Prepayment wanted (a pending or lapsed prepayment), then one chip per status. A chip with nothing behind it is hidden. The counts leave out cancelled reservations.
- **The reservation sheet.** A tap on a row opens the full reservation: its details, its history from the Log, and the actions the person's role allows.
- **Past nights are read-only** by default. A venue can switch on editing past nights; it then needs its own permission (D135).
- **Copy** a reservation to another night.

## 2. Statuses

Nine statuses (D135). The Glossary defines each term.

| Status | Meaning |
|---|---|
| Requested | Asked for on the booking page, not yet answered |
| Reserved | Booked: the spots are held for the party |
| Waiting | A walk-in on the waiting list, holding no spot yet |
| Seated | At the table |
| Finished | Came and left |
| No-show | Booked and never came |
| Cancelled | Called off by the guest or the venue |
| Not seated | Still on the waiting list when the night ended; never a no-show |
| Declined | An online request the venue said no to, by staff or by the night's end |

Only the allowed moves between statuses are accepted. An arrival can be undone, and so can a put-back.

## 3. The floor plan

- **The venue draws its own room** under Settings › Reservations › Floor plan. A spot has a name, a kind, a shape, a place, a seat count and an optional Table, and a Table belongs to an Area.
- **Spot kinds belong to the venue.** A new plan starts with a starter set of kinds. A kind still in use cannot be removed.
- **Shapes come from a checked folder** of shapes. Geometry is checked before it is saved.
- **Scenery:** walls, sofas, columns and labels can be drawn as geometry nobody can book (#981).
- **Editing saves at once, with Undo.** You can drag, use the keyboard or open a spot's sheet. Removing a spot that bookings still hold first says how many bookings would lose it.
- **On the night,** the plan shows each spot's state (free, reserved, seated, blocked). A tap acts on that spot: seat, give a spot to a waiting party, or block.
- **Zoom and labels** fit phones and tablets.
- **Read-only for roles without the settings permission:** they see the plan but nothing moves.
- **A past night's plan** can be viewed for one month.
- **QR codes are made only for Tables,** never for spots without one.

## 4. Taking and changing a booking

- **Create** a booking: name (required), phone (required by default; a venue can switch that off), email, party size, time, spots, notes.
- **The turn time** is one value per spot. It sets how long the spot is held and the shortest gap before the next booking on it. With no turn time set, bookings are refused until an owner sets one.
- **Overlapping bookings are refused** for the same spot.
- **Bookings are refused on closed dates and outside service hours.** Service hours come from the venue's Hours. One-off closed dates are set in Settings › Reservations.
- **Edit** a booking's details. **Cancel** it, which emails the guest when there is an email address.
- **Delete** and **Restore.** Deleting another person's booking needs the manage permission.
- **Blocks** take a spot out of use with a reason. A block is a reservation on that spot and lasts until someone removes it or its dates pass (D137).
- **The pay rule** per reservation: what the party must do before ordering. The options are the venue's own rule, everything on the bill, or pay first (D136).

## 5. The door: arrivals, walk-ins and the waiting list

- **Arrived / Seated in one tap.** Seating a party opens their Table's code, so the guests can order from their phones (D137).
- **The same-guests question.** If the Table still has an open bill from an earlier party, staff are asked whether these are the same guests, and are warned about the open bill.
- **Change the guest count** of a party that is already there.
- **Walk-ins** are seated with no name needed.
- **The waiting list** is run by hand (D137). Staff add a party, reorder the list and give a spot when one frees. Nothing on it is automated.
- **Change tables:** move a party to other spots, swap two parties, or free the tables. Moving the bill is left to staff in the POS.
- **Linked groups** (D160, D139): a party on several Tables shares one group bill on the phone (#319).
- **Finished** and **No-show.**

## 6. Ending the night

- **Each night ends at the closing hour.** A reservation that is still open is closed as follows (D138):
  - a seated party becomes Finished;
  - a booking where nobody came becomes No-show;
  - a party still waiting becomes Not seated;
  - an unanswered request becomes Declined, and the guest is told.
- **The admin's early end** shows a preview first, and warns when bills are still open.
- **Guests with an open bill can keep paying** after the night is closed.
- **The closed night is stored.** A reservation the night's end closed can be **put back** one at a time.

## 7. Guests and regulars

- **The guest record:** name, phone, email, a note, and this venue's own counts of visits and no-shows. It is keyed by phone.
- **Suggest while typing.** From the third letter, the venue's regulars are suggested.
- **A shared venue list,** plus a **private list per manager** (on by default; a venue can switch it off).
- **The Guests view** lists the venue's guests.
- **Erasing a guest** on request (D140) removes their details but keeps their past reservations. The Log never holds a guest's contact details.

## 8. Permissions and PINs

- **Eight reservation permissions** (D141):
  - `reservations.tonight`: the night's work;
  - `reservations.manage`: delete another person's booking, restore, put back;
  - `reservations.pay_rule`;
  - `reservations.block`;
  - `reservations.edit_past`;
  - `reservations.end_night`;
  - `settings.reservations`;
  - `settings.guests`.
- **Default roles:** staff run tonight's reservations, and a manager holds more. There is no reservations-only account.
- **A shared device works by PIN.** A remembered-device session asks for a person's four-digit PIN before any action the venue placed behind it. By default:
  - a tap that only says where people sit tonight is one tap;
  - writing the booking book, money, a guest's details or ending the night needs the PIN.

  A venue can move each of the 17 actions.
- **The settings permissions cannot be reached by PIN:** they always need the person's own sign-in.

## 9. The booking page (for guests)

- **A hosted page** at `/book/<organisation>/<venue>`. It is drawn in the venue's Style, in every language the venue has. It reads published files and one availability endpoint, never the database.
- **Off by default.** An owner switches online booking on.
- **What a guest may do** is the venue's choice:
  - ask for a night only (the default);
  - choose an Area;
  - pick their own spot.
- **Auto-confirm** applies only when the guest picked their own spot. Otherwise a request arrives as Requested.
- **Confirm or Decline** a request. Confirming gives it its spots.
- **The guest's own link** lets them see or cancel their booking without an account. The link carries a private token.
- **Bot protection** (Turnstile), limits per network address, and oversize requests refused.
- **The venue's own websites** may show the page in a frame: up to three `https://` addresses (#609, #581).
- **The venue's privacy notice** is linked from the page (#1136).

## 10. Emails to guests

One sender. The emails are queued inside the same write that caused them, so an email goes out only if that change was saved. They are:

- request received, with the guest's link;
- confirmed;
- declined;
- cancelled;
- prepayment taken;
- prepayment released;
- the payment link for a prepayment.

None of these emails is a receipt.

## 11. Prepayments and money

- **Off by default, and gated off in production** until the venue's accountant has answered (the law and accounting questions issue, #52). Under the gate, the venue sets:
  - prepayment on or off, and the amount, in minor units (rule 8);
  - its own prepayment wording and refund wording, per language, shown before the guest pays.
- **The life of a prepayment:** none, pending, held, taken, released, lapsed. It is held on the guest's card, taken at Confirm, and released at Decline or cancel. It goes to the venue's own payment account (D136).
- **Pending prepayments:**
  - a warning 48 hours before the night;
  - a hold that lapsed shows as wanted;
  - staff can send a **payment link**, which asks whether the guest wants a receipt by email;
  - staff can record **cash, card or bank transfer by hand**, also on a closed booking whose hold lapsed.
- **The money record:**
  - at cancel or delete, staff are asked what happens to the money: kept, to give back, or given back;
  - refunds are recorded, with a to-do to reverse the sale at the till;
  - a not-served line paid partly by card and partly from the prepayment can be refunded (#683).
- **Card disputes** on a prepayment are recorded and raise an alert. So does a failed capture. A stuck prepayment can be closed as unresolved, with its own alert.
- **The night's money report** includes prepayments and disputes.
- **The receipt (D175):** the POS issues it when the money is taken, where the POS supports that. Otherwise the till shows a to-do, and staff type the receipt number back into Restro.
- **The prepaid credit reserve (D180):** the app never lets a party pay twice. A party with a prepayment who tries to pay in the app is told to ask their waiter for the bill.
- **Automatic deduction (D181):** where the venue chooses and its POS supports it, "Prepaid at booking −{amount}" comes off the bill when guests pay in the app.

## 12. Data and privacy

- A venue purge removes its reservation data and its booking file.
- An archived staff member's name comes off bookings after 18 months (D186).
- No personal data goes in logs or URLs, apart from the guest link's own token.

## 13. Not in v1

- A general-purpose floor-plan editor. The plan editor is spot-based, with checked shapes.
- Minimum spend, importing bookings, SMS, and the guest's name on the phone.
- Prepayments at a live venue. This stays closed until the accountant answers the law and accounting questions issue (#52). The Settings screen warns that an online prepayment may need to be declared to the tax authority (НАП).
- A receipt issued by a real POS. Only the simulated POS supports it today, so the till to-do is the real path until the POS vendor answers.
- Automatic calls from the waiting list: staff call by hand.
