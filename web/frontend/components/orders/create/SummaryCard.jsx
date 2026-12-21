import { useState } from "react";
import { BlockStack, Button, ButtonGroup, Card, ChoiceList, Divider, Icon, InlineError, InlineStack, Tag, Text, TextField } from "@shopify/polaris";
import { CashDollarIcon } from "@shopify/polaris-icons";
import { SOURCES, formatMoney, noRatesMessage, westernDigits } from "../logic";
import { ErrorBanner } from "../shared";

// Subtotal, every discount Shopify applied, shipping, tax and total.
export function Totals({ quote, updating, shippingPending }) {
  if (!quote) return null;
  const money = (amount) => formatMoney(amount, quote.currency);
  const rows = [
    { label: "Subtotal", amount: money(quote.subtotal) },
    ...quote.discounts.map((d) => ({ label: d.automatic ? `${d.label} (automatic)` : `Discount · ${d.label}`, amount: "−" + money(d.amount) })),
    ...(Number(quote.customDiscount) > 0 ? [{ label: "Custom discount", amount: "−" + money(quote.customDiscount) }] : []),
    { label: "Shipping", amount: shippingPending ? "Choose a rate" : money(quote.shipping) },
    { label: quote.taxesIncluded ? "Tax (included)" : "Tax", amount: money(quote.tax) },
  ];
  return (
    <dl className={"ord-totals" + (updating ? " ord-updating" : "")}>
      {rows.map((row) => (
        <div key={row.label} className="ord-totals__row">
          <dt>{row.label}</dt>
          <dd>{row.amount}</dd>
        </div>
      ))}
      <div className="ord-totals__row ord-totals__total">
        <dt>Total</dt>
        <dd aria-live="polite">{money(quote.total)}</dd>
      </div>
    </dl>
  );
}

function DiscountCode({ code, onApply, error, disabled }) {
  const [text, setText] = useState("");
  const apply = () => {
    if (!text.trim()) return;
    onApply(text.trim());
    setText("");
  };
  return (
    <BlockStack gap="200">
      <TextField
        id="field-discountCode"
        label="Discount code"
        autoComplete="off"
        placeholder="A code from your Shopify Discounts"
        value={text}
        onChange={setText}
        error={error}
        disabled={disabled}
        connectedRight={
          <Button onClick={apply} disabled={disabled || !text.trim()}>
            Apply
          </Button>
        }
      />
      {code && (
        <InlineStack>
          <Tag onRemove={disabled ? undefined : () => onApply("")}>{code}</Tag>
        </InlineStack>
      )}
    </BlockStack>
  );
}

function CustomDiscount({ value, onChange, currency, error, disabled }) {
  return (
    <TextField
      id="field-customDiscount"
      label="Custom discount"
      inputMode="decimal"
      autoComplete="off"
      placeholder="0"
      value={value.value}
      onChange={(amount) => onChange({ ...value, value: westernDigits(amount) })}
      error={error}
      disabled={disabled}
      connectedRight={
        <ButtonGroup variant="segmented">
          {[
            ["fixed", currency || "Amount"],
            ["percent", "%"],
          ].map(([type, label]) => (
            <Button key={type} pressed={value.type === type} onClick={() => onChange({ type, value: "" })} disabled={disabled}>
              {label}
            </Button>
          ))}
        </ButtonGroup>
      }
    />
  );
}

// The shipping rates configured in the merchant's Shopify settings for this
// address. Shopify needs the region (governorate/state) to pick rates, so
// without it there's nothing to choose yet — say why instead of showing nothing.
function ShippingRates({ rates, needed, unshippable, selected, onSelect, currency, error, disabled, regionMissing, regionLabel }) {
  const note = (tone, text) => (
    <BlockStack gap="100">
      <Text as="h3" variant="headingSm">
        Shipping
      </Text>
      <Text as="p" tone={tone}>
        {text}
      </Text>
    </BlockStack>
  );
  if (!rates) return note("subdued", "Add products and a delivery address to see shipping rates.");
  if (!needed) return note("subdued", "No shipping needed: nothing in this order is shipped.");
  if (regionMissing) return note("subdued", `Select a ${regionLabel.toLowerCase()} to see your shipping rates.`);
  if (!rates.length) return note("critical", noRatesMessage(unshippable));
  return (
    <BlockStack gap="100">
      <ChoiceList
        title="Shipping"
        choices={rates.map((rate) => ({ value: rate.handle, label: `${rate.title} · ${formatMoney(rate.price.amount, currency)}` }))}
        selected={selected ? [selected.handle] : []}
        onChange={([handle]) => onSelect(rates.find((rate) => rate.handle === handle))}
        disabled={disabled}
      />
      {error && <InlineError message={error} fieldID="field-shipping" />}
    </BlockStack>
  );
}

export function SummaryCard({ form, quote, pricing, pricingError, onRetryPricing, errors, disabled, onReview, reviewDisabled, reviewLoading, onDiscard }) {
  const currency = quote?.currency;
  return (
    <Card>
      <BlockStack gap="400">
        <Text as="h2" variant="headingMd">
          Summary
        </Text>

        <BlockStack gap="200">
          <Text as="h3" variant="headingSm">
            Order source
          </Text>
          <div className="ord-chips" role="radiogroup" aria-label="Order source">
            {SOURCES.map((source) => (
              <button
                key={source}
                type="button"
                role="radio"
                aria-checked={form.source === source}
                className={"ord-chip" + (form.source === source ? " ord-chip--on" : "")}
                onClick={() => form.setSource(source)}
                disabled={disabled}
              >
                {source}
              </button>
            ))}
          </div>
        </BlockStack>

        <Divider />
        <DiscountCode code={form.discountCode} onApply={form.setDiscountCode} error={errors.discountCode} disabled={disabled} />
        <CustomDiscount value={form.customDiscount} onChange={form.setCustomDiscount} currency={currency} error={errors.customDiscount} disabled={disabled} />

        <Divider />
        <div id="field-shipping">
          <ShippingRates
            rates={quote?.shippingRates && form.address.countryCode ? quote.shippingRates : null}
            needed={quote?.shippingNeeded}
            unshippable={quote?.unshippable}
            selected={form.shippingRate}
            onSelect={form.setShippingRate}
            currency={currency}
            error={errors.shipping}
            disabled={disabled}
            regionMissing={form.regionMissing}
            regionLabel={form.regionLabel}
          />
        </div>

        <Divider />
        {pricingError ? (
          <ErrorBanner error={pricingError} title="Couldn't get the price from Shopify" onRetry={onRetryPricing} />
        ) : quote ? (
          <Totals quote={quote} updating={pricing} shippingPending={quote.shippingNeeded && !form.shippingRate} />
        ) : (
          <Text as="p" tone="subdued">
            {form.items.length ? "Calculating…" : "Add products to see the total."}
          </Text>
        )}
        <Text as="p" variant="bodySm" tone="subdued">
          Discounts, shipping and tax are calculated by Shopify from your store's settings.
        </Text>

        <div className="ord-cod">
          <Icon source={CashDollarIcon} tone="subdued" />
          <Text as="span" variant="bodySm" tone="subdued">
            Cash on delivery. The order is created unpaid; mark it paid when the courier collects.
          </Text>
        </div>

        <Button variant="primary" size="large" fullWidth onClick={onReview} disabled={reviewDisabled} loading={reviewLoading}>
          Review order
        </Button>
        {onDiscard && (
          <InlineStack align="center">
            <Button variant="plain" tone="critical" onClick={onDiscard} disabled={disabled}>
              Discard draft
            </Button>
          </InlineStack>
        )}
      </BlockStack>
    </Card>
  );
}
