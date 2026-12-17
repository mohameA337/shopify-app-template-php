import { test } from "node:test";
import assert from "node:assert/strict";
import {
  westernDigits,
  normalizePhone,
  quantityError,
  customDiscountError,
  codeError,
  postalCodeError,
  validateOrder,
  mergeSelection,
  formatMoney,
  formatOrderDate,
  localDate,
  statusBadge,
  PAYMENT,
  FULFILLMENT,
  readListState,
  listSearch,
  dateRangeError,
  MAX_LINES,
} from "../components/orders/logic.js";

const address = {
  firstName: "Mona",
  lastName: "Adel",
  phone: "+201001234567",
  address1: "12 Tahrir St",
  address2: "",
  city: "Cairo",
  province: "Giza",
  provinceCode: "GZ",
  zip: "",
  countryCode: "EG",
};
const egypt = { zoneLabel: "Governorate", usesPostalCode: true, zones: [{ name: "Giza", code: "GZ" }] };
const rate = { handle: "std", title: "Standard", price: { amount: "50.0", currencyCode: "EGP" } };
const valid = {
  items: [{ id: "v1", quantity: "2" }],
  address,
  email: "",
  note: "",
  customDiscount: { type: "fixed", value: "" },
  discountCode: "",
  rules: egypt,
  shippingRates: [rate],
  shippingRate: rate,
};

test("Arabic and Persian digits are converted", () => {
  assert.equal(westernDigits("٠١٢٣٤٥٦٧٨٩"), "0123456789");
  assert.equal(westernDigits("۱۲۳٫۵"), "123.5");
});

test("phone numbers are normalised to international format", () => {
  assert.equal(normalizePhone(" +20 (100) 123-4567 "), "+201001234567");
  assert.equal(normalizePhone("00201001234567"), "+201001234567");
  assert.equal(normalizePhone("+٢٠١٠٠١٢٣٤٥٦٧"), "+201001234567");
});

test("field rules", () => {
  assert.equal(quantityError("٣"), null);
  assert.match(quantityError("0"), /at least 1/);
  assert.match(quantityError("1000"), /999/);
  assert.match(quantityError("1.5"), /whole/);
  assert.equal(customDiscountError({ type: "fixed", value: "" }), null);
  assert.equal(customDiscountError({ type: "fixed", value: "25.50" }), null);
  assert.match(customDiscountError({ type: "fixed", value: "1,000" }), /commas/);
  assert.match(customDiscountError({ type: "percent", value: "101" }), /100/);
  assert.equal(codeError("RAMADAN10"), null);
  assert.match(codeError("TWO WORDS"), /without spaces/);
  assert.equal(postalCodeError("EG", "١٢٥٧٣"), null);
  assert.match(postalCodeError("EG", "fwrefer"), /5 digits/);
  assert.equal(postalCodeError("GB", "SW1A 1AA"), null);
});

test("a complete order is valid", () => {
  assert.deepEqual(validateOrder(valid), {});
});

test("every missing or wrong field is reported", () => {
  const errors = validateOrder({
    ...valid,
    items: [{ id: "v1", quantity: "0" }],
    address: { ...address, firstName: " ", phone: "0100 123 4567", provinceCode: "", zip: "abc" },
    email: "mona@",
    note: "x".repeat(1001),
    customDiscount: { type: "percent", value: "150" },
    discountCode: "A B",
    shippingRate: null,
  });
  assert.deepEqual(Object.keys(errors).sort(), [
    "customDiscount",
    "discountCode",
    "email",
    "firstName",
    "note",
    "phone",
    "provinceCode",
    "quantity-0",
    "shipping",
    "zip",
  ]);
  assert.equal(errors.provinceCode, "Select a governorate.");
  assert.equal(errors.shipping, "Choose a shipping rate.");
});

test("no-rate messages name the products that can't be shipped", () => {
  assert.match(validateOrder({ ...valid, shippingRates: [], shippingRate: null, unshippable: ["The 3p Fulfilled Snowboard"] }).shipping, /^The 3p Fulfilled Snowboard can't be shipped/);
  assert.match(validateOrder({ ...valid, shippingRates: [], shippingRate: null, unshippable: ["A", "B"] }).shipping, /^A, B can't be shipped.*Remove them/);
  assert.equal(validateOrder({ ...valid, shippingRates: null, shippingRate: null }).shipping, undefined, "digital-only orders need no rate");
});

test("shipping and region rules depend on what Shopify returned", () => {
  assert.match(validateOrder({ ...valid, shippingRates: [], shippingRate: null }).shipping, /no shipping rate/);
  assert.equal(validateOrder({ ...valid, shippingRates: null, shippingRate: null }).shipping, undefined, "no address yet");
  assert.equal(validateOrder({ ...valid, rules: null, address: { ...address, provinceCode: "" } }).provinceCode, undefined, "region list unavailable");
  assert.match(validateOrder({ ...valid, items: [] }).items, /at least one/);
  const many = Array.from({ length: MAX_LINES + 1 }, (_, i) => ({ id: String(i), quantity: "1" }));
  assert.match(validateOrder({ ...valid, items: many }).items, /at most 50/);
});

test("picker selections merge into existing lines", () => {
  const picked = [{ title: "Linen shirt", images: [{ originalSrc: "p.jpg" }], variants: [{ id: "v1", title: "Medium" }, { id: "v2", title: "Default Title" }] }];
  const first = mergeSelection([], picked);
  assert.equal(first.length, 2);
  assert.equal(first[0].variant, "Medium");
  assert.equal(first[1].variant, "", "Default Title is hidden");
  assert.equal(mergeSelection(first, [{ variants: [{ id: "v1" }] }])[0].quantity, "2", "picking again adds one");
  assert.equal(mergeSelection([{ ...first[0], quantity: "999" }], [{ variants: [{ id: "v1" }] }])[0].quantity, "999");
});

test("money and dates", () => {
  assert.equal(formatMoney("41.9", "EGP"), "E£41.90");
  assert.equal(formatMoney("1250", "JPY"), "¥1,250");
  assert.equal(formatMoney(null, "EGP"), "—");
  const now = new Date("2026-12-16T10:00:00Z");
  assert.equal(formatOrderDate("2026-12-15T22:30:00Z", { now, timeZone: "Africa/Cairo" }), "Today at 12:30 AM");
  assert.equal(formatOrderDate("2026-12-15T12:00:00Z", { now, timeZone: "Africa/Cairo" }), "Yesterday at 2:00 PM");
  assert.equal(formatOrderDate("2025-11-02T12:00:00Z", { now, timeZone: "Africa/Cairo" }), "Nov 2, 2025");
  assert.equal(localDate(0, { now: new Date("2026-12-15T23:30:00Z"), timeZone: "Africa/Cairo" }), "2026-12-16");
});

test("status badges", () => {
  assert.equal(statusBadge(PAYMENT, "PENDING").tone, "warning");
  assert.equal(statusBadge(FULFILLMENT, "FULFILLED").tone, undefined, "settled states stay neutral");
  assert.deepEqual(statusBadge(PAYMENT, "SOMETHING_NEW"), { label: "Something new" });
});

test("list filters from the URL are sanitised", () => {
  const state = readListState(new URLSearchParams("view=bogus&q=mona&source=Pigeon&payment=PAID&fulfillment=IN_PROGRESS&from=2026-12-01&until=nope"));
  assert.deepEqual(state, { view: "all", q: "mona", source: "", payment: "PAID", fulfillment: "", from: "2026-12-01", until: "" });
});

test("list filters become a Shopify search that typed text can't escape", () => {
  const base = { view: "all", q: "", source: "", payment: "", fulfillment: "", from: "", until: "" };
  assert.deepEqual(listSearch(base, { appTag: "app" }), { search: "(tag:'app' OR metafields.$app.source:*)", drafts: false });
  const { search } = listSearch(
    { ...base, q: "Mona OR status:'x' (-NOT)", source: "In person", payment: "PARTIALLY_PAID", fulfillment: "UNFULFILLED", from: "2026-12-16", until: "2026-12-16" },
    { appTag: "app", timeZone: "Africa/Cairo" },
  );
  assert.equal(
    search,
    "(tag:'app' OR metafields.$app.source:*) mona or status x not (tag:'source:In person' OR metafields.$app.source:\"In person\") " +
      "financial_status:partially_paid fulfillment_status:unfulfilled " +
      "created_at:>='2026-12-16T00:00:00+02:00' created_at:<'2026-12-17T00:00:00+02:00'",
  );
  assert.equal(listSearch({ ...base, view: "unpaid", payment: "PAID" }, { appTag: "app" }).search, "(tag:'app' OR metafields.$app.source:*) financial_status:pending -status:cancelled", "the tab wins");
  assert.deepEqual(listSearch({ ...base, view: "review", source: "Phone" }, { appTag: "app" }), { search: "tag:'app' status:open tag:'source:Phone'", drafts: true }, "drafts are found by tags");
  assert.ok(dateRangeError({ from: "2026-12-10", until: "2026-12-01" }));
  assert.equal(listSearch({ ...base, from: "2026-12-10", until: "2026-12-01" }, { appTag: "app" }).search, "(tag:'app' OR metafields.$app.source:*)", "invalid ranges are ignored");
});
