// Pure rules for the checkout page: no page, no requests. The server checks
// everything again; these give the customer quick, clear messages.
// Tested by web/frontend/tests/checkout.rules.test.js.

export const PHONE = /^\+\d{8,15}$/;
export const MIN_SECONDS = 3;

const EASTERN = "٠١٢٣٤٥٦٧٨٩";
const PERSIAN = "۰۱۲۳۴۵۶۷۸۹";

// Customers often type Arabic or Persian digits.
export function westernDigits(value) {
  return String(value ?? "").replace(/[٠-٩۰-۹]/g, (d) => String(Math.max(EASTERN.indexOf(d), PERSIAN.indexOf(d))));
}

// The same cleaning as the server (PlaceOrderRequest::phone):
// "٠١٠ 0123-4567" in Egypt → "+201001234567"; "00 1 416…" → "+1416…".
export function normalizePhone(value, country) {
  let phone = westernDigits(value).replace(/[\s().\-\u200e\u200f]/g, "");
  if (!phone) return "";
  if (phone.startsWith("00")) phone = "+" + phone.slice(2);
  if (/^\+200(1\d{9})$/.test(phone)) phone = "+20" + phone.slice(4); // "+20 0100…": country code typed before the local 0
  else if (country === "EG" && /^01\d{9}$/.test(phone)) phone = "+2" + phone;
  else if ((country === "CA" || country === "US") && /^\d{10}$/.test(phone)) phone = "+1" + phone;
  return phone;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Field errors before ordering, keyed like the server's ("address.city").
// `fields` = the merchant's choices (emailField, address2Field, companyField);
// `region` = { zones: [...], usesPostalCode } for the country, or null.
export function validate(form, { fields, region }) {
  const errors = {};
  const need = (path, message) => {
    if (!String(form[path] ?? "").trim()) errors[path] = message;
  };
  const country = form["address.countryCode"];

  const phone = normalizePhone(form["contact.phone"], country);
  if (!phone) errors["contact.phone"] = "required";
  else if (!PHONE.test(phone)) errors["contact.phone"] = "phone";

  const email = String(form["contact.email"] ?? "").trim();
  if (fields.emailField === "required" && !email) errors["contact.email"] = "required";
  else if (fields.emailField !== "hidden" && email && !EMAIL.test(email)) errors["contact.email"] = "email";

  need("address.countryCode", "required");
  need("address.firstName", "required");
  need("address.address1", "required");
  need("address.city", "required");
  if (fields.address2Field === "required") need("address.address2", "required");
  if (fields.companyField === "required") need("address.company", "required");
  if (region?.zones?.length && !region.zones.some((z) => z.code === form["address.provinceCode"])) {
    errors["address.provinceCode"] = "region";
  }
  const addressPhone = String(form["address.phone"] ?? "").trim();
  if (addressPhone && !PHONE.test(normalizePhone(addressPhone, country))) errors["address.phone"] = "phone";
  return errors;
}

// The cart lines the server prices: variant, quantity and the line's own
// properties (e.g. an engraving), as text.
export function cartLines(cart) {
  return cart.items.map((item) => ({
    variantId: item.variant_id,
    quantity: item.quantity,
    properties: Object.fromEntries(
      Object.entries(item.properties ?? {})
        .filter(([, value]) => value !== null && value !== "")
        .map(([key, value]) => [key, String(value)]),
    ),
  }));
}

// Why this cart can't use the cash on delivery checkout, or null.
export function cartBlocker(cart) {
  if (!cart.items.length) return "empty";
  if (cart.items.some((item) => item.selling_plan_allocation)) return "subscription";
  return null;
}

// A stable text form of an object (keys sorted), to tell if two orders are the same.
export function fingerprint(value) {
  if (Array.isArray(value)) return `[${value.map(fingerprint).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${fingerprint(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

// The quote request: only what changes the price.
export function quoteBody(form, cart) {
  return {
    lines: cartLines(cart),
    address: {
      countryCode: form["address.countryCode"] || null,
      provinceCode: form["address.provinceCode"] || null,
      city: form["address.city"] || null,
      zip: form["address.zip"] || null,
    },
    email: EMAIL.test(String(form["contact.email"] ?? "").trim()) ? form["contact.email"].trim() : null, // only a complete email
    discountCode: form.discountCode || null,
    shippingRateHandle: form.shippingRateHandle || null,
  };
}

// The order request (without the ticket, total and bot fields).
export function orderBody(form, cart, fields) {
  const country = form["address.countryCode"];
  const value = (path) => String(form[path] ?? "").trim() || null;
  return {
    lines: cartLines(cart),
    contact: {
      phone: normalizePhone(form["contact.phone"], country),
      email: fields.emailField === "hidden" ? null : value("contact.email"),
    },
    address: {
      firstName: value("address.firstName"),
      lastName: value("address.lastName"),
      company: fields.companyField === "hidden" ? null : value("address.company"),
      address1: value("address.address1"),
      address2: fields.address2Field === "hidden" ? null : value("address.address2"),
      city: value("address.city"),
      provinceCode: value("address.provinceCode"),
      countryCode: country,
      zip: value("address.zip"),
      phone: value("address.phone") ? normalizePhone(form["address.phone"], country) : null,
    },
    discountCode: value("discountCode"),
    shippingRateHandle: form.shippingRateHandle || null,
    note: cart.note ? String(cart.note).slice(0, 500) : null,
  };
}

// The form for a new visit: the logged-in customer's details and default address.
// Only an address in a country the store ships to is used (the default one first).
export function prefill(customer, homeCountry, countries) {
  const usable = (customer?.addresses ?? []).filter((a) => countries.includes(a.countryCode));
  const address = usable.find((a) => a.default) ?? usable[0] ?? null;
  const country = address?.countryCode ?? (countries.includes(homeCountry) ? homeCountry : countries[0]);
  return {
    "contact.email": customer?.email ?? "",
    "contact.phone": customer?.phone ?? address?.phone ?? "",
    ...addressFields(address, customer),
    "address.countryCode": country,
    discountCode: "",
    shippingRateHandle: null,
  };
}

// A saved address as form fields.
export function addressFields(address, customer = null) {
  return {
    "address.firstName": address?.firstName ?? customer?.firstName ?? "",
    "address.lastName": address?.lastName ?? customer?.lastName ?? "",
    "address.company": address?.company ?? "",
    "address.address1": address?.address1 ?? "",
    "address.address2": address?.address2 ?? "",
    "address.city": address?.city ?? "",
    "address.provinceCode": address?.provinceCode ?? "",
    "address.zip": address?.zip ?? "",
    "address.phone": address?.phone ?? "",
    ...(address?.countryCode ? { "address.countryCode": address.countryCode } : {}),
  };
}

// Fields whose change changes the price.
export const PRICE_FIELDS = ["address.countryCode", "address.provinceCode", "address.city", "address.zip", "contact.email"];
