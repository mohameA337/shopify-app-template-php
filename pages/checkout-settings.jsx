// Checkout settings: how the storefront cash on delivery checkout behaves for
// this store. Loaded and saved through our server (/api/checkout-settings),
// which keeps them in Shopify and makes the checkout use them straight away.

import { useEffect, useState } from "react";
import { TitleBar, useAppBridge } from "@shopify/app-bridge-react";
import {
  Banner,
  BlockStack,
  Card,
  Checkbox,
  ChoiceList,
  FormLayout,
  Layout,
  Page,
  Select,
  SkeletonBodyText,
  Text,
  TextField,
} from "@shopify/polaris";
import { useAuthenticatedFetch } from "../hooks";

const FIELD_CHOICES = [
  { label: "Required", value: "required" },
  { label: "Optional", value: "optional" },
  { label: "Hidden", value: "hidden" },
];

const UNAVAILABLE = {
  disabled: "The checkout is turned off. Customers go to Shopify's checkout.",
  no_payment_terms: "Your store has no “Due on fulfillment” payment terms, which unpaid cash on delivery orders need. Customers go to Shopify's checkout until it's added.",
  no_countries: "None of the chosen countries is in your shipping zones. Customers go to Shopify's checkout.",
};

export default function CheckoutSettings() {
  const shopify = useAppBridge();
  const fetch = useAuthenticatedFetch();
  const [data, setData] = useState(null); // { settings, shipsToCountries, currency, unavailableReason }
  const [settings, setSettings] = useState(null); // what's being edited
  const [errors, setErrors] = useState({});
  const [loadError, setLoadError] = useState(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    fetch("/api/checkout-settings")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`The settings couldn't be loaded (${r.status}).`))))
      .then((loaded) => {
        setData(loaded);
        setSettings(loaded.settings);
      })
      .catch((e) => setLoadError(e.message));
  }, []);

  const change = (key) => (value) => {
    setSettings((s) => ({ ...s, [key]: value }));
    setErrors((e) => ({ ...e, [key]: undefined }));
  };
  const error = (key) => errors[key]?.[0];
  // Compared as they'd be saved: "10" typed over 10 is no change.
  const comparable = (s) => s && JSON.stringify({ ...s, maxQuantity: Number(s.maxQuantity),
    minTotal: s.minTotal === "" || s.minTotal == null ? null : String(s.minTotal),
    maxTotal: s.maxTotal === "" || s.maxTotal == null ? null : String(s.maxTotal) });
  const changed = data && comparable(settings) !== comparable(data.settings);

  async function save() {
    setSaving(true);
    try {
      const body = {
        ...settings,
        minTotal: settings.minTotal === "" ? null : settings.minTotal,
        maxTotal: settings.maxTotal === "" ? null : settings.maxTotal,
        maxQuantity: Number(settings.maxQuantity),
      };
      const response = await fetch("/api/checkout-settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body),
      });
      const answer = await response.json().catch(() => ({}));
      if (response.status === 422) {
        setErrors(answer.errors ?? {});
        shopify.toast.show(answer.message ?? "Check the highlighted settings", { isError: true });
        return;
      }
      if (!response.ok) throw new Error();
      setData(answer);
      setSettings(answer.settings);
      setErrors({});
      shopify.toast.show("Settings saved. The checkout uses them now.");
    } catch {
      shopify.toast.show("The settings couldn't be saved. Try again.", { isError: true });
    } finally {
      setSaving(false);
    }
  }

  // Opens the theme editor with our app embed ready to switch on.
  const themeEditor = `https://${shopify.config.shop}/admin/themes/current/editor?context=apps&activateAppId=${shopify.config.apiKey}/cod-embed`;
  const countryName = (code) => new Intl.DisplayNames(["en"], { type: "region" }).of(code) ?? code;

  return (
    <Page narrowWidth>
      <TitleBar title="Checkout settings">
        <button variant="primary" onClick={save} disabled={!changed || saving} loading={saving ? "" : undefined}>Save</button>
      </TitleBar>
      <Layout>
        <Layout.Section>
          <BlockStack gap="400">
            {loadError && <Banner tone="critical">{loadError}</Banner>}
            <Banner
              title="Show the checkout on your store"
              action={{ content: "Open theme editor", url: themeEditor, target: "_top" }}
            >
              Switch on the “COD checkout” app embed in your theme. It sends your cart's Check out buttons to the cash on
              delivery checkout (store.com/apps/cod/checkout).
            </Banner>
            {data?.unavailableReason && <Banner tone="warning">{UNAVAILABLE[data.unavailableReason]}</Banner>}

            {!settings ? (
              !loadError && <Card><SkeletonBodyText lines={8} /></Card>
            ) : (
              <>
                <Card>
                  <FormLayout>
                    <Checkbox label="Use the cash on delivery checkout" checked={settings.enabled} onChange={change("enabled")}
                      helpText="When off, customers go to Shopify's checkout." />
                    <TextField label="Payment method name" value={settings.codLabel} onChange={change("codLabel")}
                      maxLength={60} showCharacterCount autoComplete="off" error={error("codLabel")} />
                    <TextField label="Note under the payment method" value={settings.codNote ?? ""} onChange={change("codNote")}
                      maxLength={300} multiline={2} autoComplete="off" error={error("codNote")} />
                  </FormLayout>
                </Card>

                <Card>
                  <BlockStack gap="300">
                    <Text as="h2" variant="headingSm">Fields</Text>
                    <FormLayout>
                      <FormLayout.Group>
                        <Select label="Email" options={FIELD_CHOICES} value={settings.emailField} onChange={change("emailField")} error={error("emailField")} />
                        <Select label="Apartment, suite, etc." options={FIELD_CHOICES} value={settings.address2Field} onChange={change("address2Field")} error={error("address2Field")} />
                        <Select label="Company" options={FIELD_CHOICES} value={settings.companyField} onChange={change("companyField")} error={error("companyField")} />
                      </FormLayout.Group>
                      <Checkbox label="Show the discount code field" checked={settings.showDiscountField} onChange={change("showDiscountField")}
                        helpText="Automatic discounts apply either way." />
                    </FormLayout>
                  </BlockStack>
                </Card>

                <Card>
                  <BlockStack gap="300">
                    <Text as="h2" variant="headingSm">Limits</Text>
                    <FormLayout>
                      <FormLayout.Group>
                        <TextField label="Minimum order total" type="number" min={0} value={settings.minTotal ?? ""} onChange={change("minTotal")}
                          suffix={data.currency} autoComplete="off" helpText="Empty: no minimum." error={error("minTotal")} />
                        <TextField label="Maximum order total" type="number" min={0} value={settings.maxTotal ?? ""} onChange={change("maxTotal")}
                          suffix={data.currency} autoComplete="off" helpText="Empty: no maximum." error={error("maxTotal")} />
                      </FormLayout.Group>
                      <TextField label="Maximum quantity of one product" type="number" min={1} max={999} value={String(settings.maxQuantity)}
                        onChange={change("maxQuantity")} autoComplete="off" error={error("maxQuantity")} />
                    </FormLayout>
                  </BlockStack>
                </Card>

                <Card>
                  <ChoiceList
                    allowMultiple
                    title="Countries"
                    choices={data.shipsToCountries.map((code) => ({ label: countryName(code), value: code }))}
                    selected={settings.countries}
                    onChange={change("countries")}
                    error={error("countries")}
                  />
                  <Text as="p" tone="subdued">
                    None ticked: every country in your shipping zones. Add countries in Settings → Shipping and delivery.
                  </Text>
                </Card>
              </>
            )}
          </BlockStack>
        </Layout.Section>
      </Layout>
    </Page>
  );
}
