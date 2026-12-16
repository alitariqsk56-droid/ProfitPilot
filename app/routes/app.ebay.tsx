import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server.js";
import prisma from "../db.server.js";
import { disconnectEbay, syncEbayData } from "../lib/ebay.server.js";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const connection = await prisma.ebayConnection.findUnique({ where: { shop: session.shop } });
  if (!connection) return { connection: null, orders: [], listings: [], financeTransactions: [], payouts: [], fundsSummary: null, summary: { orderCount: 0, byCurrency: [], activeListings: 0, units: 0 } };
  const [orders, listings, financeTransactions, payouts, fundsSummary] = await Promise.all([
    prisma.ebayOrderSnapshot.findMany({ where: { connectionId: connection.id }, orderBy: { createdAtSource: "desc" }, take: 100 }),
    prisma.ebayListingSnapshot.findMany({ where: { connectionId: connection.id }, orderBy: { title: "asc" }, take: 100 }),
    prisma.ebayFinanceTransaction.findMany({ where: { connectionId: connection.id }, orderBy: { transactionDate: "desc" }, take: 100 }),
    prisma.ebayPayoutSnapshot.findMany({ where: { connectionId: connection.id }, orderBy: { payoutDate: "desc" }, take: 100 }),
    prisma.ebayFundsSummarySnapshot.findUnique({ where: { connectionId: connection.id } }),
  ]);
  const byCurrency = Object.values(orders.reduce<Record<string, { currency: string; gross: number; refunds: number }>>((acc, order) => { if (!/CANCELLED|INCOMPLETE/i.test(order.orderStatus)) { const currency = order.currency || "USD"; acc[currency] ||= { currency, gross: 0, refunds: 0 }; acc[currency].gross += order.total; acc[currency].refunds += order.refunded; } return acc; }, {}));
  return { payouts, fundsSummary, connection: { id: connection.id, sellerUsername: connection.sellerUsername, status: connection.status, environment: connection.environment, currency: connection.currency || "USD", lastSyncedAt: connection.lastSyncedAt, lastError: connection.lastError }, orders, listings, financeTransactions, summary: { orderCount: orders.filter((order) => !/CANCELLED|INCOMPLETE/i.test(order.orderStatus)).length, byCurrency, activeListings: listings.filter((item) => /PUBLISHED|ACTIVE/i.test(item.listingStatus)).length, units: listings.reduce((sum, item) => sum + (item.quantity || 0), 0) } };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const form = await request.formData();
  const intent = String(form.get("intent") || "");
  if (intent === "sync") {
    try {
      const result = await syncEbayData(session.shop);
      return { ok: true, message: `Sync complete: ${result.ordersProcessed} orders, ${result.listingsProcessed} inventory SKUs and ${result.financeProcessed} finance transactions, ${result.payoutsProcessed} payout records processed.${result.financeError ? ` Finance sync warning: ${result.financeError}` : ""}` };
    } catch (error) { return { ok: false, message: error instanceof Error ? error.message : "eBay sync failed." }; }
  }
  if (intent === "savePricing") {
    const sku = String(form.get("sku") || "");
    const unitCost = Number(form.get("unitCost"));
    const targetMargin = Number(form.get("targetMargin")) / 100;
    const feeRate = Number(form.get("feeRate")) / 100;
    if (!sku || !Number.isFinite(unitCost) || unitCost < 0 || !Number.isFinite(targetMargin) || targetMargin < 0 || targetMargin >= 0.9 || !Number.isFinite(feeRate) || feeRate < 0 || feeRate >= 0.9 || targetMargin + feeRate >= 0.95) return { ok: false, message: "Enter valid cost, target margin and fee rate values." };
    const connection = await prisma.ebayConnection.findUnique({ where: { shop: session.shop } });
    if (!connection) return { ok: false, message: "Connect eBay first." };
    await prisma.ebayListingSnapshot.updateMany({ where: { connectionId: connection.id, sku }, data: { unitCost, targetMargin, feeRate } });
    return { ok: true, message: `Saved repricing inputs for SKU ${sku}. Suggested price is calculated below; no price was published to eBay.` };
  }
  if (intent === "disconnect") {
    await disconnectEbay(session.shop);
    return { ok: true, message: "eBay account disconnected and its imported records removed from this workspace." };
  }
  return { ok: false, message: "Unknown action." };
};

const money = (value: number, currency: string) => { try { return new Intl.NumberFormat("en-US", { style: "currency", currency, maximumFractionDigits: 2 }).format(value); } catch { return `${currency} ${value.toFixed(2)}`; } };
const date = (value: Date) => new Intl.DateTimeFormat("en-US", { dateStyle: "medium" }).format(new Date(value));
export default function EbayAnalytics() {
  const data = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  const ai = useFetcher<{ ok?: boolean; message?: string; content?: string }>();
  const currency = data.connection?.currency || "USD";
  return <s-page heading="Unified commerce · eBay">
    <s-section>
      <s-banner tone="info" heading="eBay is part of your shared merchant workspace">eBay orders, inventory and finance data share this merchant workspace. PDF invoice downloads, cost-based repricing suggestions and an AI listing-copy assistant are now available. Repricing suggestions are not automatically published to eBay.</s-banner>
      {result && <s-banner tone={result.ok ? "success" : "critical"}>{result.message}</s-banner>}
      {!data.connection ? <s-box padding="base" border="base" borderRadius="base">
        <s-heading>Connect your eBay seller account</s-heading>
        <s-paragraph>Authorize access to read your eBay orders, inventory and seller finance data. The app uses encrypted tokens and keeps each eBay account tied to its Shopify merchant workspace.</s-paragraph>
        <s-button href="/auth/ebay/start" variant="primary">Connect eBay</s-button>
        <s-paragraph>Connection requires EBAY_CLIENT_ID, EBAY_CLIENT_SECRET, EBAY_REDIRECT_URI and APP_ENCRYPTION_KEY in the deployment environment.</s-paragraph>
      </s-box> : <>
        <s-stack direction="inline" gap="base" align="center">
          <s-badge tone={data.connection.status === "connected" ? "success" : "critical"}>{data.connection.status}</s-badge>
          <s-text>Environment: {data.connection.environment}</s-text>
          {data.connection.lastSyncedAt && <s-text>Last sync: {date(data.connection.lastSyncedAt)}</s-text>}
        </s-stack>
        {data.connection.lastError && <s-banner tone="critical">{data.connection.lastError}</s-banner>}
        <s-stack direction="inline" gap="base">
          <Form method="post"><input type="hidden" name="intent" value="sync"/><s-button variant="primary" submit>Sync eBay data</s-button></Form>
          <Form method="post"><input type="hidden" name="intent" value="disconnect"/><s-button submit variant="secondary">Disconnect</s-button></Form>
        </s-stack>
        <s-grid gridTemplateColumns="repeat(2, minmax(0, 1fr))" gap="base">
          <s-grid-item><s-box border="base" borderRadius="base" padding="base"><s-text color="subdued">Orders imported (last 90 days, up to 500 per sync)</s-text><s-heading>{data.summary.orderCount}</s-heading></s-box></s-grid-item>
          <s-grid-item><s-box border="base" borderRadius="base" padding="base"><s-text color="subdued">Inventory SKUs (up to 500 per sync)</s-text><s-heading>{data.listings.length}</s-heading></s-box></s-grid-item>
        </s-grid>
        {data.summary.byCurrency.map((total) => <s-grid key={total.currency} gridTemplateColumns="repeat(3, minmax(0, 1fr))" gap="base"><s-grid-item><s-text color="subdued">Gross · {total.currency}</s-text><s-heading>{money(total.gross, total.currency)}</s-heading></s-grid-item><s-grid-item><s-text color="subdued">Refund amount observed · {total.currency}</s-text><s-heading>{money(total.refunds, total.currency)}</s-heading></s-grid-item><s-grid-item><s-text color="subdued">Net before fees and COGS · {total.currency}</s-text><s-heading>{money(total.gross - total.refunds, total.currency)}</s-heading></s-grid-item></s-grid>)}
      </>}
    </s-section>
    {data.connection && <>
      <s-section heading="Recent eBay orders">
        {data.orders.length ? <s-table><s-table-header-row><s-table-header>Order</s-table-header><s-table-header>Date</s-table-header><s-table-header>Order status</s-table-header><s-table-header>Payment</s-table-header><s-table-header>Total</s-table-header><s-table-header>Refunded</s-table-header><s-table-header>Invoice</s-table-header></s-table-header-row>{data.orders.slice(0, 25).map((order) => <s-table-row key={order.id}><s-table-cell>{order.orderNumber || order.externalId}</s-table-cell><s-table-cell>{date(order.createdAtSource)}</s-table-cell><s-table-cell>{order.orderStatus}</s-table-cell><s-table-cell>{order.paymentStatus || "Not supplied"}</s-table-cell><s-table-cell>{money(order.total, order.currency)}</s-table-cell><s-table-cell>{money(order.refunded, order.currency)}</s-table-cell><s-table-cell><s-button href={`/app/ebay/invoice/${encodeURIComponent(order.externalId)}`} variant="secondary">Download PDF</s-button></s-table-cell></s-table-row>)}</s-table> : <s-paragraph>No eBay orders imported yet. Select Sync eBay data to begin.</s-paragraph>}
      </s-section>
      <s-section heading="eBay payout reconciliation">
        <s-banner tone="info" heading="Orders and payouts are separate records">Fulfillment API orders represent checkout/order records. The Finances API supplies monetary transactions, actual payout records and funds that have not yet been paid out. These figures are not added together as revenue.</s-banner>
        {data.fundsSummary && <s-grid gridTemplateColumns="repeat(2, minmax(0, 1fr))" gap="base">
          <s-grid-item><s-box border="base" borderRadius="base" padding="base"><s-text color="subdued">Pending funds total · {data.fundsSummary.currency || currency}</s-text><s-heading>{money(data.fundsSummary.totalFunds, data.fundsSummary.currency || currency)}</s-heading></s-box></s-grid-item>
          <s-grid-item><s-box border="base" borderRadius="base" padding="base"><s-text color="subdued">Available for payout</s-text><s-heading>{money(data.fundsSummary.availableFunds, data.fundsSummary.currency || currency)}</s-heading></s-box></s-grid-item>
          <s-grid-item><s-box border="base" borderRadius="base" padding="base"><s-text color="subdued">Being processed</s-text><s-heading>{money(data.fundsSummary.processingFunds, data.fundsSummary.currency || currency)}</s-heading></s-box></s-grid-item>
          <s-grid-item><s-box border="base" borderRadius="base" padding="base"><s-text color="subdued">On hold</s-text><s-heading>{money(data.fundsSummary.fundsOnHold, data.fundsSummary.currency || currency)}</s-heading></s-box></s-grid-item>
        </s-grid>}
        {data.payouts.length ? <s-table><s-table-header-row><s-table-header>Payout ID</s-table-header><s-table-header>Date</s-table-header><s-table-header>Status</s-table-header><s-table-header>Transactions</s-table-header><s-table-header>Amount</s-table-header></s-table-header-row>{data.payouts.slice(0, 30).map((payout) => <s-table-row key={payout.id}><s-table-cell>{payout.externalId}</s-table-cell><s-table-cell>{payout.payoutDate ? date(payout.payoutDate) : "—"}</s-table-cell><s-table-cell>{payout.payoutStatus || "Unknown"}</s-table-cell><s-table-cell>{payout.transactionCount ?? "—"}</s-table-cell><s-table-cell>{money(payout.amount, payout.currency)}</s-table-cell></s-table-row>)}</s-table> : <s-paragraph>No payout records imported yet. Run a sync after granting the eBay Finances API permission.</s-paragraph>}
        <s-paragraph>Bank reference identifiers are stored for support and audit, but bank deposits are not independently verified unless the seller matches them to a bank statement.</s-paragraph>
      </s-section>
      <s-section heading="eBay finance transactions">
        {data.financeTransactions.length ? <s-table><s-table-header-row><s-table-header>Date</s-table-header><s-table-header>Type</s-table-header><s-table-header>Status</s-table-header><s-table-header>Payout ID</s-table-header><s-table-header>Order ID</s-table-header><s-table-header>Amount</s-table-header></s-table-header-row>{data.financeTransactions.slice(0, 25).map((tx) => <s-table-row key={tx.id}><s-table-cell>{date(tx.transactionDate)}</s-table-cell><s-table-cell>{tx.transactionType || tx.feeType || "Transaction"}</s-table-cell><s-table-cell>{tx.transactionStatus || "—"}</s-table-cell><s-table-cell>{tx.payoutId || "—"}</s-table-cell><s-table-cell>{tx.orderId || "Account-level"}</s-table-cell><s-table-cell>{money(tx.amount, tx.currency)}</s-table-cell></s-table-row>)}</s-table> : <s-paragraph>Finance transactions will appear after a successful sync with the eBay finances permission.</s-paragraph>}
      </s-section>
      <s-section heading="eBay inventory and repricing">
        <s-paragraph>Set your unit cost, target margin and estimated marketplace fee rate. The tool calculates a suggested price; it does not automatically change live eBay listings.</s-paragraph>
        {data.listings.length ? data.listings.slice(0, 30).map((item) => {
          const denominator = 1 - item.feeRate - item.targetMargin;
          const suggested = item.unitCost == null || denominator <= 0 ? null : item.unitCost / denominator;
          return <s-box key={item.id} border="base" borderRadius="base" padding="base">
            <s-heading>{item.title || item.sku}</s-heading><s-text>SKU {item.sku} · Current price {item.price == null ? "—" : money(item.price, item.currency || currency)} · Stock {item.quantity ?? "—"}</s-text>
            <Form method="post"><input type="hidden" name="intent" value="savePricing"/><input type="hidden" name="sku" value={item.sku}/>
              <s-stack direction="inline" gap="base"><s-number-field label={`Unit cost (${item.currency || currency})`} name="unitCost" value={item.unitCost == null ? "" : String(item.unitCost)} min={0} step={0.01}/><s-number-field label="Target margin %" name="targetMargin" value={String(Math.round(item.targetMargin * 100))} min={0} max={89}/><s-number-field label="Estimated fee %" name="feeRate" value={String(Math.round(item.feeRate * 100))} min={0} max={89}/><s-button submit variant="secondary">Save pricing inputs</s-button></s-stack>
            </Form>
            <s-text>{suggested == null ? "Enter unit cost to calculate a suggested price." : `Suggested price: ${money(suggested, item.currency || currency)} (before shipping, taxes and other variable costs).`}</s-text>
          </s-box>;
        }) : <s-paragraph>No eBay inventory imported yet.</s-paragraph>}
      </s-section>
      <s-section heading="AI eBay listing assistant">
        <ai.Form method="post" action="/app/ebay/ai">
          <s-stack direction="block" gap="base">
            <s-text-field label="Product title" name="title" required/>
            <s-text-field label="Verified product details" name="details" multiline/>
            <s-select label="Marketplace" name="marketplace" value="US"><s-option value="US">United States</s-option><s-option value="UK">United Kingdom</s-option><s-option value="DE">Germany</s-option><s-option value="AU">Australia</s-option></s-select>
            <s-button submit variant="primary" loading={ai.state !== "idle"}>Generate listing copy</s-button>
          </s-stack>
        </ai.Form>
        {ai.data?.message && <s-banner tone="critical">{ai.data.message}</s-banner>}
        {ai.data?.content && <s-box border="base" borderRadius="base" padding="base"><s-text>{ai.data.content}</s-text></s-box>}
        <s-paragraph>Requires GROQ_API_KEY on the server. Generated text is a draft and must be checked for accuracy before publishing. AI provider use may incur costs.</s-paragraph>
      </s-section>
    </>}
  </s-page>;
}
export const headers: HeadersFunction = (args) => boundary.headers(args);
