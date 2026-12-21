// Every request the checkout page sends. Our server is reached through the
// app proxy (same domain as the store, signed by Shopify); the cart through
// Shopify's own cart endpoints. Each call returns { status, body }; status 0
// means no answer (connection lost): for an order, the outcome is unknown.

async function request(url, { method = "GET", body, signal } = {}) {
  try {
    const response = await fetch(url, {
      method,
      signal,
      credentials: "same-origin",
      headers: { Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  } catch (error) {
    if (error.name === "AbortError") throw error;
    return { status: 0, body: null };
  }
}

export function createApi(base) {
  return {
    cart: () => request("/cart.js"),
    clearCart: () => request("/cart/clear.js", { method: "POST", body: {} }),
    config: () => request(`${base}/config`),
    quote: (body, signal) => request(`${base}/quote`, { method: "POST", body, signal }),
    place: (body) => request(`${base}/orders`, { method: "POST", body }),
    status: (ticket) => request(`${base}/orders/${encodeURIComponent(ticket)}`),
    regions: (country) => request(`${base}/regions/${encodeURIComponent(country)}`),
  };
}

// Shopify's public address service: a country's regions and labels (the same
// list Shopify's checkout uses). null when it can't be reached.
const ADDRESS_API = "https://atlas.shopifysvc.com/graphql";
const REGIONS = `query ($country: SupportedCountry!, $locale: SupportedLocale!) {
  country(countryCode: $country, locale: $locale) {
    labels { zone postalCode city }
    formatting { edit }
    zones { name code }
  }
}`;
const regionCache = new Map();

export function addressRules(country, locale) {
  const key = `${country}:${locale}`;
  if (!regionCache.has(key)) {
    const request = fetch(ADDRESS_API, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: REGIONS, variables: { country, locale: locale.toUpperCase() === "AR" ? "AR" : "EN" } }),
    })
      .then((r) => r.json())
      .then(({ data }) => ({
        zones: data.country.zones,
        zoneLabel: data.country.labels.zone,
        postalLabel: data.country.labels.postalCode,
        usesPostalCode: data.country.formatting.edit.includes("{zip}"),
      }))
      .catch(() => {
        regionCache.delete(key);
        return null;
      });
    regionCache.set(key, request);
  }
  return regionCache.get(key);
}
