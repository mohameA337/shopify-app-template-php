import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "react-query";
import { TitleBar, useAppBridge } from "@shopify/app-bridge-react";
import {
  Avatar,
  Banner,
  BlockStack,
  Box,
  Button,
  ButtonGroup,
  Card,
  Combobox,
  Divider,
  FormLayout,
  Icon,
  InlineError,
  InlineStack,
  Layout,
  Listbox,
  Modal,
  Page,
  Select,
  Tag,
  Text,
  TextField,
  Thumbnail,
  useBreakpoints,
} from "@shopify/polaris";
import {
  CashDollarIcon,
  DeleteIcon,
  ImageIcon,
  MinusIcon,
  PlusIcon,
  ProductIcon,
  SearchIcon,
  XSmallIcon,
} from "@shopify/polaris-icons";
import {
  ADDRESS_LIMITS,
  MAX_LINES,
  MAX_QUANTITY,
  NOTE_LIMIT,
  SOURCES,
  addressPayload,
  codeError,
  currencySymbol,
  fieldLabel,
  formatMoney,
  mergeSelection,
  normalizeCode,
  normalizePhone,
  pricingPayload,
  validateDetails,
  validatePricing,
  westernDigits,
} from "../../components/orders/logic";
import { countryOptions } from "../../components/orders/countries";
import {
  ApiError,
  ErrorBanner,
  FieldErrorsBanner,
  adminOrderUrl,
  useDebounced,
  useOrderApi,
} from "../../components/orders/shared";

const EMPTY_ADDRESS = {
  firstName: "",
  lastName: "",
  phone: "",
  address1: "",
  address2: "",
  city: "",
  province: "",
  zip: "",
  countryCode: "EG",
};
const EMPTY_FEES = { shipping: "", discountType: "fixed", discount: "", code: "" };

// --- Draft storage ----------------------------------------------------------

function shopKey(name) {
  const shop = (typeof window !== "undefined" && window.shopify?.config?.shop) || "shop";
  return `orders:${name}:${shop}`;
}

function readStorage(storage, key) {
  try {
    return JSON.parse(storage.getItem(key) || "null");
  } catch {
    return null;
  }
}

function writeStorage(storage, key, value) {
  try {
    if (value === null) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage can be full or blocked in embedded iframes. Drafts are a convenience only.
  }
}

function initialDraft() {
  const prefs = readStorage(localStorage, shopKey("prefs")) || {};
  const blank = {
    items: [],
    fees: EMPTY_FEES,
    customer: null,
    address: { ...EMPTY_ADDRESS, countryCode: prefs.countryCode || EMPTY_ADDRESS.countryCode },
    email: "",
    source: SOURCES.includes(prefs.source) ? prefs.source : SOURCES[0],
    note: "",
    submissionId: null,
    uncertain: null,
  };
  const saved = readStorage(sessionStorage, shopKey("draft"));
  if (saved?.v !== 1) return { draft: blank, restored: false, currency: prefs.currency || null };
  return {
    draft: {
      ...blank,
      ...saved,
      fees: { ...EMPTY_FEES, ...saved.fees },
      address: { ...blank.address, ...saved.address },
      items: Array.isArray(saved.items) ? saved.items.slice(0, MAX_LINES) : [],
    },
    restored: true,
    currency: prefs.currency || null,
  };
}

function isDirty(d) {
  return Boolean(
    d.items.length ||
      d.customer ||
      d.email.trim() ||
      d.note.trim() ||
      d.uncertain ||
      d.fees.shipping ||
      d.fees.discount ||
      d.fees.code ||
      Object.entries(d.address).some(([k, v]) => k !== "countryCode" && String(v).trim()),
  );
}

function addressIsEmpty(address) {
  return Object.entries(address).every(([k, v]) => k === "countryCode" || !String(v).trim());
}

function customerAddress(person) {
  const a = person?.defaultAddress;
  if (!a) return null;
  return {
    firstName: a.firstName || "",
    lastName: a.lastName || "",
    phone: normalizePhone(a.phone || person.defaultPhoneNumber?.phoneNumber || ""),
    address1: a.address1 || "",
    address2: a.address2 || "",
    city: a.city || "",
    province: a.province || "",
    zip: a.zip || "",
    countryCode: a.countryCodeV2 || EMPTY_ADDRESS.countryCode,
  };
}

function initials(name) {
  const parts = String(name || "").trim().split(/\s+/).filter(Boolean);
  return (parts[0]?.[0] || "?").toUpperCase() + (parts.length > 1 ? parts.at(-1)[0].toUpperCase() : "");
}

const fieldId = (key) => "ord-" + key.replace(/\./g, "-");

function focusField(key) {
  const target =
    key === "adjustments" ? "shipping" : /^items(\.|$)/.test(key) && !key.endsWith("quantity") ? "items" : key;
  const element = document.getElementById(fieldId(target));
  if (!element) return;
  element.scrollIntoView({ behavior: "smooth", block: "center" });
  element.focus({ preventScroll: true });
}

// --- Small building blocks ---------------------------------------------------

function QuantityStepper({ id, value, onChange, label, error, disabled }) {
  const current = Number(westernDigits(value)) || 0;
  const step = (delta) => onChange(String(Math.min(MAX_QUANTITY, Math.max(1, current + delta))));
  return (
    <div className="ord-stepper-wrap">
      <div className={"ord-stepper" + (error ? " ord-stepper--error" : "")} role="group" aria-label={label}>
        <button
          type="button"
          className="ord-stepper__btn"
          aria-label="Decrease quantity"
          onClick={() => step(-1)}
          disabled={disabled || current <= 1}
        >
          <Icon source={MinusIcon} />
        </button>
        <input
          id={id}
          className="ord-stepper__input"
          inputMode="numeric"
          autoComplete="off"
          aria-label={label}
          aria-invalid={Boolean(error)}
          value={value}
          disabled={disabled}
          onFocus={(e) => e.target.select()}
          onChange={(e) => onChange(e.target.value.replace(/[^\d\u0660-\u0669\u06f0-\u06f9]/g, "").slice(0, 3))}
          onKeyDown={(e) => {
            if (e.key === "ArrowUp") {
              e.preventDefault();
              step(1);
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              step(-1);
            }
          }}
          onBlur={() => {
            if (value === "" || current < 1) onChange("1");
          }}
        />
        <button
          type="button"
          className="ord-stepper__btn"
          aria-label="Increase quantity"
          onClick={() => step(1)}
          disabled={disabled || current >= MAX_QUANTITY}
        >
          <Icon source={PlusIcon} />
        </button>
      </div>
      {error && <InlineError message={error} fieldID={id} />}
    </div>
  );
}

function LineItem({ item, index, line, currency, error, onQuantity, onRemove, disabled }) {
  const name = item.title + (item.variant ? ` – ${item.variant}` : "");
  const unit = line?.price ?? item.price;
  return (
    <li className="ord-line">
      <Thumbnail source={item.image || ImageIcon} alt="" size="small" />
      <div className="ord-line__info">
        <Text as="span" variant="bodyMd" fontWeight="semibold" breakWord>
          {item.title}
        </Text>
        {item.variant && (
          <Text as="span" variant="bodySm" tone="subdued">
            {item.variant}
          </Text>
        )}
        <Text as="span" variant="bodySm" tone="subdued">
          {[unit != null && currency ? formatMoney(unit, currency) : null, item.sku && `SKU ${item.sku}`]
            .filter(Boolean)
            .join(" · ")}
        </Text>
      </div>
      <div className="ord-line__qty">
        <QuantityStepper
          id={fieldId(`items.${index}.quantity`)}
          label={`Quantity of ${name}`}
          value={item.quantity}
          onChange={onQuantity}
          error={error}
          disabled={disabled}
        />
      </div>
      <div className="ord-line__total">
        <Text as="span" variant="bodyMd" fontWeight="semibold" numeric>
          {line && currency ? formatMoney(line.total, currency) : "—"}
        </Text>
      </div>
      <div className="ord-line__remove">
        <Button
          variant="tertiary"
          icon={DeleteIcon}
          accessibilityLabel={`Remove ${name}`}
          onClick={onRemove}
          disabled={disabled}
        />
      </div>
    </li>
  );
}

function CustomerSearch({ api, onSelect, disabled }) {
  const [value, setValue] = useState("");
  const query = useDebounced(value.trim(), 300);
  const settled = query === value.trim();
  const enabled = query.length >= 2;
  const result = useQuery(
    ["order-customers", query],
    ({ signal }) => api("customers/search", { query }, signal),
    { enabled, retry: false, staleTime: 30000, refetchOnWindowFocus: false, keepPreviousData: true },
  );
  const people = Array.isArray(result.data) ? result.data : [];

  // Always give the combobox content so its popover opens on focus and on
  // paste; Polaris only opens it when content already exists.
  let content = (
    <div className="ord-combobox-note">
      {value.trim().length === 1 ? "Type at least 2 characters." : "Start typing a name, email or phone number."}
    </div>
  );
  if (value.trim().length >= 2) {
    if (!enabled || !settled || result.isLoading || (result.isFetching && !people.length)) {
      content = (
        <Listbox accessibilityLabel="Searching customers">
          <Listbox.Loading accessibilityLabel="Searching customers" />
        </Listbox>
      );
    } else if (result.error) {
      content = <div className="ord-combobox-note ord-critical">{result.error.message}</div>;
    } else if (!people.length) {
      content = (
        <div className="ord-combobox-note">
          No customers match “{value.trim()}”. Enter their details below to create a guest order.
        </div>
      );
    } else {
      content = (
        <Listbox
          accessibilityLabel="Matching customers"
          onSelect={(id) => {
            const person = people.find((p) => p.id === id);
            if (person) {
              onSelect(person);
              setValue("");
            }
          }}
        >
          {people.map((person) => {
            const detail = [person.defaultEmailAddress?.emailAddress, person.defaultPhoneNumber?.phoneNumber]
              .filter(Boolean)
              .join(" · ");
            return (
              <Listbox.Option key={person.id} value={person.id}>
                <Listbox.TextOption>
                  <InlineStack gap="300" blockAlign="center" wrap={false}>
                    <Avatar size="sm" initials={initials(person.displayName)} name={person.displayName} />
                    <span className="ord-person">
                      <Text as="span" fontWeight="semibold">
                        {person.displayName || "Unnamed customer"}
                      </Text>
                      {detail && (
                        <Text as="span" variant="bodySm" tone="subdued">
                          {detail}
                        </Text>
                      )}
                    </span>
                  </InlineStack>
                </Listbox.TextOption>
              </Listbox.Option>
            );
          })}
        </Listbox>
      );
    }
  }

  return (
    <Combobox
      activator={
        <Combobox.TextField
          id="ord-customer-search"
          label="Find a customer"
          labelHidden
          prefix={<Icon source={SearchIcon} />}
          placeholder="Search customers by name, email or phone"
          autoComplete="off"
          value={value}
          onChange={setValue}
          disabled={disabled}
        />
      }
    >
      {content}
    </Combobox>
  );
}

function Totals({ quote, updating, itemCount, percent }) {
  if (!quote) return null;
  const custom = Number(quote.discount) > 0;
  const rows = [
    ["Subtotal", `${itemCount} ${itemCount === 1 ? "item" : "items"}`, quote.subtotal],
    ...(quote.codes || []).map((code) => [
      `Discount · ${code.code || code.title}`,
      null,
      code.amount,
      Number(code.amount) > 0,
    ]),
    ...(custom ? [["Custom discount", percent ? `${percent}%` : null, quote.discount, true]] : []),
    ...(!custom && !(quote.codes || []).length ? [["Discount", null, quote.discount]] : []),
    ["Shipping", null, quote.shipping],
    [quote.included ? "Tax (included)" : "Tax", null, quote.tax],
  ];
  return (
    <dl className={"ord-totals" + (updating ? " ord-updating" : "")} aria-busy={updating}>
      {rows.map(([label, hint, amount, negative]) => (
        <div key={label + amount} className="ord-totals__row">
          <dt>
            {label}
            {hint && <span className="ord-subdued"> · {hint}</span>}
          </dt>
          <dd>
            {negative ? "−" : ""}
            {formatMoney(amount, quote.currency)}
          </dd>
        </div>
      ))}
      <div className="ord-totals__row ord-totals__total">
        <dt>Total</dt>
        <dd aria-live="polite">{formatMoney(quote.total, quote.currency)}</dd>
      </div>
    </dl>
  );
}

// --- Page ------------------------------------------------------------------

export default function CreateOrder() {
  const shopify = useAppBridge();
  const navigate = useNavigate();
  const api = useOrderApi();
  const cache = useQueryClient();
  const { mdDown } = useBreakpoints();
  const [{ draft: start, restored: wasRestored, currency: savedCurrency }] = useState(initialDraft);

  const [items, setItems] = useState(start.items);
  const [fees, setFees] = useState(start.fees);
  const [customer, setCustomer] = useState(start.customer);
  const [address, setAddress] = useState(start.address);
  const [email, setEmail] = useState(start.email);
  const [source, setSource] = useState(start.source);
  const [note, setNote] = useState(start.note);
  const [submissionId, setSubmissionId] = useState(start.submissionId);
  const [uncertain, setUncertain] = useState(start.uncertain);

  const [restored, setRestored] = useState(wasRestored && isDirty(start));
  const [showErrors, setShowErrors] = useState(false);
  const [touched, setTouched] = useState({});
  const [serverFields, setServerFields] = useState({});
  const [error, setError] = useState(null);
  const [rejected, setRejected] = useState(null);
  const [reviewing, setReviewing] = useState(false);
  const [priceChanged, setPriceChanged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [currency, setCurrency] = useState(savedCurrency);
  const [codeInput, setCodeInput] = useState("");
  const [codeMessage, setCodeMessage] = useState(null);
  const submitting = useRef(false);
  const finished = useRef(false); // Set once the order exists; stops the draft being saved again.
  const picking = useRef(false);

  const draft = { v: 1, items, fees, customer, address, email, source, note, submissionId, uncertain };
  const dirty = isDirty(draft);

  // Keep the draft for this tab so a reload or a trip to another page loses
  // nothing, and an unconfirmed submission keeps its idempotency key.
  useEffect(() => {
    if (finished.current) return;
    writeStorage(sessionStorage, shopKey("draft"), dirty ? draft : null);
  });

  // --- Pricing preview ------------------------------------------------------

  const pricingErrors = validatePricing(items, fees);
  const pricingValid = items.length > 0 && Object.keys(pricingErrors).length === 0;
  const payload = JSON.stringify(pricingPayload(items, fees, { customerId: customer?.id, email, address }));
  const settledPayload = useDebounced(payload, 400);
  const preview = useQuery(
    ["order-preview", settledPayload],
    ({ signal }) => api("orders/preview", JSON.parse(settledPayload), signal),
    {
      enabled: pricingValid && settledPayload === payload,
      keepPreviousData: true,
      retry: false,
      refetchOnWindowFocus: false,
      staleTime: 15000,
    },
  );
  const quote = pricingValid && preview.data ? preview.data : null;
  const quoteCurrent =
    Boolean(quote) && settledPayload === payload && !preview.isPreviousData && !preview.isFetching && !preview.error;
  const pricing = pricingValid && !quoteCurrent && !preview.error;
  const previewError = pricingValid && settledPayload === payload ? preview.error : null;
  const previewFields = previewError?.status === 422 ? previewError.fields : {};
  const lines = useMemo(() => new Map((quote?.items || []).map((line) => [line.id, line])), [quote]);
  const shownCurrency = quote?.currency || currency;
  const symbol = currencySymbol(shownCurrency);

  useEffect(() => {
    if (quote?.currency && quote.currency !== currency) setCurrency(quote.currency);
  }, [quote?.currency]);

  // Shopify refused the code (expired, used up, not for these products or this
  // customer): show why, and keep pricing the order without it.
  useEffect(() => {
    const message = previewError?.fields?.discountCode;
    if (message && fees.code) {
      setCodeMessage(message);
      setCodeInput(fees.code); // Keep it in the field so one click on Apply retries it.
      setFees((f) => ({ ...f, code: "" }));
    }
  }, [previewError]);

  function applyCode() {
    const code = normalizeCode(codeInput);
    const problem = codeError(code);
    if (!code) return;
    if (problem) {
      setCodeMessage(problem);
      return;
    }
    setCodeMessage(null);
    clearServer("discountCode");
    setCodeInput("");
    setFees((f) => ({ ...f, code }));
  }

  function removeCode() {
    setFees((f) => ({ ...f, code: "" }));
    setCodeInput("");
    setCodeMessage(null);
    clearServer("discountCode");
  }

  // --- Errors ---------------------------------------------------------------

  const detailErrors = validateDetails({ address, email, note });
  const clientErrors = { ...pricingErrors, ...detailErrors };
  const valueOf = (key) =>
    key.startsWith("address.") ? address[key.slice(8)] : key === "email" ? email : key === "note" ? note : "";
  const visible = {};
  for (const [key, message] of Object.entries(clientErrors)) {
    // Before the first review attempt, only flag fields the person filled in and left.
    if (showErrors || (touched[key] && String(valueOf(key) || "").trim()) || key.endsWith(".quantity")) {
      visible[key] = message;
    }
  }
  Object.assign(visible, serverFields, previewFields);
  if (!showErrors && !items.length) delete visible.items;
  const errorFor = (key) => visible[key];

  function clearServer(key) {
    if (serverFields[key]) setServerFields(({ [key]: _, ...rest }) => rest);
  }
  function touch(key) {
    setTouched((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
  }

  // --- Products -------------------------------------------------------------

  const browse = useCallback(
    async (query = "") => {
      if (picking.current) return;
      picking.current = true;
      try {
        const selection = await shopify.resourcePicker({
          type: "product",
          action: "add",
          multiple: true,
          query,
          filter: { variants: true, draft: false, archived: false },
        });
        if (!selection?.length) return;
        setItems((current) => {
          const next = mergeSelection(current, selection);
          if (next.length > MAX_LINES) {
            shopify.toast.show(`An order can have up to ${MAX_LINES} products`, { isError: true });
            return current;
          }
          return next;
        });
        setServerFields(({ items: _, ...rest }) => rest);
      } catch {
        shopify.toast.show("Couldn't open the product picker", { isError: true });
      } finally {
        picking.current = false;
      }
    },
    [shopify],
  );

  function setQuantity(id, quantity) {
    setItems((current) => current.map((item) => (item.id === id ? { ...item, quantity } : item)));
    setServerFields({});
  }

  function removeItem(id) {
    const index = items.findIndex((item) => item.id === id);
    const removed = items[index];
    setItems((current) => current.filter((item) => item.id !== id));
    setServerFields({});
    if (removed) {
      shopify.toast.show(`Removed ${removed.title}`, {
        action: "Undo",
        onAction: () =>
          setItems((current) =>
            current.some((item) => item.id === removed.id)
              ? current
              : [...current.slice(0, index), removed, ...current.slice(index)],
          ),
      });
    }
  }

  // --- Customer ---------------------------------------------------------------

  const savedAddress = customerAddress(customer);
  const canUseSavedAddress =
    savedAddress &&
    !addressIsEmpty(address) &&
    Object.keys(EMPTY_ADDRESS).some((key) => (savedAddress[key] || "") !== (address[key] || ""));

  function selectCustomer(person) {
    const summary = {
      id: person.id,
      displayName: person.displayName || "Unnamed customer",
      defaultEmailAddress: person.defaultEmailAddress || null,
      defaultPhoneNumber: person.defaultPhoneNumber || null,
      defaultAddress: person.defaultAddress || null,
    };
    setCustomer(summary);
    const mail = person.defaultEmailAddress?.emailAddress;
    if (mail && !email.trim()) setEmail(mail);
    const saved = customerAddress(summary);
    // Never overwrite an address someone already typed. Offer it instead.
    if (saved && addressIsEmpty(address)) setAddress(saved);
    else if (!saved && !address.phone && person.defaultPhoneNumber?.phoneNumber) {
      setAddress((a) => ({ ...a, phone: normalizePhone(person.defaultPhoneNumber.phoneNumber) }));
    }
    setServerFields({});
  }

  function updateAddress(key, value) {
    setAddress((a) => ({ ...a, [key]: value }));
    clearServer(`address.${key}`);
  }

  // --- Review & submit --------------------------------------------------------

  const locked = Boolean(uncertain) || busy;

  function openReview() {
    setError(null);
    setRejected(null);
    setShowErrors(true);
    const keys = Object.keys({ ...clientErrors, ...serverFields, ...previewFields });
    if (keys.length) {
      focusField(keys[0]);
      return;
    }
    if (previewError) {
      setError(previewError);
      return;
    }
    if (!quoteCurrent) return; // The button shows a spinner while totals update.
    setPriceChanged(false);
    setReviewing(true);
  }

  function finish(order) {
    finished.current = true;
    writeStorage(sessionStorage, shopKey("draft"), null);
    writeStorage(localStorage, shopKey("prefs"), {
      source,
      countryCode: address.countryCode,
      currency: quote?.currency || currency,
    });
    cache.invalidateQueries("app-orders");
    const url = adminOrderUrl(order.id);
    shopify.toast.show(`Order ${order.name} created`, {
      duration: 8000,
      ...(url ? { action: "View order", onAction: () => window.open(url, "_top") } : {}),
    });
    navigate("/orders", { replace: true });
  }

  async function submit() {
    if (submitting.current || !quoteCurrent || uncertain) return;
    submitting.current = true;
    setBusy(true);
    const key = submissionId || crypto.randomUUID();
    if (!submissionId) setSubmissionId(key);
    try {
      const order = await api("orders", {
        ...JSON.parse(payload),
        submission: key,
        revision: quote.revision,
        source,
        note: note.trim() || null,
        address: addressPayload(address),
      });
      finish(order);
    } catch (e) {
      const result = e instanceof ApiError ? e.result : null;
      if (result?.quote) {
        // Prices or stock changed after the preview. Show the new totals in place.
        cache.setQueryData(["order-preview", settledPayload], result.quote);
        setPriceChanged(true);
      } else if (result?.rejected) {
        setSubmissionId(null);
        setReviewing(false);
        setRejected(e.message);
      } else if (e.status === 422) {
        setReviewing(false);
        setServerFields(e.fields);
        if (!Object.keys(e.fields).length) setError(e);
        else focusField(Object.keys(e.fields)[0]);
      } else if (result?.uncertain || !e.status || e.status >= 500) {
        // The order may exist. Lock the form until someone checks.
        setReviewing(false);
        setUncertain({ message: result?.uncertain ? e.message : null });
      } else {
        // 401, 403, 429: refused before anything was created.
        setReviewing(false);
        setError(e);
      }
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  async function checkStatus() {
    if (!submissionId) {
      setUncertain(null);
      return;
    }
    setChecking(true);
    try {
      const order = await api(`orders/${submissionId}/check`, {});
      finish(order);
    } catch (e) {
      if (e.status === 404) {
        // The server never recorded this submission, so nothing was created.
        setUncertain(null);
        shopify.toast.show("No order was created. You can submit it again.");
      } else if (e.result?.rejected) {
        setUncertain(null);
        setSubmissionId(null);
        setRejected("Shopify didn't create this order. Review the details and submit it again.");
      } else {
        setUncertain({ message: e.message, checked: true });
      }
    } finally {
      setChecking(false);
    }
  }

  function discard() {
    writeStorage(sessionStorage, shopKey("draft"), null);
    const fresh = initialDraft().draft;
    setItems([]);
    setFees(EMPTY_FEES);
    setCodeInput("");
    setCodeMessage(null);
    setCustomer(null);
    setAddress(fresh.address);
    setEmail("");
    setNote("");
    setSource(fresh.source);
    setSubmissionId(null);
    setUncertain(null);
    setServerFields({});
    setTouched({});
    setShowErrors(false);
    setError(null);
    setRejected(null);
    setRestored(false);
    setConfirmDiscard(false);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  const reviewDisabled = locked || !items.length;
  const reviewLoading = pricing && Object.keys(clientErrors).length === 0 && !reviewDisabled;
  const summaryErrors = showErrors ? visible : {};
  const errorCount = Object.keys(summaryErrors).length;
  const discountPercent = fees.discountType === "percent" ? JSON.parse(payload).discount : null;
  const itemCount = items.reduce((sum, item) => sum + (Number(westernDigits(item.quantity)) || 0), 0);
  const countries = countryOptions(address.countryCode);
  const countryName = countries.find((c) => c.value === address.countryCode)?.label || address.countryCode;
  const total = quote ? formatMoney(quote.total, quote.currency) : null;

  const reviewButton = (fullWidth) => (
    <Button
      variant="primary"
      size="large"
      fullWidth={fullWidth}
      onClick={openReview}
      disabled={reviewDisabled}
      loading={reviewLoading}
    >
      Review order
    </Button>
  );

  // --- Sections ---------------------------------------------------------------

  const productsCard = (
    <Card padding="0">
      <Box padding="400" paddingBlockEnd={items.length ? "300" : "400"}>
        <BlockStack gap="300">
          <InlineStack align="space-between" blockAlign="center">
            <InlineStack gap="200" blockAlign="center">
              <Text as="h2" variant="headingMd">
                Products
              </Text>
              {items.length > 0 && <span className="ord-count">{itemCount}</span>}
            </InlineStack>
            <Button onClick={() => browse()} disabled={locked}>
              Browse
            </Button>
          </InlineStack>
          <TextField
            id={fieldId("items")}
            label="Search products"
            labelHidden
            prefix={<Icon source={SearchIcon} />}
            placeholder="Search products to add"
            autoComplete="off"
            value=""
            onChange={(value) => value.trim() && browse(value)}
            disabled={locked}
          />
          {visible.items && <InlineError message={visible.items} fieldID={fieldId("items")} />}
        </BlockStack>
      </Box>
      {items.length > 0 ? (
        <ul className="ord-lines" aria-label="Products in this order">
          {items.map((item, index) => (
            <LineItem
              key={item.id}
              item={item}
              index={index}
              line={lines.get(item.id)}
              currency={shownCurrency}
              error={visible[`items.${index}.quantity`]}
              disabled={locked}
              onQuantity={(value) => setQuantity(item.id, value)}
              onRemove={() => removeItem(item.id)}
            />
          ))}
        </ul>
      ) : (
        <div className="ord-empty-products">
          <span className="ord-empty-products__icon">
            <Icon source={ProductIcon} tone="subdued" />
          </span>
          <Text as="p" fontWeight="semibold">
            No products yet
          </Text>
          <Text as="p" tone="subdued">
            Search or browse your catalog. Only active products can be added.
          </Text>
        </div>
      )}
    </Card>
  );

  const addressFields = (
    <FormLayout>
      <Select
        id={fieldId("address.countryCode")}
        label="Country/region"
        options={countries}
        value={address.countryCode}
        onChange={(value) => updateAddress("countryCode", value)}
        error={errorFor("address.countryCode")}
        disabled={locked}
      />
      <FormLayout.Group condensed>
        {[
          ["firstName", "First name", "given-name"],
          ["lastName", "Last name", "family-name"],
        ].map(([key, label, auto]) => (
          <TextField
            key={key}
            id={fieldId(`address.${key}`)}
            label={label}
            requiredIndicator
            autoComplete={auto}
            value={address[key]}
            maxLength={ADDRESS_LIMITS[key]}
            onChange={(value) => updateAddress(key, value)}
            onBlur={() => touch(`address.${key}`)}
            error={errorFor(`address.${key}`)}
            disabled={locked}
          />
        ))}
      </FormLayout.Group>
      <TextField
        id={fieldId("address.phone")}
        label="Phone"
        requiredIndicator
        type="tel"
        autoComplete="tel"
        placeholder="+20 100 123 4567"
        helpText={!errorFor("address.phone") ? "With country code. The courier calls this number." : undefined}
        value={address.phone}
        onChange={(value) => updateAddress("phone", value)}
        onBlur={() => {
          touch("address.phone");
          const clean = normalizePhone(address.phone);
          if (clean && clean !== address.phone) updateAddress("phone", clean);
        }}
        error={errorFor("address.phone")}
        disabled={locked}
      />
      <TextField
        id={fieldId("address.address1")}
        label="Address"
        requiredIndicator
        autoComplete="address-line1"
        placeholder="Street and building number"
        value={address.address1}
        maxLength={ADDRESS_LIMITS.address1}
        onChange={(value) => updateAddress("address1", value)}
        onBlur={() => touch("address.address1")}
        error={errorFor("address.address1")}
        disabled={locked}
      />
      <TextField
        id={fieldId("address.address2")}
        label="Apartment, floor, landmark"
        autoComplete="address-line2"
        placeholder="Optional"
        value={address.address2}
        maxLength={ADDRESS_LIMITS.address2}
        onChange={(value) => updateAddress("address2", value)}
        error={errorFor("address.address2")}
        disabled={locked}
      />
      <FormLayout.Group condensed>
        <TextField
          id={fieldId("address.city")}
          label="City"
          requiredIndicator
          autoComplete="address-level2"
          value={address.city}
          maxLength={ADDRESS_LIMITS.city}
          onChange={(value) => updateAddress("city", value)}
          onBlur={() => touch("address.city")}
          error={errorFor("address.city")}
          disabled={locked}
        />
        <TextField
          id={fieldId("address.province")}
          label="Governorate / state"
          autoComplete="address-level1"
          value={address.province}
          maxLength={ADDRESS_LIMITS.province}
          onChange={(value) => updateAddress("province", value)}
          error={errorFor("address.province")}
          disabled={locked}
        />
        <TextField
          id={fieldId("address.zip")}
          label="Postal code"
          autoComplete="postal-code"
          value={address.zip}
          maxLength={ADDRESS_LIMITS.zip}
          onChange={(value) => updateAddress("zip", value)}
          error={errorFor("address.zip")}
          disabled={locked}
        />
      </FormLayout.Group>
      <TextField
        id={fieldId("email")}
        label="Email"
        type="email"
        autoComplete="email"
        placeholder="Optional"
        helpText={!errorFor("email") ? "Saved on the order. No receipt is emailed." : undefined}
        value={email}
        onChange={(value) => {
          setEmail(value);
          clearServer("email");
        }}
        onBlur={() => touch("email")}
        error={errorFor("email")}
        disabled={locked}
      />
    </FormLayout>
  );

  const customerCard = (
    <Card>
      <BlockStack gap="400">
        <Text as="h2" variant="headingMd">
          Customer
        </Text>
        {customer ? (
          <div className="ord-customer">
            <Avatar initials={initials(customer.displayName)} name={customer.displayName} />
            <div className="ord-customer__info">
              <a
                className="ord-link ord-strong"
                href={`shopify://admin/customers/${customer.id.split("/").pop()}`}
                target="_top"
              >
                {customer.displayName}
              </a>
              <Text as="span" variant="bodySm" tone="subdued">
                {[customer.defaultEmailAddress?.emailAddress, customer.defaultPhoneNumber?.phoneNumber]
                  .filter(Boolean)
                  .join(" · ") || "No contact details saved"}
              </Text>
            </div>
            <Button
              variant="tertiary"
              icon={XSmallIcon}
              accessibilityLabel={`Remove ${customer.displayName} from this order`}
              onClick={() => setCustomer(null)}
              disabled={locked}
            />
          </div>
        ) : (
          <BlockStack gap="200">
            <CustomerSearch api={api} onSelect={selectCustomer} disabled={locked} />
            <Text as="p" variant="bodySm" tone="subdued">
              Optional. Skip it to save a guest order.
            </Text>
          </BlockStack>
        )}
        {canUseSavedAddress && !locked && (
          <InlineStack>
            <Button variant="plain" onClick={() => setAddress(savedAddress)}>
              {`Use ${customer.displayName}’s saved address`}
            </Button>
          </InlineStack>
        )}
        <Divider />
        <Text as="h3" variant="headingSm">
          Shipping address
        </Text>
        {addressFields}
      </BlockStack>
    </Card>
  );

  const notesCard = (
    <Card>
      <BlockStack gap="300">
        <Text as="h2" variant="headingMd">
          Notes
        </Text>
        <TextField
          id={fieldId("note")}
          label="Notes"
          labelHidden
          multiline={3}
          autoComplete="off"
          placeholder="Delivery instructions, best time to call…"
          value={note}
          maxLength={NOTE_LIMIT}
          showCharacterCount={note.length > NOTE_LIMIT * 0.8}
          onChange={(value) => {
            setNote(value);
            clearServer("note");
          }}
          error={errorFor("note")}
          disabled={locked}
        />
      </BlockStack>
    </Card>
  );

  const summaryCard = (
    <Card>
      <BlockStack gap="400">
        <Text as="h2" variant="headingMd">
          Summary
        </Text>

        <BlockStack gap="200">
          <Text as="h3" variant="headingSm" id="ord-source-label">
            Order source
          </Text>
          <div className="ord-chips" role="radiogroup" aria-labelledby="ord-source-label">
            {SOURCES.map((value) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={source === value}
                className={"ord-chip" + (source === value ? " ord-chip--on" : "")}
                onClick={() => setSource(value)}
                disabled={locked}
              >
                {value}
              </button>
            ))}
          </div>
        </BlockStack>

        <Divider />

        <BlockStack gap="300">
          <BlockStack gap="200">
            <TextField
              id={fieldId("discountCode")}
              label="Discount code"
              autoComplete="off"
              placeholder="From your Shopify Discounts page"
              value={codeInput}
              onChange={(value) => {
                setCodeInput(value);
                setCodeMessage(null);
              }}
              error={codeMessage || errorFor("discountCode")}
              disabled={locked}
              connectedRight={
                <Button
                  onClick={applyCode}
                  disabled={locked || !normalizeCode(codeInput) || normalizeCode(codeInput) === fees.code}
                >
                  Apply
                </Button>
              }
            />
            {fees.code && (
              <InlineStack gap="200" blockAlign="center">
                <Tag onRemove={locked ? undefined : removeCode} accessibilityLabel={`Remove code ${fees.code}`}>
                  {fees.code}
                </Tag>
                <Text as="span" variant="bodySm" tone="subdued">
                  {quote && quoteCurrent
                    ? (quote.codes || []).map((c) => c.summary).filter(Boolean).join(", ") || "Applied by Shopify"
                    : "Checking with Shopify…"}
                </Text>
              </InlineStack>
            )}
          </BlockStack>
          <TextField
            id={fieldId("discount")}
            label="Custom discount"
            type="text"
            inputMode="decimal"
            autoComplete="off"
            placeholder="0"
            value={fees.discount}
            onChange={(discount) => {
              setFees((f) => ({ ...f, discount }));
              setServerFields({});
            }}
            onBlur={() => touch("discount")}
            error={errorFor("discount")}
            disabled={locked}
            connectedRight={
              <ButtonGroup variant="segmented">
                {[
                  ["fixed", shownCurrency || "Amount", "Fixed amount"],
                  ["percent", "%", "Percentage"],
                ].map(([value, text, label]) => (
                  <Button
                    key={value}
                    pressed={fees.discountType === value}
                    accessibilityLabel={label}
                    disabled={locked}
                    onClick={() =>
                      fees.discountType !== value && setFees((f) => ({ ...f, discountType: value, discount: "" }))
                    }
                  >
                    {text}
                  </Button>
                ))}
              </ButtonGroup>
            }
          />
          <TextField
            id={fieldId("shipping")}
            label="Shipping"
            type="text"
            inputMode="decimal"
            autoComplete="off"
            placeholder="0"
            prefix={symbol}
            value={fees.shipping}
            onChange={(shipping) => {
              setFees((f) => ({ ...f, shipping }));
              setServerFields({});
            }}
            onBlur={() => touch("shipping")}
            error={errorFor("shipping") || errorFor("adjustments")}
            disabled={locked}
          />
          <Text as="p" variant="bodySm" tone="subdued">
            Tax is calculated by Shopify from your store’s tax settings and the delivery address.
          </Text>
        </BlockStack>

        <Divider />

        {!items.length ? (
          <Text as="p" tone="subdued">
            Add products to see the total.
          </Text>
        ) : previewError && previewError.status !== 422 ? (
          <ErrorBanner error={previewError} onRetry={() => preview.refetch()} />
        ) : quote ? (
          <Totals quote={quote} updating={!quoteCurrent} itemCount={itemCount} percent={discountPercent} />
        ) : Object.keys(pricingErrors).length ? (
          <Text as="p" tone="subdued">
            Fix the highlighted fields to see the total.
          </Text>
        ) : (
          <Text as="p" tone="subdued">
            Calculating…
          </Text>
        )}

        <div className="ord-cod">
          <Icon source={CashDollarIcon} tone="subdued" />
          <Text as="span" variant="bodySm" tone="subdued">
            Cash on delivery. The order is created unpaid; mark it paid when the courier collects.
          </Text>
        </div>

        {!mdDown && (
          <BlockStack gap="200">
            {reviewButton(true)}
            {errorCount > 0 && (
              <Text as="p" variant="bodySm" tone="critical" alignment="center">
                {errorCount === 1 ? "1 field needs attention" : `${errorCount} fields need attention`}
              </Text>
            )}
          </BlockStack>
        )}
        {dirty && (
          <InlineStack align="center">
            <Button variant="plain" tone="critical" onClick={() => setConfirmDiscard(true)} disabled={busy}>
              Discard draft
            </Button>
          </InlineStack>
        )}
      </BlockStack>
    </Card>
  );

  return (
    <Page>
      <TitleBar title="Create order">
        <button variant="breadcrumb" onClick={() => navigate("/orders")}>
          Orders
        </button>
        <button variant="primary" onClick={openReview} disabled={reviewDisabled}>
          Review order
        </button>
      </TitleBar>

      <div className={"ord-page" + (mdDown ? " ord-page--with-bar" : "")}>
        <div className="ord-banners">
          {uncertain && (
            <Banner
              tone="warning"
              title="This order might already exist"
              action={{ content: "Check status", onAction: checkStatus, loading: checking }}
              secondaryAction={{ content: "View orders", onAction: () => navigate("/orders") }}
            >
              <p>
                {uncertain.message || "The connection dropped before Shopify confirmed the order."} To prevent a
                duplicate, this form is locked until you check its status.
              </p>
            </Banner>
          )}
          {rejected && (
            <Banner tone="critical" title="Shopify didn't create the order" onDismiss={() => setRejected(null)}>
              <p>{rejected}</p>
            </Banner>
          )}
          <ErrorBanner error={error} onDismiss={() => setError(null)} onRetry={openReview} />
          <FieldErrorsBanner errors={summaryErrors} labels={fieldLabel} onSelect={focusField} />
          {restored && !uncertain && !errorCount && (
            <Banner
              tone="info"
              onDismiss={() => setRestored(false)}
              action={{ content: "Start over", onAction: () => setConfirmDiscard(true) }}
            >
              <p>We restored the order you were working on.</p>
            </Banner>
          )}
        </div>

        <Layout>
          <Layout.Section>
            <BlockStack gap="400">
              {productsCard}
              {customerCard}
              {!mdDown && notesCard}
            </BlockStack>
          </Layout.Section>
          <Layout.Section variant="oneThird">
            <div className="ord-sticky">
              <BlockStack gap="400">
                {summaryCard}
                {mdDown && notesCard}
              </BlockStack>
            </div>
          </Layout.Section>
        </Layout>
      </div>

      {mdDown && (
        <div className="ord-bar" role="region" aria-label="Order total">
          <div className="ord-bar__total">
            <Text as="span" variant="bodySm" tone="subdued">
              {items.length ? `${itemCount} ${itemCount === 1 ? "item" : "items"} · Total` : "No products yet"}
            </Text>
            <Text as="span" variant="headingMd" numeric>
              {total || "—"}
            </Text>
          </div>
          {reviewButton(false)}
        </div>
      )}

      <Modal
        open={reviewing}
        onClose={() => !busy && setReviewing(false)}
        title="Review order"
        primaryAction={{
          content: priceChanged ? "Create order with new total" : "Create order",
          onAction: submit,
          loading: busy,
          disabled: !quoteCurrent,
        }}
        secondaryActions={[{ content: "Keep editing", onAction: () => setReviewing(false), disabled: busy }]}
      >
        {priceChanged && (
          <Modal.Section>
            <Banner tone="warning" title="Prices changed">
              <p>Shopify returned different prices or stock since you opened this review. Check the new total.</p>
            </Banner>
          </Modal.Section>
        )}
        <Modal.Section>
          <div className="ord-review">
            <section>
              <Text as="h3" variant="headingSm">
                Deliver to
              </Text>
              <address className="ord-address">
                <span className="ord-strong">
                  {address.firstName.trim()} {address.lastName.trim()}
                </span>
                <span>{normalizePhone(address.phone)}</span>
                <span>{[address.address1, address.address2].map((s) => s.trim()).filter(Boolean).join(", ")}</span>
                <span>
                  {[address.city, address.province, address.zip].map((s) => s.trim()).filter(Boolean).join(", ")}
                </span>
                <span>{countryName}</span>
                {email.trim() && <span>{email.trim()}</span>}
              </address>
            </section>
            <section>
              <Text as="h3" variant="headingSm">
                Order details
              </Text>
              <dl className="ord-facts">
                <dt>Customer</dt>
                <dd>{customer?.displayName || "Guest"}</dd>
                <dt>Source</dt>
                <dd>{source}</dd>
                <dt>Payment</dt>
                <dd>Cash on delivery</dd>
                {note.trim() && (
                  <>
                    <dt>Notes</dt>
                    <dd className="ord-note">{note.trim()}</dd>
                  </>
                )}
              </dl>
            </section>
          </div>
        </Modal.Section>
        <Modal.Section>
          <ul className="ord-review-lines">
            {(quote?.items || []).map((line) => (
              <li key={line.id}>
                <span>
                  <span className="ord-qty">{line.quantity} ×</span> {line.name}
                </span>
                <span>{formatMoney(line.total, quote.currency)}</span>
              </li>
            ))}
          </ul>
          <Box paddingBlockStart="300">
            <Totals quote={quote} updating={false} itemCount={itemCount} percent={discountPercent} />
          </Box>
        </Modal.Section>
        <Modal.Section>
          <Text as="p" variant="bodySm" tone="subdued">
            Stock is adjusted using each product’s inventory settings. The customer won’t be emailed a receipt.
          </Text>
        </Modal.Section>
      </Modal>

      <Modal
        open={confirmDiscard}
        onClose={() => setConfirmDiscard(false)}
        title="Discard this order?"
        primaryAction={{ content: "Discard order", destructive: true, onAction: discard }}
        secondaryActions={[{ content: "Keep editing", onAction: () => setConfirmDiscard(false) }]}
      >
        <Modal.Section>
          <Text as="p">
            {uncertain
              ? "This order may already exist in Shopify. Discarding only clears the form here. Check Orders before taking it again."
              : "The products, customer and address you entered will be cleared."}
          </Text>
        </Modal.Section>
      </Modal>
    </Page>
  );
}
