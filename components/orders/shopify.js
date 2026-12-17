// The only two places this app sends requests. There is no app backend.
//
// 1. Shopify Admin GraphQL API. App Bridge handles `shopify:admin/...` URLs
//    in the browser and signs them with the logged-in staff member's access
//    ("Direct API access", enabled in shopify.app.toml).
// 2. Shopify's address service: each country's official regions and labels,
//    the same data Shopify checkout uses. It's public and allows browsers.

const ADMIN_API = "shopify:admin/api/graphql.json";
const ADDRESS_API = "https://atlas.shopifysvc.com/graphql";

// The request reached Shopify but nobody knows if a write happened
// (connection dropped, timeout). Callers must not blindly retry writes.
export class ShopifyUnreachable extends Error {}

// Shopify answered with an error message we can show as-is.
export class ShopifyError extends Error {}

export async function adminGraphql(query, variables = {}) {
  let response;
  try {
    response = await fetch(ADMIN_API, { method: "POST", body: JSON.stringify({ query, variables }) });
  } catch {
    throw new ShopifyUnreachable("Couldn't reach Shopify. Check your connection.");
  }
  const body = await response.json().catch(() => null);
  if (response.status === 429 || body?.errors?.[0]?.extensions?.code === "THROTTLED") {
    throw new ShopifyError("Shopify is busy. Wait a moment and try again.");
  }
  if (response.status >= 500 || !body) {
    throw new ShopifyUnreachable("Shopify didn't respond. Try again in a moment.");
  }
  if (!response.ok || body.errors) {
    const message = body.errors?.map((e) => e.message).join(" ") || `Shopify returned ${response.status}.`;
    throw new ShopifyError(
      /access denied|protected-customer-data/i.test(message)
        ? "You or this app don't have permission for that in Shopify. Ask the store owner to check your staff permissions."
        : message,
    );
  }
  return body.data;
}

const REGIONS_QUERY = `query ($country: SupportedCountry!) {
  country(countryCode: $country, locale: EN) {
    labels { zone postalCode }
    formatting { edit }
    zones { name code }
  }
}`;

const regionCache = new Map();

// { zoneLabel, postalLabel, usesPostalCode, zones: [{ name, code }] }, or null
// if the service is down (the form then accepts the region as free text).
export function addressRules(countryCode) {
  if (!regionCache.has(countryCode)) {
    const request = fetch(ADDRESS_API, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: REGIONS_QUERY, variables: { country: countryCode } }),
    })
      .then((r) => r.json())
      .then(({ data }) => ({
        zoneLabel: data.country.labels.zone,
        postalLabel: data.country.labels.postalCode,
        usesPostalCode: data.country.formatting.edit.includes("{zip}"),
        zones: data.country.zones,
      }))
      .catch(() => {
        regionCache.delete(countryCode); // try again next time
        return null;
      });
    regionCache.set(countryCode, request);
  }
  return regionCache.get(countryCode);
}
