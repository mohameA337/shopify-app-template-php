import { useState } from "react";
import { useQuery } from "react-query";
import { Avatar, BlockStack, Button, Card, Combobox, Divider, FormLayout, Icon, InlineStack, Listbox, Select, Text, TextField } from "@shopify/polaris";
import { SearchIcon, XSmallIcon } from "@shopify/polaris-icons";
import { searchCustomers } from "../api";
import { countryName, normalizePhone } from "../logic";
import { adminUrl, useDebounced } from "../shared";

const initials = (name) =>
  String(name || "?")
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase())
    .filter((_, i, all) => i === 0 || i === all.length - 1)
    .join("");

function CustomerSearch({ onSelect, disabled }) {
  const [text, setText] = useState("");
  const query = useDebounced(text.trim(), 300);
  const results = useQuery(["customers", query], () => searchCustomers(query), {
    enabled: query.length >= 2,
    keepPreviousData: true,
    staleTime: 30000,
  });
  const people = results.data ?? [];
  const ready = query.length >= 2 && query === text.trim() && !results.isFetching;

  // The combobox needs content to open, so there's always a hint or a result list.
  let content = <div className="ord-combobox-note">Start typing a name, email or phone number.</div>;
  if (text.trim().length >= 2 && !ready) content = <Listbox accessibilityLabel="Searching"><Listbox.Loading accessibilityLabel="Searching customers" /></Listbox>;
  else if (ready && results.error) content = <div className="ord-combobox-note ord-critical">{results.error.message}</div>;
  else if (ready && !people.length) content = <div className="ord-combobox-note">No customers found. Enter their details below for a guest order.</div>;
  else if (ready) {
    content = (
      <Listbox
        accessibilityLabel="Matching customers"
        onSelect={(id) => {
          onSelect(people.find((p) => p.id === id));
          setText("");
        }}
      >
        {people.map((person) => (
          <Listbox.Option key={person.id} value={person.id}>
            <Listbox.TextOption>
              <InlineStack gap="300" blockAlign="center" wrap={false}>
                <Avatar size="sm" initials={initials(person.displayName)} />
                <span className="ord-person">
                  <Text as="span" fontWeight="semibold">
                    {person.displayName}
                  </Text>
                  <Text as="span" variant="bodySm" tone="subdued">
                    {[person.defaultEmailAddress?.emailAddress, person.defaultPhoneNumber?.phoneNumber].filter(Boolean).join(" · ")}
                  </Text>
                </span>
              </InlineStack>
            </Listbox.TextOption>
          </Listbox.Option>
        ))}
      </Listbox>
    );
  }

  return (
    <Combobox
      activator={
        <Combobox.TextField
          label="Find a customer"
          labelHidden
          prefix={<Icon source={SearchIcon} />}
          placeholder="Search customers by name, email or phone"
          autoComplete="off"
          value={text}
          onChange={setText}
          disabled={disabled}
        />
      }
    >
      {content}
    </Combobox>
  );
}

// Customer (optional) and where the order is delivered.
// `countries` = the countries this store ships to. `rules` = Shopify's regions
// and labels for the chosen country (null while loading or unavailable).
export function CustomerCard({ customer, onCustomer, address, onAddress, email, onEmail, countries, rules, errors, disabled }) {
  const set = (field) => (value) => onAddress({ ...address, [field]: value });
  const field = (name, label, props = {}) => (
    <TextField
      id={`field-${name}`}
      label={label}
      autoComplete="off"
      value={address[name]}
      onChange={set(name)}
      error={errors[name]}
      disabled={disabled}
      {...props}
    />
  );

  return (
    <Card>
      <BlockStack gap="400">
        <Text as="h2" variant="headingMd">
          Customer
        </Text>
        {customer ? (
          <div className="ord-customer">
            <Avatar initials={initials(customer.displayName)} />
            <div className="ord-customer__info">
              <a className="ord-link ord-strong" href={adminUrl(customer.id, "customers")} target="_top">
                {customer.displayName}
              </a>
              <Text as="span" variant="bodySm" tone="subdued">
                {[customer.defaultEmailAddress?.emailAddress, customer.defaultPhoneNumber?.phoneNumber].filter(Boolean).join(" · ") ||
                  "No contact details saved"}
              </Text>
            </div>
            <Button variant="tertiary" icon={XSmallIcon} accessibilityLabel="Remove customer" onClick={() => onCustomer(null)} disabled={disabled} />
          </div>
        ) : (
          <BlockStack gap="200">
            <CustomerSearch onSelect={onCustomer} disabled={disabled} />
            <Text as="p" variant="bodySm" tone="subdued">
              Optional. Skip it to save a guest order.
            </Text>
          </BlockStack>
        )}

        <Divider />
        <Text as="h3" variant="headingSm">
          Shipping address
        </Text>
        <FormLayout>
          <Select
            id="field-countryCode"
            label="Country/region"
            options={countries.map((code) => ({ label: countryName(code), value: code }))}
            value={address.countryCode}
            // Regions and postal formats differ per country.
            onChange={(countryCode) => onAddress({ ...address, countryCode, province: "", provinceCode: "" })}
            error={errors.countryCode}
            disabled={disabled || countries.length < 2}
            helpText={countries.length === 1 ? "Your store ships only to this country." : undefined}
          />
          <FormLayout.Group condensed>
            {field("firstName", "First name", { requiredIndicator: true, autoComplete: "given-name", maxLength: 80 })}
            {field("lastName", "Last name", { requiredIndicator: true, autoComplete: "family-name", maxLength: 80 })}
          </FormLayout.Group>
          {field("phone", "Phone", {
            requiredIndicator: true,
            type: "tel",
            placeholder: "+20 100 123 4567",
            helpText: errors.phone ? undefined : "With country code. The courier calls this number.",
            onBlur: () => address.phone && set("phone")(normalizePhone(address.phone)),
          })}
          {field("address1", "Address", { requiredIndicator: true, placeholder: "Street and building number", maxLength: 200 })}
          {field("address2", "Apartment, floor, landmark", { placeholder: "Optional", maxLength: 200 })}
          <FormLayout.Group condensed>
            {field("city", "City", { requiredIndicator: true, maxLength: 100 })}
            {rules?.zones.length ? (
              <Select
                id="field-provinceCode"
                label={rules.zoneLabel}
                requiredIndicator
                options={[{ label: `Select ${rules.zoneLabel.toLowerCase()}`, value: "", disabled: true }, ...rules.zones.map((z) => ({ label: z.name, value: z.code }))]}
                value={address.provinceCode}
                onChange={(code) => onAddress({ ...address, provinceCode: code, province: rules.zones.find((z) => z.code === code)?.name ?? "" })}
                error={errors.provinceCode}
                disabled={disabled}
              />
            ) : (
              field("province", rules?.zoneLabel ?? "Governorate / state", { maxLength: 100 })
            )}
            {rules?.usesPostalCode !== false && field("zip", rules?.postalLabel ?? "Postal code", { maxLength: 20 })}
          </FormLayout.Group>
          <TextField
            id="field-email"
            label="Email"
            type="email"
            autoComplete="email"
            placeholder="Optional"
            helpText={errors.email ? undefined : "Saved on the order. No receipt is emailed."}
            value={email}
            onChange={onEmail}
            error={errors.email}
            disabled={disabled}
          />
        </FormLayout>
      </BlockStack>
    </Card>
  );
}
