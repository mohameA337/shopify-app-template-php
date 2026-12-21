// Every Shopify call the order pages make, in one place.
//
// An "order" (what the Create order form holds) looks like:
//   { items: [{ id, quantity }], customerId, email, address, source, note,
//     discountCode, customDiscount: { type: "fixed" | "percent", value },
//     shippingRate: { handle, title, price } | null }

import { adminGraphql, ShopifyError } from "./shopify.js";
import { listSearch, westernDigits } from "./logic.js";

export const APP_TAG = "laravel-template-dev";

const money = (bag) => (bag?.shopMoney ?? bag)?.amount ?? "0";

const SOURCE_TAG = /^source:(.+)$/;
const SUBMISSION_TAG = /^submission-(.+)$/;
const tagValue = (tags, pattern) => tags.map((t) => t.match(pattern)?.[1]).find(Boolean) ?? null;

// --- Store settings ----------------------------------------------------------

const SHOP = `{
  shop { currencyCode shipsToCountries billingAddress { countryCodeV2 } }
  paymentTermsTemplates { id paymentTermsType }
}`;

// Read once when the Create order page opens: the merchant's currency, the
// countries they ship to, and the "Due on fulfillment" payment terms that
// make an order unpaid until the courier collects (cash on delivery).
export async function loadStore() {
  const { shop, paymentTermsTemplates: terms } = await adminGraphql(SHOP);
  const cod = terms.find((t) => t.paymentTermsType === "FULFILLMENT") ?? terms.find((t) => t.paymentTermsType === "RECEIPT");
  return {
    currency: shop.currencyCode,
    countries: shop.shipsToCountries,
    homeCountry: shop.billingAddress?.countryCodeV2 ?? null,
    codTermsId: cod?.id ?? null,
  };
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
    lineItems: order.items.map(({ id, quantity }) => ({ variantId: id, quantity: Number(westernDigits(quantity)) })),
    acceptAutomaticDiscounts: true,
    discountCodes: order.discountCode ? [order.discountCode] : [],
  };
  const custom = Number(westernDigits(order.customDiscount.value));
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
        name quantity requiresShipping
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
    userErrors { field message }
  }
}`;

// Shopify answered a create/complete request with a clear "no" (userErrors), so
// no order was made. Any other failure during creation means "unknown".
export class OrderRefused extends Error {}

// A problem with what was entered, tied to a form field.
export class OrderProblem extends Error {
  constructor(field, message) {
    super(message);
    this.field = field;
  }
}

// Shopify prices the order exactly as it will be charged. Nothing is saved.
export async function priceOrder(order) {
  const input = pricingInput(order);
  const { draftOrderCalculate: result } = await adminGraphql(CALCULATE, { input });
  if (result.userErrors.length) {
    const message = result.userErrors.map((e) => e.message).join(" ");
    const aboutProducts = result.userErrors.some((e) => String(e.field ?? "").includes("lineItems"));
    throw aboutProducts ? new OrderProblem("items", message) : new ShopifyError(message);
  }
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

  const subtotal = Number(money(calc.totalLineItemsPriceSet));
  if (order.customDiscount.type === "fixed" && Number(westernDigits(order.customDiscount.value)) > subtotal) {
    throw new OrderProblem("customDiscount", "The discount can't be more than the products' total.");
  }

  // Shopify silently skips codes it won't apply. Say why instead.
  if (order.discountCode && !calc.discountCodes.some((c) => c.toLowerCase() === order.discountCode.toLowerCase())) {
    const reasons = calc.warnings.filter((w) => /discount/i.test(w.field)).map((w) => w.message);
    throw new OrderProblem("discountCode", reasons.join(" ") || `The code “${order.discountCode}” can't be used on this order.`);
  }

  // Shipping: gift cards and other digital products don't need any. When nothing
  // can be shipped to this address, find which products cause it (Shopify only
  // says "no rates" for the whole order).
  const shippingNeeded = calc.lineItems.some((line) => line.requiresShipping);
  const shippingRates = shippingNeeded ? calc.availableShippingRates : [];
  let unshippable = [];
  if (shippingNeeded && !shippingRates.length && input.shippingAddress && calc.lineItems.length > 1) {
    unshippable = await productsWithoutRates(input, calc.lineItems);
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
    shippingNeeded,
    shippingRates,
    unshippable,
    subtotal: money(calc.totalLineItemsPriceSet),
    shipping: money(calc.totalShippingPriceSet),
    tax: money(calc.totalTaxSet),
    total: money(calc.totalPriceSet),
  };
}

const RATES_FOR_ONE = `mutation ($input: DraftOrderInput!) {
  draftOrderCalculate(input: $input) { calculatedDraftOrder { availableShippingRates { handle } } }
}`;

// Names of the products that have no shipping rate to this address on their own
// (e.g. sent from a fulfillment location the store's rates don't cover).
// Checks at most 20 products; one that can't be checked (Shopify busy) is just
// left out, so naming the culprit never breaks the price itself.
async function productsWithoutRates(input, lines) {
  const checks = lines
    .filter((line) => line.requiresShipping)
    .slice(0, 20)
    .map(async (line) => {
      try {
        const one = { lineItems: [{ variantId: line.variant.id, quantity: line.quantity }], shippingAddress: input.shippingAddress };
        const { draftOrderCalculate: result } = await adminGraphql(RATES_FOR_ONE, { input: one });
        return result.calculatedDraftOrder?.availableShippingRates.length ? null : line.name;
      } catch {
        return null;
      }
    });
  return (await Promise.all(checks)).filter(Boolean);
}

// --- Creating the order --------------------------------------------------------
//
// Every order carries a "submission-<id>" tag. Before creating anything we
// look for that tag, so retrying a submission returns the same order instead
// of making a second one.

const ORDER_FIELDS = "id name paymentTerms { id }";

const FIND_DRAFT = `query ($query: String!) {
  draftOrders(first: 2, query: $query) { nodes { id tags order { ${ORDER_FIELDS} } } }
}`;
const DRAFT_BY_ID = `query ($id: ID!) {
  draftOrder(id: $id) { id ready tags order { ${ORDER_FIELDS} } }
}`;

const DRAFT_READY = `query ($id: ID!) {
  draftOrder(id: $id) { ready order { id } }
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

// The hidden app field that holds an order's source. Created once per store,
// with filtering on so the Orders page can search by it.
const SOURCE_FIELD = { ownerType: "ORDER", namespace: "$app", key: "source" };
const FIND_FIELD = `query ($id: MetafieldDefinitionIdentifierInput!) {
  metafieldDefinition(identifier: $id) { id capabilities { adminFilterable { enabled } } }
}`;
const CREATE_FIELD = `mutation ($definition: MetafieldDefinitionInput!) {
  metafieldDefinitionCreate(definition: $definition) { createdDefinition { id } userErrors { message } }
}`;

// Resolves to true only when the field exists with filtering on (so orders can
// be found by it). A definite "no" is remembered for this visit; a network
// failure is tried again next time.
let sourceField;
function ensureSourceField() {
  sourceField ??= adminGraphql(FIND_FIELD, { id: SOURCE_FIELD })
    .then(async ({ metafieldDefinition: found }) => {
      if (found) return found.capabilities.adminFilterable.enabled;
      const { metafieldDefinitionCreate: result } = await adminGraphql(CREATE_FIELD, {
        definition: { ...SOURCE_FIELD, name: "Order source", type: "single_line_text_field", capabilities: { adminFilterable: { enabled: true } } },
      });
      return Boolean(result.createdDefinition);
    })
    .catch(() => {
      sourceField = null;
      return false;
    });
  return sourceField;
}

// The draft keeps the app's tags (duplicate protection and "Needs review" look
// drafts up by them). Shopify copies them to the order, so once it exists the
// internal ones are removed; only the plain source tag (e.g. "WhatsApp") stays,
// so staff can tell app orders from storefront orders. The source is also saved
// in the hidden app field the Orders page searches. Best effort: the order exists.
const SAVE_SOURCE = `mutation ($metafields: [MetafieldsSetInput!]!) {
  metafieldsSet(metafields: $metafields) { metafields { id } userErrors { message } }
}`;
const REMOVE_TAGS = `mutation ($id: ID!, $tags: [String!]!) {
  tagsRemove(id: $id, tags: $tags) { userErrors { message } }
}`;
const REMOVE_TERMS = `mutation ($id: ID!) {
  paymentTermsDelete(input: { paymentTermsId: $id }) { deletedId userErrors { message } }
}`;

// The "Due on fulfillment" terms are only needed to create the order unpaid
// (a draft completed without them is marked paid). Once the order exists
// they're removed: it stays "Payment pending" with the full amount to collect,
// and Shopify admin no longer shows "Due when entire order is fulfilled".
// Best effort: if it fails, the order keeps its terms.
async function removePaymentTerms(order) {
  if (!order.paymentTerms?.id) return;
  try {
    await adminGraphql(REMOVE_TERMS, { id: order.paymentTerms.id });
  } catch {
    // The order exists either way.
  }
}

// The tags are only removed once the source is safely in the hidden field, so
// an order can never lose both (it would vanish from the Orders page).
async function tidyOrder(order, draftTags) {
  try {
    const source = tagValue(draftTags, SOURCE_TAG);
    if (!source || !(await ensureSourceField())) return order;
    const { metafieldsSet } = await adminGraphql(SAVE_SOURCE, {
      metafields: [{ ownerId: order.id, namespace: "$app", key: "source", type: "single_line_text_field", value: source }],
    });
    if (metafieldsSet.userErrors.length) return order;
    await adminGraphql(REMOVE_TAGS, { id: order.id, tags: draftTags.filter((tag) => tag !== source) });
  } catch {
    // Best effort: the order exists either way; its tags just stay.
  }
  return order;
}

// The draft made for a submission. By id when we know it (always up to date);
// otherwise by its tag, through Shopify's search (which can lag a little).
async function findDraft({ submissionId, draftId }) {
  if (draftId) return (await adminGraphql(DRAFT_BY_ID, { id: draftId })).draftOrder;
  const tag = submissionTag(submissionId);
  const { draftOrders } = await adminGraphql(FIND_DRAFT, { query: `tag:'${tag}'` });
  return draftOrders.nodes.find((draft) => draft.tags.includes(tag)) ?? null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Shopify prepares a new draft in the background (its `ready` flag). Wait up to
// about 5 seconds for it before completing.
async function waitUntilReady(draftId, { tries = 6, delay = 800 } = {}) {
  for (let i = 0; i < tries; i++) {
    const { draftOrder } = await adminGraphql(DRAFT_READY, { id: draftId });
    if (!draftOrder || draftOrder.ready || draftOrder.order) return;
    await sleep(delay);
  }
}

// Turns a draft into a real order. If Shopify refuses (e.g. out of stock), the
// draft is deleted so it can't be completed later with an old cart — unless it
// was completed meanwhile (another tab), in which case that order is returned,
// or it simply isn't ready yet, which is not a refusal ("Check status" later).
async function completeDraft(draftId, waitOptions) {
  await waitUntilReady(draftId, waitOptions);
  const { draftOrderComplete: result } = await adminGraphql(COMPLETE_DRAFT, { id: draftId });
  if (result.draftOrder?.order) return result.draftOrder.order;
  const { draftOrder } = await adminGraphql(DRAFT_BY_ID, { id: draftId });
  if (draftOrder?.order) return draftOrder.order;
  if (draftOrder && !draftOrder.ready) throw new ShopifyError("Shopify is still preparing this order. Use “Check status” in a moment.");
  await adminGraphql(DELETE_DRAFT, { id: draftId }).catch(() => {});
  throw new OrderRefused(result.userErrors.map((e) => e.message).join(" ") || "Shopify didn't create the order.");
}

async function finishDraft(draft, waitOptions) {
  const order = draft.order ?? (await completeDraft(draft.id, waitOptions));
  await tidyOrder(order, draft.tags);
  await removePaymentTerms(order);
  return { id: order.id, name: order.name };
}

// Returns { id, name } of the order. Throws OrderRefused when Shopify refused
// (nothing was created: fix it and submit again). Any other error means it's
// unknown whether the order exists: use checkSubmission before trying again.
// `onDraftCreated(id)` lets the page remember the draft's id straight away.
export async function createOrder(order, { submissionId, draftId, codTermsId, onDraftCreated, waitOptions }) {
  const existing = await findDraft({ submissionId, draftId });
  if (existing) return finishDraft(existing, waitOptions);

  const input = {
    ...pricingInput(order),
    phone: order.address.phone,
    paymentTerms: { paymentTermsTemplateId: codTermsId },
    tags: [APP_TAG, order.source, `source:${order.source}`, submissionTag(submissionId)],
    ...(order.note ? { note: order.note } : {}),
  };
  const { draftOrderCreate: created } = await adminGraphql(CREATE_DRAFT, { input });
  if (!created.draftOrder) throw new OrderRefused(created.userErrors.map((e) => e.message).join(" "));
  onDraftCreated?.(created.draftOrder.id);
  return finishDraft({ id: created.draftOrder.id, tags: input.tags, order: null }, waitOptions);
}

// After an interrupted submission: the order if Shopify has it, otherwise null
// (nothing was created, so it's safe to submit again).
export async function checkSubmission({ submissionId, draftId, waitOptions }) {
  const draft = await findDraft({ submissionId, draftId });
  return draft ? finishDraft(draft, waitOptions) : null;
}

// --- Orders list -------------------------------------------------------------

const ORDERS = `query ($query: String!, $after: String) {
  orders(first: 25, after: $after, query: $query, sortKey: CREATED_AT, reverse: true) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id name createdAt cancelledAt tags
      source: metafield(namespace: "$app", key: "source") { value }
      displayFinancialStatus displayFulfillmentStatus
      customer { displayName }
      shippingAddress { name validationResultSummary }
      currentTotalPriceSet { shopMoney { amount currencyCode } }
    }
  }
}`;

const ORDER = `query ($id: ID!) {
  order(id: $id) {
    id name createdAt cancelledAt tags
    source: metafield(namespace: "$app", key: "source") { value }
    displayFinancialStatus displayFulfillmentStatus
    customer { displayName }
    shippingAddress { name validationResultSummary }
    currentTotalPriceSet { shopMoney { amount currencyCode } }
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

function toRow(node, isDraft) {
  return {
    id: node.id,
    submissionId: tagValue(node.tags, SUBMISSION_TAG),
    name: node.name,
    isDraft,
    date: node.createdAt,
    customer: node.customer?.displayName ?? node.shippingAddress?.name ?? null,
    source: node.source?.value ?? tagValue(node.tags, SOURCE_TAG),
    money: (node.currentTotalPriceSet ?? node.totalPriceSet).shopMoney,
    payment: node.displayFinancialStatus ?? null,
    fulfillment: node.displayFulfillmentStatus ?? null,
    cancelled: Boolean(node.cancelledAt),
    addressCheck: node.shippingAddress?.validationResultSummary ?? null,
  };
}

// `state` is the list's filters (see readListState in logic.js). The "review"
// view lists drafts this app started but never finished.
export async function listOrders({ state, timeZone, after }) {
  await ensureSourceField();
  const { search, drafts } = listSearch(state, { appTag: APP_TAG, timeZone });
  const data = await adminGraphql(drafts ? UNFINISHED_DRAFTS : ORDERS, { query: search, after: after ?? null });
  const page = drafts ? data.draftOrders : data.orders;
  return {
    rows: page.nodes.map((node) => toRow(node, drafts)),
    next: page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null,
  };
}

// One order as a list row: shows a just-created order before Shopify's search
// has indexed it (that can take up to a minute).
export async function getOrder(id) {
  const { order } = await adminGraphql(ORDER, { id });
  return order ? toRow(order, false) : null;
}
