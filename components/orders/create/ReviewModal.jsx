import { Banner, Box, Modal, Text } from "@shopify/polaris";
import { countryName, formatMoney, normalizePhone } from "../logic";
import { Totals } from "./SummaryCard";

// Last look before the order is created.
export function ReviewModal({ open, form, quote, priceChanged, busy, onCreate, onClose }) {
  const { address } = form;
  const join = (...parts) => parts.map((p) => p?.trim()).filter(Boolean).join(", ");
  return (
    <Modal
      open={open}
      onClose={() => !busy && onClose()}
      title="Review order"
      primaryAction={{ content: priceChanged ? "Create order with new total" : "Create order", onAction: onCreate, loading: busy }}
      secondaryActions={[{ content: "Keep editing", onAction: onClose, disabled: busy }]}
    >
      {priceChanged && (
        <Modal.Section>
          <Banner tone="warning" title="The total changed">
            <p>Prices, stock or discounts changed in Shopify since you opened this review. Check the new total.</p>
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
              <span className="ord-strong">{`${address.firstName.trim()} ${address.lastName.trim()}`}</span>
              <span>{normalizePhone(address.phone)}</span>
              <span>{join(address.address1, address.address2)}</span>
              <span>{join(address.city, address.province, address.zip)}</span>
              <span>{countryName(address.countryCode)}</span>
              {form.email.trim() && <span>{form.email.trim()}</span>}
            </address>
          </section>
          <section>
            <Text as="h3" variant="headingSm">
              Order details
            </Text>
            <dl className="ord-facts">
              <dt>Customer</dt>
              <dd>{form.customer?.displayName || "Guest"}</dd>
              <dt>Source</dt>
              <dd>{form.source}</dd>
              <dt>Shipping</dt>
              <dd>{form.shippingRate?.title ?? "—"}</dd>
              <dt>Payment</dt>
              <dd>Cash on delivery</dd>
              {form.note.trim() && (
                <>
                  <dt>Notes</dt>
                  <dd className="ord-note">{form.note.trim()}</dd>
                </>
              )}
            </dl>
          </section>
        </div>
      </Modal.Section>
      {quote && (
        <Modal.Section>
          <ul className="ord-review-lines">
            {quote.lines.map((line) => (
              <li key={line.id}>
                <span>
                  <span className="ord-qty">{line.quantity} ×</span> {line.name}
                </span>
                <span>{formatMoney(line.total, quote.currency)}</span>
              </li>
            ))}
          </ul>
          <Box paddingBlockStart="300">
            <Totals quote={quote} />
          </Box>
        </Modal.Section>
      )}
      <Modal.Section>
        <Text as="p" variant="bodySm" tone="subdued">
          Stock is adjusted using each product’s inventory settings. The customer won’t be emailed a receipt.
        </Text>
      </Modal.Section>
    </Modal>
  );
}
