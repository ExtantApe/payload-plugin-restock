# Decisions

Dated decisions for this repo, newest last.

- 2026-11-09: created from the standard repo starter kit.

## 2026-11-09 (owner)

- Name: **Restock** (`payload-plugin-restock`, `@extantape/payload-plugin-restock`). It was first drafted as "purchasing".
- Supply ordering is semi-automatic: the plugin decides what to buy and how much, and a person checks it and makes the purchase. It never buys anything and never stores vendor credentials.
- **Tier 1 now, in this plugin:** suppliers, supplier items, purchase lists drafted from stock levels, outputs (copy for a supplier's quick-order page, CSV, a purchase-order email draft that's never sent without a person, product links) and receiving.
- **Tier 2 later:** filling a vendor's cart is a console app's job, in the owner's own signed-in browser, stopping at the cart, and only for vendors whose terms allow automated access. This plugin only gives it the approved orders and records "cart filled" or "cart failed".
- **Each works alone:** Restock without Kitting, Kitting without Restock, and neither needs the Console. Contract: `docs/contracts/kitting-restock.md` (crossing `kitting-restock`).
- Private until the owner says otherwise. The owner publishes the first npm version.

## 2026-11-09 (made while building; the owner can change them)

- **One supplier list.** With Kitting (or any app that already has `suppliers`), Restock adds its ordering fields to that collection instead of keeping a second list.
- **Status changes by hand:** draft ↔ approved → ordered, and cancelled from anything not yet received. Approving and marking as ordered need `approve` access. Receiving and the cart status change only through Restock's own functions.
- **Order numbers** are PO-0001, PO-0002 and so on per site, after the highest so far, with a unique index per site.
- **LICENSE:** none while the repo is private (2026-11-09, following the rule for private repos). It becomes MIT at the public step.

## 2026-11-09: what the suppliers' own pages say (read by a session, not checked by the owner)

- **ULINE** (uline.com/QuickOrder, "Catalog Quick Order"): it takes model numbers and unit quantities, with the model number and quantity separated by a space or a comma, for example `H-101, 25`, one per line. There's also a "Paste Items Page". Its cart holds at most 95 items. No file upload was found. So Restock's "Copy for Quick Order" for ULINE is `MODEL, QTY` lines, with a warning past 95 lines.
- **Zymo Research**: its Quick Order page is search-based, one item at a time, with no paste format and no upload found. So for Zymo, Restock gives product links, a CSV and an email draft.
- **Terms on automated access:** none was found in either site's web terms that were read. Not read yet: ULINE's full terms PDF and robots.txt, and Zymo's Terms of Purchase. This matters only for Tier 2 (the Console), and is checked fully before anything is handed to it.

## 2026-11-09: suppliers' terms on automated access (step 6, read by a session; for the owner to decide)

Read from the suppliers' own pages on 2026-11-09. A session's reading, not legal advice.

- **ULINE.**
  - Its full terms (the PDF linked from uline.com/Terms, "Use restrictions") say you may not scrape, extract, download or copy the site's contents "using automated tools, including … bots", without ULINE's written consent.
  - Its robots.txt doesn't block /QuickOrder or /Cart for crawlers, but it blocks the checkout steps (/Ordering/Step1… to Step5…).
  - Its site also offers procurement **punchout** (Ariba), its sanctioned route for system-to-system ordering.
  - **Reading:** a bot filling ULINE's cart isn't clearly allowed. By the owner's rule ("only for a vendor whose terms allow automated access", and "if a safety check can't reach a decision, the answer is no"), Tier 2 stays off for ULINE unless ULINE gives written consent or a punchout account is set up.
  - Tier 1 (a person pastes Restock's quick-order lines into ULINE's page) involves no automation, and stays.
- **Zymo Research.**
  - Its website terms and terms of purchase say nothing about automated access.
  - Its robots.txt (a Shopify store) disallows /cart, /checkout, /orders and /account for all agents.
  - Its How to Order page supports ordering **by email to its orders address**. It lists the fields to include: PO number, billing and shipping addresses, the attention line, a contact name and phone, catalog number, product name, size and quantity, and the customer type.
  - **Reading:** the robots.txt asks automated agents to stay out of the cart and checkout, so treat Tier 2 as refused for Zymo. The email PO is its sanctioned route, and Restock's email draft fits it, once the supplier's ordering notes hold the billing and shipping details and contact.
- **So, for now:** nothing is handed to the Console for either supplier. The owner may ask ULINE for written consent or a punchout account, and Zymo whether automated cart filling is acceptable. Until then, both stay on Tier 1.

## 2026-11-09 (owner): Tier 2 decided

Ordering stays on **copy/paste and email**. There's no cart automation for ULINE or Zymo, and nothing to ask either supplier. The Console's cart API stays in place: it's harmless, changes nothing but its own status, and is ready if this ever changes. One PDF renderer, with no separate printable HTML view (same day).

## 2026-11-09: MIT, ready for the public step

Restock is a general Payload plugin, so it's licensed MIT like the others, now `Copyright (c) 2026 EXTANT APE`. This replaces the "no license while private" entry above. The repo is still private: making it public, the first npm publish and npm trust are the owner's steps.

- `LICENSE` is back, `package.json` says `"license": "MIT"`, and the npm package includes `LICENSE`.
- Added the standard `release.yml` (stage on npm by trusted publishing; the owner approves with 2FA) and `RELEASING.md`, copied from Kitting.
- Kitting is an optional peer from `>=0.1.0`, not `>=0.2.0`. The tests run against Kitting 0.1.0 from npm, and drafting falls back to its below-level list when `restockNeeds` (0.2) isn't there. Kitting 0.2 adds `restockNeeds` and the arrivals on its Today line.
- The first-public-push audit is in `docs/first-public-push-audit.md`.

## 2026-11-10: standing rules from the owner

- Build it right: agnostic plugins with optional adapters, best architecture first. This repo depends on no other plugin from this set: Kitting is an optional peer, reached only through a guarded dynamic import in `draft.ts`, and Restock runs without it (tested).
- This repo is public, with limits on CI minutes.
- No plugin-family tags yet. None are in `package.json` keywords.
- 2026-11-13: moved to the ExtantApe GitHub organization and the `@extantape` npm scope at the same version. EXTANT APE owns its reusable tools and licenses them to the platform. The earlier package name is deprecated with a pointer here, and GitHub redirects the old repository address.

## 2026-12-01: the write check answers only what it can be sure of (made while building; the owner can change it)

- **The database's answer is the standard.** A query answer allows a write only when the database, running the same query on the saved document, would match it. Where the in-memory check can't be sure of that, it refuses, and the host can answer `true` instead.
- **Stored form only.** The check converts nothing. Values and operands must already be in the form the database stores, and IDs must be ones the database has, spelled as stored, in negative operators too. Refusing other spellings is simpler and safer than copying each adapter's conversions.
- **Empty fields follow the databases.** `not_equals` and `exists: false` match an empty field, and `not_in` matches an empty relationship. Where MongoDB and SQL disagree (`not_in` on an empty plain field, `exists` on an empty string or a list), the check refuses.
- **No later changes.** Restock's hook must be the collection's last `beforeChange` hook, and no field may have its own `beforeChange` hook other than Payload's row IDs, or query answers are refused. A MongoDB `collation` refuses negative text compares.
- **Checked before the write, not after.** A recheck after the write was considered and not used: a caller's own transaction could catch the error and keep the write.
- **Restock's own writes** run on a copy of the request with its own context, so the caller's request is never marked as Restock's.

## 2026-12-01, later: the write check reads only plain data, and one answer for what a person can't see (made while building; the owner can change it)

This entry replaces the "No later changes" line above, which was too narrow. The earlier entry stays as it was written.

- **The document checked** is the stored document with the submitted data's own plain values over it, read only for the fields a query can name. Data that isn't plain JSON (special keys such as `__proto__`, getters, class instances, Proxies, functions, symbol keys) refuses a query answer.
- **No later changes, at any depth.** Restock's hook must be the collection's last `beforeChange` hook. A query answer is refused when any field, tab or block has its own `beforeChange` hook (Payload's row IDs aside), counting blocks reached through `blockReferences` and, once the collection has any blocks field, every block in the config; when a rich text editor has `beforeChange` hooks; and when a field type isn't one of Payload's built-in ones. Anything the walk can't read counts as a hook. A `validate` function that changes data can't be detected, so keeping `validate` read-only is a host rule.
- **A start-up warning** names each of Restock's collections where a query answer can never allow a person's write, and why, so a host finds out at start-up instead of on the first refused save.
- **Field names that every JavaScript object has** (`constructor`, `toString` and the like) can't be used in write queries.
- **One answer for what a person can't see.** A link to a supplier or item that is missing or on another site gets one message, and an order line whose item is missing, on another site or from another supplier gets one message that names nothing from the item.
- **Marking delivered by hand looks only at the named order,** and answers `not-found` for a number that isn't on it. `markDelivered` takes an optional `order` for the same.
- **Considered and not built:** checking the final data inside the database adapter's `create` and `updateOne`, just before the write. It would make the check independent of hooks, but it means wrapping the adapter, which is invasive and adapter-specific. It stays an option if the hook rules above prove too limiting.

## 2026-12-01, last: startup never fails on Restock's warning (made while building; the owner can change it)

- **Each block is checked once.** A block that holds itself, directly, through other blocks or through `blockReferences`, is read once, and blocks are told apart by the block itself, so two different blocks sharing a slug are both read.
- **The start-up warning is advice.** If it can't be worked out, Restock logs one general warning and Payload starts. The write check still refuses what it can't read.
