import { useEffect, useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useQuery } from "react-query";
import { TitleBar, useAppBridge } from "@shopify/app-bridge-react";
import {
  Badge,
  Banner,
  Button,
  Card,
  ChoiceList,
  EmptyState,
  IndexFilters,
  IndexTable,
  InlineError,
  Page,
  Text,
  TextField,
  useBreakpoints,
  useSetIndexFiltersMode,
  IndexFiltersMode,
} from "@shopify/polaris";
import {
  FULFILLMENT,
  FULFILLMENT_FILTERS,
  LIST_FILTER_KEYS,
  PAYMENT,
  SOURCES,
  VIEWS,
  dateRangeError,
  formatDay,
  formatFullDate,
  formatMoney,
  formatOrderDate,
  hasPanelFilters,
  listRequest,
  localDate,
  readListState,
} from "../../components/orders/logic";
import {
  ErrorBanner,
  StatusBadge,
  adminOrderUrl,
  staffTimeZone,
  useDebounced,
  useOrderApi,
} from "../../components/orders/shared";

const EMPTY_IMAGE = "https://cdn.shopify.com/s/files/1/0262/4071/2726/files/emptystate-files.png";

function datePresets(timeZone) {
  const today = localDate(0, { timeZone });
  return [
    { value: "today", label: "Today", from: today, until: today },
    { value: "7", label: "Last 7 days", from: localDate(-6, { timeZone }), until: today },
    { value: "30", label: "Last 30 days", from: localDate(-29, { timeZone }), until: today },
  ];
}

function dateLabel({ from, until }, presets) {
  const preset = presets.find((p) => p.from === from && p.until === until);
  if (preset) return `Created: ${preset.label.toLowerCase()}`;
  if (dateRangeError({ from, until })) return "Created: invalid range";
  if (from && until) return from === until ? `Created on ${formatDay(from)}` : `Created ${formatDay(from)} – ${formatDay(until)}`;
  if (from) return `Created on or after ${formatDay(from)}`;
  return `Created on or before ${formatDay(until)}`;
}

function DateFilter({ from, until, presets, onChange }) {
  const preset = presets.find((p) => p.from === from && p.until === until)?.value;
  const [custom, setCustom] = useState(!preset && Boolean(from || until));
  const selected = custom ? "custom" : preset || "";
  const error = dateRangeError({ from, until });
  return (
    <div className="ord-date-filter">
      <ChoiceList
        title="Date created"
        titleHidden
        choices={[...presets.map(({ value, label }) => ({ value, label })), { value: "custom", label: "Custom range" }]}
        selected={selected ? [selected] : []}
        onChange={([value]) => {
          if (value === "custom") {
            setCustom(true);
            return;
          }
          setCustom(false);
          const next = presets.find((p) => p.value === value);
          onChange({ from: next.from, until: next.until });
        }}
      />
      {custom && (
        <div className="ord-date-filter__range">
          <TextField
            label="From"
            type="date"
            autoComplete="off"
            value={from}
            max={until || undefined}
            onChange={(value) => onChange({ from: value, until })}
          />
          <TextField
            label="To"
            type="date"
            autoComplete="off"
            value={until}
            min={from || undefined}
            onChange={(value) => onChange({ from, until: value })}
          />
          {error && <InlineError message={error} fieldID="ord-date-range" />}
        </div>
      )}
    </div>
  );
}

function OrderName({ row }) {
  const url = adminOrderUrl(row.number);
  if (!row.number) return <Badge tone="warning">Unconfirmed</Badge>;
  return (
    <span className="ord-order-name">
      {url ? (
        <a href={url} target="_top" className="ord-link ord-strong" data-primary-link onClick={(e) => e.stopPropagation()}>
          {row.name}
        </a>
      ) : (
        <span className="ord-strong">{row.name}</span>
      )}
      {row.cancelled && <Badge>Cancelled</Badge>}
    </span>
  );
}

function LiveStatus({ row, map, field }) {
  if (!row.number) return <span className="ord-subdued">Not confirmed</span>;
  if (!row.available)
    return (
      <span className="ord-subdued" title="Shopify didn't return this order. It may have been deleted, or it's older than the app can read.">
        Unavailable
      </span>
    );
  return <StatusBadge map={map} value={row[field]} />;
}

export default function Orders() {
  const navigate = useNavigate();
  const api = useOrderApi();
  const shopify = useAppBridge();
  const { smDown } = useBreakpoints();
  const timeZone = useMemo(staffTimeZone, []);
  const presets = useMemo(() => datePresets(timeZone), [timeZone]);

  // Filters live in the URL so Back, reloads and shared links keep them.
  const [params, setParams] = useSearchParams();
  const state = readListState(params);
  const [queryInput, setQueryInput] = useState(state.q);
  const debouncedQuery = useDebounced(queryInput, 350);

  function update(changes) {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(changes)) {
      if (value && !(key === "view" && value === "all")) next.set(key, value);
      else next.delete(key);
    }
    setParams(next, { replace: true });
  }

  useEffect(() => {
    if (debouncedQuery.trim() !== state.q.trim()) update({ q: debouncedQuery.trim() });
  }, [debouncedQuery]);

  const { mode, setMode } = useSetIndexFiltersMode(
    hasPanelFilters(state) ? IndexFiltersMode.Filtering : IndexFiltersMode.Default,
  );

  // Cursor pagination: a stack of Shopify page cursors, reset whenever filters change.
  const baseRequest = listRequest(state, { timeZone });
  const filterKey = JSON.stringify(baseRequest);
  const [pages, setPages] = useState({ key: filterKey, stack: [] });
  const stack = pages.key === filterKey ? pages.stack : [];
  const request = listRequest(state, { timeZone, after: stack.at(-1) });

  const orders = useQuery(["app-orders", request], ({ signal }) => api("orders/search", request, signal), {
    keepPreviousData: true,
    refetchOnWindowFocus: true,
    retry: (count, error) => count < 1 && (!error.status || error.status >= 500),
  });
  const rows = orders.data?.items || [];
  const next = orders.data?.next || null;
  const showingStale = orders.isPreviousData;

  const [checking, setChecking] = useState(null);
  const [checkError, setCheckError] = useState(null);
  async function check(row) {
    setChecking(row.key);
    setCheckError(null);
    try {
      const order = await api(`orders/${row.key}/check`, {});
      shopify.toast.show(`Order ${order.name} confirmed`);
      await orders.refetch();
    } catch (e) {
      setCheckError(e.result?.rejected ? Object.assign(e, { message: "Shopify didn't create this order. You can take it again." }) : e);
      if (e.result?.rejected) orders.refetch();
    } finally {
      setChecking(null);
    }
  }

  // --- Filters ------------------------------------------------------------

  const view = VIEWS.find((v) => v.id === state.view) || VIEWS[0];
  const fixed = view.filters;
  const filters = [
    {
      key: "source",
      label: "Source",
      shortcut: true,
      filter: (
        <ChoiceList
          title="Source"
          titleHidden
          choices={SOURCES.map((value) => ({ label: value, value }))}
          selected={state.source ? [state.source] : []}
          onChange={([value]) => update({ source: value })}
        />
      ),
    },
    {
      key: "payment",
      label: "Payment status",
      shortcut: true,
      disabled: Boolean(fixed.payment),
      filter: (
        <ChoiceList
          title="Payment status"
          titleHidden
          choices={Object.entries(PAYMENT).map(([value, { label }]) => ({ label, value }))}
          selected={state.payment ? [state.payment] : []}
          onChange={([value]) => update({ payment: value })}
        />
      ),
    },
    {
      key: "fulfillment",
      label: "Fulfillment status",
      shortcut: true,
      disabled: Boolean(fixed.fulfillment),
      filter: (
        <ChoiceList
          title="Fulfillment status"
          titleHidden
          choices={FULFILLMENT_FILTERS.map((value) => ({ label: FULFILLMENT[value].label, value }))}
          selected={state.fulfillment ? [state.fulfillment] : []}
          onChange={([value]) => update({ fulfillment: value })}
        />
      ),
    },
    {
      key: "date",
      label: "Date created",
      filter: (
        <DateFilter from={state.from} until={state.until} presets={presets} onChange={(range) => update(range)} />
      ),
    },
  ];

  const applied = [];
  if (state.source) applied.push({ key: "source", label: `Source: ${state.source}`, onRemove: () => update({ source: "" }) });
  if (state.payment && !fixed.payment)
    applied.push({ key: "payment", label: PAYMENT[state.payment].label, onRemove: () => update({ payment: "" }) });
  if (state.fulfillment && !fixed.fulfillment)
    applied.push({
      key: "fulfillment",
      label: FULFILLMENT[state.fulfillment].label,
      onRemove: () => update({ fulfillment: "" }),
    });
  if (state.from || state.until)
    applied.push({ key: "date", label: dateLabel(state, presets), onRemove: () => update({ from: "", until: "" }) });

  function clearAll() {
    setQueryInput("");
    update(Object.fromEntries(LIST_FILTER_KEYS.map((key) => [key, ""])));
  }

  // --- Empty states -------------------------------------------------------

  const filtered = Boolean(state.q || applied.length || state.view !== "all");
  const unconfirmed = rows.filter((row) => !row.number).length;

  let emptyState;
  if (!filtered && !stack.length) {
    emptyState = (
      <EmptyState
        heading="Take your first order"
        image={EMPTY_IMAGE}
        action={{ content: "Create order", onAction: () => navigate("/orders/create") }}
      >
        <p>Orders you take over WhatsApp, the phone or social media show up here with their live payment and fulfillment status.</p>
      </EmptyState>
    );
  } else if (state.view === "review" && !state.q && !applied.length) {
    emptyState = (
      <div className="ord-empty">
        <Text as="h2" variant="headingMd">
          Nothing to review
        </Text>
        <Text as="p" tone="subdued">
          Every order started in this app was finished in Shopify.
        </Text>
      </div>
    );
  } else {
    emptyState = (
      <div className="ord-empty">
        <Text as="h2" variant="headingMd">
          No orders found
        </Text>
        <Text as="p" tone="subdued">
          Try a different search or change the filters.
        </Text>
        {(state.q || applied.length > 0) && <Button onClick={clearAll}>Clear filters</Button>}
      </div>
    );
  }

  // --- Rows ---------------------------------------------------------------

  const rowMarkup = rows.map((row, index) => {
    const date = (
      <time dateTime={row.date} title={formatFullDate(row.date, { timeZone })}>
        {formatOrderDate(row.date, { timeZone })}
      </time>
    );
    const total = (
      <span className={row.cancelled ? "ord-subdued ord-num" : "ord-num"}>
        {formatMoney(row.money?.amount, row.money?.currencyCode)}
      </span>
    );
    const checkButton = !row.number && (
      <Button
        size="slim"
        loading={checking === row.key}
        disabled={Boolean(checking) && checking !== row.key}
        onClick={(event) => {
          event?.stopPropagation?.();
          check(row);
        }}
      >
        Check status
      </Button>
    );

    if (smDown) {
      return (
        <IndexTable.Row id={row.key} key={row.key} position={index}>
          <div className="ord-mobile-row">
            <div className="ord-mobile-row__top">
              <OrderName row={row} />
              {total}
            </div>
            <Text as="p" tone="subdued">
              {[row.customer, row.source].filter(Boolean).join(" · ")} · {date}
            </Text>
            <div className="ord-mobile-row__badges">
              {row.number ? (
                <>
                  <LiveStatus row={row} map={PAYMENT} field="payment" />
                  {row.available && <LiveStatus row={row} map={FULFILLMENT} field="fulfillment" />}
                </>
              ) : (
                checkButton
              )}
            </div>
          </div>
        </IndexTable.Row>
      );
    }

    return (
      <IndexTable.Row id={row.key} key={row.key} position={index} status={row.number ? undefined : "subdued"}>
        <IndexTable.Cell>
          <OrderName row={row} />
        </IndexTable.Cell>
        <IndexTable.Cell>{date}</IndexTable.Cell>
        <IndexTable.Cell>{row.customer || <span className="ord-subdued">—</span>}</IndexTable.Cell>
        <IndexTable.Cell>{row.source}</IndexTable.Cell>
        <IndexTable.Cell>
          <div className="ord-align-end">{total}</div>
        </IndexTable.Cell>
        <IndexTable.Cell>{row.number ? <LiveStatus row={row} map={PAYMENT} field="payment" /> : checkButton}</IndexTable.Cell>
        <IndexTable.Cell>
          <LiveStatus row={row} map={FULFILLMENT} field="fulfillment" />
        </IndexTable.Cell>
      </IndexTable.Row>
    );
  });

  const firstLoad = orders.isLoading && !orders.data;

  return (
    <Page fullWidth>
      <TitleBar title="Orders">
        <button variant="primary" onClick={() => navigate("/orders/create")}>
          Create order
        </button>
      </TitleBar>

      <div className="ord-page">
        <div className="ord-banners">
          {unconfirmed > 0 && state.view !== "review" && (
            <Banner
              tone="warning"
              title={unconfirmed === 1 ? "1 order needs review" : `${unconfirmed} orders need review`}
              action={{ content: "Show orders to review", onAction: () => update({ view: "review" }) }}
            >
              <p>Shopify has unfinished drafts from this app. Check their status to finish them before taking the orders again.</p>
            </Banner>
          )}
          <ErrorBanner error={checkError} onDismiss={() => setCheckError(null)} />
          {orders.error && (
            <ErrorBanner
              title={orders.data ? "Couldn't refresh orders" : "Couldn't load orders"}
              error={orders.error}
              onRetry={() => orders.refetch()}
            />
          )}
        </div>

        <Card padding="0">
          <IndexFilters
            tabs={VIEWS.map((v) => ({ id: v.id, content: v.label, isLocked: true }))}
            selected={VIEWS.indexOf(view)}
            onSelect={(index) => {
              // Drop panel filters the new view already decides, so they don't resurface later.
              const fixedByView = VIEWS[index].filters;
              update({
                view: VIEWS[index].id,
                ...(fixedByView.payment ? { payment: "" } : {}),
                ...(fixedByView.fulfillment ? { fulfillment: "" } : {}),
              });
            }}
            queryValue={queryInput}
            queryPlaceholder="Search by order number, customer, phone or email"
            onQueryChange={setQueryInput}
            onQueryClear={() => {
              setQueryInput("");
              update({ q: "" });
            }}
            filters={filters}
            appliedFilters={applied}
            onClearAll={clearAll}
            cancelAction={{ onAction: clearAll, disabled: false, loading: false }}
            mode={mode}
            setMode={setMode}
            canCreateNewView={false}
            loading={orders.isFetching}
          />
          {firstLoad ? (
            <div className="ord-skeleton" aria-busy="true" aria-label="Loading orders">
              {Array.from({ length: 6 }, (_, i) => (
                <div key={i} className="ord-skeleton__row">
                  <span />
                  <span />
                  <span />
                  <span />
                </div>
              ))}
            </div>
          ) : orders.error && !orders.data ? null : (
            <div className={showingStale ? "ord-updating" : undefined}>
              <IndexTable
                resourceName={{ singular: "order", plural: "orders" }}
                itemCount={rows.length}
                selectable={false}
                condensed={smDown}
                loading={orders.isFetching && !firstLoad}
                emptyState={emptyState}
                pagination={
                  stack.length > 0 || next
                    ? {
                        hasPrevious: stack.length > 0 && !orders.isFetching,
                        hasNext: Boolean(next) && !orders.isFetching,
                        label: `Page ${stack.length + 1}`,
                        previousTooltip: "Newer orders",
                        nextTooltip: "Older orders",
                        onPrevious: () => setPages({ key: filterKey, stack: stack.slice(0, -1) }),
                        onNext: () => setPages({ key: filterKey, stack: [...stack, next] }),
                      }
                    : undefined
                }
                headings={[
                  { title: "Order" },
                  { title: "Date" },
                  { title: "Customer" },
                  { title: "Source" },
                  { title: "Total", alignment: "end" },
                  { title: "Payment status" },
                  { title: "Fulfillment status" },
                ]}
              >
                {rowMarkup}
              </IndexTable>
            </div>
          )}
        </Card>
      </div>
    </Page>
  );
}
