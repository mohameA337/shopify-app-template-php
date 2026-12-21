import { BlockStack, Box, Button, Card, Icon, InlineError, InlineStack, Text, TextField, Thumbnail } from "@shopify/polaris";
import { DeleteIcon, ImageIcon, ProductIcon, SearchIcon } from "@shopify/polaris-icons";
import { formatMoney } from "../logic";
import { QuantityStepper } from "./QuantityStepper";

// Products in the order. Prices come from Shopify's calculation (`lines`).
export function ProductsCard({ items, lines, currency, errors, disabled, onBrowse, onQuantity, onRemove }) {
  const count = items.reduce((sum, item) => sum + (Number(item.quantity) || 0), 0);
  const priceOf = (id) => lines?.find((line) => line.id === id);

  return (
    <Card padding="0">
      <Box padding="400">
        <BlockStack gap="300">
          <InlineStack align="space-between" blockAlign="center">
            <InlineStack gap="200" blockAlign="center">
              <Text as="h2" variant="headingMd">
                Products
              </Text>
              {count > 0 && <span className="ord-count">{count}</span>}
            </InlineStack>
            <Button onClick={() => onBrowse("")} disabled={disabled}>
              Browse
            </Button>
          </InlineStack>
          {/* Typing opens Shopify's product picker with that search. */}
          <TextField
            id="field-items"
            label="Search products"
            labelHidden
            prefix={<Icon source={SearchIcon} />}
            placeholder="Search products to add"
            autoComplete="off"
            value=""
            onChange={(text) => text.trim() && onBrowse(text)}
            disabled={disabled}
          />
          {errors.items && <InlineError message={errors.items} fieldID="field-items" />}
        </BlockStack>
      </Box>

      {items.length ? (
        <ul className="ord-lines">
          {items.map((item, index) => {
            const price = priceOf(item.id);
            const name = item.title + (item.variant ? ` – ${item.variant}` : "");
            return (
              <li key={item.id} className="ord-line">
                <Thumbnail source={item.image || ImageIcon} alt="" size="small" />
                <div className="ord-line__info">
                  <Text as="span" fontWeight="semibold" breakWord>
                    {item.title}
                  </Text>
                  {item.variant && (
                    <Text as="span" variant="bodySm" tone="subdued">
                      {item.variant}
                    </Text>
                  )}
                  <Text as="span" variant="bodySm" tone="subdued">
                    {[price && formatMoney(price.unitPrice, currency), item.sku && `SKU ${item.sku}`].filter(Boolean).join(" · ")}
                  </Text>
                </div>
                <QuantityStepper
                  id={`field-quantity-${index}`}
                  label={`Quantity of ${name}`}
                  value={item.quantity}
                  onChange={(quantity) => onQuantity(item.id, quantity)}
                  error={errors[`quantity-${index}`]}
                  disabled={disabled}
                />
                <div className="ord-line__total">
                  <Text as="span" fontWeight="semibold" numeric>
                    {price ? formatMoney(price.total, currency) : "—"}
                  </Text>
                </div>
                <Button variant="tertiary" icon={DeleteIcon} accessibilityLabel={`Remove ${name}`} onClick={() => onRemove(item.id)} disabled={disabled} />
              </li>
            );
          })}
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
}
