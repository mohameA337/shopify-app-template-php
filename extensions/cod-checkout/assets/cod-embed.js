// On every storefront page (theme app embed). Three jobs:
// 1. Send the store's "Check out" buttons to our checkout page.
// 2. On product pages, add an "Order now – Cash on delivery" button under
//    Add to cart: it adds the chosen variant (quantity, options) to the cart
//    and opens our checkout.
// 3. On our checkout page, load the checkout.
(() => {
  const script = document.currentScript;
  const path = (script.dataset.path || "/apps/cod").replace(/\/$/, "");
  // Keep the language prefix the customer is browsing in (e.g. /ar/), so the
  // checkout opens in their language. Shopify sets routes.root ("/" or "/ar/").
  const root = () => (window.Shopify?.routes?.root || "/").replace(/\/$/, "");
  const checkoutUrl = () => `${root()}${path}/checkout`;

  // Can this store take cash on delivery orders now (turned on, payment terms,
  // countries)? Asked once and remembered for 5 minutes in this tab. When it
  // can't, or our server can't be reached, the buttons behave as usual
  // (Shopify's checkout), and no "Order now" button is shown.
  const AVAILABLE_KEY = "cod-checkout-available";
  const available = async () => {
    const remembered = JSON.parse(sessionStorage.getItem(AVAILABLE_KEY) ?? "null");
    if (remembered && Date.now() - remembered.at < 5 * 60 * 1000) return remembered.value;
    let value = false;
    try {
      const response = await fetch(`${path}/config`, { headers: { Accept: "application/json" } });
      value = response.ok && (await response.json()).available === true;
    } catch {
      value = false;
    }
    sessionStorage.setItem(AVAILABLE_KEY, JSON.stringify({ value, at: Date.now() }));
    return value;
  };
  const goToCheckout = async () => {
    window.location.href = (await available()) ? checkoutUrl() : `${root()}/checkout`;
  };

  if (script.dataset.redirect === "true") {
    // Links inside our own checkout (e.g. "Continue to checkout") stay as they are.
    const isCheckoutButton = (el) =>
      el instanceof Element && !el.closest("#cod-checkout") &&
      Boolean(el.closest('[name="checkout"]') || el.closest('a[href="/checkout"], a[href$="/checkout"]'));

    // Capture phase: runs before the theme's own handlers.
    document.addEventListener("click", (event) => {
      if (isCheckoutButton(event.target)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        goToCheckout();
      }
    }, true);
    document.addEventListener("submit", (event) => {
      const action = event.target.getAttribute("action") || "";
      if (isCheckoutButton(event.submitter) || /\/checkout(\?|$)/.test(action)) {
        event.preventDefault();
        goToCheckout();
      }
    }, true);
  }

  const addProductButtons = async () => {
    if (script.dataset.productButton !== "true" || !document.querySelector('form[action*="/cart/add"]')) return;
    if (!(await available())) return;
    // The theme's product forms: they post a variant id to /cart/add and have
    // their own Add to cart button. (Themes also have helper forms with a
    // variant id but no button, e.g. Dawn's Shop Pay instalments form: skipped.)
    document.querySelectorAll('form[action*="/cart/add"]').forEach((form) => {
      const addToCart = form.querySelector('[type="submit"], button[name="add"]');
      if (!form.querySelector('[name="id"]') || !addToCart || form.dataset.codButton) return;
      form.dataset.codButton = "1";
      const button = document.createElement("button");
      button.type = "button";
      button.className = "cod-buy-button";
      button.textContent = script.dataset.productButtonLabel || "Order now – Cash on delivery";
      const message = document.createElement("p");
      message.className = "cod-buy-message";
      message.setAttribute("role", "alert");
      message.hidden = true;
      button.addEventListener("click", async () => {
        button.disabled = true;
        message.hidden = true;
        try {
          // The form as the theme would send it: variant, quantity, line properties.
          const response = await fetch("/cart/add.js", { method: "POST", body: new FormData(form), headers: { Accept: "application/json" } });
          if (response.ok) return window.location.assign(checkoutUrl());
          const error = await response.json().catch(() => null);
          message.textContent = error?.description || "This product couldn't be added. Please try again.";
          message.hidden = false;
        } catch {
          message.textContent = "Couldn't reach the store. Check your connection and try again.";
          message.hidden = false;
        }
        button.disabled = false;
      });
      // Inside the theme's box of buttons (after Buy it now), so it gets the same width and spacing.
      const box = addToCart.parentElement;
      box === form ? addToCart.after(button, message) : box.append(button, message);
    });
    if (!document.getElementById("cod-buy-style")) {
      const style = document.createElement("style");
      style.id = "cod-buy-style";
      // !important: themes style every button in their product form; ours must keep its own look.
      style.textContent = `button.cod-buy-button{display:block!important;width:100%!important;min-height:46px;margin:10px 0 0!important;padding:13px 20px!important;border:0!important;border-radius:6px!important;background:#1773b0!important;color:#fff!important;font:inherit;font-size:16px!important;font-weight:600!important;letter-spacing:normal!important;line-height:1.3!important;text-transform:none!important;box-shadow:none!important;cursor:pointer;transition:background .15s}
button.cod-buy-button:hover{background:#125f91!important}button.cod-buy-button:disabled{opacity:.6;cursor:progress}
button.cod-buy-button::before,button.cod-buy-button::after{display:none!important}
.cod-buy-message{margin:8px 0 0;color:#d72c0d;font-size:14px}`;
      document.head.appendChild(style);
    }
  };

  const start = () => {
    addProductButtons();
    const root = document.getElementById("cod-checkout");
    if (!root) return;
    const css = document.createElement("link");
    css.rel = "stylesheet";
    css.href = script.dataset.css;
    document.head.appendChild(css);
    import(script.dataset.checkoutSrc)
      .then((checkout) => checkout.start(root, { base: root.dataset.base || path, locale: script.dataset.locale || "en" }))
      .catch(() => {}); // the page keeps its "Continue to checkout" link
  };
  document.readyState === "loading" ? document.addEventListener("DOMContentLoaded", start) : start();
})();
