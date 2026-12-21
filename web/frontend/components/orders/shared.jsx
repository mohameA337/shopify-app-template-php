import { useEffect, useState } from "react";
import { Badge, Banner } from "@shopify/polaris";
import { statusBadge } from "./logic";
import "./orders.css";

// A value that only updates after it stops changing for `delay` ms
// (used so typing doesn't send a request per keystroke).
export function useDebounced(value, delay = 400) {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  return settled;
}

export function ErrorBanner({ error, title, onRetry, onDismiss }) {
  if (!error) return null;
  return (
    <Banner
      tone="critical"
      title={title}
      action={onRetry ? { content: "Try again", onAction: onRetry } : undefined}
      onDismiss={onDismiss}
    >
      <p>{error.message}</p>
    </Banner>
  );
}

export function StatusBadge({ map, value }) {
  const badge = statusBadge(map, value);
  return badge ? (
    <Badge tone={badge.tone} progress={badge.progress}>
      {badge.label}
    </Badge>
  ) : null;
}

// "gid://shopify/Order/123" → link that opens the order in Shopify admin.
export const adminUrl = (gid, type = "orders") => `shopify://admin/${type}/${String(gid).split("/").pop()}`;

export function staffTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}
