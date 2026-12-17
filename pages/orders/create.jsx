// Create order page. See docs/orders.md for the full flow and every request.

import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "react-query";
import { TitleBar, useAppBridge } from "@shopify/app-bridge-react";
import { Banner, BlockStack, Layout, Page, Text, TextField, Card, Modal } from "@shopify/polaris";
import { checkSubmission, createOrder, loadStore, OrderProblem, OrderRefused, priceOrder } from "../../components/orders/api";
import { addressRules, ShopifyUnreachable } from "../../components/orders/shopify";
import { MAX_LINES, NOTE_LIMIT, SOURCES, fieldLabel, mergeSelection, normalizePhone, quantityError, validateOrder } from "../../components/orders/logic";
import { adminUrl, ErrorBanner, useDebounced } from "../../components/orders/shared";
import { ProductsCard } from "../../components/orders/create/ProductsCard";
import { CustomerCard } from "../../components/orders/create/CustomerCard";
import { SummaryCard } from "../../components/orders/create/SummaryCard";
import { ReviewModal } from "../../components/orders/create/ReviewModal";

const EMPTY_ADDRESS = { firstName: "", lastName: "", phone: "", address1: "", address2: "", city: "", province: "", provinceCode: "", zip: "", countryCode: "" };
const EMPTY_FORM = {
  items: [],
  customer: null,
  address: EMPTY_ADDRESS,
  email: "",
  source: SOURCES[0],
  note: "",
  discountCode: "",
  customDiscount: { type: "fixed", value: "" },
  shippingRate: null,
  submissionId: null, // set on the first submit; reused so retries can't duplicate
  submittedKey: null, // the priced order that id was made for
  draftId: null, // the Shopify draft made for it, once known
  interrupted: false, // the last submit lost contact with Shopify
};

// The form is kept in this browser tab so a reload or leaving the page loses
// nothing (including an interrupted submission's id).
// Bump the version when the form's shape changes so old saved forms are ignored.
const draftKey = () => `orders:draft:v2:${window.shopify?.config?.shop ?? "shop"}`;
const readDraft = () => {
  try {
    const saved = JSON.parse(sessionStorage.getItem(draftKey()) || "null");
    if (!saved) return null;
    return {
      ...EMPTY_FORM,
      ...saved,
      address: { ...EMPTY_ADDRESS, ...saved.address },
      customDiscount: { ...EMPTY_FORM.customDiscount, ...saved.customDiscount },
      items: Array.isArray(saved.items) ? saved.items : [],
    };
  } catch {
    return null;
  }
};
const isEmpty = (form) => !form.items.length && !form.customer && !form.address.firstName && !form.address.phone && !form.address.address1 && !form.note;

function addressFromCustomer(person, fallbackCountry) {
  const a = person.defaultAddress;
  if (!a) return null;
  return {
    firstName: a.firstName ?? "",
    lastName: a.lastName ?? "",
    phone: normalizePhone(a.phone || person.defaultPhoneNumber?.phoneNumber || ""),
    address1: a.address1 ?? "",
    address2: a.address2 ?? "",
    city: a.city ?? "",
    province: a.province ?? "",
    provinceCode: a.provinceCode ?? "",
    zip: a.zip ?? "",
    countryCode: a.countryCodeV2 ?? fallbackCountry,
  };
}

export default function CreateOrder() {
  const shopify = useAppBridge();
  const navigate = useNavigate();
  const cache = useQueryClient();
  const [restored] = useState(() => readDraft());
  const [form, setForm] = useState(() => restored ?? EMPTY_FORM);
  const update = (field) => (value) => setForm((f) => ({ ...f, [field]: value }));
  const [showRestored, setShowRestored] = useState(Boolean(restored) && !isEmpty(restored));
  const [showErrors, setShowErrors] = useState(false);
  const [codeError, setCodeError] = useState(null);
  const [banner, setBanner] = useState(null); // { tone, title, message }
  const [reviewing, setReviewing] = useState(false);
  const [priceChanged, setPriceChanged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const done = useRef(false);

  // 1. Store settings: currency, ship-to countries, cash-on-delivery terms.
  const store = useQuery("store", loadStore, { staleTime: Infinity, retry: 1 });
  const countries = store.data?.countries ?? [];
  useEffect(() => {
    if (countries.length && !countries.includes(form.address.countryCode)) {
      setForm((f) => ({ ...f, address: { ...f.address, countryCode: countries[0], province: "", provinceCode: "" } }));
    }
  }, [countries.join()]);

  // 2. The chosen country's official regions and labels.
  const country = form.address.countryCode;
  const rules = useQuery(["address-rules", country], () => addressRules(country), { enabled: Boolean(country), staleTime: Infinity }).data ?? null;
  useEffect(() => {
    // A region saved as text (customer address, old draft) → its official code.
    const name = form.address.province.trim().toLowerCase();
    const zone = !form.address.provinceCode && name && rules?.zones.find((z) => z.name.toLowerCase() === name);
    if (zone) setForm((f) => ({ ...f, address: { ...f.address, provinceCode: zone.code, province: zone.name } }));
  }, [rules, form.address.province]);

  // 3. Live price from Shopify, recalculated 0.4s after the order stops changing.
  const { address } = form;
  const pricingOrder = {
    items: form.items.map(({ id, quantity }) => ({ id, quantity })),
    customerId: form.customer?.id ?? null,
    email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email.trim()) ? form.email.trim() : "",
    // Only the parts of the address that affect shipping rates, discounts and tax.
    address: { countryCode: address.countryCode, provinceCode: address.provinceCode, province: address.province, city: address.city.trim(), zip: address.zip.trim(), address1: address.address1.trim() },
    discountCode: form.discountCode,
    customDiscount: form.customDiscount,
    shippingRate: form.shippingRate,
  };
  const canPrice = form.items.length > 0 && form.items.every((item) => !quantityError(item.quantity));
  const pricingKey = JSON.stringify(pricingOrder);
  const settledKey = useDebounced(pricingKey);
  const pricing = useQuery(["price", settledKey], () => priceOrder(JSON.parse(settledKey)), {
    enabled: canPrice && settledKey === pricingKey,
    keepPreviousData: true,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const quote = canPrice ? pricing.data : null;
  const quoteIsCurrent = Boolean(quote) && settledKey === pricingKey && !pricing.isPreviousData && !pricing.isFetching && !pricing.error;
  const pricingProblem = canPrice && pricing.error instanceof OrderProblem ? pricing.error : null;

  // Shopify refused the discount code: show why and price without it.
  useEffect(() => {
    if (pricingProblem?.field === "discountCode") {
      setCodeError(pricingProblem.message);
      setForm((f) => ({ ...f, discountCode: "" }));
    }
  }, [pricingProblem]);

  // Keep the chosen shipping rate valid for the current address and products.
  const rates = quote?.shippingRates;
  useEffect(() => {
    if (!rates) return;
    // Prices can change with the address or quantities (e.g. weight-based rates),
    // so always keep the offered version of the chosen rate.
    const current = form.shippingRate && rates.find((r) => r.handle === form.shippingRate.handle);
    const next = current ?? (rates.length === 1 ? rates[0] : null);
    if (JSON.stringify(next) !== JSON.stringify(form.shippingRate)) setForm((f) => ({ ...f, shippingRate: next }));
  }, [JSON.stringify(rates)]);

  // 4. Save the draft for this tab.
  useEffect(() => {
    if (done.current) return;
    if (isEmpty(form) && !form.interrupted) sessionStorage.removeItem(draftKey());
    else sessionStorage.setItem(draftKey(), JSON.stringify(form));
  }, [form]);

  // --- Validation -----------------------------------------------------------
  const allErrors = validateOrder({
    ...form,
    rules,
    shippingRates: quote?.shippingNeeded && country ? rates : null,
    unshippable: quote?.unshippable,
  });
  if (pricingProblem?.field === "items") allErrors.items = pricingProblem.message;
  if (pricingProblem?.field === "customDiscount") allErrors.customDiscount = pricingProblem.message;
  if (codeError) allErrors.discountCode = codeError;
  // Before the first "Review", only show what can't wait: quantities and Shopify's answers.
  const errors = showErrors
    ? allErrors
    : Object.fromEntries(Object.entries(allErrors).filter(([key]) => key.startsWith("quantity-") || (pricingProblem && key === pricingProblem.field) || key === "discountCode"));

  const locked = form.interrupted || busy;

  // --- Actions --------------------------------------------------------------
  async function browse(query) {
    const picked = await shopify.resourcePicker({ type: "product", action: "add", multiple: true, query, filter: { variants: true, draft: false, archived: false } });
    if (!picked?.length) return;
    const items = mergeSelection(form.items, picked);
    if (items.length > MAX_LINES) shopify.toast.show(`An order can have up to ${MAX_LINES} products`, { isError: true });
    else update("items")(items);
  }

  const setQuantity = (id, quantity) => update("items")(form.items.map((item) => (item.id === id ? { ...item, quantity } : item)));

  function removeItem(id) {
    const index = form.items.findIndex((item) => item.id === id);
    const removed = form.items[index];
    update("items")(form.items.filter((item) => item.id !== id));
    shopify.toast.show(`Removed ${removed.title}`, {
      action: "Undo",
      onAction: () =>
        setForm((f) =>
          f.items.some((item) => item.id === removed.id) ? f : { ...f, items: [...f.items.slice(0, index), removed, ...f.items.slice(index)] },
        ),
    });
  }

  function selectCustomer(person) {
    if (!person) return update("customer")(null);
    setForm((f) => {
      const saved = addressFromCustomer(person, f.address.countryCode);
      // Never overwrite an address someone already typed.
      const useSaved = saved && countries.includes(saved.countryCode) && !f.address.firstName && !f.address.address1;
      return {
        ...f,
        customer: person,
        email: f.email || person.defaultEmailAddress?.emailAddress || "",
        address: useSaved ? saved : { ...f.address, phone: f.address.phone || normalizePhone(person.defaultPhoneNumber?.phoneNumber || "") },
      };
    });
  }

  function applyCode(code) {
    setCodeError(null);
    update("discountCode")(code);
  }

  function openReview() {
    setShowErrors(true);
    setBanner(null);
    const first = Object.keys(allErrors)[0];
    if (first) {
      const element = document.getElementById(`field-${first}`);
      element?.scrollIntoView({ behavior: "smooth", block: "center" });
      element?.focus?.({ preventScroll: true });
      return;
    }
    if (pricing.error && !pricingProblem) return setBanner({ tone: "critical", title: "Couldn't get the price from Shopify", message: pricing.error.message });
    if (!quoteIsCurrent) return; // the button spins while the price updates
    setPriceChanged(false);
    setReviewing(true);
  }

  function finish(order) {
    done.current = true;
    sessionStorage.removeItem(draftKey());
    cache.invalidateQueries("orders");
    shopify.toast.show(`Order ${order.name} created`, { duration: 8000, action: "View order", onAction: () => window.open(adminUrl(order.id), "_top") });
    navigate("/orders", { replace: true, state: { created: order.id } });
  }

  // Failures before anything is written (the last price check): just show them.
  function handlePricingFailure(error) {
    setReviewing(false);
    if (error instanceof OrderProblem) {
      cache.invalidateQueries(["price", settledKey]); // re-check so the problem shows on its field
      setShowErrors(true);
    } else {
      setBanner({ tone: "critical", title: "Couldn't get the price from Shopify", message: error.message });
    }
  }

  // Failures while creating. Only a clear "no" from Shopify means nothing was
  // made; anything else (lost connection, Shopify busy or erroring) might have
  // made a draft or order, so the form locks until "Check status".
  function handleCreateFailure(error) {
    setReviewing(false);
    if (error instanceof OrderRefused) {
      setForm((f) => ({ ...f, submissionId: null, submittedKey: null, draftId: null }));
      setBanner({ tone: "critical", title: "Shopify didn't create the order", message: error.message });
    } else {
      setForm((f) => ({ ...f, interrupted: true }));
      if (!(error instanceof ShopifyUnreachable)) setBanner({ tone: "warning", title: "Shopify reported a problem", message: error.message });
    }
  }

  async function submit() {
    if (busy) return;
    if (!store.data?.codTermsId) {
      return setBanner({ tone: "critical", title: "Can't create unpaid orders", message: "This store has no “Due on fulfillment” payment terms in Shopify." });
    }
    setBusy(true);
    try {
      // 1. Price once more: if anything changed since the review, show the new total first.
      let latest;
      try {
        latest = await priceOrder(pricingOrder);
      } catch (error) {
        return handlePricingFailure(error);
      }
      if (latest.total !== quote.total) {
        cache.setQueryData(["price", settledKey], latest);
        setPriceChanged(true);
        return;
      }

      // 2. Same order as last time → same id (a retry can't duplicate it).
      //    Changed since an interrupted attempt → a new id, so an old draft is never completed by mistake.
      const sameOrder = form.submissionId && form.submittedKey === pricingKey;
      const submissionId = sameOrder ? form.submissionId : crypto.randomUUID();
      const draftId = sameOrder ? form.draftId : null;
      setForm((f) => ({ ...f, submissionId, submittedKey: pricingKey, draftId }));

      // 3. Create it.
      const trimmed = Object.fromEntries(Object.entries(form.address).map(([key, value]) => [key, value.trim()]));
      const fullOrder = { ...pricingOrder, address: { ...trimmed, phone: normalizePhone(trimmed.phone) }, source: form.source, note: form.note.trim() };
      const order = await createOrder(fullOrder, {
        submissionId,
        draftId,
        codTermsId: store.data.codTermsId,
        onDraftCreated: (id) => setForm((f) => ({ ...f, draftId: id })),
      });
      finish(order);
    } catch (error) {
      handleCreateFailure(error);
    } finally {
      setBusy(false);
    }
  }

  async function checkStatus() {
    setBusy(true);
    try {
      const order = await checkSubmission({ submissionId: form.submissionId, draftId: form.draftId });
      if (order) return finish(order);
      // Nothing found. The same id stays, so submitting the same order again is still protected.
      setForm((f) => ({ ...f, interrupted: false }));
      shopify.toast.show("Shopify has no record of this order. If you only just tried, wait a minute and check the Orders page.");
    } catch (error) {
      if (error instanceof OrderRefused) setForm((f) => ({ ...f, interrupted: false }));
      handleCreateFailure(error);
    } finally {
      setBusy(false);
    }
  }

  function discard() {
    done.current = false;
    setForm({ ...EMPTY_FORM, address: { ...EMPTY_ADDRESS, countryCode: countries[0] ?? "" } });
    setShowErrors(false);
    setBanner(null);
    setCodeError(null);
    setShowRestored(false);
    setConfirmDiscard(false);
  }

  const errorCount = Object.keys(errors).length;

  return (
    <Page>
      <TitleBar title="Create order">
        <button variant="breadcrumb" onClick={() => navigate("/orders")}>
          Orders
        </button>
      </TitleBar>

      <div className="ord-page">
        <div className="ord-banners">
          {form.interrupted && (
            <Banner
              tone="warning"
              title="This order might already exist"
              action={{ content: "Check status", onAction: checkStatus, loading: busy }}
              secondaryAction={{ content: "View orders", onAction: () => navigate("/orders") }}
            >
              <p>The connection to Shopify dropped before it confirmed the order. To avoid a duplicate, the form is locked until you check.</p>
            </Banner>
          )}
          <ErrorBanner error={store.error} title="Couldn't load your store settings" onRetry={() => store.refetch()} />
          {banner && (
            <Banner tone={banner.tone} title={banner.title} onDismiss={() => setBanner(null)}>
              <p>{banner.message}</p>
            </Banner>
          )}
          {showErrors && errorCount > 0 && (
            <Banner tone="critical" title={errorCount === 1 ? "1 field needs attention" : `${errorCount} fields need attention`}>
              <p>{Object.keys(errors).map(fieldLabel).join(", ")}</p>
            </Banner>
          )}
          {showRestored && !form.interrupted && (
            <Banner tone="info" onDismiss={() => setShowRestored(false)} action={{ content: "Start over", onAction: () => setConfirmDiscard(true) }}>
              <p>We restored the order you were working on.</p>
            </Banner>
          )}
        </div>

        <Layout>
          <Layout.Section>
            <BlockStack gap="400">
              <ProductsCard
                items={form.items}
                lines={quote?.lines}
                currency={quote?.currency ?? store.data?.currency}
                errors={errors}
                disabled={locked}
                onBrowse={browse}
                onQuantity={setQuantity}
                onRemove={removeItem}
              />
              <CustomerCard
                customer={form.customer}
                onCustomer={selectCustomer}
                address={form.address}
                onAddress={update("address")}
                email={form.email}
                onEmail={update("email")}
                countries={countries}
                rules={rules}
                errors={errors}
                disabled={locked}
              />
              <Card>
                <TextField
                  id="field-note"
                  label="Notes"
                  multiline={3}
                  autoComplete="off"
                  placeholder="Delivery instructions, best time to call…"
                  value={form.note}
                  maxLength={NOTE_LIMIT}
                  onChange={update("note")}
                  error={errors.note}
                  disabled={locked}
                />
              </Card>
            </BlockStack>
          </Layout.Section>
          <Layout.Section variant="oneThird">
            <div className="ord-sticky">
              <SummaryCard
                form={{
                  ...form,
                  setSource: update("source"),
                  setDiscountCode: applyCode,
                  setCustomDiscount: update("customDiscount"),
                  setShippingRate: update("shippingRate"),
                  regionMissing: Boolean(rules?.zones.length) && !form.address.provinceCode,
                  regionLabel: rules?.zoneLabel ?? "Governorate",
                }}
                quote={quote}
                pricing={canPrice && !quoteIsCurrent && !pricing.error}
                pricingError={canPrice && pricing.error && !pricingProblem ? pricing.error : null}
                onRetryPricing={() => pricing.refetch()}
                errors={errors}
                disabled={locked}
                onReview={openReview}
                reviewDisabled={locked || !form.items.length}
                reviewLoading={canPrice && !quoteIsCurrent && !pricing.error && !locked}
                onDiscard={isEmpty(form) ? null : () => setConfirmDiscard(true)}
              />
            </div>
          </Layout.Section>
        </Layout>
      </div>

      <ReviewModal
        open={reviewing}
        form={form}
        quote={quote}
        priceChanged={priceChanged}
        busy={busy}
        onCreate={submit}
        onClose={() => setReviewing(false)}
      />

      <Modal
        open={confirmDiscard}
        onClose={() => setConfirmDiscard(false)}
        title="Discard this order?"
        primaryAction={{ content: "Discard order", destructive: true, onAction: discard }}
        secondaryActions={[{ content: "Keep editing", onAction: () => setConfirmDiscard(false) }]}
      >
        <Modal.Section>
          <Text as="p">
            {form.interrupted
              ? "This order may already exist in Shopify. Discarding only clears this form. Check Orders before taking it again."
              : "The products, customer and address you entered will be cleared."}
          </Text>
        </Modal.Section>
      </Modal>
    </Page>
  );
}
