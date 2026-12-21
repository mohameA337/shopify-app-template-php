// Builds the checkout page once, then updates only what changes (summary,
// shipping, errors, banner, button), so typing never loses focus.
// All text goes in with textContent: never as HTML.

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") node.className = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat()) {
    if (child !== null && child !== undefined && child !== false) {
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
  }
  return node;
}

export function createView(root, t, handlers) {
  const inputs = {};
  const errorSlots = {};

  // A text field whose label sits inside it and floats up once there's a value
  // (like Shopify's checkout): the label follows the input, and a blank
  // placeholder lets CSS tell when it's empty.
  const field = (path, label, { type = "text", autocomplete, hidden = false, inputmode } = {}) => {
    const input = el("input", { type, name: path, id: `cod-${path}`, autocomplete, inputmode, placeholder: " ",
      "aria-describedby": `cod-${path}-error`, oninput: (e) => handlers.change(path, e.target.value) });
    inputs[path] = input;
    errorSlots[path] = el("p", { class: "cod-error", id: `cod-${path}-error` });
    return el("div", { class: "cod-field", "data-field": path, hidden },
      el("div", { class: "cod-control" }, input, el("label", { for: input.id }, label)), errorSlots[path]);
  };
  const select = (path, label, onChange) => {
    const input = el("select", { name: path, id: `cod-${path}`, onchange: (e) => onChange(e.target.value) });
    inputs[path] = input;
    errorSlots[path] = el("p", { class: "cod-error" });
    return el("div", { class: "cod-field", "data-field": path },
      el("div", { class: "cod-control cod-select" }, input, el("label", { for: input.id }, label)), errorSlots[path]);
  };

  // Contact
  const emailField = field("contact.email", t.email, { type: "email", autocomplete: "email" });
  const phoneField = field("contact.phone", t.phone, { type: "tel", autocomplete: "tel", inputmode: "tel" });

  // Delivery
  const savedSelect = el("select", { id: "cod-saved", onchange: (e) => handlers.useSavedAddress(e.target.value) });
  const savedField = el("div", { class: "cod-field", hidden: true },
    el("div", { class: "cod-control cod-select" }, savedSelect, el("label", { for: "cod-saved" }, t.savedAddress)));
  const countryField = select("address.countryCode", t.country, (v) => handlers.changeCountry(v));
  const regionField = select("address.provinceCode", t.region, (v) => handlers.change("address.provinceCode", v));
  const companyField = field("address.company", t.companyOptional, { autocomplete: "organization" });
  const address2Field = field("address.address2", t.address2Optional, { autocomplete: "address-line2" });
  const zipField = field("address.zip", t.postal, { autocomplete: "postal-code" });

  // Shipping, payment, discount, summary
  const shippingList = el("div", { class: "cod-options", role: "radiogroup", "aria-label": t.shipping });
  errorSlots.shipping = el("p", { class: "cod-error" });
  const paymentBox = el("div", { class: "cod-options" });
  const discountInput = el("input", { type: "text", id: "cod-discount", autocomplete: "off", placeholder: " ",
    oninput: (e) => handlers.change("discountCode", e.target.value, { price: false }),
    onkeydown: (e) => { if (e.key === "Enter") { e.preventDefault(); handlers.applyDiscount(); } } });
  inputs.discountCode = discountInput;
  errorSlots.discountCode = el("p", { class: "cod-error" });
  const discountForm = el("div", { class: "cod-discount" },
    el("div", { class: "cod-control" }, discountInput, el("label", { for: "cod-discount" }, t.discount)),
    el("button", { type: "button", class: "cod-apply", onclick: () => handlers.applyDiscount() }, t.apply));
  const discountBox = el("div", {}, discountForm, errorSlots.discountCode);
  const linesBox = el("ul", { class: "cod-lines" });
  errorSlots.lines = el("div", { class: "cod-error" });
  const totalsBox = el("dl", { class: "cod-totals" });
  errorSlots.total = el("p", { class: "cod-error" });
  const banner = el("div", { class: "cod-banner", role: "alert", hidden: true });
  const button = el("button", { type: "submit", class: "cod-submit" }, t.complete);
  const checkAgain = el("button", { type: "button", class: "cod-secondary", hidden: true, onclick: () => handlers.checkAgain() }, t.checkAgain);
  // Bot trap: people never see or fill this.
  const trap = el("input", { type: "text", name: "website", tabindex: "-1", autocomplete: "off", class: "cod-trap", "aria-hidden": "true" });

  const form = el("form", { class: "cod-form", novalidate: true, onsubmit: (e) => { e.preventDefault(); handlers.submit(); } },
    banner,
    el("section", {}, el("h2", {}, t.contact), emailField, phoneField),
    el("section", {}, el("h2", {}, t.delivery), savedField, countryField,
      el("div", { class: "cod-row" }, field("address.firstName", t.firstName, { autocomplete: "given-name" }),
        field("address.lastName", t.lastName, { autocomplete: "family-name" })),
      companyField, field("address.address1", t.address1, { autocomplete: "address-line1" }), address2Field,
      el("div", { class: "cod-row" }, field("address.city", t.city, { autocomplete: "address-level2" }), regionField, zipField),
      field("address.phone", t.addressPhone, { type: "tel", autocomplete: "tel", inputmode: "tel" }),
      errorSlots.address = el("p", { class: "cod-error", role: "alert" })),
    el("section", {}, el("h2", {}, t.shipping), shippingList, errorSlots.shipping),
    el("section", {}, el("h2", {}, t.payment), paymentBox),
    trap, button, checkAgain,
    el("p", { class: "cod-other" }, el("a", { href: "/checkout" }, t.otherCheckout)));

  // On phones the summary folds away behind "Show order summary · total", like Shopify's.
  const toggleTotal = el("strong", {});
  const toggleLabel = el("span", {}, t.showSummary);
  const summaryToggle = el("button", { type: "button", class: "cod-summary-toggle", "aria-expanded": "false", "aria-controls": "cod-summary",
    onclick: () => {
      const open = summary.classList.toggle("is-open");
      summaryToggle.setAttribute("aria-expanded", String(open));
      toggleLabel.textContent = open ? t.hideSummary : t.showSummary;
    } }, toggleLabel, toggleTotal);
  const summary = el("aside", { class: "cod-summary", id: "cod-summary" },
    el("div", { class: "cod-summary-inner" }, linesBox, errorSlots.lines, discountBox, totalsBox, errorSlots.total));
  root.replaceChildren(el("div", { class: "cod-checkout" }, summaryToggle, el("div", { class: "cod-main" }, form), summary));

  const money = (amount, currency, locale) => {
    if (amount === null || amount === undefined) return "—";
    try {
      return new Intl.NumberFormat(locale, { style: "currency", currency, currencyDisplay: "narrowSymbol" }).format(Number(amount));
    } catch {
      return `${amount} ${currency}`;
    }
  };

  return {
    trapValue: () => trap.value,
    hasField: (path) => Boolean(inputs[path]) && !inputs[path].closest("[hidden]"),

    // Fills the inputs from the form (first load, saved address).
    fill(values) {
      for (const [path, input] of Object.entries(inputs)) {
        if (path in values && input.tagName !== "SELECT") input.value = values[path] ?? "";
      }
    },

    setup({ settings, countries, customer, countryName }) {
      emailField.querySelector("label").textContent = settings.emailField === "required" ? t.email : t.emailOptional;
      emailField.hidden = settings.emailField === "hidden";
      companyField.hidden = settings.companyField === "hidden";
      companyField.querySelector("label").textContent = settings.companyField === "required" ? t.company : t.companyOptional;
      address2Field.hidden = settings.address2Field === "hidden";
      address2Field.querySelector("label").textContent = settings.address2Field === "required" ? t.address2 : t.address2Optional;
      discountBox.hidden = !settings.showDiscountField;
      inputs["address.countryCode"].replaceChildren(...countries.map((code) => el("option", { value: code }, countryName(code))));
      paymentBox.replaceChildren(el("label", { class: "cod-option is-selected" },
        el("input", { type: "radio", name: "payment", checked: true }),
        el("span", { class: "cod-option-text" }, el("strong", { dir: "auto" }, settings.codLabel)),
        el("span", { class: "cod-cash", "aria-hidden": "true" }, "💵")),
        settings.codNote ? el("div", { class: "cod-option-note", dir: "auto" }, settings.codNote) : null);
      // Only saved addresses in countries the store ships to.
      const addresses = (customer?.addresses ?? []).filter((a) => countries.includes(a.countryCode));
      savedField.hidden = !addresses.length;
      savedSelect.replaceChildren(el("option", { value: "" }, t.newAddress),
        ...addresses.map((a) => el("option", { value: a.id }, [a.address1, a.city].filter(Boolean).join(", "))));
    },

    // Country, region list and postal code for the chosen country.
    setRegion(country, region, provinceCode) {
      inputs["address.countryCode"].value = country;
      const zones = region?.zones ?? [];
      regionField.hidden = !zones.length;
      if (region?.zoneLabel) regionField.querySelector("label").textContent = region.zoneLabel;
      inputs["address.provinceCode"].replaceChildren(el("option", { value: "" }, "—"),
        ...zones.map((z) => el("option", { value: z.code }, z.name)));
      inputs["address.provinceCode"].value = provinceCode ?? "";
      zipField.hidden = region ? !region.usesPostalCode : false;
    },

    update(state) {
      const { quote, cart, config, errors, problems, phase, locale } = state;
      const currency = quote?.currency ?? config?.currency;

      // Products: from the cart, priced by the quote when we have one.
      linesBox.replaceChildren(...cart.items.map((item, i) => {
        const line = quote?.lines?.[i];
        return el("li", {},
          el("span", { class: "cod-thumb" },
            item.image ? el("img", { src: item.image, alt: "", width: "64", height: "64", loading: "lazy" }) : null,
            el("span", { class: "cod-qty" }, item.quantity)),
          el("span", { class: "cod-name" }, item.product_title, item.variant_title ? el("small", {}, item.variant_title) : null),
          el("span", { class: "cod-price" }, money(line ? line.total : item.final_line_price / 100, currency, locale)));
      }));

      // Shipping options from Shopify for this address.
      const rates = quote?.shippingRates ?? [];
      shippingList.replaceChildren(...(rates.length ? rates.map((rate) => el("label",
        { class: `cod-option${rate.handle === state.form.shippingRateHandle ? " is-selected" : ""}` },
        el("input", { type: "radio", name: "shipping", value: rate.handle, checked: rate.handle === state.form.shippingRateHandle,
          onchange: () => handlers.chooseRate(rate.handle) }),
        el("span", { class: "cod-option-text", dir: "auto" }, rate.title),
        el("strong", {}, Number(rate.price) === 0 ? t.free : money(rate.price, currency, locale))))
        : [el("p", { class: "cod-hint" }, t.shippingHint)]));

      // Totals.
      const row = (label, value, cls) => [el("dt", { class: cls }, label), el("dd", { class: cls }, value)];
      totalsBox.replaceChildren(
        ...row(t.subtotal, money(quote?.subtotal, currency, locale)),
        ...(quote?.discounts ?? []).flatMap((d) => row(`${t.discountLabel} (${d.label})`, `−${money(d.amount, currency, locale)}`)),
        ...row(t.shippingCost, quote?.shippingRateHandle ? money(quote.shipping, currency, locale) : t.shippingLater),
        ...(quote && Number(quote.tax) > 0 ? row(quote.taxesIncluded ? t.taxesIncluded : t.taxes, money(quote.tax, currency, locale)) : []),
        ...row(t.total, el("span", {}, el("small", {}, currency ?? ""), " ", money(quote?.total, currency, locale)), "cod-total"));
      toggleTotal.textContent = money(quote?.total, currency, locale);

      // Errors next to each field; problems from Shopify.
      const messages = { required: t.required, phone: t.phoneError, email: t.emailError, region: t.regionError, chooseShipping: t.chooseShipping };
      for (const [path, slot] of Object.entries(errorSlots)) {
        const message = errors[path] ? messages[errors[path]] ?? errors[path] : problems?.[path];
        slot.replaceChildren(...[].concat(message ?? []).map((m) => el("span", {}, m)));
        inputs[path]?.setAttribute("aria-invalid", message ? "true" : "false");
      }

      banner.hidden = !state.banner;
      banner.textContent = state.banner ?? "";
      const busy = phase === "placing" || phase === "confirming";
      button.disabled = busy || phase === "loading";
      button.textContent = phase === "placing" ? t.placing : phase === "confirming" ? t.confirming : t.complete;
      checkAgain.hidden = !state.stuck;
      form.toggleAttribute("aria-busy", busy);
    },

    // The first field with an error, in page order (not the order errors came in).
    focusFirstError(errors) {
      const targets = Object.keys(errors)
        .map((path) => (path === "shipping" ? shippingList.querySelector("input") : inputs[path]))
        .filter((node) => node && !node.closest("[hidden]"))
        .sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
      targets[0]?.focus();
    },
  };
}
