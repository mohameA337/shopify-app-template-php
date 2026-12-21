// The storefront checkout's rules (extensions/cod-checkout/assets/cod-rules.js).
import test from "node:test";
import assert from "node:assert/strict";
import * as rules from "../../../extensions/cod-checkout/assets/cod-rules.js";

const fields = { emailField: "optional", address2Field: "optional", companyField: "hidden" };
const egypt = { zones: [{ code: "C", name: "Cairo" }, { code: "GZ", name: "Giza" }], usesPostalCode: true };
const form = {
  "contact.phone": "٠١٠ 0123-4567", "contact.email": "",
  "address.countryCode": "EG", "address.firstName": "Mohamed", "address.lastName": "", "address.address1": "12 Street",
  "address.city": "6th of October", "address.provinceCode": "GZ", "address.zip": "", "address.phone": "",
  "address.company": "ACME", "address.address2": "", discountCode: " SUMMER ", shippingRateHandle: "rate-1",
};
const cart = { token: "t", note: "Ring twice", items: [
  { variant_id: 4455, quantity: 2, properties: { Engraving: "Ali", empty: "", count: 3 }, selling_plan_allocation: null },
] };

test("phone numbers are cleaned like on the server", () => {
  assert.equal(rules.normalizePhone("٠١٠ 0123-4567", "EG"), "+201001234567");
  assert.equal(rules.normalizePhone("(416) 555-1234", "CA"), "+14165551234");
  assert.equal(rules.normalizePhone("0033 6 12 34 56 78", "FR"), "+33612345678");
  assert.equal(rules.normalizePhone("01001234567", "FR"), "01001234567"); // not completed outside Egypt
  assert.equal(rules.normalizePhone("  ", "EG"), "");
  assert.equal(rules.normalizePhone("+20 0100 123 4567", "EG"), "+201001234567"); // one phone, one format
  assert.equal(rules.normalizePhone("0020 0100 123 4567", "CA"), "+201001234567");
});

test("a complete form has no errors", () => {
  assert.deepEqual(rules.validate(form, { fields, region: egypt }), {});
});

test("required fields, phone, email and region are checked", () => {
  const errors = rules.validate({ ...form, "contact.phone": "123", "contact.email": "nope", "address.city": " ", "address.provinceCode": "ZZ" },
    { fields, region: egypt });
  assert.deepEqual(errors, { "contact.phone": "phone", "contact.email": "email", "address.city": "required", "address.provinceCode": "region" });
});

test("the merchant's field choices", () => {
  const required = { emailField: "required", address2Field: "required", companyField: "required" };
  const errors = rules.validate({ ...form, "address.company": "" }, { fields: required, region: egypt });
  assert.deepEqual(errors, { "contact.email": "required", "address.address2": "required", "address.company": "required" });
  assert.deepEqual(rules.validate({ ...form, "contact.email": "bad" }, { fields: { ...fields, emailField: "hidden" }, region: egypt }), {});
});

test("a country without regions needs none", () => {
  assert.deepEqual(rules.validate({ ...form, "address.provinceCode": "" }, { fields, region: { zones: [] } }), {});
});

test("cart lines carry variant, quantity and text properties", () => {
  assert.deepEqual(rules.cartLines(cart), [{ variantId: 4455, quantity: 2, properties: { Engraving: "Ali", count: "3" } }]);
});

test("carts the checkout can't take", () => {
  assert.equal(rules.cartBlocker({ items: [] }), "empty");
  assert.equal(rules.cartBlocker({ items: [{ selling_plan_allocation: { id: 1 } }] }), "subscription");
  assert.equal(rules.cartBlocker(cart), null);
});

test("the order request", () => {
  const body = rules.orderBody(form, cart, fields);
  assert.equal(body.contact.phone, "+201001234567");
  assert.equal(body.contact.email, null);
  assert.equal(body.address.company, null); // hidden by the merchant
  assert.equal(body.address.provinceCode, "GZ");
  assert.equal(body.discountCode, "SUMMER");
  assert.equal(body.note, "Ring twice");
  assert.equal(body.shippingRateHandle, "rate-1");
});

test("the quote request only has what changes the price", () => {
  assert.deepEqual(rules.quoteBody(form, cart).address, { countryCode: "EG", provinceCode: "GZ", city: "6th of October", zip: null });
});

test("the same order gives the same fingerprint whatever the key order", () => {
  assert.equal(rules.fingerprint({ a: 1, b: [1, { c: 2, d: 3 }] }), rules.fingerprint({ b: [1, { d: 3, c: 2 }], a: 1 }));
  assert.notEqual(rules.fingerprint({ a: 1 }), rules.fingerprint({ a: 2 }));
});

test("a logged-in customer's default address is used, in a country the store ships to", () => {
  const customer = { firstName: "Ahmed", email: "a@x.com", phone: "+201001234567", addresses: [
    { id: "1", address1: "Old", countryCode: "FR", default: false },
    { id: "2", firstName: "Ahmed", address1: "Home", city: "Cairo", provinceCode: "C", countryCode: "EG", default: true },
  ] };
  const filled = rules.prefill(customer, "EG", ["CA", "EG"]);
  assert.equal(filled["address.address1"], "Home");
  assert.equal(filled["address.countryCode"], "EG");
  assert.equal(filled["contact.email"], "a@x.com");
  assert.equal(rules.prefill(null, "EG", ["CA"])["address.countryCode"], "CA");
});

test("a saved address in a country the store doesn't ship to is never used", () => {
  const customer = { firstName: "Ahmed", lastName: "Ali", addresses: [
    { id: "1", address1: "Riyadh street", city: "Riyadh", countryCode: "SA", default: true },
  ] };
  const filled = rules.prefill(customer, "EG", ["CA", "EG"]);
  assert.equal(filled["address.address1"], ""); // not the Saudi street under Egypt
  assert.equal(filled["address.countryCode"], "EG");
  assert.equal(filled["address.firstName"], "Ahmed"); // the name still helps
});
