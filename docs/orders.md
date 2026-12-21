# How the order pages work

Two pages inside Shopify admin let staff take cash-on-delivery orders that come
in by WhatsApp, phone, social media or in person, and follow them afterwards.

- **Create order** (`/orders/create`): build the order, review it, create it.
- **Orders** (`/orders`): every order made by this app, with live status.

## The one idea to understand first

**The pages talk to Shopify directly from the browser. There is no app backend
for orders.** App Bridge (Shopify's script loaded in `index.html`) lets the page
call the Shopify Admin API with the logged-in staff member's access. This is
switched on in `shopify.app.toml`:

```toml
[access.admin]
direct_api_mode = "online"              # requests run as the staff member
embedded_app_direct_api_access = true   # allow it from the app's page
```

So Shopify is the only place orders, products, discounts and rates live. The
app stores nothing about orders. (Laravel only serves the page and handles
installing the app; it has no order code.)

The merchant's own Shopify settings drive everything, so the app works the same
for any store:

| What | Comes from the merchant's Shopify settings |
|---|---|
| Countries in the form | Only the countries the store ships to |
| Governorate / state list | Shopify's official regions for that country |
| Shipping price | The store's shipping rates for that address |
| Discounts | Discount codes and automatic discounts from **Discounts** |
| Tax | The store's tax settings |
| Currency | The store's currency |

## Where the code is

```
web/frontend/
  components/orders/
    shopify.js        The only place requests are sent (Shopify Admin API + address service)
    api.js            Every Shopify operation the pages use, one function each
    logic.js          Pure rules: validation, formatting, statuses, list search (no requests)
    shared.jsx        Small UI pieces (error banner, status badge)
    create/           Parts of the Create order page
      ProductsCard.jsx, QuantityStepper.jsx, CustomerCard.jsx, SummaryCard.jsx, ReviewModal.jsx
  pages/orders/
    create.jsx        Create order page: holds the form and runs the steps below
    index.jsx         Orders page
  tests/              npm test: rules + every Shopify call, with Shopify faked
```

## Every request the app makes

All Admin API calls go to `shopify:admin/api/graphql.json` (App Bridge sends
them to Shopify). The only other request is to Shopify's public address service.

| # | Function (`api.js` / `shopify.js`) | Shopify operation | When | Saves anything? |
|---|---|---|---|---|
| 1 | `loadStore` | `shop { currencyCode shipsToCountries }`, `paymentTermsTemplates` | Create order page opens | No |
| 2 | `addressRules` | Address service `country(…)` → regions, labels | A country is selected (cached) | No |
| 3 | `searchCustomers` | `customers(query)` | Typing in customer search (after a short pause) | No |
| 4 | — (App Bridge) | Product picker | "Browse" or typing in product search | No |
| 5 | `priceOrder` | `draftOrderCalculate` | Products, address, discounts or shipping change (after 0.4 s) | **No**, preview only |
| 6 | `createOrder` | find draft → `draftOrderCreate` → `draftOrderComplete` → `metafieldsSet` → `tagsRemove` → `paymentTermsDelete` | "Create order" in the review | **Yes**, creates the order |
| 7 | `checkSubmission` | `draftOrder(id)` or `draftOrders(tag)` (→ `draftOrderComplete` → tidy) | "Check status" after an interruption | Only finishes this submission's draft |
| — | `ensureSourceField` | `metafieldDefinition` (→ `metafieldDefinitionCreate`) | First tidy or list of a visit | Creates the hidden field once per store |
| 8 | `listOrders` | `metafieldDefinition` check (once), then `orders(query)` or `draftOrders(query)` | Orders page opens, filters, paging | No |

`createOrder` may also call `draftOrderDelete` (see step 6 below).

## Create order, step by step

```
open page ─► 1 load store settings ─► fill the form ─► 5 Shopify prices it (live)
                                            │
                       "Review order" ──► check the form ──► review dialog
                                                                │
                                   "Create order" ──► 5 price again ──► 6 create
                                                                          │
                                         success ─► toast + go to Orders  │
                                         Shopify refused ─► show reason   │
                                         connection lost ─► lock + "Check status" (7)
```

1. **Page opens.** `loadStore` reads the store's currency, the countries it
   ships to, and the "Due on fulfillment" payment terms (used to create the
   order unpaid). The country list in the form is only those countries.
2. **Products.** "Browse" opens Shopify's product picker (drafts and archived
   products are hidden). Quantities use the − / + stepper. Removing a product
   offers **Undo**.
3. **Customer and address.** Customer search is optional: picking a customer
   fills their saved address (only if the address is still empty). The
   governorate is a dropdown of Shopify's official regions for the country
   (`addressRules`), and the postal code is checked.
4. **Live price.** 0.4 s after anything that affects the price changes,
   `priceOrder` sends the order to Shopify's calculator (`draftOrderCalculate`).
   Nothing is saved. Shopify answers with:
   - the price of each line, the subtotal, tax and total;
   - every discount it applied: the discount code, automatic discounts, and the
     optional custom discount;
   - the **shipping rates** the store offers for this address. Staff pick one; if
     there's only one it's picked automatically. If there are none, the form says
     so (the store doesn't ship there).
   If Shopify refuses the discount code, its reason is shown under the field and
   the order is priced without it. Out-of-stock or unavailable products are
   flagged on the products card.
5. **Review.** "Review order" checks the form (`validateOrder` in `logic.js`).
   Problems are shown next to each field and listed at the top. If all is well,
   the review dialog shows the address, details, lines and totals.
6. **Create.** In the dialog, "Create order":
   1. **Prices once more.** If the total changed since the review (a price,
      stock or discount changed in Shopify), the new total is shown and nothing
      is created yet. If the chosen shipping rate isn't offered anymore, staff
      are asked to choose again.
      Then the form is **locked and saved before anything is sent**, so a
      reload, a closed tab or a crash mid-create comes back locked (with "Check
      status"), never ready to create a duplicate. Closing the tab while creating
      also asks for confirmation. A double click sends only one create.
   2. **Looks for this submission's draft** (`draftOrders` with the tag
      `submission-<id>`). Each submission gets a random id the first time it's
      sent; if a draft already exists, it's reused, so a retry can never create a
      second order.
   3. **Creates a draft order** (`draftOrderCreate`) with the products, discounts,
      chosen shipping rate, address, payment terms and note. The draft is tagged
      `laravel-template-dev`, `source:<source>` and `submission-<id>`, so it can be
      found again (duplicate protection, "Needs review"). It also carries the
      plain source tag (e.g. `WhatsApp`).
   4. **Completes it** (`draftOrderComplete`), which turns it into a real, unpaid
      order and adjusts stock. Shopify prepares a new draft in the background,
      so the app first waits (up to ~5 seconds) for the draft's `ready` flag; a
      draft still not ready is kept for "Check status", not treated as refused.
      If Shopify refuses (e.g. out of stock), the draft
      is deleted (`draftOrderDelete`) so it can't be completed later with an old
      cart, and the reason is shown.
   5. **Tidies the order:** the source is saved in a hidden app field
      (`$app.source`, created by the app once per store with search filtering on),
      and only then are the internal tags Shopify copied from the draft removed
      (`laravel-template-dev`, `source:…`, `submission-…`). The plain source tag
      (e.g. `WhatsApp`) stays on purpose: it's how staff tell app orders from
      storefront orders. If saving the source fails, all tags stay, so the order
      never disappears from the list. Then the payment terms are removed
      (`paymentTermsDelete`): they're only needed to create the order unpaid,
      and without them it stays "Payment pending" with the full amount to
      collect, but Shopify admin no longer shows "Due when entire order is
      fulfilled". If removing them fails, the order keeps them.

   The draft's id is saved in the form the moment the draft is created, so a
   later "Check status" looks it up directly instead of through Shopify's search
   (which can lag by up to a minute). When the id isn't known (the connection
   dropped while the draft was being created), "Check status" keeps the form
   locked for 90 seconds after the attempt even if search finds nothing, because
   search may simply not show the draft yet. If anything in the order (products,
   address, phone, note, source…) is changed after an interruption, the next
   attempt uses a new submission id, so an old draft is never completed by mistake.
7. **After success** a toast offers "View order", the saved form is cleared,
   and the page goes to Orders.

### What happens when things go wrong

| Situation | What staff see | Why it's safe |
|---|---|---|
| Shopify refuses (out of stock, invalid data) | Red banner with Shopify's reason; the form stays filled | Nothing was created; the next attempt uses a new id |
| Connection lost, or Shopify busy/erroring, while creating | Yellow "This order might already exist" banner; form locked | "Check status" (step 7) looks the draft up (by id when known): finishes it if Shopify has it, or unlocks if nothing was created. Only a clear "no" from Shopify unlocks the form without checking |
| Shopify busy (rate limit) | "Shopify is busy. Wait a moment and try again." | Nothing was sent as a write |
| Store has no shipping rate for the address | Message under Shipping; can't review | The merchant must add a rate in Shopify |
| Page reloaded or left mid-order | "We restored the order you were working on." | The form, including an interrupted submission's id, is kept in this browser tab |
| Page reloaded or closed *while creating* | The browser asks to confirm; afterwards the form is locked | The lock was saved before the create was sent; "Check status" finds the result |
| A product can't be shipped to the address | Its name under Shipping | Shopify gives no rate for the whole order then; checked product by product (up to 20) |
| Store has no "Due on fulfillment" terms, or ships nowhere | Red banner as soon as the page opens | Nothing can be created until the merchant fixes it in Shopify |

## Orders page

1. The filters (tab, search, source, payment, fulfillment, date) live in the URL,
   so Back and reloading keep them.
2. `listSearch` in `logic.js` turns them into one Shopify search string, always
   limited to this app's orders: orders whose hidden source field is set (or,
   for older orders, that carry the `laravel-template-dev` tag). Typed text can't
   add filters of its own. Dates use the staff member's timezone.
3. `listOrders` runs it (`orders(query)`), 25 per page, newest first. Paging uses
   Shopify's cursors.
4. Each row shows the order number (opens it in Shopify admin), date, customer,
   source (from its tag), total, payment and fulfillment status, and Shopify's
   own address check: **Check address** / **Invalid address**.
5. **Needs review** lists drafts this app started but never finished
   (`draftOrders` with `status:open`). "Review in Shopify" opens each one on
   Shopify's draft page, where staff check its prices and complete or delete it.
   The list never completes an old draft by itself.

## How an app order differs from a storefront order

Products, prices, discounts, shipping, tax, customer, address, notes and
fulfillment look the same. App orders carry one tag on purpose, their source
(e.g. `WhatsApp`), so staff can tell them apart. These also differ because
Shopify decides them:

- **Payment:** "Payment pending" with the payment method "manual" instead of
  "Cash on Delivery (COD)". Draft orders can only be made unpaid through payment
  terms (completing with the COD method marks them paid), so the order is
  created with "Due on fulfillment" terms, which are removed right after.
- **Sales channel:** the app, not "Online Store".
- **Timeline:** "Order created from draft order #D…".
- **No conversion summary or fraud analysis:** there was no online checkout.
- **No order confirmation email:** completing a draft has no option to send one.

## Limits to know

- **60 days:** without the `read_all_orders` permission, Shopify only lets apps
  read the last 60 days of orders. Shopify admin itself shows all orders.
- **A few seconds of search delay:** right after a draft is created, Shopify's
  search may not find it yet. The form lock after a lost connection exists so
  nobody resubmits during that window.
- **Staff permissions:** requests run as the logged-in staff member, so they need
  permission in Shopify to create orders and view customers.
