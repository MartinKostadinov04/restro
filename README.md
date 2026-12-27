# Restro

Restro is the digital layer for hospitality venues: nightclubs first (starting in Bulgaria), then restaurants, hotels and more **(not finalized)**. Guests use their own phone, with no app to install and no account. Staff work from a browser, and each venue switches on the parts it needs.

**Where it stands:** built and being tried on a staging server. No venue runs it in production yet. **(not finalized)** marks what is still being built, runs only against a simulator or a test account, or waits on a decision or an outside answer.

```mermaid
flowchart TB
  guest([Guest's phone])
  staff([Staff and owner])
  subgraph areas[Three areas]
    menu[QR menu, ordering and billing]
    songs[DJ song requests]
    book[Reservation management]
  end
  base[Shared base: venue setup, tables and QR codes, design, staff access, payments, alerts]
  guest --> areas
  staff --> areas
  areas --> base
```

Every venue has the menu. Ordering, reservations and song requests are modules, switched on per venue.

## 1. QR menu, ordering and billing

A guest scans the table's code, reads the menu in Bulgarian or English, orders, calls a waiter and pays from the phone.

| Component | What it does |
|---|---|
| Menu sources | The menu is read from the venue's POS, or typed in by hand |
| Studio | Arranges the menu (sections, names, photos, translations) and styles it |
| Guest page | The menu a guest opens, drawn in the venue's design |
| Publishing | Turns the menu into the copy that phones read |
| Table manager | The venue's tables and the QR code of each |
| Ordering | The table's shared order, sent onto the table's bill |
| Paying | The table's bill, paid by card from the phone |
| Tonight | The staff's live screen: tables, orders, waiter calls, sold out and alerts |

```mermaid
flowchart LR
  pos[(Venue's POS)] -- menu --> restro[Restro]
  hand[Typed by hand] --> restro
  restro -- publish --> copy[Published menu files]
  copy --> phone([Guest's phone])
  phone -- order --> restro
  restro -- order onto the bill --> pos
  phone -- card --> pay[Payment provider]
```

### How it works
- **One model for every source.** A POS menu and a hand-typed one are turned into the same Restro menu. On a POS venue the POS stays the master of items and prices; the owner adds presentation on top: hide, rename, reorder, add photos.
- **Phones read a published copy.** Publishing writes fixed files to a content network. Changes from the POS publish automatically by default, and hand edits go out on **Publish**. Sold-out items travel in a small file of their own.
- **Ordering works like a waiter.** Everyone at a table shares one order. Restro prices it on the server and a background worker adds it to the table's bill in the POS. The phone shows "sent" only once that is confirmed. If the POS does not answer, Restro reads the bill back to find out, and never sends it twice blindly.
- **Only guests at the table order.** Staff open the table for phones, and the venue can require a location check.
- **Ordering needs a POS.** A venue with a hand-typed menu has no ordering or paying from the table; it can still use reservations and song requests.
- **Paying.** The guest pays all or part of the bill, with an optional tip, or several guests split the amount. The card is first held, the payment is recorded on the bill in the POS, and only then is the money taken. The venue is the merchant; Restro never holds money.

### Design
A venue starts from a ready-made **Style** (Basic, Editorial, Soft, Classic or Club) and adjusts colours, logo, fonts and layout in the Studio, with a live preview. The design changes how the menu looks, never what it says: items, prices and allergens cannot be hidden by it.

### Connectors
A **connector** is the one piece that speaks a particular outside system's language, so the rest of Restro stays the same whichever system a venue uses.

| Connector | Used for | State |
|---|---|---|
| barsy (POS) | Reading the menu | Built |
| barsy (POS) | Orders and payments onto its bills | **(not finalized)** |
| Other POS systems | Menu, orders and payments | **(not finalized)** |
| Simulated POS | Trying ordering and paying without a real POS | Built, for testing |
| Stripe (payments) | Card payments, Apple Pay and Google Pay | Test mode only; live **(not finalized)** |

Official fiscal receipts and the legal texts guests see are **(not finalized)**.

## 2. DJ song requests

A guest asks the DJ for a song from the venue's menu, and the whole room can follow the queue.

| Component | What it does |
|---|---|
| Song search | The guest finds the song |
| Request queue | The night's requests, in the order they reach the DJ |
| Greetings | A message with or without a song, approved by the DJ first |
| DJ screen | Opens and closes requests, marks songs played or not played |
| Song payments | The card hold behind each paid request |

```mermaid
flowchart LR
  ask[Guest asks] --> hold[Card held] --> queue[Request queue] --> dj{DJ}
  dj -- played --> take[Money taken]
  dj -- not played, or time ran out --> release[Hold released]
```

### How it works
- **One price, set by the venue.** Nobody sees amounts and nobody can outbid. Others who want the same song ask for it too, and it moves up.
- **Order.** Paid requests come before free ones. Paid songs are ordered by the money held for them, free songs by how many guests asked, and ties by who asked first.
- **The DJ's few.** The next few requests (three by default) are with the DJ, who plays them in any order.
- **Money only for a played song.** A song that is not played costs nothing: the hold is released, so there is nothing to refund.
- **Free requests** are **(not finalized)**.

### Design
The way in is the venue's own menu, so there is no separate app or code to scan.

### Connectors
| Connector | Used for | State |
|---|---|---|
| YouTube | Song search | Built |
| Stripe | Card holds | Test mode only; live **(not finalized)** |

No POS is involved: a song request has no table and no bill.

## 3. Reservation management

Guests book online; staff run the night on the floor plan.

| Component | What it does |
|---|---|
| Floor plan editor | The venue draws its floors and spots (table, booth, stool, standing place) |
| Booking page | A public page where guests request or book a spot |
| Night view | Arrivals, walk-ins, waiting list, blocked spots, linked tables |
| Guest list | The venue's own record of its guests |
| Prepayments | Money taken in advance to hold a booking **(not finalized)** |
| Emails | A message to the guest on every change |

```mermaid
flowchart LR
  guest([Guest]) --> page[Booking page] --> res[Reservation]
  staff([Hostess]) --> night[Night view] --> res
  res --> plan[Floor plan]
  res --> mail[Email to the guest]
```

### How it works
- **A reservation holds a spot** for one night from a given hour. A request made online waits for staff to confirm or decline it.
- **The floor plan belongs to reservations** and never touches the POS. A spot can be linked to the table codes that belong to it.
- **The venue owns its guest data**, and a guest's details can be erased on request.
- **Prepayment** goes to the venue's own payment account. It is not switched on for a live venue until the accounting and legal points are answered **(not finalized)**.

### Design
The venue draws its own floor plan, and the booking page wears the venue's Style.

### Connectors
| Connector | Used for | State |
|---|---|---|
| Resend (email) | Guest messages | Built |
| Stripe | Prepayments | Test mode only; live **(not finalized)** |

## Shared by all three

| Component | What it does |
|---|---|
| Venue setup | Organisations, venues, and which modules are on |
| Staff access | Accounts and roles for managers; a PIN on a shared device for staff |
| Payments | The venue connects its own account at the payment provider |
| Alerts | Phone notifications and a Telegram group when something needs a person |
| Own web address for a venue | **(not finalized)** |

## Stack

| Layer | Technology |
|---|---|
| Language and runtime | TypeScript, Node.js 24 |
| Web app (guest and venue screens) | Next.js 16, React 19 |
| Interface | Tailwind CSS, shadcn/ui, next-intl (Bulgarian and English) |
| Background worker | A separate Node.js process with a pg-boss job queue |
| Database | PostgreSQL 17 (staging runs its own; production is to use Supabase), Drizzle ORM |
| Sign-in | Better Auth |
| Files and published menus | Cloudflare R2 and CDN (staging serves them from its own server) |
| Images | sharp |
| Payments | Stripe |
| Email | Resend |
| Validation and tests | Zod, Vitest, fast-check, Playwright |
| Hosting | Staging on Coolify; production **(not finalized)** |
| Error monitoring | Sentry **(not finalized)** |

Two processes share one database: the **web app** serves guests and staff, and the **worker** is the only part that talks to a POS or a payment provider.

## How we build

AI agents write the code; the product owner decides what it does. Each new request is first sorted (question, decision, feature, change, bug) by a procedure called **Restro flow**, and work that changes code starts from an approved plan. Every binding choice is a numbered file in the [decision index](docs/decisions.md), with a decision log behind it that keeps the reasons.

## Read more
- [Glossary](GLOSSARY.md): what each term means
- [Data architecture](docs/architecture/data-architecture.md) and [stack](docs/architecture/stack.md)
- [Running it locally](docs/guides/local-development.md)

## Rights
Proprietary. All rights reserved.
