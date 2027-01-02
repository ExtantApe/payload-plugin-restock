# Changelog

## 0.2.1 (2027-01-01)

- **Receiving checks every line before it writes anything.** A receipt with any refused line (too many packs, a missing lot number, a line that isn't on the order) now adds no stock at all, on databases with or without transactions.
- **Each receipt claims the order before it counts what's left.** When two receipts of the same order arrive at once, one is recorded and the other is refused with the new code `busy` (409), so stock is added once. The claim uses the order's `updatedAt`; a purchase orders collection with timestamps turned off receives as before, without the claim.
- **Without transactions, the order counts only the stock that was added.** If Kitting refuses or fails partway through a receipt, the stock already added stays and the order counts just those packs, so the rest can be received again. If the order was changed in the meantime, it keeps counting the whole receipt. With transactions, a refused receipt writes nothing.
- **Received counts and who placed an order are set only by Restock.** A create or update keeps each line's stored received count (0 for a new line) whatever was sent, and keeps `orderedAt` and `orderedBy` as recorded when the order was placed.

Also shipping in this release, from Unreleased, with no host action: the arrival buttons now read "Received: add supplies" and "Missing or damaged"; the README now describes the tracking hooks (`tracking.track` and `markDelivered`), notes how the PDF export behaves on serverless hosts, and says the suite also passed against Kitting 0.3.2. That docs entry was tested with `npm test` with Kitting 0.3.2 installed over the pinned 0.2.1 (70 passed) and the leak check; the PDF export on a serverless host wasn't tested.

What hosts need to do: nothing, unless code matches on error codes, in which case it may now see `busy` from receiving.

Tested: 77 tests (7 added in `test/receive-integrity.test.ts`, on a standalone MongoDB with Kitting 0.2.1), run one file at a time, plus `tsc --noEmit`, the build and the leak check. The 5 new tests for these fixes failed before the change and pass after. Kitting refusing a line is stood in for by a test hook on its movements collection. Not tested: two receipts at once on a MongoDB replica set, Postgres or SQLite (the claim relies on each adapter's conditional `updateOne`, reasoned from code only for MongoDB), Kitting's own access rules refusing a line (the test uses a stand-in hook), the count being put back after an order changed in the meantime, the REST endpoint and admin UI, and a real site.

- The arrival buttons now read "Received: add supplies" and "Missing or damaged".

- **Docs:** the README now describes the tracking hooks (`tracking.track` and `markDelivered`), notes how the PDF export behaves on serverless hosts, and says the suite also passed against Kitting 0.3.2. No code changed.

Tested: `npm test` with Kitting 0.3.2 installed over the pinned 0.2.1 (70 passed), and the leak check. Not tested: the PDF export on a serverless host, or its time and memory use there.

## 0.2.0 (2026-12-01)

**This is a security release. Update, then check three things: your `manage` access function still answers what you expect for writes, any code that reads Restock's old link error messages now sees the codes `notAvailable` and `lineItem`, and any code that calls `markDelivered` now passes the order.**

- **Restock's collections read access strictly.** Suppliers, supplier items, purchase orders and settings now grant only when `read` or `manage` answers exactly `true` or a well-formed query. A truthy answer such as `1` or `'yes'`, a malformed query, or a throw is a no, as it already was for the endpoints.
- **Writes are checked before they're saved.** On all four collections, the last `beforeChange` hook asks `manage` again for a signed-in person from `userSlug`. `true` allows the write. A query must match, in memory, the stored document with the submitted data's own plain values over it, and anything else is refused with a 403 before anything is written, with or without transactions. This applies to the Local API with `overrideAccess: true` too when it passes that person as `user`.
- **A query answer allows a create or update only for a signed-in person from `userSlug`.** With no user, a user from another auth collection, or `context.restockTrusted` set, an access-checked write needs `manage` to answer exactly `true`.
- **`manage` queries for writes use `equals`, `in`, `not_equals`, `not_in` and `exists`,** with `and` and `or`, on Restock's own top-level text, textarea, email, select, radio, number, checkbox and single-collection relationship or upload fields. A write checked against any other query is refused.
- **The write check converts nothing.** Values in the write and in the query must already be in the form the database stores: numbers as numbers, checkboxes as booleans, and IDs of the collection's ID type, spelled exactly as stored, of documents that exist. That includes IDs in `not_equals` and `not_in`. Anything else is refused.
- **Empty fields match as the database does.** An empty field matches `not_equals` and `exists: false`, and an empty relationship matches `not_in`. An empty plain field never matches `not_in`, and an empty string matches neither `exists` value.
- **A query answer is refused when values could change after the check:** when another collection `beforeChange` hook runs after Restock's; when any field, tab or block at any depth has its own `beforeChange` hook (Payload's row IDs aside), counting blocks used through `blockReferences` and, once the collection has a blocks field, every block in the config; when a rich text editor has `beforeChange` hooks; when a field type isn't one of Payload's built-in ones; or, for `not_equals` and `not_in` on text, when the MongoDB adapter has a `collation`.
- **Submitted data must be plain for a query answer.** A key named `__proto__`, `constructor`, `prototype`, `toJSON` or `toBSON` at any depth, a getter, a class instance, a Proxy, a function or a symbol key refuses the write. Only the data's own values are read.
- **A field named like something every JavaScript object has** (`constructor`, `toString` and the like) can't be used in a `manage` query for writes.
- **New: a start-up warning** for each of Restock's collections where a query answer from `manage` will always be refused, with the reason.
- **Startup no longer fails on blocks that hold themselves,** directly, through other blocks or through `blockReferences`. Each block is checked once. If the start-up warning can't be worked out at all, Restock logs one general warning and Payload starts anyway; writes it can't check are still refused.
- **One answer for what a person can't see.** A link to a supplier or item that doesn't exist and one on another site now get the same message, and an order line whose item is missing, on another site or from another supplier gets one message that names nothing from the item. Error codes changed with them: links now answer `notAvailable`, and every line refusal answers `lineItem`.
- **Marking a parcel delivered by hand looks only at the order named.** A tracking number that isn't on that order answers `not-found`, wherever else it is. `markDelivered` takes a new optional `order` to do the same.
- **Restock's own writes mark only their own copy of the request.** The request a host passes in keeps its context unchanged, so other writes on it are still checked.
- **New: `context.restockTrusted`**, exported as `RESTOCK_TRUSTED`. Set it to `true` on server code that overrides access and passes a person as `user`, when that code may write outside the person's sites. Server code that passes no user needs no change.
- **A query with a blank or missing value counts as no query.** That covers `undefined`, `null`, an empty or blank string, `NaN`, `{}` and `[]` as values (except `in: []`), lists holding any of those, an `exists` that isn't `true` or `false`, a blank field name, `AND` or `Or` in another case, and an empty `and` or `or`.
- **The drafting site check reads `manage` strictly**, like the other checks, and asks for the site by its ID: a string or a number.
- **The Console's cart list is refused only when `approve` answers no.** When it answers with a query, the list holds only the orders that query allows, so it's the same empty list on a site with none of them as on a site with no orders.

What hosts need to do: have `read`, `manage` and `approve` return exactly `true`, `false` or a query, and `false` for a person with no sites; keep `manage` queries to the operators and fields above, with every value in its stored form; add their own `beforeChange` hooks before Restock's, or answer `true` where a later hook, a hooked field or block, a rich text field with editor hooks or a custom field type is needed; keep `validate` functions from changing the data; send plain JSON data; read the start-up warnings; match on the new error codes if they matched on the old ones; with Kitting, limit Kitting's supplier access to the person's sites; and set `restockTrusted` only where server code that overrides access passes a person as `user`.

Tested: 70 tests, 33 of them added with the write check, the build and the leak check, on MongoDB as a replica set and as a standalone server, through the Local API, REST and Restock's endpoints. One of them writes a table of values and query operands, in their stored form and spelled otherwise, through Payload on create and update, and confirms MongoDB matches every write the check allowed. Others send raw request bodies through Payload's REST route, walk a table of field, tab, block and editor declarations, and give the same answer for missing, other-site and other-supplier links. Each new check was also changed by hand to confirm a test fails without it. A GraphQL update was tried once in review and refused; the suite doesn't cover GraphQL. Not tested: a real host's access functions, Postgres or SQLite (the SQL rules are reasoned from Payload's adapter code), a real MongoDB collation (the test sets the adapter setting only), localized collections, drafts beyond one collection's create, update and publish, a self-holding block on a database adapter that accepts one (Payload 3.92 with MongoDB refuses most of these configs before Restock's start-up work runs, so that path is tested with Restock's start-up work called directly; a block that only `config.blocks` lists does start, and was tried once in review), a real Lexical editor, the admin UI, and a real site. Kitting's own suppliers collection keeps Kitting's access rules and isn't covered by these checks.

## 0.1.3 (2026-11-26)

- **`notify.canSend` must answer exactly `true` to send.** A truthy answer such as `'yes'` or `1` used to send the arrival email; now it counts as email off.

- **Fix: finds that can run inside a transaction no longer paginate.** A paginated find makes Payload's Mongo adapter send the find and its count together on the request's session. When that is the first query in a transaction, the two race to start it and one can fail with `NoSuchTransaction`. These finds only use the rows, so they now pass `pagination: false`; any limit still applies. Lists that page for people are unchanged.

Tested: 27 tests (1 new, for `canSend`) and the build. Not tested: the transaction race itself, which isn't reproduced here, and a real site.

## 0.1.2 (2026-11-11)

- **`arrived` says which site each order belongs to.** The function Restock puts on `config.custom.restock` for other plugins now returns `scope` with each order: the order's site, the ID in `scopeField`, or `null` when Restock runs without one. Kitting uses it to show its "Arrived, please confirm" line to staff who manage only some sites, with only those sites' deliveries. The other fields are unchanged, so callers that ignore `scope` work as before. The contract is in [docs/contracts/kitting-restock.md](docs/contracts/kitting-restock.md).

Tested: 26 tests (1 extended). Not tested: Kitting's Today line in a real admin with both plugins installed.
