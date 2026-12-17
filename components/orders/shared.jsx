import { useEffect, useMemo, useState } from "react";
import { Badge, Banner, List } from "@shopify/polaris";
import { useAuthenticatedFetch } from "../../hooks";
import { splitServerErrors, statusBadge } from "./logic";
import "./orders.css";

const FALLBACK = {
  0: "Couldn't reach the app. Check your connection and try again.",
  401: "Your session expired. Reload the app from Shopify admin.",
  403: "This app doesn't have permission to do that.",
  404: "That couldn't be found.",
  429: "Shopify is busy right now. Wait a moment and try again.",
  500: "Something went wrong on our side. Try again in a moment.",
};

export class ApiError extends Error {
  constructor(status, result) {
    const { fields, general } = splitServerErrors(result?.errors);
    const hasFields = Object.keys(fields).length > 0;
    const message =
      (status === 422 && hasFields ? "Some details need to be fixed." : null) ||
      general.join(" ") ||
      result?.message ||
      FALLBACK[status] ||
      FALLBACK[status >= 500 ? 500 : 0];
    super(message);
    this.status = status;
    this.result = result || null;
    this.fields = fields;
    this.authorize = result?.authorize || null;
  }
}

export function useOrderApi() {
  const request = useAuthenticatedFetch();
  return useMemo(
    () =>
      async (path, data, signal) => {
        let response;
        try {
          response = await request("/api/" + path, {
            method: data ? "POST" : "GET",
            headers: { Accept: "application/json", "Content-Type": "application/json" },
            body: data ? JSON.stringify(data) : undefined,
            signal,
          });
        } catch (error) {
          if (error?.name === "AbortError") throw error;
          throw new ApiError(0, null);
        }
        const result = await response.json().catch(() => null);
        if (!response.ok || result === null) {
          throw new ApiError(response.ok ? 500 : response.status, result);
        }
        return result;
      },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
}

export function useDebounced(value, delay = 350) {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setSettled(value), delay);
    return () => clearTimeout(id);
  }, [value, delay]);
  return settled;
}

export function reauthorize(url) {
  const target = new URL(url, window.location.origin);
  if (target.origin === window.location.origin) window.open(target.href, "_top");
}

export function ErrorBanner({ error, title, onDismiss, onRetry }) {
  if (!error) return null;
  const action = error.authorize
    ? { content: "Review permissions", onAction: () => reauthorize(error.authorize) }
    : onRetry && error.status !== 422
      ? { content: "Try again", onAction: onRetry }
      : undefined;
  return (
    <Banner tone="critical" title={title} action={action} onDismiss={onDismiss}>
      <p>{error.message}</p>
    </Banner>
  );
}

export function FieldErrorsBanner({ errors, labels, onSelect }) {
  const entries = Object.entries(errors);
  if (!entries.length) return null;
  return (
    <Banner
      tone="critical"
      title={
        entries.length === 1
          ? "There is 1 problem with this order"
          : `There are ${entries.length} problems with this order`
      }
    >
      <List>
        {entries.map(([key, message]) => (
          <List.Item key={key}>
            <button type="button" className="ord-error-link" onClick={() => onSelect(key)}>
              {labels(key)}
            </button>
            : {message}
          </List.Item>
        ))}
      </List>
    </Banner>
  );
}

export function StatusBadge({ map, value }) {
  const badge = statusBadge(map, value);
  if (!badge) return null;
  return (
    <Badge tone={badge.status} progress={badge.progress}>
      {badge.label}
    </Badge>
  );
}

export function adminOrderUrl(id) {
  const number = String(id || "").split("/").pop();
  return /^\d+$/.test(number) ? `shopify://admin/orders/${number}` : null;
}

export function staffTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}
