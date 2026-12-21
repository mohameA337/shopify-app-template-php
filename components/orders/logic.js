// Pure rules for the order pages: no React, no requests. Tested with
// `npm test` (node --test).

export const SOURCES = ["WhatsApp", "Phone", "Instagram", "Facebook", "In person", "Other"];
// Orders placed by customers in the storefront checkout (extensions/cod-checkout).
// Listed and filtered on the Orders page; never chosen by staff.
export const STOREFRONT_SOURCE = "COD checkout";
export const LIST_SOURCES = [...SOURCES, STOREFRONT_SOURCE];
export const MAX_LINES = 50;
export const MAX_QUANTITY = 999;
export const NOTE_LIMIT = 1000;

// --- Cleaning input -----------------------------------------------------------

// Staff often type on Arabic or Persian keyboards; accept those digits.
export function westernDigits(value) {
  return String(value ?? "")
    .replace(/[\u0660-\u0669]/g, (d) => d.charCodeAt(0) - 0x0660)
    .replace(/[\u06f0-\u06f9]/g, (d) => d.charCodeAt(0) - 0x06f0)
    .replace(/\u066b/g, ".");
}

// "0020 (100) 123-4567" → "+201001234567"
export function normalizePhone(value) {
  const compact = westernDigits(value).replace(/[\s().\-\u200e\u200f]/g, "");
  return compact.startsWith("00") ? "+" + compact.slice(2) : compact;
}

// --- Validation ----------------------------------------------------------------

export function quantityError(value) {
  const text = westernDigits(value).trim();
  if (!/^\d+$/.test(text)) return "Enter a whole number.";
  if (Number(text) < 1) return "Quantity must be at least 1.";
  if (Number(text) > MAX_QUANTITY) return `Quantity can't be more than ${MAX_QUANTITY}.`;
  return null;
}

export function customDiscountError({ type, value }) {
  const text = westernDigits(value).trim();
  if (!text) return null; // empty means no discount
  if (!/^\d{1,9}(\.\d{1,3})?$/.test(text)) return "Enter a number like 25 or 25.50, without commas.";
  if (type === "percent" && Number(text) > 100) return "A percentage can't be more than 100.";
  return null;
}

export function codeError(code) {
  if (!code) return null;
  if (code.length > 255) return "Codes can be up to 255 characters.";
  if (/[\s,]/.test(code)) return "Enter one code without spaces.";
  return null;
}

const POSTAL_FORMATS = { EG: [/^\d{5}$/, "Egyptian postal codes have 5 digits."] };

export function postalCodeError(countryCode, zip) {
  const text = westernDigits(zip).trim();
  if (!text) return null;
  const [pattern, message] = POSTAL_FORMATS[countryCode] ?? [/^[A-Za-z0-9][A-Za-z0-9 -]{1,9}$/, "Enter a valid postal code."];
  return pattern.test(text) ? null : message;
}

const REQUIRED_ADDRESS = {
  firstName: "Enter a first name.",
  lastName: "Enter a last name.",
  address1: "Enter a street address.",
  city: "Enter a city.",
};

// Everything that must be right before an order can be reviewed.
// `rules` are the country's regions from Shopify (null if unavailable).
// Returns { fieldName: message }; empty means valid.
// Why there's no shipping rate: name the products that can't be shipped when known.
export function noRatesMessage(unshippable = []) {
  if (unshippable.length === 1) return `${unshippable[0]} can't be shipped to this address. Remove it, or add a shipping rate for it in Shopify.`;
  if (unshippable.length > 1) return `${unshippable.join(", ")} can't be shipped to this address. Remove them, or add shipping rates for them in Shopify.`;
  return "Your store has no shipping rate for this address. Check Settings → Shipping and delivery in Shopify.";
}

// `shippingRates` is null when shipping can't be judged yet (no products or
// address) or isn't needed (only digital products).
export function validateOrder({ items, address, email, note, customDiscount, discountCode, rules, shippingRates, shippingRate, unshippable }) {
  const errors = {};
  if (!items.length) errors.items = "Add at least one product.";
  if (items.length > MAX_LINES) errors.items = `An order can have at most ${MAX_LINES} products.`;
  items.forEach((item, i) => {
    const message = quantityError(item.quantity);
    if (message) errors[`quantity-${i}`] = message;
  });

  for (const [field, message] of Object.entries(REQUIRED_ADDRESS)) {
    if (!address[field].trim()) errors[field] = message;
  }
  const phone = normalizePhone(address.phone);
  if (!phone) errors.phone = "Enter a phone number so the courier can reach the customer.";
  else if (!/^\+[1-9]\d{6,14}$/.test(phone)) errors.phone = "Include the country code, for example +20 100 123 4567.";
  if (!address.countryCode) errors.countryCode = "Select a country.";
  if (rules?.zones.length && !address.provinceCode) errors.provinceCode = `Select a ${rules.zoneLabel.toLowerCase()}.`;
  const zip = rules?.usesPostalCode === false ? null : postalCodeError(address.countryCode, address.zip);
  if (zip) errors.zip = zip;

  if (email.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) errors.email = "Enter a valid email, like name@example.com.";
  if (note.length > NOTE_LIMIT) errors.note = `Notes can be up to ${NOTE_LIMIT} characters.`;
  const discount = customDiscountError(customDiscount);
  if (discount) errors.customDiscount = discount;
  const code = codeError(discountCode);
  if (code) errors.discountCode = code;
  if (shippingRates && !shippingRate) errors.shipping = shippingRates.length ? "Choose a shipping rate." : noRatesMessage(unshippable);
  return errors;
}

export const FIELD_LABELS = {
  items: "Products",
  firstName: "First name",
  lastName: "Last name",
  phone: "Phone",
  address1: "Address",
  city: "City",
  countryCode: "Country",
  provinceCode: "Governorate / state",
  zip: "Postal code",
  email: "Email",
  note: "Notes",
  customDiscount: "Custom discount",
  discountCode: "Discount code",
  shipping: "Shipping",
};

export const fieldLabel = (field) => FIELD_LABELS[field] ?? (field.startsWith("quantity-") ? "Quantity" : field);

// --- Products -----------------------------------------------------------------

// Adds what was picked in Shopify's product picker. Picking a product that's
// already in the order adds one more of it.
export function mergeSelection(items, products) {
  const lines = new Map(items.map((item) => [item.id, item]));
  for (const product of products ?? []) {
    for (const variant of product.variants ?? []) {
      if (!variant?.id) continue;
      const existing = lines.get(variant.id);
      if (existing) {
        const quantity = Math.min((Number(westernDigits(existing.quantity)) || 0) + 1, MAX_QUANTITY);
        lines.set(variant.id, { ...existing, quantity: String(quantity) });
      } else {
        lines.set(variant.id, {
          id: variant.id,
          quantity: "1",
          title: product.title || variant.displayName || "Untitled product",
          variant: variant.title && variant.title !== "Default Title" ? variant.title : "",
          sku: variant.sku || "",
          image: variant.image?.originalSrc || variant.image?.url || product.images?.[0]?.originalSrc || product.images?.[0]?.url || null,
        });
      }
    }
  }
  return [...lines.values()];
}

// --- Formatting ---------------------------------------------------------------

export function formatMoney(amount, currency) {
  if (amount == null || amount === "" || !Number.isFinite(Number(amount))) return "—";
  try {
    return new Intl.NumberFormat("en", { style: "currency", currency, currencyDisplay: "narrowSymbol" }).format(Number(amount));
  } catch {
    return `${amount} ${currency ?? ""}`.trim();
  }
}

export function currencySymbol(currency) {
  if (!currency) return "";
  const parts = new Intl.NumberFormat("en", { style: "currency", currency, currencyDisplay: "narrowSymbol" }).formatToParts(0);
  return parts.find((part) => part.type === "currency")?.value ?? currency;
}

export function countryName(code) {
  try {
    return new Intl.DisplayNames(["en"], { type: "region" }).of(code) || code;
  } catch {
    return code;
  }
}

const dayKey = (date, timeZone) =>
  new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);

// "Today at 9:05 AM", "Yesterday at…", "Monday at…", "Nov 2 at…", "Nov 2, 2025"
export function formatOrderDate(iso, { now = new Date(), timeZone } = {}) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  const time = new Intl.DateTimeFormat("en", { timeZone, hour: "numeric", minute: "2-digit" }).format(date);
  const day = dayKey(date, timeZone);
  const today = dayKey(now, timeZone);
  if (day === today) return `Today at ${time}`;
  if (day === dayKey(new Date(now - 86400000), timeZone)) return `Yesterday at ${time}`;
  const age = now - date;
  if (age > 0 && age < 6 * 86400000) {
    return `${new Intl.DateTimeFormat("en", { timeZone, weekday: "long" }).format(date)} at ${time}`;
  }
  const sameYear = day.slice(0, 4) === today.slice(0, 4);
  return new Intl.DateTimeFormat("en", {
    timeZone,
    month: "short",
    day: "numeric",
    ...(sameYear ? { hour: "numeric", minute: "2-digit" } : { year: "numeric" }),
  })
    .format(date)
    .replace(/, (\d+:\d\d)/, " at $1");
}

export function formatFullDate(iso, { timeZone } = {}) {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : new Intl.DateTimeFormat("en", { timeZone, dateStyle: "full", timeStyle: "short" }).format(date);
}

// "YYYY-MM-DD" for today in the given timezone, moved by `offsetDays`.
export function localDate(offsetDays = 0, { now = new Date(), timeZone } = {}) {
  const [y, m, d] = dayKey(now, timeZone).split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + offsetDays)).toISOString().slice(0, 10);
}

export function formatDay(day) {
  const [y, m, d] = String(day).split("-").map(Number);
  if (!y || !m || !d) return day;
  return new Intl.DateTimeFormat("en", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" }).format(
    new Date(Date.UTC(y, m - 1, d)),
  );
}

// Minutes `timeZone` is ahead of UTC at a given instant.
function offsetMinutes(instant, timeZone) {
  const local = new Date(instant.toLocaleString("en-US", { timeZone }));
  const utc = new Date(instant.toLocaleString("en-US", { timeZone: "UTC" }));
  return Math.round((local - utc) / 60000);
}

// The UTC offset at local midnight starting `day`, as "+02:00". Checked twice so
// a daylight-saving change on that day (Egypt changes at midnight) is right.
function utcOffset(day, timeZone) {
  const midnightUtc = new Date(`${day}T00:00:00Z`);
  const guess = offsetMinutes(midnightUtc, timeZone);
  const minutes = offsetMinutes(new Date(midnightUtc - guess * 60000), timeZone);
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

// --- Statuses -----------------------------------------------------------------

// Badge colours follow Shopify admin: yellow/orange = someone still has to act,
// grey = settled, red = a real problem.
export const PAYMENT = {
  PENDING: { label: "Payment pending", tone: "warning", progress: "incomplete" },
  AUTHORIZED: { label: "Authorized", tone: "attention", progress: "incomplete" },
  PARTIALLY_PAID: { label: "Partially paid", tone: "warning", progress: "partiallyComplete" },
  PAID: { label: "Paid", progress: "complete" },
  PARTIALLY_REFUNDED: { label: "Partially refunded", progress: "partiallyComplete" },
  REFUNDED: { label: "Refunded", progress: "complete" },
  VOIDED: { label: "Voided", progress: "complete" },
  EXPIRED: { label: "Expired", tone: "critical", progress: "incomplete" },
};

export const FULFILLMENT = {
  UNFULFILLED: { label: "Unfulfilled", tone: "attention", progress: "incomplete", search: "unfulfilled" },
  PARTIALLY_FULFILLED: { label: "Partially fulfilled", tone: "warning", progress: "partiallyComplete", search: "partial" },
  FULFILLED: { label: "Fulfilled", progress: "complete", search: "fulfilled" },
  ON_HOLD: { label: "On hold", tone: "warning", progress: "incomplete", search: "on_hold" },
  SCHEDULED: { label: "Scheduled", tone: "info", progress: "incomplete", search: "scheduled" },
  REQUEST_DECLINED: { label: "Request declined", tone: "critical", progress: "incomplete", search: "request_declined" },
  IN_PROGRESS: { label: "In progress", tone: "info", progress: "partiallyComplete" },
  PENDING_FULFILLMENT: { label: "Pending", tone: "attention", progress: "incomplete" },
  RESTOCKED: { label: "Restocked", progress: "complete" },
};

export const ADDRESS_CHECK = {
  WARNING: { label: "Check address", tone: "warning", tip: "Shopify thinks this shipping address might be wrong." },
  ERROR: { label: "Invalid address", tone: "critical", tip: "Shopify thinks this shipping address is very likely wrong." },
};

export function statusBadge(map, value) {
  if (!value) return null;
  const text = String(value).toLowerCase().replace(/_/g, " ");
  return map[value] ?? { label: text.charAt(0).toUpperCase() + text.slice(1) };
}

// --- Orders list --------------------------------------------------------------

export const VIEWS = [
  { id: "all", label: "All", filters: {} },
  { id: "unfulfilled", label: "Unfulfilled", filters: { fulfillment: "UNFULFILLED", cancelled: "no" } },
  { id: "unpaid", label: "Payment pending", filters: { payment: "PENDING", cancelled: "no" } },
  { id: "review", label: "Needs review", filters: {} },
  { id: "cancelled", label: "Cancelled", filters: { cancelled: "yes" } },
];

export const FILTER_KEYS = ["q", "source", "payment", "fulfillment", "from", "until"];
// Fulfillment statuses Shopify's order search can filter by.
export const SEARCHABLE_FULFILLMENT = Object.keys(FULFILLMENT).filter((key) => FULFILLMENT[key].search);

// Filters live in the URL; ignore anything that isn't a known value.
export function readListState(params) {
  const value = (key) => (params.get(key) || "").slice(0, 100);
  const day = (key) => (/^\d{4}-\d{2}-\d{2}$/.test(value(key)) ? value(key) : "");
  return {
    view: VIEWS.some((v) => v.id === value("view")) ? value("view") : "all",
    q: value("q"),
    source: LIST_SOURCES.includes(value("source")) ? value("source") : "",
    payment: PAYMENT[value("payment")] ? value("payment") : "",
    fulfillment: SEARCHABLE_FULFILLMENT.includes(value("fulfillment")) ? value("fulfillment") : "",
    from: day("from"),
    until: day("until"),
  };
}

export const hasFilters = (state) => FILTER_KEYS.some((key) => state[key]);

export const dateRangeError = ({ from, until }) =>
  from && until && from > until ? "The start date must be on or before the end date." : null;

// Turns the list's filters into a Shopify search string, limited to orders made
// by this app. Typed text can't add filters of its own.
//
// Orders carry their source in the app's hidden field ($app.source); drafts and
// older orders carry tags instead (`appTag`, "source:…").
export function listSearch(state, { appTag, timeZone = "UTC" }) {
  const view = VIEWS.find((v) => v.id === state.view) ?? VIEWS[0];
  const filters = { ...state, ...view.filters }; // a tab always wins over the panel
  const drafts = view.id === "review";
  const either = (tag, field) => (drafts ? tag : `(${tag} OR ${field})`);

  const parts = [either(`tag:'${appTag}'`, "metafields.$app.source:*")];
  if (drafts) parts.push("status:open");

  const words = state.q
    .replace(/[^\p{L}\p{N}@.+#_\- ]+/gu, " ")
    .split(/\s+/)
    .map((word) => word.replace(/^-+/, "")) // "-word" would mean "exclude"
    .filter(Boolean);
  if (words.length) parts.push(words.join(" ").toLowerCase()); // lowercase: OR/NOT aren't operators

  if (filters.source) parts.push(either(`tag:'source:${filters.source}'`, `metafields.$app.source:"${filters.source}"`));
  if (!drafts) {
    if (filters.payment) parts.push(`financial_status:${filters.payment.toLowerCase()}`);
    if (filters.fulfillment) parts.push(`fulfillment_status:${FULFILLMENT[filters.fulfillment].search}`);
    if (filters.cancelled === "yes") parts.push("status:cancelled");
    if (filters.cancelled === "no") parts.push("-status:cancelled");
  }
  if (!dateRangeError(filters)) {
    if (filters.from) parts.push(`created_at:>='${filters.from}T00:00:00${utcOffset(filters.from, timeZone)}'`);
    if (filters.until) {
      const next = localDate(1, { now: new Date(`${filters.until}T12:00:00Z`), timeZone: "UTC" });
      parts.push(`created_at:<'${next}T00:00:00${utcOffset(next, timeZone)}'`);
    }
  }
  return { search: parts.join(" "), drafts };
}
