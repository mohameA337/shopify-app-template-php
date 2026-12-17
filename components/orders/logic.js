// Pure helpers shared by the order pages. No React or browser globals here so
// they can be unit tested with `node --test`.

export const SOURCES = ["WhatsApp", "Phone", "Instagram", "Facebook", "In person", "Other"];
export const MAX_LINES = 50;
export const MAX_QUANTITY = 999;
export const NOTE_LIMIT = 1000;

// --- Input normalisation --------------------------------------------------

// Staff often type with an Arabic or Persian keyboard. Accept those digits.
export function westernDigits(value) {
  return String(value ?? "")
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/٫/g, ".");
}

export function normalizePhone(value) {
  const compact = westernDigits(value).replace(/[\s().\-‎‏]/g, "");
  return compact.startsWith("00") ? "+" + compact.slice(2) : compact;
}

export function isPhone(value) {
  return /^\+[1-9]\d{6,14}$/.test(value);
}

export function normalizeAmount(value) {
  return westernDigits(value).trim();
}

// --- Validation -----------------------------------------------------------

const AMOUNT = /^\d{1,9}(\.\d{1,3})?$/;
const PERCENT = /^\d{1,3}(\.\d{1,2})?$/;

function amountError(raw, { percent = false } = {}) {
  const value = normalizeAmount(raw);
  if (value === "") return null; // Empty means zero.
  if (/,/.test(value)) return "Use a dot for decimals and leave out thousands separators.";
  if (percent) {
    if (!PERCENT.test(value)) return "Enter a percentage with up to 2 decimals.";
    if (Number(value) > 100) return "Enter a percentage from 0 to 100.";
    return null;
  }
  if (!AMOUNT.test(value)) return "Enter an amount like 25 or 25.50.";
  return null;
}

export function quantityError(raw) {
  const value = westernDigits(raw).trim();
  if (value === "") return "Enter a quantity.";
  if (!/^\d+$/.test(value)) return "Use a whole number.";
  const n = Number(value);
  if (n < 1) return "Quantity must be at least 1.";
  if (n > MAX_QUANTITY) return `Quantity can't be more than ${MAX_QUANTITY}.`;
  return null;
}

export function validatePricing(items, fees) {
  const errors = {};
  if (!items.length) errors.items = "Add at least one product.";
  if (items.length > MAX_LINES) errors.items = `An order can have at most ${MAX_LINES} products.`;
  items.forEach((item, i) => {
    const message = quantityError(item.quantity);
    if (message) errors[`items.${i}.quantity`] = message;
  });
  const shipping = amountError(fees.shipping);
  if (shipping) errors.shipping = shipping;
  const discount = amountError(fees.discount, { percent: fees.discountType === "percent" });
  if (discount) errors.discount = discount;
  const code = codeError(fees.code);
  if (code) errors.discountCode = code;
  return errors;
}

// Shopify discount codes: one code, no spaces or commas.
export function normalizeCode(value) {
  return String(value ?? "").trim();
}

export function codeError(value) {
  const code = normalizeCode(value);
  if (!code) return null;
  if (code.length > 255) return "Codes can be up to 255 characters.";
  if (/[\s,]/.test(code)) return "Enter one code without spaces.";
  return null;
}

export const ADDRESS_LIMITS = {
  firstName: 80,
  lastName: 80,
  address1: 200,
  address2: 200,
  city: 100,
  province: 100,
  zip: 20,
};

const REQUIRED = {
  firstName: "Enter a first name.",
  lastName: "Enter a last name.",
  address1: "Enter a street address.",
  city: "Enter a city.",
};

export function validateDetails({ address, email, note }) {
  const errors = {};
  for (const [key, limit] of Object.entries(ADDRESS_LIMITS)) {
    const value = (address[key] || "").trim();
    if (!value && REQUIRED[key]) errors[`address.${key}`] = REQUIRED[key];
    else if (value.length > limit) errors[`address.${key}`] = `Use ${limit} characters or fewer.`;
  }
  const phone = normalizePhone(address.phone);
  if (!phone) errors["address.phone"] = "Enter a phone number so the courier can reach the customer.";
  else if (!isPhone(phone))
    errors["address.phone"] = "Include the country code, for example +20 100 123 4567.";
  if (!/^[A-Z]{2}$/.test(address.countryCode || "")) errors["address.countryCode"] = "Select a country.";
  const mail = (email || "").trim();
  if (mail && (mail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)))
    errors.email = "Enter a valid email, like name@example.com.";
  if ((note || "").length > NOTE_LIMIT) errors.note = `Notes can be up to ${NOTE_LIMIT} characters.`;
  return errors;
}

// Server validation keys line up with ours except for a few aliases.
export function splitServerErrors(errors) {
  const fields = {};
  const general = [];
  for (const [key, messages] of Object.entries(errors || {})) {
    const message = [].concat(messages).join(" ");
    if (/^(items(\.\d+\.quantity)?|shipping|discount|discountCode|email|note|address\.\w+)$/.test(key)) {
      fields[key] = message;
    } else if (key === "amount") {
      fields.adjustments = message;
    } else {
      general.push(message);
    }
  }
  return { fields, general };
}

export const FIELD_LABELS = {
  items: "Products",
  shipping: "Shipping",
  discount: "Discount",
  discountCode: "Discount code",
  adjustments: "Payment",
  email: "Email",
  note: "Notes",
  "address.firstName": "First name",
  "address.lastName": "Last name",
  "address.phone": "Phone",
  "address.address1": "Address",
  "address.address2": "Apartment, suite, etc.",
  "address.city": "City",
  "address.province": "Governorate / state",
  "address.zip": "Postal code",
  "address.countryCode": "Country",
};

export function fieldLabel(key) {
  return FIELD_LABELS[key] || (/^items\.(\d+)\.quantity$/.test(key) ? "Quantity" : key);
}

// --- Payload --------------------------------------------------------------

// Everything Shopify needs to price the order: products, discounts, shipping,
// and who/where it goes (codes can be limited to customers; tax depends on the
// destination). The same payload is sent at submit so prices can't drift.
export function pricingPayload(items, fees, { customerId, email, address } = {}) {
  const amount = (value) => normalizeAmount(value) || "0";
  const payload = {
    items: items.map(({ id, quantity }) => ({ id, quantity: Number(westernDigits(quantity)) })),
    shipping: amount(fees.shipping),
    discountType: fees.discountType,
    discount: amount(fees.discount),
  };
  const code = normalizeCode(fees.code);
  if (code) payload.discountCode = code;
  if (customerId) payload.customerId = customerId;
  const mail = String(email ?? "").trim();
  if (mail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail) && mail.length <= 254) payload.email = mail;
  if (address && /^[A-Z]{2}$/.test(address.countryCode || "")) {
    const destination = { countryCode: address.countryCode };
    const street = String(address.address1 ?? "").trim();
    const city = String(address.city ?? "").trim();
    const zip = String(address.zip ?? "").trim();
    if (street && street.length <= 200) destination.address1 = street;
    if (city && city.length <= 100) destination.city = city;
    if (zip && zip.length <= 20) destination.zip = zip;
    payload.destination = destination;
  }
  return payload;
}

export function addressPayload(address) {
  const out = {};
  for (const [key, value] of Object.entries(address)) {
    out[key] = key === "phone" ? normalizePhone(value) : String(value ?? "").trim() || null;
  }
  return out;
}

// --- Products -------------------------------------------------------------

// Merge a resource picker selection (products with their selected variants)
// into the current lines. Picking a variant that's already in the order adds one.
export function mergeSelection(items, products) {
  const lines = new Map(items.map((item) => [item.id, item]));
  for (const product of products || []) {
    for (const variant of product.variants || []) {
      if (!variant?.id) continue;
      const existing = lines.get(variant.id);
      if (existing) {
        const next = Math.min(Number(westernDigits(existing.quantity)) + 1 || 1, MAX_QUANTITY);
        lines.set(variant.id, { ...existing, quantity: String(next) });
        continue;
      }
      const variantTitle = variant.title && variant.title !== "Default Title" ? variant.title : "";
      lines.set(variant.id, {
        id: variant.id,
        quantity: "1",
        title: product.title || variant.displayName || "Untitled product",
        variant: variantTitle,
        sku: variant.sku || "",
        price: variant.price ?? null,
        image:
          variant.image?.originalSrc ||
          variant.image?.url ||
          product.images?.[0]?.originalSrc ||
          product.images?.[0]?.url ||
          null,
      });
    }
  }
  return [...lines.values()];
}

// --- Formatting -----------------------------------------------------------

// Keep the exact decimals the server returned (e.g. 3 for KWD, 0 for JPY).
export function formatMoney(amount, currency, locale = "en") {
  if (amount === null || amount === undefined || amount === "") return "—";
  const text = String(amount);
  const digits = Math.min((text.split(".")[1] || "").length, 3);
  const value = Number(text);
  if (!Number.isFinite(value)) return "—";
  if (!currency) {
    return value.toLocaleString(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits });
  }
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency,
      currencyDisplay: "narrowSymbol",
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(value);
  } catch {
    return `${text} ${currency}`;
  }
}

export function currencySymbol(currency, locale = "en") {
  if (!currency) return "";
  try {
    return (
      new Intl.NumberFormat(locale, { style: "currency", currency, currencyDisplay: "narrowSymbol" })
        .formatToParts(0)
        .find((part) => part.type === "currency")?.value || currency
    );
  } catch {
    return currency;
  }
}

// The API returns UTC timestamps as "YYYY-MM-DD HH:MM:SS" (or ISO 8601).
export function parseServerDate(value) {
  if (!value) return null;
  let text = String(value).trim().replace(" ", "T");
  if (!/(Z|[+-]\d\d:?\d\d)$/.test(text)) text += "Z";
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
}

function dayKey(date, timeZone) {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

export function formatOrderDate(value, { now = new Date(), timeZone, locale = "en" } = {}) {
  const date = parseServerDate(value);
  if (!date) return "—";
  const time = new Intl.DateTimeFormat(locale, { timeZone, hour: "numeric", minute: "2-digit" }).format(date);
  const day = dayKey(date, timeZone);
  const today = dayKey(now, timeZone);
  const yesterday = dayKey(new Date(now.getTime() - 86400000), timeZone);
  if (day === today) return `Today at ${time}`;
  if (day === yesterday) return `Yesterday at ${time}`;
  const age = now.getTime() - date.getTime();
  if (age > 0 && age < 6 * 86400000) {
    return `${new Intl.DateTimeFormat(locale, { timeZone, weekday: "long" }).format(date)} at ${time}`;
  }
  const sameYear = day.slice(0, 4) === today.slice(0, 4);
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    month: "short",
    day: "numeric",
    ...(sameYear ? { hour: "numeric", minute: "2-digit" } : { year: "numeric" }),
  }).format(date).replace(/, (\d+:\d\d)/, " at $1");
}

export function formatFullDate(value, { timeZone, locale = "en" } = {}) {
  const date = parseServerDate(value);
  if (!date) return "";
  return new Intl.DateTimeFormat(locale, { timeZone, dateStyle: "full", timeStyle: "short" }).format(date);
}

// YYYY-MM-DD for "today" in the given timezone, shifted by `offsetDays`.
export function localDate(offsetDays = 0, { now = new Date(), timeZone } = {}) {
  const [y, m, d] = dayKey(now, timeZone).split("-").map(Number);
  const shifted = new Date(Date.UTC(y, m - 1, d + offsetDays));
  return shifted.toISOString().slice(0, 10);
}

export function formatDay(value, locale = "en") {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "")) return value || "";
  const [y, m, d] = value.split("-").map(Number);
  return new Intl.DateTimeFormat(locale, { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" }).format(
    new Date(Date.UTC(y, m - 1, d)),
  );
}

// --- Statuses -------------------------------------------------------------

// Badge colours follow Shopify admin: yellow/orange means someone still has to
// act, grey means settled, red is reserved for real problems.
export const PAYMENT = {
  PENDING: { label: "Payment pending", status: "warning", progress: "incomplete" },
  AUTHORIZED: { label: "Authorized", status: "attention", progress: "incomplete" },
  PARTIALLY_PAID: { label: "Partially paid", status: "warning", progress: "partiallyComplete" },
  PAID: { label: "Paid", progress: "complete" },
  PARTIALLY_REFUNDED: { label: "Partially refunded", progress: "partiallyComplete" },
  REFUNDED: { label: "Refunded", progress: "complete" },
  VOIDED: { label: "Voided", progress: "complete" },
  EXPIRED: { label: "Expired", status: "critical", progress: "incomplete" },
};

export const FULFILLMENT = {
  UNFULFILLED: { label: "Unfulfilled", status: "attention", progress: "incomplete" },
  PARTIALLY_FULFILLED: { label: "Partially fulfilled", status: "warning", progress: "partiallyComplete" },
  IN_PROGRESS: { label: "In progress", status: "info", progress: "partiallyComplete" },
  ON_HOLD: { label: "On hold", status: "warning", progress: "incomplete" },
  SCHEDULED: { label: "Scheduled", status: "info", progress: "incomplete" },
  PENDING_FULFILLMENT: { label: "Pending", status: "attention", progress: "incomplete" },
  FULFILLED: { label: "Fulfilled", progress: "complete" },
  RESTOCKED: { label: "Restocked", progress: "complete" },
  REQUEST_DECLINED: { label: "Request declined", status: "critical", progress: "incomplete" },
};

// Fulfillment statuses Shopify's order search can filter by.
export const FULFILLMENT_FILTERS = ["UNFULFILLED", "PARTIALLY_FULFILLED", "FULFILLED", "ON_HOLD", "SCHEDULED", "REQUEST_DECLINED"];

export function humanize(value) {
  if (!value) return "";
  const text = String(value).toLowerCase().replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function statusBadge(map, value) {
  if (!value) return null;
  return map[value] || { label: humanize(value) };
}

// --- Order list views -----------------------------------------------------

export const VIEWS = [
  { id: "all", label: "All", filters: {} },
  { id: "unfulfilled", label: "Unfulfilled", filters: { fulfillment: "UNFULFILLED", cancelled: "no" } },
  { id: "unpaid", label: "Payment pending", filters: { payment: "PENDING", cancelled: "no" } },
  { id: "review", label: "Needs review", filters: { status: "unconfirmed" } },
  { id: "cancelled", label: "Cancelled", filters: { cancelled: "yes" } },
];

export const LIST_FILTER_KEYS = ["q", "source", "payment", "fulfillment", "from", "until"];

export function readListState(params) {
  const get = (key) => (params.get(key) || "").slice(0, 100);
  const view = VIEWS.some((v) => v.id === get("view")) ? get("view") : "all";
  const state = { view };
  for (const key of LIST_FILTER_KEYS) state[key] = get(key);
  if (!SOURCES.includes(state.source)) state.source = "";
  if (!PAYMENT[state.payment]) state.payment = "";
  if (!FULFILLMENT_FILTERS.includes(state.fulfillment)) state.fulfillment = "";
  for (const key of ["from", "until"]) if (!/^\d{4}-\d{2}-\d{2}$/.test(state[key])) state[key] = "";
  return state;
}

export function dateRangeError({ from, until }) {
  return from && until && from > until ? "The start date must be on or before the end date." : null;
}

// Builds the API request. The view's own filters win over the panel filters so
// a tab never shows rows that contradict its name.
export function listRequest(state, { after, timeZone } = {}) {
  const view = VIEWS.find((v) => v.id === state.view) || VIEWS[0];
  const body = {
    search: state.q.trim() || undefined,
    source: state.source || undefined,
    payment: state.payment || undefined,
    fulfillment: state.fulfillment || undefined,
    ...(dateRangeError(state) ? {} : { from: state.from || undefined, until: state.until || undefined }),
    ...view.filters,
    after: after || undefined,
    tz: timeZone || undefined,
  };
  return Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined));
}

export function hasPanelFilters(state) {
  return LIST_FILTER_KEYS.some((key) => state[key]);
}


