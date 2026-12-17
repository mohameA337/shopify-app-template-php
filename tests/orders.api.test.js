// The Shopify calls in components/orders/api.js, with Shopify faked by
// replacing the browser's fetch.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { checkSubmission, createOrder, listOrders, OrderProblem, priceOrder } from "../components/orders/api.js";
import { ShopifyError, ShopifyUnreachable } from "../components/orders/shopify.js";

let sent; // every GraphQL request: { query, variables }
let answers; // queued responses, in order

beforeEach(() => {
  sent = [];
  answers = [];
  globalThis.fetch = async (url, init) => {
    assert.equal(url, "shopify:admin/api/graphql.json");
    sent.push(JSON.parse(init.body));
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return new Response(JSON.stringify(next), { status: next.status ?? 200 });
  };
});

const reply = (data) => answers.push({ data });
const money = (amount) => ({ shopMoney: { amount } });

const order = {
  items: [{ id: "gid://shopify/ProductVariant/1", quantity: "2" }],
  customerId: null,
  email: "",
  address: { countryCode: "EG", provinceCode: "GZ", province: "Giza", city: "Giza", zip: "", address1: "1 Road" },
  discountCode: "",
  customDiscount: { type: "percent", value: "10" },
  shippingRate: { handle: "std-50", title: "Standard", price: { amount: "50.0", currencyCode: "EGP" } },
};

function calculated(overrides = {}) {
  return {
    draftOrderCalculate: {
      userErrors: [],
      calculatedDraftOrder: {
        currencyCode: "EGP",
        taxesIncluded: true,
        discountCodes: [],
        lineItems: [
          {
            name: "Snowboard",
            quantity: 2,
            originalUnitPriceSet: money("600.0"),
            originalTotalSet: money("1200.0"),
            variant: { id: order.items[0].id, inventoryQuantity: 5, inventoryPolicy: "DENY", inventoryItem: { tracked: true }, product: { status: "ACTIVE" } },
          },
        ],
        platformDiscounts: [{ code: null, title: "Winter sale", shortSummary: "5% off", automaticDiscount: true, totalAmount: { amount: "60.0" } }],
        appliedDiscount: { amountSet: money("114.0") },
        availableShippingRates: [order.shippingRate],
        totalLineItemsPriceSet: money("1200.0"),
        totalShippingPriceSet: money("50.0"),
        totalTaxSet: money("140.0"),
        totalPriceSet: money("1076.0"),
        warnings: [],
        ...overrides,
      },
    },
  };
}

test("priceOrder asks Shopify with the store's own rules and reads back every amount", async () => {
  reply(calculated());
  const quote = await priceOrder(order);

  const input = sent[0].variables.input;
  assert.equal(input.acceptAutomaticDiscounts, true, "automatic discounts apply");
  assert.deepEqual(input.appliedDiscount, { title: "Custom discount", valueType: "PERCENTAGE", value: 10 });
  assert.deepEqual(input.shippingLine, { shippingRateHandle: "std-50", title: "Standard", priceWithCurrency: { amount: "50.0", currencyCode: "EGP" } });
  assert.deepEqual(input.shippingAddress, { countryCode: "EG", provinceCode: "GZ", city: "Giza", address1: "1 Road" }, "region sent as its code");

  assert.deepEqual(quote.discounts, [{ label: "Winter sale", summary: "5% off", automatic: true, amount: "60.0" }]);
  assert.equal(quote.customDiscount, "114.0");
  assert.equal(quote.total, "1076.0");
  assert.deepEqual(quote.shippingRates, [order.shippingRate]);
});

test("priceOrder explains a refused code and out-of-stock products", async () => {
  reply(calculated({ warnings: [{ field: "discount_codes", message: "Add 1 more item to use FREESHIP." }] }));
  await assert.rejects(priceOrder({ ...order, discountCode: "FREESHIP" }), (e) => e instanceof OrderProblem && e.field === "discountCode" && /1 more item/.test(e.message));

  const lines = calculated().draftOrderCalculate.calculatedDraftOrder.lineItems;
  reply(calculated({ lineItems: [{ ...lines[0], variant: { ...lines[0].variant, inventoryQuantity: 1 } }] }));
  await assert.rejects(priceOrder(order), (e) => e instanceof OrderProblem && e.field === "items" && /only 1 in stock/.test(e.message));
});

const draftOrder = (id, order = null) => ({ id, tags: [`submission-abc`], order });

test("createOrder makes an unpaid, tagged draft and completes it", async () => {
  reply({ draftOrders: { nodes: [] } });
  reply({ draftOrderCreate: { draftOrder: { id: "D1" }, userErrors: [] } });
  reply({ draftOrderComplete: { draftOrder: { order: { id: "O1", name: "#1001" } }, userErrors: [] } });

  const created = await createOrder({ ...order, address: { ...order.address, phone: "+201000000000" }, source: "Phone", note: "" }, "abc", "TERMS-7");
  assert.deepEqual(created, { id: "O1", name: "#1001" });
  const input = sent[1].variables.input;
  assert.deepEqual(input.paymentTerms, { paymentTermsTemplateId: "TERMS-7" });
  assert.ok(input.tags.includes("submission-abc") && input.tags.includes("source:Phone"));
});

test("retrying a submission reuses its draft instead of creating another", async () => {
  reply({ draftOrders: { nodes: [draftOrder("D1", { id: "O1", name: "#1001" })] } });
  assert.deepEqual(await createOrder(order, "abc", "T"), { id: "O1", name: "#1001" });
  assert.equal(sent.length, 1, "only looked it up");
});

test("a refused completion deletes the draft and reports why", async () => {
  reply({ draftOrders: { nodes: [] } });
  reply({ draftOrderCreate: { draftOrder: { id: "D1" }, userErrors: [] } });
  reply({ draftOrderComplete: { draftOrder: null, userErrors: [{ message: "Snowboard is out of stock." }] } });
  reply({ draftOrderDelete: { deletedId: "D1" } });
  await assert.rejects(createOrder(order, "abc", "T"), (e) => e instanceof ShopifyError && e.message === "Snowboard is out of stock.");
  assert.match(sent[3].query, /draftOrderDelete/);
});

test("a lost connection is reported as unknown, and checkSubmission resolves it", async () => {
  reply({ draftOrders: { nodes: [] } });
  answers.push(new TypeError("Failed to fetch"));
  await assert.rejects(createOrder(order, "abc", "T"), ShopifyUnreachable);

  reply({ draftOrders: { nodes: [] } });
  assert.equal(await checkSubmission("abc"), null, "nothing was created");

  reply({ draftOrders: { nodes: [draftOrder("D1")] } });
  reply({ draftOrderComplete: { draftOrder: { order: { id: "O1", name: "#1001" } }, userErrors: [] } });
  assert.deepEqual(await checkSubmission("abc"), { id: "O1", name: "#1001" }, "the draft Shopify kept is finished");
});

test("Shopify errors become readable messages", async () => {
  answers.push({ status: 429 });
  await assert.rejects(priceOrder(order), /Shopify is busy/);
  answers.push({ status: 500 });
  await assert.rejects(priceOrder(order), ShopifyUnreachable);
  answers.push({ errors: [{ message: "Access denied" }] });
  await assert.rejects(priceOrder(order), /doesn't have permission/);
});

test("listOrders maps Shopify orders to rows", async () => {
  reply({
    orders: {
      pageInfo: { hasNextPage: true, endCursor: "c2" },
      nodes: [
        {
          id: "gid://shopify/Order/1",
          name: "#1001",
          createdAt: "2026-12-17T09:00:00Z",
          cancelledAt: null,
          tags: ["laravel-template-dev", "source:WhatsApp", "submission-abc"],
          displayFinancialStatus: "PENDING",
          displayFulfillmentStatus: "UNFULFILLED",
          customer: null,
          shippingAddress: { name: "Mona Adel", validationResultSummary: "WARNING" },
          currentTotalPriceSet: { shopMoney: { amount: "135.0", currencyCode: "EGP" } },
        },
      ],
    },
  });
  const { rows, next } = await listOrders({ search: "tag:'laravel-template-dev'", drafts: false, after: "c1" });
  assert.equal(next, "c2");
  assert.deepEqual(sent[0].variables, { query: "tag:'laravel-template-dev'", after: "c1" });
  assert.equal(rows[0].source, "WhatsApp");
  assert.equal(rows[0].submissionId, "abc");
  assert.equal(rows[0].customer, "Mona Adel");
  assert.equal(rows[0].addressCheck, "WARNING");
});
