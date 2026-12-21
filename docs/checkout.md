# How the storefront checkout works

Customers order with **cash on delivery** on the store itself, without
Shopify's checkout: `store.com/apps/cod/checkout`. Card and other online
payments only work inside Shopify's checkout, so this page is COD only. Every
price, shipping rate, discount, tax, country and stock rule comes live from the
merchant's Shopify settings.

## The pieces

```
Customer's browser (the store's pages)
  theme app extension extensions/cod-checkout  (the merchant switches on the "COD checkout" app embed)
   │  fetch("/apps/cod/…")  — same domain as the store
   ▼
Shopify app proxy  — adds shop, logged_in_customer_id, path_prefix, timestamp + signature
   ▼
Laravel /api/proxy/*  — VerifyAppProxy → limits → CheckoutController → app/Lib/Checkout
   ▼
Shopify Admin GraphQL API (the store's offline token)  — draft orders
```

| Where | Code |
|---|---|
| Signature check, trusted shop / customer / IP | `web/app/Http/Middleware/VerifyAppProxy.php` |
| The one Shopify client and its 4 error kinds | `web/app/Lib/ShopifyAdmin.php`, `web/app/Exceptions/Shopify/` |
| Store rules + merchant settings (cached 5 min), customer prefill | `web/app/Lib/Checkout/CheckoutStore.php` |
| Prices (Shopify's calculator, nothing saved) | `web/app/Lib/Checkout/CheckoutPricing.php` |
| Creating the order exactly once | `web/app/Lib/Checkout/CheckoutOrders.php`, table `cod_submissions` |
| Governorates / regions | `web/app/Lib/Checkout/AddressRules.php` |
| Routes and input checks | `web/routes/api.php`, `web/app/Http/Controllers/CheckoutController.php`, `web/app/Http/Requests/` |
| Storefront: buttons + page | `extensions/cod-checkout/` (`cod-embed.js`, `cod-checkout.js`, `cod-view.js`, `cod-api.js`, `cod-rules.js`, `cod-text.js`) |
| Merchant settings page | `web/frontend/pages/checkout-settings.jsx`, `web/app/Http/Controllers/CheckoutSettingsController.php` |

## How customers get there

- **Product pages:** an "Order now – Cash on delivery" button under Add to cart
  adds the chosen variant, quantity and options to the cart, then opens the checkout.
- **Cart page and cart drawer:** the Check out button opens our checkout.
- Both follow the embed's settings in the theme editor, and only when the store
  can take COD orders now; otherwise everything works as usual (Shopify's
  checkout). Shopify's own "Buy it now" button still goes to Shopify's checkout:
  turn off "dynamic checkout buttons" in the theme to send everyone through ours.

## Every request

| Storefront | Laravel | Does | Shopify calls |
|---|---|---|---|
| `GET /apps/cod/checkout` | `page()` | The page shell inside the theme (with a "Continue to checkout" link until the script starts) | — |
| `GET /apps/cod/config` | `config()` | Currency, countries, settings, `available`, logged-in customer's details | `shop`, `paymentTermsTemplates`, app metafield (cached 5 min); `customer(id)` |
| `GET /apps/cod/regions/{country}` | `regions()` | A country's regions when the browser can't reach Shopify's address service | (address service, cached a day) |
| `POST /apps/cod/quote` | `quote()` | Price, shipping options, discounts, tax, problems | `draftOrderCalculate` |
| `POST /apps/cod/orders` | `place()` | Creates the order | `draftOrderCalculate` → `draftOrderCreate` → `draftOrder(ready)` → `draftOrderComplete` → `metafieldsSet` → `tagsRemove` → `paymentTermsDelete` |
| `GET /apps/cod/orders/{ticket}` | `status()` | Where an order stands; finishes an interrupted one | `draftOrder(id)` / `draftOrders(tag)` → maybe `draftOrderComplete` |

## Placing an order, exactly once

1. The page makes a **ticket** (a random id) for the order and saves it in
   `localStorage` for this cart *before* sending, so a reload, another tab or a
   later visit follows the same order instead of placing it again.
2. The server takes the ticket: one row per ticket in `cod_submissions`
   (unique key). New tickets are counted against the limits under a per-store
   lock. Only one request at a time works on a ticket (`locked_until` +
   `lock_token`, renewed before every write to Shopify).
3. It prices again. A problem, a shipping option no longer offered, or a total
   different from what the customer saw stops here (nothing created).
4. `draftOrderCreate` with "Due on fulfillment" payment terms (unpaid until the
   courier collects). The draft id is saved at once; the draft's own total is
   checked again.
5. Wait for the draft to be ready, `draftOrderComplete`, then tidy: the source
   "COD checkout" goes into the hidden `$app.source` field, the internal tags
   are removed, and the payment terms are removed (`paymentTermsDelete`). The
   terms are only needed to create the order unpaid; without them the order
   stays "Payment pending" with the full amount to collect, and the admin no
   longer shows "Due when entire order is fulfilled". The customer goes to
   Shopify's Thank-you page.

When the outcome is unknown (connection lost, Shopify error, crash) the page
shows "Confirming your order…" and asks `status()`, which finds the draft by id
or by its `submission-<ticket>` tag and finishes it. A ticket with no draft
found for 2 minutes after its last attempt is **abandoned, never deleted**: a
retry with it searches Shopify for its draft before creating one, and leftover
copies are deleted once an order exists. A refused draft is deleted (an old cart
is never completed later).

## Protection

| Layer | Rule |
|---|---|
| Shopify's signature | Unsigned, changed, old (> 5 min) or repeated-parameter requests → 401; store not installed → 404 |
| Only from the store's pages | Orders and quotes must be JSON (no forms from other websites); no CORS for `api/proxy/*` |
| Per customer device (store + real IP) | config/regions 30/min, quote 120/min, orders 30/hour, status 60/min |
| Input checks | Formats, lengths, phone (Arabic digits, `010…` → `+2010…`), real governorate, the merchant's fields and countries |
| Bot traps | A hidden field that must stay empty; the form open at least 3 s |
| Prices and products | The browser never sends prices; hidden, draft, gift-card and subscription products refused; stock and the merchant's max quantity per product (all lines together); min/max total |
| Real orders | 3 per phone number per day, 300 per store per hour (orders being created count for 10 min) |
| Privacy | Phones stored only as a keyed hash; tickets deleted after 30 days (`model:prune`, needs the scheduler's cron); privacy webhooks delete a store's or customer's tickets |

The per-store lock uses Laravel's cache: the file cache works on one server;
with several servers use a shared cache (`CACHE_DRIVER=redis` or `database`).
Production must have `APP_DEBUG=false`.

## Merchant settings

**Checkout settings** in the app's admin. Saved in Shopify (a `$app:checkout`
JSON metafield on the app installation) through our server, which checks them
with the same rules the checkout uses and refreshes the checkout's cache, so
they apply straight away: on/off, payment name and note, email / apartment /
company (required, optional or hidden), discount field, min/max total, maximum
quantity per product, and countries (a subset of the store's shipping zones).
Shopify's own settings (shipping zones, currency) reach the checkout within 5
minutes.

## Known limits

- Orders completed from a draft don't get Shopify's order-confirmation email;
  the customer sees Shopify's Thank-you page.
- The order's payment method shows as "manual", not "Cash on Delivery (COD)":
  Shopify doesn't let apps name it on draft orders.
- One currency: a cart in another currency (a market abroad) goes to Shopify's checkout.
- No CAPTCHA yet: the limits and bot traps stop simple abuse, not a determined attacker.
- A guest's email may link the order to an existing Shopify customer with that email (as Shopify's own checkout does).
