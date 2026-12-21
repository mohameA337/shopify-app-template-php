// The cash on delivery checkout page: loads the cart and the store's rules,
// keeps the price up to date while the customer types, and places the order
// exactly once (one ticket per order, reused on retries; see CheckoutOrders on
// the server). Started by cod-embed.js on store.com/apps/cod/checkout.

import { addressRules, createApi } from "./cod-api.js";
import * as rules from "./cod-rules.js";
import { text } from "./cod-text.js";
import { createView } from "./cod-view.js";

const PRICE_DELAY_MS = 400;
const STATUS_EVERY_MS = 2000;
const STATUS_FOR_MS = 3 * 60 * 1000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function start(root, { base, locale }) {
  const t = text(locale);
  const api = createApi(base);
  const countryNames = new Intl.DisplayNames([locale, "en"], { type: "region" });

  // Everything the page shows comes from this object; view.update(state) shows it.
  const state = {
    phase: "loading", locale, cart: null, config: null, region: null, form: {}, quote: null,
    errors: {}, problems: {}, banner: null, stuck: false,
    ticket: null, payloadHash: null, startedAt: Date.now(),
  };
  let view;
  // Live price: declared before the page starts, which already prices once.
  let priceTimer;
  let priceRequest;
  let autoPicked = null; // the single shipping option we chose for the customer (once per option)
  // Two notebooks per cart:
  // - the form (personal details) in sessionStorage: this tab only, gone when it closes;
  // - the order ticket in localStorage: shared by every tab and kept after the tab
  //   closes, so a second tab or a later visit with the same cart follows the order
  //   already being placed instead of placing it again.
  const formKey = () => `cod-checkout-form:${state.cart.token}`;
  const orderKey = () => `cod-checkout-order:${state.cart.token}`;
  const readOrder = () => JSON.parse(localStorage.getItem(orderKey()) ?? "null");
  const save = () => {
    sessionStorage.setItem(formKey(), JSON.stringify({ form: state.form, startedAt: state.startedAt }));
    localStorage.setItem(orderKey(), JSON.stringify({ ticket: state.ticket, payloadHash: state.payloadHash,
      placing: state.phase === "placing" || state.phase === "confirming" }));
  };
  const render = () => view.update(state);
  const leave = (url) => window.location.assign(url);

  // --- Opening the page ----------------------------------------------------------

  const [cart, config] = await Promise.all([api.cart(), api.config()]);
  if (cart.status !== 200) return; // the page keeps its "Continue to checkout" link
  if (rules.cartBlocker(cart.body)) return leave(cart.body.items.length ? "/checkout" : "/cart");
  if (config.status !== 200 || !config.body.available) return leave("/checkout"); // never stuck: Shopify's checkout
  // A cart in another currency (a market abroad): our prices are in the store's
  // currency, so this customer uses Shopify's checkout.
  if (cart.body.currency && cart.body.currency !== config.body.currency) return leave("/checkout");
  state.cart = cart.body;
  state.config = config.body;

  const saved = JSON.parse(sessionStorage.getItem(formKey()) ?? "null");
  const order = readOrder();
  state.form = saved?.form ?? rules.prefill(config.body.customer, config.body.homeCountry, config.body.countries);
  if (!config.body.countries.includes(state.form["address.countryCode"])) {
    state.form["address.countryCode"] = config.body.countries[0];
  }
  Object.assign(state, { ticket: order?.ticket ?? null, payloadHash: order?.payloadHash ?? null, startedAt: saved?.startedAt ?? Date.now() });

  view = createView(root, t, { change, changeCountry, useSavedAddress, chooseRate, applyDiscount, submit, checkAgain });
  view.setup({ settings: config.body.settings, countries: config.body.countries, customer: config.body.customer,
    countryName: (code) => countryNames.of(code) ?? code });
  view.fill(state.form);
  state.phase = "ready";
  await loadRegion(state.form["address.countryCode"], state.form["address.provinceCode"]);
  render();
  if (order?.placing && state.ticket) confirm(); // this cart's order was being placed (here or in another tab): find out first
  else price();

  window.addEventListener("beforeunload", (event) => {
    if (state.phase === "placing" || state.phase === "confirming") event.preventDefault();
  });
  // Back from another tab: the cart may have changed there.
  window.addEventListener("focus", async () => {
    if (state.phase !== "ready") return;
    const fresh = await api.cart();
    if (fresh.status === 200 && cartChanged(fresh.body)) {
      if (rules.cartBlocker(fresh.body)) return leave(fresh.body.items.length ? "/checkout" : "/cart");
      state.cart = fresh.body;
      state.banner = t.cartChanged;
      price({ keepBanner: true });
    }
  });

  // --- Typing -----------------------------------------------------------------------

  function change(path, value, { price: reprice = true } = {}) {
    state.form[path] = value;
    delete state.errors[path];
    save();
    if (path === "discountCode") {
      delete state.problems.discountCode; // its message was about the code as it was
      if (!value.trim() && state.quote) return schedulePrice(); // removed: price without it
    }
    if (reprice && rules.PRICE_FIELDS.includes(path)) schedulePrice();
    else render();
  }

  async function changeCountry(country) {
    state.form["address.countryCode"] = country;
    state.form["address.provinceCode"] = "";
    state.form.shippingRateHandle = null;
    save();
    await loadRegion(country, "");
    schedulePrice();
  }

  // The country's regions from Shopify's address service, or through our
  // server when the browser can't reach it (blocked, flaky network).
  async function loadRegion(country, provinceCode) {
    state.region = await addressRules(country, locale) ?? await api.regions(country).then((r) => (r.status === 200 ? r.body : null));
    view.setRegion(country, state.region, provinceCode);
  }

  async function useSavedAddress(id) {
    const address = state.config.customer?.addresses.find((a) => a.id === id);
    if (!address) { // "Use a new address": start from empty fields (country kept)
      Object.assign(state.form, rules.addressFields(null), { "address.firstName": "", "address.lastName": "" });
      view.fill(state.form);
      view.setRegion(state.form["address.countryCode"], state.region, "");
      save();
      return price();
    }
    Object.assign(state.form, rules.addressFields(address));
    if (!state.config.countries.includes(state.form["address.countryCode"])) state.form["address.countryCode"] = state.config.countries[0];
    view.fill(state.form);
    await loadRegion(state.form["address.countryCode"], state.form["address.provinceCode"]);
    save();
    price();
  }

  function chooseRate(handle) {
    state.form.shippingRateHandle = handle;
    save();
    price();
  }

  function applyDiscount() {
    price();
  }

  // --- Live price -----------------------------------------------------------------
  // Waits until the customer stops typing; a newer request cancels the older one.

  function schedulePrice() {
    clearTimeout(priceTimer);
    render();
    priceTimer = setTimeout(price, PRICE_DELAY_MS);
  }

  // keepBanner: a message set just before (e.g. "your cart changed") stays.
  async function price({ keepBanner = false } = {}) {
    clearTimeout(priceTimer);
    priceRequest?.abort();
    const controller = (priceRequest = new AbortController());
    state.quoting = true;
    let result;
    try {
      result = await api.quote(rules.quoteBody(state.form, state.cart), controller.signal);
    } catch {
      return; // cancelled by a newer one
    }
    if (controller !== priceRequest) return;
    state.quoting = false;

    if (result.status === 200) {
      showQuote(result.body, { keepBanner });
    } else if (result.body?.code === "unavailable") {
      return leave("/checkout");
    } else if (result.status === 422) {
      // Something not complete yet (e.g. an email half typed): keep the last price.
    } else {
      state.banner = result.status === 429 ? t.tooMany : t.priceError;
    }
    render();
  }

  function showQuote(quote, { keepBanner = false } = {}) {
    state.quote = quote;
    state.problems = quote.problems ?? {};
    if (!keepBanner) state.banner = null;
    delete state.errors.shipping;
    // The server drops a shipping option Shopify no longer offers; a single option is chosen for the customer,
    // once (if the server keeps dropping it, we don't ask again and again).
    state.form.shippingRateHandle = quote.shippingRateHandle;
    const only = quote.shippingRates.length === 1 ? quote.shippingRates[0].handle : null;
    if (!quote.shippingRateHandle && only && only !== autoPicked) {
      autoPicked = only;
      state.form.shippingRateHandle = only;
      save();
      price();
    }
    save();
  }

  // --- Placing the order -------------------------------------------------------------

  let submitting = false; // a second click while the first is still checking does nothing
  async function submit() {
    if (state.phase !== "ready" || submitting) return;
    submitting = true;
    try {
      await placeOrder();
    } finally {
      submitting = false;
    }
  }

  async function placeOrder() {
    const fields = state.config.settings;
    state.errors = rules.validate(state.form, { fields, region: state.region });
    if (state.quote?.shippingNeeded && state.quote.shippingRates.length && !state.form.shippingRateHandle) {
      state.errors.shipping = "chooseShipping";
    }
    if (Object.keys(state.errors).length) {
      state.banner = state.errors.shipping && Object.keys(state.errors).length === 1 ? t.chooseShipping : t.fixErrors;
      render();
      return view.focusFirstError(state.errors);
    }
    if (state.quoting || !state.quote) return; // the price is still being updated
    const problems = Object.values(state.problems).flat();
    if (problems.length) {
      state.banner = problems.join(" "); // shown at the top too: on phones the summary is folded away
      return render();
    }

    // The cart may have changed in another tab since it was priced.
    const fresh = await api.cart();
    if (fresh.status === 200 && cartChanged(fresh.body)) {
      state.cart = fresh.body;
      state.banner = t.cartChanged;
      return price({ keepBanner: true });
    }

    // Another tab may be placing this cart right now: follow that order instead.
    const other = readOrder();
    if (other?.placing && other.ticket) {
      Object.assign(state, { ticket: other.ticket, payloadHash: other.payloadHash });
      return confirm();
    }
    if (other?.ticket) Object.assign(state, { ticket: other.ticket, payloadHash: other.payloadHash });

    // Same order as the last attempt → same ticket (a safe retry). Changed → new ticket.
    const body = rules.orderBody(state.form, state.cart, fields);
    const hash = rules.fingerprint(body);
    if (hash !== state.payloadHash || !state.ticket) {
      state.ticket = crypto.randomUUID();
      state.payloadHash = hash;
    }
    state.phase = "placing";
    state.banner = null;
    save(); // saved before sending: a reload mid-way checks the status instead of placing again
    render();

    const result = await api.place({ ...body, submissionId: state.ticket, expectedTotal: state.quote.total,
      elapsedMs: Date.now() - state.startedAt, website: view.trapValue() });
    handlePlaced(result);
  }

  function handlePlaced({ status, body }) {
    const code = body?.code;
    if (status === 201) return done(body);
    if (code === "unavailable") return leave("/checkout"); // the store can't take COD orders now: Shopify's checkout
    if (status === 202 || status === 0 || status === 502 || status >= 504) return confirm(); // unknown: find out
    state.phase = "ready";
    if (status === 409 && (code === "price_changed" || code === "rate_unavailable")) {
      showQuote(body.quote);
      state.banner = code === "price_changed" ? t.priceChanged : t.rateChanged;
    } else if (status === 409 && code === "submission_changed") {
      state.ticket = null;
      state.banner = t.notPlaced;
    } else if (status === 422 && body?.errors) {
      state.errors = Object.fromEntries(Object.entries(body.errors).map(([path, messages]) => [path, [].concat(messages)[0]]));
      // An error for something not on the page (a bot-trap field, or a field the
      // merchant made required since this page opened) goes in the banner.
      const elsewhere = Object.keys(state.errors).filter((path) => !view.hasField(path)).map((path) => state.errors[path]);
      state.banner = elsewhere.length ? elsewhere.join(" ") : t.fixErrors;
      refreshSettings(); // the merchant may have changed the fields or countries meanwhile
    } else if (status === 422 && code === "problems") {
      showQuote(body.quote);
      state.banner = Object.values(body.problems ?? {}).flat().join(" ") || t.fixErrors;
    } else if (status === 422) {
      state.banner = body?.message ?? t.notPlaced;
    } else if (status === 429) {
      state.banner = body?.message && code === "too_many" ? body.message : t.tooMany;
    } else {
      state.banner = status === 503 ? t.busy : t.offline;
    }
    save();
    render();
    view.focusFirstError(state.errors);
  }

  // The outcome is unknown: ask the server until it knows. Never place again meanwhile.
  async function confirm() {
    state.phase = "confirming";
    state.stuck = false;
    save();
    render();
    const until = Date.now() + STATUS_FOR_MS;
    while (Date.now() < until) {
      await sleep(STATUS_EVERY_MS);
      const { status, body } = await api.status(state.ticket);
      if (status !== 200) continue;
      if (body.status === "created") return done(body);
      if (body.status === "none" || body.status === "refused") {
        state.phase = "ready";
        state.banner = body.message ?? t.notPlaced; // a retry keeps the same ticket: the server looks for its draft first
        save();
        render();
        return price({ keepBanner: true }); // e.g. after a reload there's no price yet
      }
    }
    state.stuck = true; // still unknown: the customer can check again, not order again
    state.banner = t.stillConfirming;
    render();
  }

  // Re-reads the store's settings and rebuilds the fields and countries.
  async function refreshSettings() {
    const fresh = await api.config();
    if (fresh.status !== 200) return;
    if (!fresh.body.available) return leave("/checkout");
    state.config = fresh.body;
    view.setup({ settings: fresh.body.settings, countries: fresh.body.countries, customer: fresh.body.customer,
      countryName: (code) => countryNames.of(code) ?? code });
    if (!fresh.body.countries.includes(state.form["address.countryCode"])) return changeCountry(fresh.body.countries[0]);
    view.setRegion(state.form["address.countryCode"], state.region, state.form["address.provinceCode"]);
    render();
  }

  function checkAgain() {
    confirm();
  }

  async function done(order) {
    sessionStorage.removeItem(formKey());
    localStorage.removeItem(orderKey());
    state.phase = "done";
    await api.clearCart();
    leave(order.statusPageUrl);
  }

  function cartChanged(fresh) {
    return rules.fingerprint(rules.cartLines(fresh)) !== rules.fingerprint(rules.cartLines(state.cart));
  }
}
