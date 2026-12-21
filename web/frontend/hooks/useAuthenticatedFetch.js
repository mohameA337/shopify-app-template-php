// App Bridge authenticates same-origin fetch requests. Laravel signals
// expired sessions through the template's reauthorization headers.
export function useAuthenticatedFetch() {
  return async (uri, options) => {
    const response = await window.fetch(uri, options);
    const headers = response.headers;
    if (headers.get("X-Shopify-API-Request-Failure-Reauthorize") === "1") {
      const target = headers.get("X-Shopify-API-Request-Failure-Reauthorize-Url");
      const url = new URL(target || "/api/auth", window.location.origin);
      if (url.origin === window.location.origin) {
        if (!url.searchParams.get("shop")) {
          url.searchParams.set("shop", window.shopify.config.shop);
        }
        window.open(url.href, "_top");
      }
    }
    return response;
  };
}
