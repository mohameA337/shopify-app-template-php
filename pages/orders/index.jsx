// Orders page: this app's orders, read live from Shopify.
// See docs/orders.md for the full flow and every request.

import { useEffect, useMemo, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useQuery } from "react-query";
import { TitleBar } from "@shopify/app-bridge-react";
import {
  Badge,
  Button,
  Card,
  ChoiceList,
  EmptyState,
  IndexFilters,
  IndexFiltersMode,
  IndexTable,
  InlineError,
  Page,
  Text,
  TextField,
  useBreakpoints,
  useSetIndexFiltersMode,
} from "@shopify/polaris";
import { getOrder, listOrders } from "../../components/orders/api";
import {
  ADDRESS_CHECK,
  FILTER_KEYS,
  FULFILLMENT,
  PAYMENT,
  SEARCHABLE_FULFILLMENT,
  LIST_SOURCES,
  VIEWS,
  dateRangeError,
  formatDay,
  formatFullDate,
  formatMoney,
  formatOrderDate,
  hasFilters,
  localDate,
  readListState,
} from "../../components/orders/logic";
import { adminUrl, ErrorBanner, StatusBadge, staffTimeZone, useDebounced } from "../../components/orders/shared";

const EMPTY_IMAGE = "https://cdn.shopify.com/s/files/1/0262/4071/2726/files/emptystate-files.png";

function DateFilter({ from, until, presets, onChange }) {
  const preset = presets.find((p) => p.from === from && p.until === until);
  const [custom, setCustom] = useState(!preset && Boolean(from || until));
  return (
    <div className="ord-filter">
      <ChoiceList
        title="Date created"
        titleHidden
        choices={[...presets.map(({ label }) => ({ label, value: label })), { label: "Custom range", value: "custom" }]}
        selected={custom ? ["custom"] : preset ? [preset.label] : []}
        onChange={([value]) => {
          setCustom(value === "custom");
          const chosen = presets.find((p) => p.label === value);
          if (chosen) onChange({ from: chosen.from, until: chosen.until });
        }}
      />
      {custom && (
        <>
          <TextField label="From" type="date" autoComplete="off" value={from} onChange={(value) => onChange({ from: value, until })} />
          <TextField label="To" type="date" autoComplete="off" value={until} onChange={(value) => onChange({ from, until: value })} />
          {dateRangeError({ from, until }) && <InlineError message={dateRangeError({ from, until })} fieldID="date-range" />}
        </>
      )}
    </div>
  );
}

function choiceFilter(key, label, choices, value, update, disabled = false) {
  return {
    key,
    label,
    shortcut: true,
    disabled,
    filter: <ChoiceList title={label} titleHidden choices={choices} selected={value ? [value] : []} onChange={([v]) => update({ [key]: v })} />,
  };
}

function AddressFlag({ check }) {
  const flag = ADDRESS_CHECK[check];
  return flag ? (
    <span title={flag.tip}>
      <Badge tone={flag.tone}>{flag.label}</Badge>
    </span>
  ) : null;
}

export default function Orders() {
  const navigate = useNavigate();
  const { smDown } = useBreakpoints();
  const timeZone = useMemo(staffTimeZone, []);
  const today = localDate(0, { timeZone });
  const presets = [
    { label: "Today", from: today, until: today },
    { label: "Last 7 days", from: localDate(-6, { timeZone }), until: today },
    { label: "Last 30 days", from: localDate(-29, { timeZone }), until: today },
  ];

  // Filters live in the URL, so Back and reloading keep them.
  const [params, setParams] = useSearchParams();
  const state = readListState(params);
  const update = (changes) => {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(changes)) {
      if (value && value !== "all") next.set(key, value);
      else next.delete(key);
    }
    setParams(next, { replace: true });
  };
  const clearFilters = () => {
    setTyped("");
    update(Object.fromEntries(FILTER_KEYS.map((key) => [key, ""])));
  };

  const [typed, setTyped] = useState(state.q);
  const debounced = useDebounced(typed, 350);
  useEffect(() => {
    if (debounced.trim() !== state.q) update({ q: debounced.trim() });
  }, [debounced]);
  // Back/Forward can change the search in the URL; show it in the box.
  useEffect(() => {
    if (state.q !== typed.trim()) setTyped(state.q);
  }, [state.q]);

  const { mode, setMode } = useSetIndexFiltersMode(hasFilters(state) ? IndexFiltersMode.Filtering : IndexFiltersMode.Default);

  // Shopify pages with cursors: remember the cursor of every page we've opened.
  const filterKey = JSON.stringify(state);
  const [pages, setPages] = useState({ filterKey, cursors: [] });
  const cursors = pages.filterKey === filterKey ? pages.cursors : [];
  const orders = useQuery(["orders", filterKey, cursors.at(-1)], () => listOrders({ state, timeZone, after: cursors.at(-1) }), {
    keepPreviousData: true,
    retry: 1,
  });
  // A just-created order (passed by the Create order page) may not be in
  // Shopify's search yet; show it at the top of the unfiltered first page.
  const createdId = useLocation().state?.created;
  const created = useQuery(["order", createdId], () => getOrder(createdId), { enabled: Boolean(createdId) }).data;
  const found = orders.data?.rows ?? [];
  const showCreated = created && !hasFilters(state) && state.view === "all" && !cursors.length && !found.some((r) => r.id === created.id);
  const rows = showCreated ? [created, ...found] : found;
  const next = orders.data?.next ?? null;

  // --- Filters ----------------------------------------------------------------
  const view = VIEWS.find((v) => v.id === state.view);
  const isReview = view.id === "review";
  const filters = [
    choiceFilter("source", "Source", LIST_SOURCES.map((s) => ({ label: s, value: s })), state.source, update),
    choiceFilter("payment", "Payment status", Object.entries(PAYMENT).map(([value, p]) => ({ label: p.label, value })), state.payment, update, Boolean(view.filters.payment) || isReview),
    choiceFilter("fulfillment", "Fulfillment status", SEARCHABLE_FULFILLMENT.map((value) => ({ label: FULFILLMENT[value].label, value })), state.fulfillment, update, Boolean(view.filters.fulfillment) || isReview),
    { key: "date", label: "Date created", filter: <DateFilter from={state.from} until={state.until} presets={presets} onChange={update} /> },
  ];
  const applied = [
    state.source && { key: "source", label: `Source: ${state.source}`, onRemove: () => update({ source: "" }) },
    state.payment && !view.filters.payment && { key: "payment", label: PAYMENT[state.payment].label, onRemove: () => update({ payment: "" }) },
    state.fulfillment && !view.filters.fulfillment && { key: "fulfillment", label: FULFILLMENT[state.fulfillment].label, onRemove: () => update({ fulfillment: "" }) },
    (state.from || state.until) && {
      key: "date",
      label: presets.find((p) => p.from === state.from && p.until === state.until)?.label ?? `Created ${[state.from, state.until].filter(Boolean).map(formatDay).join(" – ")}`,
      onRemove: () => update({ from: "", until: "" }),
    },
  ].filter(Boolean);

  // --- Empty states -------------------------------------------------------------
  const filtered = Boolean(state.q || applied.length || view.id !== "all" || cursors.length);
  const emptyState = !filtered ? (
    <EmptyState heading="Take your first order" image={EMPTY_IMAGE} action={{ content: "Create order", onAction: () => navigate("/orders/create") }}>
      <p>Orders you take over WhatsApp, the phone or social media show up here with their live payment and fulfillment status.</p>
    </EmptyState>
  ) : (
    <div className="ord-empty">
      <Text as="h2" variant="headingMd">
        {isReview && !applied.length && !state.q ? "Nothing to review" : "No orders found"}
      </Text>
      <Text as="p" tone="subdued">
        {isReview ? "No drafts were left unfinished." : "Try a different search or change the filters."}
      </Text>
      {(state.q || applied.length > 0) && <Button onClick={clearFilters}>Clear filters</Button>}
    </div>
  );

  // --- Rows -----------------------------------------------------------------------
  const rowMarkup = rows.map((row, index) => {
    const name = row.isDraft ? (
      <Badge tone="warning">Unfinished</Badge>
    ) : (
      <span className="ord-inline">
        <a href={adminUrl(row.id)} target="_top" className="ord-link ord-strong" data-primary-link onClick={(e) => e.stopPropagation()}>
          {row.name}
        </a>
        {row.cancelled && <Badge>Cancelled</Badge>}
      </span>
    );
    const date = <time dateTime={row.date} title={formatFullDate(row.date, { timeZone })}>{formatOrderDate(row.date, { timeZone })}</time>;
    const total = <span className={row.cancelled ? "ord-subdued ord-num" : "ord-num"}>{formatMoney(row.money.amount, row.money.currencyCode)}</span>;
    // An unfinished draft may hold old prices or stock, so it's reviewed (and
    // completed or deleted) on Shopify's own draft page, never completed from here.
    const status = row.isDraft ? (
      <a href={adminUrl(row.id, "draft_orders")} target="_top" className="ord-link">
        Review in Shopify
      </a>
    ) : (
      <>
        <StatusBadge map={PAYMENT} value={row.payment} />
        <StatusBadge map={FULFILLMENT} value={row.fulfillment} />
      </>
    );

    if (smDown) {
      return (
        <IndexTable.Row id={row.id} key={row.id} position={index}>
          <div className="ord-mobile-row">
            <div className="ord-mobile-row__top">
              {name}
              {total}
            </div>
            <Text as="p" tone="subdued">
              {[row.customer, row.source].filter(Boolean).join(" · ")} · {date}
            </Text>
            <div className="ord-mobile-row__badges">
              {status}
              <AddressFlag check={row.addressCheck} />
            </div>
          </div>
        </IndexTable.Row>
      );
    }
    return (
      <IndexTable.Row id={row.id} key={row.id} position={index}>
        <IndexTable.Cell>{name}</IndexTable.Cell>
        <IndexTable.Cell>{date}</IndexTable.Cell>
        <IndexTable.Cell>
          <span className="ord-inline">
            {row.customer ?? <span className="ord-subdued">—</span>}
            <AddressFlag check={row.addressCheck} />
          </span>
        </IndexTable.Cell>
        <IndexTable.Cell>{row.source ?? <span className="ord-subdued">—</span>}</IndexTable.Cell>
        <IndexTable.Cell>
          <div className="ord-align-end">{total}</div>
        </IndexTable.Cell>
        <IndexTable.Cell>
          <span className="ord-inline">{status}</span>
        </IndexTable.Cell>
      </IndexTable.Row>
    );
  });

  return (
    <Page fullWidth>
      <TitleBar title="Orders">
        <button variant="primary" onClick={() => navigate("/orders/create")}>
          Create order
        </button>
      </TitleBar>

      <div className="ord-page">
        <div className="ord-banners">
          <ErrorBanner error={orders.error} title="Couldn't load orders" onRetry={() => orders.refetch()} />
        </div>
        <Card padding="0">
          <IndexFilters
            tabs={VIEWS.map((v) => ({ id: v.id, content: v.label, isLocked: true }))}
            selected={VIEWS.indexOf(view)}
            onSelect={(i) => update({ view: VIEWS[i].id, ...(VIEWS[i].filters.payment && { payment: "" }), ...(VIEWS[i].filters.fulfillment && { fulfillment: "" }) })}
            queryValue={typed}
            queryPlaceholder="Search by order number, customer, phone or email"
            onQueryChange={setTyped}
            onQueryClear={() => setTyped("")}
            filters={filters}
            appliedFilters={applied}
            onClearAll={clearFilters}
            cancelAction={{ onAction: clearFilters }}
            mode={mode}
            setMode={setMode}
            canCreateNewView={false}
            loading={orders.isFetching}
          />
          <IndexTable
            resourceName={{ singular: "order", plural: "orders" }}
            itemCount={rows.length}
            selectable={false}
            condensed={smDown}
            loading={orders.isFetching}
            emptyState={orders.isLoading ? <div className="ord-empty">Loading orders…</div> : orders.error ? <div className="ord-empty" /> : emptyState}
            headings={[{ title: "Order" }, { title: "Date" }, { title: "Customer" }, { title: "Source" }, { title: "Total", alignment: "end" }, { title: "Status" }]}
            pagination={{
              hasPrevious: cursors.length > 0 && !orders.isFetching,
              hasNext: Boolean(next) && !orders.isFetching && !orders.isPreviousData,
              label: `Page ${cursors.length + 1}`,
              onPrevious: () => setPages({ filterKey, cursors: cursors.slice(0, -1) }),
              onNext: () => setPages({ filterKey, cursors: [...cursors, next] }),
            }}
          >
            {rowMarkup}
          </IndexTable>
        </Card>
      </div>
    </Page>
  );
}
