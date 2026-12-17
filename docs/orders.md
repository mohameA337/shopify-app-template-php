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
| 6 | `createOrder` | `draftOrders(tag)` → `draftOrderCreate` → `draftOrderComplete` | "Create order" in the review | **Yes**, creates the order |
| 7 | `checkSubmission` | `draftOrders(tag)` (→ `draftOrderComplete`) | "Check status" after an interruption | Only finishes an existing draft |
| 8 | `listOrders` | `orders(query)` or `draftOrders(query)` | Orders page opens, filters, paging | No |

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
      is created yet.
   2. **Looks for this submission's draft** (`draftOrders` with the tag
      `submission-<id>`). Each submission gets a random id the first time it's
      sent; if a draft already exists, it's reused, so a retry can never create a
      second order.
   3. **Creates a draft order** (`draftOrderCreate`) with the products, discounts,
      chosen shipping rate, address, payment terms, note and tags:
      `laravel-template-dev`, the source (e.g. `WhatsApp` and `source:WhatsApp`),
      `payment:cod`, `submission-<id>`.
   4. **Completes it** (`draftOrderComplete`), which turns it into a real, unpaid
      order and adjusts stock. If Shopify refuses (e.g. out of stock), the draft
      is deleted (`draftOrderDelete`) so it can't be completed later with an old
      cart, and the reason is shown.
7. **After success** a toast offers "View order", the saved form is cleared,
   and the page goes to Orders.

### What happens when things go wrong

| Situation | What staff see | Why it's safe |
|---|---|---|
| Shopify refuses (out of stock, invalid data) | Red banner with Shopify's reason; the form stays filled | Nothing was created; the next attempt uses a new id |
| Connection lost while creating | Yellow "This order might already exist" banner; form locked | "Check status" (step 7) looks the order up by its tag: finishes it if Shopify has the draft, or unlocks if nothing was created |
| Shopify busy (rate limit) | "Shopify is busy. Wait a moment and try again." | Nothing was sent as a write |
| Store has no shipping rate for the address | Message under Shipping; can't review | The merchant must add a rate in Shopify |
| Page reloaded or left mid-order | "We restored the order you were working on." | The form, including an interrupted submission's id, is kept in this browser tab |

## Orders page

1. The filters (tab, search, source, payment, fulfillment, date) live in the URL,
   so Back and reloading keep them.
2. `listSearch` in `logic.js` turns them into one Shopify search string, always
   limited to this app's orders (`tag:'laravel-template-dev'`). Typed text can't
   add filters of its own. Dates use the staff member's timezone.
3. `listOrders` runs it (`orders(query)`), 25 per page, newest first. Paging uses
   Shopify's cursors.
4. Each row shows the order number (opens it in Shopify admin), date, customer,
   source (from its tag), total, payment and fulfillment status, and Shopify's
   own address check: **Check address** / **Invalid address**.
5. **Needs review** lists drafts this app started but never finished
   (`draftOrders` with `status:open`). "Check status" finishes them.

## Limits to know

- **60 days:** without the `read_all_orders` permission, Shopify only lets apps
  read the last 60 days of orders. Shopify admin itself shows all orders.
- **A few seconds of search delay:** right after a draft is created, Shopify's
  search may not find it yet. The form lock after a lost connection exists so
  nobody resubmits during that window.
- **Staff permissions:** requests run as the logged-in staff member, so they need
  permission in Shopify to create orders and view customers.
