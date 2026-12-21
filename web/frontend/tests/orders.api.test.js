// The Shopify calls in components/orders/api.js, with Shopify faked by
// replacing the browser's fetch.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { checkSubmission, createOrder, listOrders, OrderProblem, OrderRefused, priceOrder } from "../components/orders/api.js";
import { ShopifyError, ShopifyUnreachable } from "../components/orders/shopify.js";

let sent; // every GraphQL request: { query, variables }
let answers; // queued responses, in order

beforeEach(() => {
  sent = [];
  answers = [];
  globalThis.fetch = async (url, init) => {
    assert.equal(url, "shopify:admin/api/graphql.json");
    const request = JSON.parse(init.body);
    // The hidden "source" field already exists in this fake store.
    if (request.query.includes("metafieldDefinition(")) {
      return new Response(JSON.stringify({ data: { metafieldDefinition: { id: "def-1", capabilities: { adminFilterable: { enabled: true } } } } }));
    }
    // New drafts are ready at once here, unless a test queues another answer.
    if (request.query.includes("ready order { id }") && !answers[0]?.data?.draftOrder?.hasOwnProperty("ready")) {
      return new Response(JSON.stringify({ data: { draftOrder: { ready: true, order: null } } }));
    }
    sent.push(request);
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
            requiresShipping: true,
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

// The two tidy-up answers: source saved, then tags removed.
const tidied = () => {
  reply({ metafieldsSet: { metafields: [{ id: "m1" }], userErrors: [] } });
  reply({ tagsRemove: { userErrors: [] } });
};

test("createOrder makes an unpaid draft, completes it, and leaves only the source tag on the order", async () => {
  reply({ draftOrders: { nodes: [] } });
  reply({ draftOrderCreate: { draftOrder: { id: "D1" }, userErrors: [] } });
  reply({ draftOrderComplete: { draftOrder: { order: { id: "O1", name: "#1001" } }, userErrors: [] } });
  tidied();

  const drafts = [];
  const created = await createOrder(
    { ...order, address: { ...order.address, phone: "+201000000000" }, source: "Phone", note: "" },
    { submissionId: "abc", codTermsId: "TERMS-7", onDraftCreated: (id) => drafts.push(id) },
  );
  assert.deepEqual(drafts, ["D1"], "the page is told the draft's id straight away");
  assert.deepEqual(created, { id: "O1", name: "#1001" });
  const input = sent[1].variables.input;
  assert.deepEqual(input.paymentTerms, { paymentTermsTemplateId: "TERMS-7" });
  assert.deepEqual(input.tags, ["laravel-template-dev", "Phone", "source:Phone", "submission-abc"]);
  assert.equal(input.customAttributes, undefined, "no extra lines in the order details");

  assert.deepEqual(sent[3].variables.metafields, [{ ownerId: "O1", namespace: "$app", key: "source", type: "single_line_text_field", value: "Phone" }]);
  assert.deepEqual(sent[4].variables, { id: "O1", tags: ["laravel-template-dev", "source:Phone", "submission-abc"] }, "then the internal tags are removed; \"Phone\" stays");
});

test("once the order exists its payment terms are removed, so Shopify doesn't show \"Due when entire order is fulfilled\"", async () => {
  reply({ draftOrders: { nodes: [] } });
  reply({ draftOrderCreate: { draftOrder: { id: "D1" }, userErrors: [] } });
  reply({ draftOrderComplete: { draftOrder: { order: { id: "O1", name: "#1001", paymentTerms: { id: "PT-9" } } }, userErrors: [] } });
  tidied();
  reply({ paymentTermsDelete: { deletedId: "PT-9", userErrors: [] } });

  const created = await createOrder({ ...order, source: "Phone", note: "" }, { submissionId: "abc", codTermsId: "TERMS-7" });
  assert.deepEqual(created, { id: "O1", name: "#1001" });
  assert.equal(sent[1].variables.input.paymentTerms.paymentTermsTemplateId, "TERMS-7", "created unpaid with the terms");
  assert.match(sent.at(-1).query, /paymentTermsDelete/);
  assert.deepEqual(sent.at(-1).variables, { id: "PT-9" }, "then the terms are removed");
});

test("the order is still returned when removing its payment terms fails", async () => {
  reply({ draftOrders: { nodes: [] } });
  reply({ draftOrderCreate: { draftOrder: { id: "D1" }, userErrors: [] } });
  reply({ draftOrderComplete: { draftOrder: { order: { id: "O1", name: "#1001", paymentTerms: { id: "PT-9" } } }, userErrors: [] } });
  tidied();
  answers.push(new TypeError("Failed to fetch"));

  assert.deepEqual(await createOrder({ ...order, source: "Phone", note: "" }, { submissionId: "abc", codTermsId: "T" }), { id: "O1", name: "#1001" });
});

test("retrying a submission reuses its draft instead of creating another", async () => {
  reply({ draftOrders: { nodes: [draftOrder("D1", { id: "O1", name: "#1001" })] } });
  tidied();
  assert.deepEqual(await createOrder(order, { submissionId: "abc", codTermsId: "T" }), { id: "O1", name: "#1001" });
  assert.equal(sent.filter((r) => /draftOrderCreate/.test(r.query)).length, 0, "nothing new was created");
});

test("a refused completion deletes the draft and reports why", async () => {
  reply({ draftOrders: { nodes: [] } });
  reply({ draftOrderCreate: { draftOrder: { id: "D1" }, userErrors: [] } });
  reply({ draftOrderComplete: { draftOrder: null, userErrors: [{ message: "Snowboard is out of stock." }] } });
  reply({ draftOrder: { id: "D1", ready: true, tags: [], order: null } });
  reply({ draftOrderDelete: { deletedId: "D1" } });
  await assert.rejects(createOrder(order, { submissionId: "abc", codTermsId: "T" }), (e) => e instanceof OrderRefused && e.message === "Snowboard is out of stock.");
  assert.match(sent[4].query, /draftOrderDelete/);
});

test("a draft completed meanwhile (another tab) is returned, not deleted", async () => {
  reply({ draftOrder: { id: "D1", tags: ["submission-abc"], order: null } }); // open when we look
  reply({ draftOrderComplete: { draftOrder: null, userErrors: [{ message: "This draft order has already been completed." }] } });
  reply({ draftOrder: { id: "D1", tags: ["submission-abc"], order: { id: "O1", name: "#1001" } } }); // the other tab won
  tidied();
  assert.deepEqual(await checkSubmission({ submissionId: "abc", draftId: "D1" }), { id: "O1", name: "#1001" });
  assert.equal(sent.some((r) => /draftOrderDelete/.test(r.query)), false);
});



test("Shopify being busy while completing is not a refusal, so the submission keeps its id", async () => {
  reply({ draftOrders: { nodes: [] } });
  reply({ draftOrderCreate: { draftOrder: { id: "D1" }, userErrors: [] } });
  answers.push({ status: 429 });
  await assert.rejects(createOrder(order, { submissionId: "abc", codTermsId: "T" }), (e) => !(e instanceof OrderRefused) && /busy/.test(e.message));
  assert.equal(sent.some((r) => /draftOrderDelete/.test(r.query)), false, "the draft is kept for Check status");
});

test("a known draft id is looked up directly instead of through search", async () => {
  reply({ draftOrder: { id: "D1", tags: ["submission-abc"], order: { id: "O1", name: "#1001" } } });
  tidied();
  assert.deepEqual(await checkSubmission({ submissionId: "abc", draftId: "D1" }), { id: "O1", name: "#1001" });
  assert.match(sent[0].query, /draftOrder\(id:/);
});

test("Arabic digits become numbers for Shopify", async () => {
  reply(calculated());
  await priceOrder({ ...order, items: [{ id: order.items[0].id, quantity: "٢" }], customDiscount: { type: "fixed", value: "٥٠" } });
  assert.equal(sent[0].variables.input.lineItems[0].quantity, 2);
  assert.equal(sent[0].variables.input.appliedDiscount.value, 50);
});

test("a lost connection is reported as unknown, and checkSubmission resolves it", async () => {
  reply({ draftOrders: { nodes: [] } });
  answers.push(new TypeError("Failed to fetch"));
  await assert.rejects(createOrder(order, { submissionId: "abc", codTermsId: "T" }), ShopifyUnreachable);

  reply({ draftOrders: { nodes: [] } });
  assert.equal(await checkSubmission({ submissionId: "abc" }), null, "nothing was created");

  reply({ draftOrders: { nodes: [draftOrder("D1")] } });
  reply({ draftOrderComplete: { draftOrder: { order: { id: "O1", name: "#1001" } }, userErrors: [] } });
  tidied();
  assert.deepEqual(await checkSubmission({ submissionId: "abc" }), { id: "O1", name: "#1001" }, "the draft Shopify kept is finished");
});

test("Shopify errors become readable messages", async () => {
  answers.push({ status: 429 });
  await assert.rejects(priceOrder(order), /Shopify is busy/);
  answers.push({ status: 500 });
  await assert.rejects(priceOrder(order), ShopifyUnreachable);
  answers.push({ errors: [{ message: "Access denied" }] });
  await assert.rejects(priceOrder(order), /don't have permission/);
});

test("listOrders searches this app's orders and maps them to rows", async () => {
  reply({
    orders: {
      pageInfo: { hasNextPage: true, endCursor: "c2" },
      nodes: [
        {
          id: "gid://shopify/Order/1",
          name: "#1001",
          createdAt: "2026-12-17T09:00:00Z",
          cancelledAt: null,
          tags: [],
          source: { value: "WhatsApp" },
          displayFinancialStatus: "PENDING",
          displayFulfillmentStatus: "UNFULFILLED",
          customer: null,
          shippingAddress: { name: "Mona Adel", validationResultSummary: "WARNING" },
          currentTotalPriceSet: { shopMoney: { amount: "135.0", currencyCode: "EGP" } },
        },
      ],
    },
  });
  const state = { view: "all", q: "", source: "", payment: "", fulfillment: "", from: "", until: "" };
  const { rows, next } = await listOrders({ state, after: "c1" });
  assert.equal(next, "c2");
  assert.equal(sent[0].variables.after, "c1");
  assert.equal(sent[0].variables.query, "(tag:'laravel-template-dev' OR metafields.$app.source:*)");
  assert.equal(rows[0].source, "WhatsApp", "read from the hidden field");
  assert.equal(rows[0].customer, "Mona Adel");
  assert.equal(rows[0].addressCheck, "WARNING");
});

test("a fixed discount larger than the products' total is refused", async () => {
  reply(calculated());
  await assert.rejects(priceOrder({ ...order, customDiscount: { type: "fixed", value: "1500" } }), (e) => e instanceof OrderProblem && e.field === "customDiscount");
});

test("Shopify refusing something other than the products is a general error", async () => {
  reply({ draftOrderCalculate: { calculatedDraftOrder: null, userErrors: [{ field: ["shippingAddress", "phone"], message: "Phone is invalid" }] } });
  await assert.rejects(priceOrder(order), (e) => e instanceof ShopifyError && !(e instanceof OrderProblem) && e.message === "Phone is invalid");
  reply({ draftOrderCalculate: { calculatedDraftOrder: null, userErrors: [{ field: ["lineItems", "0"], message: "Variant is unavailable" }] } });
  await assert.rejects(priceOrder(order), (e) => e instanceof OrderProblem && e.field === "items");
});

test("the order keeps its tags if the source can't be saved, so it never disappears from the list", async () => {
  reply({ draftOrders: { nodes: [] } });
  reply({ draftOrderCreate: { draftOrder: { id: "D1" }, userErrors: [] } });
  reply({ draftOrderComplete: { draftOrder: { order: { id: "O1", name: "#1001" } }, userErrors: [] } });
  reply({ metafieldsSet: { metafields: [], userErrors: [{ message: "Access denied" }] } });
  const created = await createOrder({ ...order, address: { ...order.address, phone: "+201000000000" }, source: "Phone", note: "" }, { submissionId: "abc", codTermsId: "T" });
  assert.deepEqual(created, { id: "O1", name: "#1001" }, "the order is still created");
  assert.equal(sent.some((r) => /tagsRemove/.test(r.query)), false, "tags were not removed");
});

test("when nothing can be shipped, the product causing it is named", async () => {
  const board = calculated().draftOrderCalculate.calculatedDraftOrder.lineItems[0];
  const thirdParty = { ...board, name: "The 3p Fulfilled Snowboard", variant: { ...board.variant, id: "gid://shopify/ProductVariant/3" } };
  reply(calculated({ lineItems: [board, thirdParty], availableShippingRates: [] }));
  // Each product checked on its own: the first ships, the 3p one doesn't.
  reply({ draftOrderCalculate: { calculatedDraftOrder: { availableShippingRates: [{ handle: "std" }] } } });
  reply({ draftOrderCalculate: { calculatedDraftOrder: { availableShippingRates: [] } } });
  const quote = await priceOrder(order);
  assert.deepEqual(quote.unshippable, ["The 3p Fulfilled Snowboard"]);
  assert.deepEqual(quote.shippingRates, []);
});

test("an order of gift cards needs no shipping", async () => {
  const card = { ...calculated().draftOrderCalculate.calculatedDraftOrder.lineItems[0], name: "Gift Card", requiresShipping: false };
  reply(calculated({ lineItems: [card], availableShippingRates: [] }));
  const quote = await priceOrder(order);
  assert.equal(quote.shippingNeeded, false);
  assert.equal(sent.length, 1, "no per-product checks");
});

test("a draft Shopify is still preparing is waited for, then completed", async () => {
  reply({ draftOrders: { nodes: [] } });
  reply({ draftOrderCreate: { draftOrder: { id: "D1" }, userErrors: [] } });
  reply({ draftOrder: { ready: false, order: null } });
  reply({ draftOrder: { ready: true, order: null } });
  reply({ draftOrderComplete: { draftOrder: { order: { id: "O1", name: "#1001" } }, userErrors: [] } });
  tidied();
  const created = await createOrder(order, { submissionId: "abc", codTermsId: "T", waitOptions: { tries: 3, delay: 1 } });
  assert.deepEqual(created, { id: "O1", name: "#1001" });
});

test("a draft that is never ready is kept for Check status, not deleted as refused", async () => {
  reply({ draftOrders: { nodes: [] } });
  reply({ draftOrderCreate: { draftOrder: { id: "D1" }, userErrors: [] } });
  reply({ draftOrder: { ready: false, order: null } });
  reply({ draftOrderComplete: { draftOrder: null, userErrors: [{ message: "Draft order is not ready." }] } });
  reply({ draftOrder: { id: "D1", ready: false, tags: [], order: null } });
  await assert.rejects(
    createOrder(order, { submissionId: "abc", codTermsId: "T", waitOptions: { tries: 1, delay: 1 } }),
    (e) => e instanceof ShopifyError && !(e instanceof OrderRefused),
  );
  assert.equal(sent.some((r) => /draftOrderDelete/.test(r.query)), false);
});

test("naming unshippable products never breaks the price when a check fails", async () => {
  const board = calculated().draftOrderCalculate.calculatedDraftOrder.lineItems[0];
  const other = { ...board, name: "Other", variant: { ...board.variant, id: "gid://shopify/ProductVariant/2" } };
  reply(calculated({ lineItems: [board, other], availableShippingRates: [] }));
  answers.push({ status: 429 });
  reply({ draftOrderCalculate: { calculatedDraftOrder: { availableShippingRates: [] } } });
  const quote = await priceOrder(order);
  assert.equal(quote.unshippable.length, 1, "the busy check is skipped, the other still reported");
});
