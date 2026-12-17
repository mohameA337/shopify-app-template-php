import { test } from "node:test";
import assert from "node:assert/strict";
import {
  westernDigits,
  normalizePhone,
  isPhone,
  quantityError,
  validatePricing,
  validateDetails,
  splitServerErrors,
  pricingPayload,
  addressPayload,
  mergeSelection,
  formatMoney,
  parseServerDate,
  formatOrderDate,
  localDate,
  statusBadge,
  PAYMENT,
  FULFILLMENT,
  readListState,
  listRequest,
  dateRangeError,
  MAX_LINES,
} from "../components/orders/logic.js";

const fees = { shipping: "", discountType: "fixed", discount: "", code: "" };
const address = {
  firstName: "Mona",
  lastName: "Adel",
  phone: "+201001234567",
  address1: "12 Tahrir St",
  address2: "",
  city: "Cairo",
  province: "",
  countryCode: "EG",
  zip: "",
};

test("Arabic and Persian digits are converted", () => {
  assert.equal(westernDigits("٠١٢٣٤٥٦٧٨٩"), "0123456789");
  assert.equal(westernDigits("۱۲۳٫۵"), "123.5");
  assert.equal(westernDigits(null), "");
});

test("phone numbers are normalised to E.164", () => {
  assert.equal(normalizePhone(" +20 (100) 123-4567 "), "+201001234567");
  assert.equal(normalizePhone("00201001234567"), "+201001234567");
  assert.equal(normalizePhone("+٢٠١٠٠١٢٣٤٥٦٧"), "+201001234567");
  assert.equal(normalizePhone("‎+20.100.123.4567"), "+201001234567");
  assert.ok(isPhone("+201001234567"));
  assert.ok(!isPhone("01001234567"), "local numbers need a country code");
  assert.ok(!isPhone("+0123456789"));
  assert.ok(!isPhone("+12345"), "too short");
  assert.ok(!isPhone("+1234567890123456"), "too long");
});

test("quantities must be whole numbers from 1 to 999", () => {
  assert.equal(quantityError("1"), null);
  assert.equal(quantityError("999"), null);
  assert.equal(quantityError("٣"), null);
  assert.match(quantityError(""), /Enter/);
  assert.match(quantityError("0"), /at least 1/);
  assert.match(quantityError("1000"), /999/);
  assert.match(quantityError("1.5"), /whole/);
  assert.match(quantityError("-2"), /whole/);
});

test("pricing validation mirrors the server rules", () => {
  assert.deepEqual(validatePricing([], fees), { items: "Add at least one product." });
  const one = [{ id: "a", quantity: "2" }];
  assert.deepEqual(validatePricing(one, fees), {}, "empty adjustments mean zero");
  assert.deepEqual(validatePricing(one, { ...fees, shipping: "25.5", discount: "10.125" }), {});
  assert.ok(validatePricing(one, { ...fees, shipping: "1,000" }).shipping.includes("dot"));
  assert.ok(validatePricing(one, { ...fees, shipping: "-5" }).shipping);
  assert.ok(validatePricing(one, { ...fees, shipping: "1.2345" }).shipping);
  assert.ok(validatePricing(one, { ...fees, shipping: "1234567890" }).shipping);
  assert.ok(validatePricing(one, { ...fees, discountType: "percent", discount: "100.5" }).discount);
  assert.ok(validatePricing(one, { ...fees, discountType: "percent", discount: "12.345" }).discount);
  assert.equal(validatePricing(one, { ...fees, discountType: "percent", discount: "100" }).discount, undefined);
  assert.equal(validatePricing(one, { ...fees, code: " RAMADAN10 " }).discountCode, undefined);
  assert.match(validatePricing(one, { ...fees, code: "TWO WORDS" }).discountCode, /without spaces/);
  assert.match(validatePricing(one, { ...fees, code: "A,B" }).discountCode, /without spaces/);
  assert.match(validatePricing(one, { ...fees, code: "x".repeat(256) }).discountCode, /255/);
  const many = Array.from({ length: MAX_LINES + 1 }, (_, i) => ({ id: String(i), quantity: "1" }));
  assert.match(validatePricing(many, fees).items, /at most 50/);
  assert.ok(validatePricing([{ id: "a", quantity: "0" }], fees)["items.0.quantity"]);
});

test("customer details validation", () => {
  assert.deepEqual(validateDetails({ address, email: "", note: "" }), {});
  const errors = validateDetails({
    address: { ...address, firstName: "  ", phone: "0100 123 4567", countryCode: "", city: "x".repeat(101) },
    email: "mona@",
    note: "x".repeat(1001),
  });
  assert.deepEqual(Object.keys(errors).sort(), [
    "address.city",
    "address.countryCode",
    "address.firstName",
    "address.phone",
    "email",
    "note",
  ]);
  assert.match(errors["address.phone"], /country code/);
  assert.match(validateDetails({ address: { ...address, phone: "" } })["address.phone"], /courier/);
  assert.deepEqual(validateDetails({ address: { ...address, phone: "+20 100 123 4567" }, email: " a@b.co " }), {});
});

test("server errors map to fields or a general list", () => {
  const { fields, general } = splitServerErrors({
    "address.phone": ["Bad phone."],
    "items.0.quantity": ["Too many."],
    items: ["Shirt has insufficient stock."],
    amount: ["Enter a valid EGP amount."],
    discountCode: ["Discount code EXPIRED is no longer valid."],
    revision: ["The revision field is required."],
  });
  assert.equal(fields["address.phone"], "Bad phone.");
  assert.equal(fields["items.0.quantity"], "Too many.");
  assert.equal(fields.items, "Shirt has insufficient stock.");
  assert.equal(fields.adjustments, "Enter a valid EGP amount.");
  assert.equal(fields.discountCode, "Discount code EXPIRED is no longer valid.");
  assert.deepEqual(general, ["The revision field is required."]);
  assert.deepEqual(splitServerErrors(undefined), { fields: {}, general: [] });
});

test("payloads are normalised for the API", () => {
  assert.deepEqual(pricingPayload([{ id: "v1", quantity: "٢" }], { ...fees, shipping: " ٥٠ " }), {
    items: [{ id: "v1", quantity: 2 }],
    shipping: "50",
    discountType: "fixed",
    discount: "0",
  });
  assert.deepEqual(
    pricingPayload([{ id: "v1", quantity: "1" }], { ...fees, code: " RAMADAN10 " }, {
      customerId: "gid://shopify/Customer/7",
      email: "mona@",
      address: { ...address, city: " Cairo ", zip: "" },
    }),
    {
      items: [{ id: "v1", quantity: 1 }],
      shipping: "0",
      discountType: "fixed",
      discount: "0",
      discountCode: "RAMADAN10",
      customerId: "gid://shopify/Customer/7",
      destination: { countryCode: "EG", address1: "12 Tahrir St", city: "Cairo" },
    },
    "half-typed emails are left out so they can't block the price",
  );
  assert.equal(pricingPayload([], fees, { email: "a@b.co" }).email, "a@b.co");
  assert.equal(pricingPayload([], fees, { address: { countryCode: "" } }).destination, undefined);
  const out = addressPayload({ ...address, address2: "  ", phone: "0020 100 123 4567", city: " Cairo " });
  assert.equal(out.address2, null);
  assert.equal(out.city, "Cairo");
  assert.equal(out.phone, "+201001234567");
});

test("picker selections merge into existing lines", () => {
  const picked = [
    {
      title: "Linen shirt",
      images: [{ originalSrc: "product.jpg" }],
      variants: [
        { id: "v1", title: "Medium", price: "450.00", sku: "LS-M" },
        { id: "v2", title: "Default Title", price: "450.00", image: { url: "variant.jpg" } },
        null,
      ],
    },
  ];
  const first = mergeSelection([], picked);
  assert.equal(first.length, 2);
  assert.deepEqual(first[0], {
    id: "v1",
    quantity: "1",
    title: "Linen shirt",
    variant: "Medium",
    sku: "LS-M",
    price: "450.00",
    image: "product.jpg",
  });
  assert.equal(first[1].variant, "", "Default Title is hidden");
  assert.equal(first[1].image, "variant.jpg", "variant image wins");
  const again = mergeSelection(first, [{ title: "Linen shirt", variants: [{ id: "v1" }] }]);
  assert.equal(again[0].quantity, "2", "picking again adds one");
  const capped = mergeSelection([{ ...first[0], quantity: "999" }], [{ variants: [{ id: "v1" }] }]);
  assert.equal(capped[0].quantity, "999");
  const broken = mergeSelection([{ ...first[0], quantity: "" }], [{ variants: [{ id: "v1" }] }]);
  assert.equal(broken[0].quantity, "1");
  assert.deepEqual(mergeSelection(first, undefined), first);
});

test("money keeps the decimals the server sent", () => {
  assert.equal(formatMoney("1250.50", "USD"), "$1,250.50");
  assert.equal(formatMoney("1250.500", "KWD"), "KWD\u00a01,250.500");
  assert.equal(formatMoney("1250", "JPY"), "¥1,250");
  assert.equal(formatMoney("0.00", "EGP"), "E£0.00");
  assert.equal(formatMoney("12.00", "XYZ1"), "12.00 XYZ1", "invalid currency falls back");
  assert.equal(formatMoney(null, "USD"), "—");
  assert.equal(formatMoney("abc", "USD"), "—");
  assert.equal(formatMoney("5.5", ""), "5.5");
});

test("server dates are read as UTC", () => {
  assert.equal(parseServerDate("2026-12-15 19:00:00").toISOString(), "2026-12-15T19:00:00.000Z");
  assert.equal(parseServerDate("2026-12-15T19:00:00+02:00").toISOString(), "2026-12-15T17:00:00.000Z");
  assert.equal(parseServerDate("nope"), null);
  assert.equal(parseServerDate(null), null);
});

test("order dates read like Shopify admin, in the staff timezone", () => {
  const now = new Date("2026-12-16T10:00:00Z");
  const opts = { now, timeZone: "Africa/Cairo" };
  assert.equal(formatOrderDate("2026-12-16 07:05:00", opts), "Today at 9:05 AM");
  // 22:30 UTC on the 15th is already the 16th in Cairo.
  assert.equal(formatOrderDate("2026-12-15 22:30:00", opts), "Today at 12:30 AM");
  assert.equal(formatOrderDate("2026-12-15 12:00:00", opts), "Yesterday at 2:00 PM");
  assert.equal(formatOrderDate("2026-12-12 12:00:00", opts), "Saturday at 2:00 PM");
  assert.equal(formatOrderDate("2026-11-02 12:00:00", opts), "Nov 2 at 2:00 PM");
  assert.equal(formatOrderDate("2025-11-02 12:00:00", opts), "Nov 2, 2025");
  assert.equal(formatOrderDate("", opts), "—");
});

test("local calendar days follow the staff timezone", () => {
  const now = new Date("2026-12-15T23:30:00Z");
  assert.equal(localDate(0, { now, timeZone: "UTC" }), "2026-12-15");
  assert.equal(localDate(0, { now, timeZone: "Africa/Cairo" }), "2026-12-16");
  assert.equal(localDate(-6, { now, timeZone: "Africa/Cairo" }), "2026-12-10");
  assert.equal(localDate(-30, { now: new Date("2026-03-01T12:00:00Z"), timeZone: "UTC" }), "2026-01-30");
});

test("status badges", () => {
  assert.deepEqual(statusBadge(PAYMENT, "PENDING"), {
    label: "Payment pending",
    status: "warning",
    progress: "incomplete",
  });
  assert.equal(statusBadge(FULFILLMENT, "FULFILLED").status, undefined, "settled states stay neutral");
  assert.deepEqual(statusBadge(PAYMENT, "SOMETHING_NEW"), { label: "Something new" });
  assert.equal(statusBadge(PAYMENT, null), null);
});

test("list state from the URL is sanitised", () => {
  const state = readListState(
    new URLSearchParams("view=bogus&q=mona&source=Carrier+pigeon&payment=PAID&fulfillment=IN_PROGRESS&from=2026-12-01&until=nope"),
  );
  assert.deepEqual(state, {
    view: "all",
    q: "mona",
    source: "",
    payment: "PAID",
    fulfillment: "",
    from: "2026-12-01",
    until: "",
  });
});

test("list request lets the view win and drops invalid ranges", () => {
  const base = readListState(new URLSearchParams("view=unpaid&payment=PAID&source=Phone&q=  "));
  assert.deepEqual(listRequest(base, { after: "cursor-1", timeZone: "Africa/Cairo" }), {
    source: "Phone",
    payment: "PENDING",
    cancelled: "no",
    after: "cursor-1",
    tz: "Africa/Cairo",
  });
  const swapped = { ...base, view: "all", from: "2026-12-10", until: "2026-12-01" };
  assert.ok(dateRangeError(swapped));
  assert.equal(listRequest(swapped).from, undefined);
  assert.equal(listRequest({ ...swapped, until: "2026-12-10" }).until, "2026-12-10");
  assert.deepEqual(listRequest(readListState(new URLSearchParams("view=review"))), { status: "unconfirmed" });
});
