// Every Shopify call the order pages make, in one place.
//
// An "order" (what the Create order form holds) looks like:
//   { items: [{ id, quantity }], customerId, email, address, source, note,
//     discountCode, customDiscount: { type: "fixed" | "percent", value },
//     shippingRate: { handle, title, price } | null }

import { adminGraphql, ShopifyError } from "./shopify.js";

export const APP_TAG = "laravel-template-dev";

const money = (bag) => (bag?.shopMoney ?? bag)?.amount ?? "0";

// --- Store settings ----------------------------------------------------------

const SHOP = `{
  shop { currencyCode shipsToCountries }
  paymentTermsTemplates { id paymentTermsType }
}`;

// Read once when the Create order page opens: the merchant's currency, the
// countries they ship to, and the "Due on fulfillment" payment terms that
// make an order unpaid until the courier collects (cash on delivery).
export async function loadStore() {
  const { shop, paymentTermsTemplates: terms } = await adminGraphql(SHOP);
  const cod = terms.find((t) => t.paymentTermsType === "FULFILLMENT") ?? terms.find((t) => t.paymentTermsType === "RECEIPT");
  return { currency: shop.currencyCode, countries: shop.shipsToCountries, codTermsId: cod?.id ?? null };
}

// --- Customers ---------------------------------------------------------------

const CUSTOMERS = `query ($query: String!) {
  customers(first: 8, query: $query) {
    nodes {
      id displayName
      defaultEmailAddress { emailAddress }
      defaultPhoneNumber { phoneNumber }
      defaultAddress { firstName lastName address1 address2 city province provinceCode zip countryCodeV2 phone }
    }
  }
}`;

export async function searchCustomers(text) {
  const words = text.replace(/[^\p{L}\p{N}@.+_-]+/gu, " ").trim();
  if (words.length < 2) return [];
  const query = /^\+?[\d ]+$/.test(words) ? `phone:${words.replace(/ /g, "")}*` : `${words}*`;
  return (await adminGraphql(CUSTOMERS, { query })).customers.nodes;
}

// --- Pricing -----------------------------------------------------------------

// Shopify knows a region by its code; the name is only sent when there is no
// code (when Shopify's region list couldn't be loaded).
function shippingAddress(address) {
  const fields = Object.entries(address).filter(([key, value]) => value && !(key === "province" && address.provinceCode));
  return Object.fromEntries(fields);
}

// The part of a Shopify draft order that decides the price.
function pricingInput(order) {
  const input = {
    lineItems: order.items.map(({ id, quantity }) => ({ variantId: id, quantity: Number(quantity) })),
    acceptAutomaticDiscounts: true,
    discountCodes: order.discountCode ? [order.discountCode] : [],
  };
  const custom = Number(order.customDiscount.value);
  if (custom > 0) {
    input.appliedDiscount = {
      title: "Custom discount",
      valueType: order.customDiscount.type === "percent" ? "PERCENTAGE" : "FIXED_AMOUNT",
      value: custom,
    };
  }
  if (order.customerId) input.purchasingEntity = { customerId: order.customerId };
  if (order.email) input.email = order.email;
  // The address decides which shipping rates, discounts and taxes apply.
  if (order.address.countryCode) input.shippingAddress = shippingAddress(order.address);
  if (order.shippingRate) {
    input.shippingLine = {
      shippingRateHandle: order.shippingRate.handle,
      title: order.shippingRate.title,
      priceWithCurrency: { amount: order.shippingRate.price.amount, currencyCode: order.shippingRate.price.currencyCode },
    };
  }
  return input;
}

const CALCULATE = `mutation ($input: DraftOrderInput!) {
  draftOrderCalculate(input: $input) {
    calculatedDraftOrder {
      currencyCode taxesIncluded discountCodes
      lineItems {
        name quantity
        originalUnitPriceSet { shopMoney { amount } }
        originalTotalSet { shopMoney { amount } }
        variant { id inventoryQuantity inventoryPolicy inventoryItem { tracked } product { status } }
      }
      platformDiscounts { code title shortSummary automaticDiscount totalAmount { amount } }
      appliedDiscount { amountSet { shopMoney { amount } } }
      availableShippingRates { handle title price { amount currencyCode } }
      totalLineItemsPriceSet { shopMoney { amount } }
      totalShippingPriceSet { shopMoney { amount } }
      totalTaxSet { shopMoney { amount } }
      totalPriceSet { shopMoney { amount } }
      warnings { field message }
    }
    userErrors { message }
  }
}`;

// A problem with what was entered, tied to a form field.
export class OrderProblem extends Error {
  constructor(field, message) {
    super(message);
    this.field = field;
  }
}

// Shopify prices the order exactly as it will be charged. Nothing is saved.
export async function priceOrder(order) {
  const { draftOrderCalculate: result } = await adminGraphql(CALCULATE, { input: pricingInput(order) });
  if (result.userErrors.length) throw new OrderProblem("items", result.userErrors.map((e) => e.message).join(" "));
  const calc = result.calculatedDraftOrder;

  for (const line of calc.lineItems) {
    const variant = line.variant;
    if (!variant || variant.product.status !== "ACTIVE") {
      throw new OrderProblem("items", `${line.name} can't be sold right now. Remove it and browse again.`);
    }
    if (variant.inventoryItem.tracked && variant.inventoryPolicy === "DENY" && variant.inventoryQuantity < line.quantity) {
      throw new OrderProblem("items", `${line.name} has only ${Math.max(variant.inventoryQuantity, 0)} in stock.`);
    }
  }

  // Shopify silently skips codes it won't apply. Say why instead.
  if (order.discountCode && !calc.discountCodes.some((c) => c.toLowerCase() === order.discountCode.toLowerCase())) {
    const reasons = calc.warnings.filter((w) => /discount/i.test(w.field)).map((w) => w.message);
    throw new OrderProblem("discountCode", reasons.join(" ") || `The code “${order.discountCode}” can't be used on this order.`);
  }

  return {
    currency: calc.currencyCode,
    taxesIncluded: calc.taxesIncluded,
    lines: calc.lineItems.map((line) => ({
      id: line.variant.id,
      name: line.name,
      quantity: line.quantity,
      unitPrice: money(line.originalUnitPriceSet),
      total: money(line.originalTotalSet),
    })),
    // Codes and automatic discounts, as Shopify applied them.
    discounts: calc.platformDiscounts.map((d) => ({
      label: d.code || d.title,
      summary: d.shortSummary,
      automatic: d.automaticDiscount,
      amount: d.totalAmount.amount,
    })),
    customDiscount: money(calc.appliedDiscount?.amountSet),
    shippingRates: calc.availableShippingRates,
    subtotal: money(calc.totalLineItemsPriceSet),
    shipping: money(calc.totalShippingPriceSet),
    tax: money(calc.totalTaxSet),
    total: money(calc.totalPriceSet),
  };
}

// --- Creating the order --------------------------------------------------------
//
// Every order carries a "submission-<id>" tag. Before creating anything we
// look for that tag, so retrying a submission returns the same order instead
// of making a second one.

const ORDER_FIELDS = "id name";

const FIND_DRAFT = `query ($query: String!) {
  draftOrders(first: 2, query: $query) { nodes { id tags order { ${ORDER_FIELDS} } } }
}`;
const CREATE_DRAFT = `mutation ($input: DraftOrderInput!) {
  draftOrderCreate(input: $input) { draftOrder { id } userErrors { message } }
}`;
const COMPLETE_DRAFT = `mutation ($id: ID!) {
  draftOrderComplete(id: $id) { draftOrder { order { ${ORDER_FIELDS} } } userErrors { message } }
}`;
const DELETE_DRAFT = `mutation ($id: ID!) {
  draftOrderDelete(input: { id: $id }) { deletedId }
}`;

const submissionTag = (id) => `submission-${id}`;

async function findDraft(submissionId) {
  const tag = submissionTag(submissionId);
  const { draftOrders } = await adminGraphql(FIND_DRAFT, { query: `tag:'${tag}'` });
  return draftOrders.nodes.find((draft) => draft.tags.includes(tag)) ?? null;
}

// Turns a draft into a real order. If Shopify refuses (e.g. out of stock),
// the draft is deleted so it can't be completed later with an old cart.
async function completeDraft(draftId) {
  const { draftOrderComplete: result } = await adminGraphql(COMPLETE_DRAFT, { id: draftId });
  if (result.draftOrder?.order) return result.draftOrder.order;
  await adminGraphql(DELETE_DRAFT, { id: draftId }).catch(() => {});
  throw new ShopifyError(result.userErrors.map((e) => e.message).join(" ") || "Shopify didn't create the order.");
}

const finishDraft = (draft) => draft.order ?? completeDraft(draft.id);

// Returns { id, name } of the order. Throws ShopifyError when Shopify refused
// (safe to fix and submit again) and ShopifyUnreachable when it's unknown
// whether the order exists (use checkSubmission before trying again).
export async function createOrder(order, submissionId, codTermsId) {
  const existing = await findDraft(submissionId);
  if (existing) return finishDraft(existing);

  const input = {
    ...pricingInput(order),
    phone: order.address.phone,
    paymentTerms: { paymentTermsTemplateId: codTermsId },
    tags: [APP_TAG, order.source, `source:${order.source}`, "payment:cod", submissionTag(submissionId)],
    customAttributes: [{ key: "Payment method", value: "Cash on delivery" }],
    ...(order.note ? { note: order.note } : {}),
  };
  const { draftOrderCreate: created } = await adminGraphql(CREATE_DRAFT, { input });
  if (!created.draftOrder) throw new ShopifyError(created.userErrors.map((e) => e.message).join(" "));
  return completeDraft(created.draftOrder.id);
}

// After an interrupted submission: the order if Shopify has it, otherwise null
// (nothing was created, so it's safe to submit again).
export async function checkSubmission(submissionId) {
  const draft = await findDraft(submissionId);
  return draft ? finishDraft(draft) : null;
}

// --- Orders list -------------------------------------------------------------

const ORDERS = `query ($query: String!, $after: String) {
  orders(first: 25, after: $after, query: $query, sortKey: CREATED_AT, reverse: true) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id name createdAt cancelledAt tags
      displayFinancialStatus displayFulfillmentStatus
      customer { displayName }
      shippingAddress { name validationResultSummary }
      currentTotalPriceSet { shopMoney { amount currencyCode } }
    }
  }
}`;

const UNFINISHED_DRAFTS = `query ($query: String!, $after: String) {
  draftOrders(first: 25, after: $after, query: $query, sortKey: ID, reverse: true) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id name createdAt tags
      customer { displayName }
      shippingAddress { name }
      totalPriceSet { shopMoney { amount currencyCode } }
    }
  }
}`;

const SOURCE_TAG = /^source:(.+)$/;
const SUBMISSION_TAG = /^submission-(.+)$/;
const tagValue = (tags, pattern) => tags.map((t) => t.match(pattern)?.[1]).find(Boolean) ?? null;

function toRow(node, isDraft) {
  return {
    id: node.id,
    submissionId: tagValue(node.tags, SUBMISSION_TAG),
    name: node.name,
    isDraft,
    date: node.createdAt,
    customer: node.customer?.displayName ?? node.shippingAddress?.name ?? null,
    source: tagValue(node.tags, SOURCE_TAG),
    money: (node.currentTotalPriceSet ?? node.totalPriceSet).shopMoney,
    payment: node.displayFinancialStatus ?? null,
    fulfillment: node.displayFulfillmentStatus ?? null,
    cancelled: Boolean(node.cancelledAt),
    addressCheck: node.shippingAddress?.validationResultSummary ?? null,
  };
}

// `search` is a Shopify search string built by listSearch() in logic.js.
// The "review" view lists drafts this app started but never finished.
export async function listOrders({ search, drafts, after }) {
  const data = await adminGraphql(drafts ? UNFINISHED_DRAFTS : ORDERS, { query: search, after: after ?? null });
  const page = drafts ? data.draftOrders : data.orders;
  return {
    rows: page.nodes.map((node) => toRow(node, drafts)),
    next: page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null,
  };
}
