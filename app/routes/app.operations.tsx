import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useLoaderData } from "react-router";
import { authenticate } from "../shopify.server";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";

const channels = ["Shopify", "WooCommerce", "eBay"] as const;
const clean = (v: FormDataEntryValue | null) => String(v ?? "").trim();
const numeric = (v: FormDataEntryValue | null, label: string) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${label} must be a valid non-negative number.`);
  return n;
};

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  const since = new Date(Date.now() - 30 * 86400000);
  const [suppliers, purchaseOrders, settlements, adjustments, competitorPrices, woo, ebay, expenses] = await Promise.all([
    prisma.supplier.findMany({ where: { shop }, orderBy: { updatedAt: "desc" }, take: 50 }),
    prisma.purchaseOrder.findMany({ where: { shop }, include: { supplier: true }, orderBy: { createdAt: "desc" }, take: 50 }),
    prisma.settlementRecord.findMany({ where: { shop }, orderBy: { settlementDate: "desc" }, take: 100 }),
    prisma.inventoryAdjustment.findMany({ where: { shop }, orderBy: { createdAt: "desc" }, take: 50 }),
    prisma.competitorPriceObservation.findMany({ where: { shop }, orderBy: { observedAt: "desc" }, take: 50 }),
    prisma.wooCommerceConnection.findUnique({ where: { shop }, include: { orders: { where: { createdAtSource: { gte: since } }, take: 1000 }, products: { take: 500 } } }),
    prisma.ebayConnection.findUnique({ where: { shop }, include: { orders: { where: { createdAtSource: { gte: since } }, take: 1000 }, listings: { take: 500 }, financeTransactions: { where: { transactionDate: { gte: since } }, take: 2000 } } }),
    prisma.expense.aggregate({ where: { shop, incurredAt: { gte: since } }, _sum: { amount: true }, _count: true }),
  ]);
  const wooOrders = (woo?.orders || []).filter(o => !["cancelled", "failed"].includes(o.status.toLowerCase()));
  const ebayOrders = (ebay?.orders || []).filter(o => !/CANCELLED|INCOMPLETE/i.test(o.orderStatus));
  const wooRevenue = wooOrders.reduce((n, o) => n + o.total, 0);
  const wooRefunds = wooOrders.reduce((n, o) => n + o.totalRefunded, 0);
  const ebayRevenue = ebayOrders.reduce((n, o) => n + o.total, 0);
  const ebayRefunds = ebayOrders.reduce((n, o) => n + o.refunded, 0);
  const lowWooStock = (woo?.products || []).filter(p => p.stockQuantity != null && p.stockQuantity <= 5 && p.status === "publish");
  const lowEbayStock = (ebay?.listings || []).filter(p => p.quantity != null && p.quantity <= 5 && p.listingStatus !== "ended");
  const pendingSettlements = settlements.filter(s => Math.abs(s.expectedAmount - s.receivedAmount) > 0.01 || s.status !== "matched").length;
  const payoutVarianceByCurrency = settlements.reduce((acc, s) => { if (Math.abs(s.expectedAmount - s.receivedAmount) > 0.01) acc[s.currency] = (acc[s.currency] || 0) + Math.abs(s.expectedAmount - s.receivedAmount); return acc; }, {} as Record<string, number>);
  const alerts = [
    ...lowWooStock.slice(0, 8).map(p => ({ level: "warning", title: `Low WooCommerce stock: ${p.name}`, detail: `${p.stockQuantity} units remaining${p.sku ? ` · SKU ${p.sku}` : ""}.` })),
    ...lowEbayStock.slice(0, 8).map(p => ({ level: "warning", title: `Low eBay stock: ${p.title || p.sku}`, detail: `${p.quantity} units remaining · SKU ${p.sku}.` })),
    ...(pendingSettlements ? [{ level: "critical", title: `${pendingSettlements} payout records need review`, detail: `Recorded differences by currency: ${Object.entries(payoutVarianceByCurrency).map(([currency, amount]) => `${currency} ${amount.toFixed(2)}`).join(", ") || "some records need review"}. Review each settlement separately.` }] : []),
    ...((wooRefunds + ebayRefunds) > (wooRevenue + ebayRevenue) * 0.12 && wooRevenue + ebayRevenue > 0 ? [{ level: "warning", title: "Elevated recorded refund ratio", detail: "WooCommerce and eBay imported refunds exceed 12% of their combined gross order value in the last 30 days." }] : []),
  ];
  const dailyRevenue = (wooRevenue + ebayRevenue) / 30;
  return {
    shop, suppliers, purchaseOrders, settlements, adjustments, competitorPrices, alerts,
    channels: {
      shopify: { connected: true, label: "Shopify", note: "Native Shopify dashboard remains available." },
      woo: { connected: Boolean(woo), orders: wooOrders.length, products: woo?.products.length || 0, revenue: wooRevenue, refunds: wooRefunds, currency: woo?.currency || "USD", lastSyncedAt: woo?.lastSyncedAt || null },
      ebay: { connected: Boolean(ebay), orders: ebayOrders.length, listings: ebay?.listings.length || 0, revenue: ebayRevenue, refunds: ebayRefunds, currency: ebay?.currency || "USD", lastSyncedAt: ebay?.lastSyncedAt || null },
    },
    inventory: { lowWooStock, lowEbayStock },
    cashFlow: { knownExpenses30d: expenses._sum.amount || 0, expenseCount: expenses._count, dailyImportedGross: dailyRevenue, simple30DayGrossForecast: dailyRevenue * 30 },
    settlementSummary: { count: settlements.length, pending: pendingSettlements },
    supplierSpend: purchaseOrders.reduce((n, p) => n + p.subtotal + p.freight + p.duties + p.otherCosts, 0),
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  const form = await request.formData();
  const intent = clean(form.get("intent"));
  try {
    if (intent === "supplier") {
      const name = clean(form.get("name"));
      if (!name) throw new Error("Supplier name is required.");
      await prisma.supplier.upsert({ where: { shop_name: { shop, name } }, create: { shop, name, email: clean(form.get("email")) || null, currency: clean(form.get("currency")) || "USD", notes: clean(form.get("notes")) || null }, update: { email: clean(form.get("email")) || null, currency: clean(form.get("currency")) || "USD", notes: clean(form.get("notes")) || null } });
      return { ok: true, message: "Supplier saved." };
    }
    if (intent === "purchase-order") {
      const supplierId = clean(form.get("supplierId"));
      const reference = clean(form.get("reference"));
      if (!supplierId || !reference) throw new Error("Choose a supplier and enter a purchase-order reference.");
      const supplier = await prisma.supplier.findFirst({ where: { id: supplierId, shop } });
      if (!supplier) throw new Error("Supplier not found in this workspace.");
      await prisma.purchaseOrder.create({ data: { shop, supplierId, reference, currency: clean(form.get("currency")) || supplier.currency, subtotal: numeric(form.get("subtotal"), "Subtotal"), freight: numeric(form.get("freight"), "Freight"), duties: numeric(form.get("duties"), "Duties"), otherCosts: numeric(form.get("otherCosts"), "Other costs"), status: "draft", expectedAt: clean(form.get("expectedAt")) ? new Date(clean(form.get("expectedAt"))) : null, notes: clean(form.get("notes")) || null } });
      return { ok: true, message: "Purchase order saved as a draft. No supplier order was transmitted." };
    }
    if (intent === "settlement") {
      const channel = clean(form.get("channel")); const externalRef = clean(form.get("externalRef")); const currency = clean(form.get("currency")) || "USD";
      if (!(channels as readonly string[]).includes(channel) || !externalRef) throw new Error("Choose a supported channel and enter a settlement reference.");
      const expectedAmount = numeric(form.get("expectedAmount"), "Expected payout"); const receivedAmount = numeric(form.get("receivedAmount"), "Received payout");
      await prisma.settlementRecord.upsert({ where: { shop_channel_externalRef: { shop, channel, externalRef } }, create: { shop, channel, externalRef, currency, expectedAmount, receivedAmount, settlementDate: clean(form.get("settlementDate")) ? new Date(clean(form.get("settlementDate"))) : new Date(), status: Math.abs(expectedAmount - receivedAmount) <= 0.01 ? "matched" : "needs_review", notes: clean(form.get("notes")) || null }, update: { currency, expectedAmount, receivedAmount, settlementDate: clean(form.get("settlementDate")) ? new Date(clean(form.get("settlementDate"))) : new Date(), status: Math.abs(expectedAmount - receivedAmount) <= 0.01 ? "matched" : "needs_review", notes: clean(form.get("notes")) || null } });
      return { ok: true, message: "Settlement recorded and compared. This is a manual reconciliation record, not an automatic bank feed." };
    }
    if (intent === "inventory-adjustment") {
      const channel = clean(form.get("channel")); const sku = clean(form.get("sku")); const reason = clean(form.get("reason"));
      if (!(channels as readonly string[]).includes(channel) || !sku || !reason) throw new Error("Choose a channel and enter SKU and reason.");
      const rawQty = Number(form.get("quantity")); if (!Number.isInteger(rawQty) || rawQty === 0) throw new Error("Adjustment quantity must be a non-zero whole number.");
      await prisma.inventoryAdjustment.create({ data: { shop, channel, sku, quantity: rawQty, reason, reference: clean(form.get("reference")) || null } });
      return { ok: true, message: "Inventory adjustment logged. It does not change stock at the connected marketplace yet." };
    }
    if (intent === "competitor-price") {
      const sku = clean(form.get("sku")); const competitorName = clean(form.get("competitorName")); const currency = clean(form.get("currency")) || "USD";
      if (!sku || !competitorName) throw new Error("SKU and competitor name are required.");
      const productUrl = clean(form.get("productUrl")); if (productUrl && !/^https:\/\//i.test(productUrl)) throw new Error("Competitor URL must use HTTPS.");
      await prisma.competitorPriceObservation.create({ data: { shop, sku, competitorName, productUrl: productUrl || null, observedPrice: numeric(form.get("observedPrice"), "Competitor price"), currency } });
      return { ok: true, message: "Competitor price observation saved. Prices are manually entered; automatic monitoring is not enabled." };
    }
    return { ok: false, message: "Unknown action." };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "Could not save this record." };
  }
};

const money = (n: number, c = "USD") => { try { return new Intl.NumberFormat("en-US", { style: "currency", currency: c, maximumFractionDigits: 2 }).format(n); } catch { return `${c} ${n.toFixed(2)}`; } };
const date = (d: Date | string | null) => d ? new Date(d).toLocaleDateString() : "Not synced";

export default function BusinessOperationsCenter() {
  const d = useLoaderData<typeof loader>();
  const result = useActionData<typeof action>();
  return <s-page heading="Business operations center">
    <s-section>
      <s-banner tone="info" heading="One control center for Shopify, WooCommerce and eBay">Operations tools are being added alongside your existing analytics. TikTok Shop is hidden. Financial values remain grouped by their source currencies; do not add different currencies together.</s-banner>
      {result && <s-banner tone={result.ok ? "success" : "critical"}>{result.message}</s-banner>}
      <s-stack direction="inline" gap="base"><s-badge tone="success">Shopify workspace</s-badge><s-badge tone={d.channels.woo.connected ? "success" : "warning"}>WooCommerce {d.channels.woo.connected ? "connected" : "not connected"}</s-badge><s-badge tone={d.channels.ebay.connected ? "success" : "warning"}>eBay {d.channels.ebay.connected ? "connected" : "not connected"}</s-badge></s-stack>
    </s-section>
    <s-grid gridTemplateColumns="repeat(2,minmax(0,1fr))" gap="base">
      <s-grid-item><s-section heading="Payouts needing review"><s-heading>{d.settlementSummary.pending}</s-heading><s-text color="subdued">Manual settlement records with differences or review status</s-text></s-section></s-grid-item>
      <s-grid-item><s-section heading="Low-stock products"><s-heading>{d.inventory.lowWooStock.length + d.inventory.lowEbayStock.length}</s-heading><s-text color="subdued">WooCommerce and eBay imported listings at 5 units or less</s-text></s-section></s-grid-item>
      <s-grid-item><s-section heading="Draft purchase orders"><s-heading>{d.purchaseOrders.filter(p => p.status === "draft").length}</s-heading><s-text color="subdued">Supplier purchasing records not yet sent</s-text></s-section></s-grid-item>
      <s-grid-item><s-section heading="Known expenses · 30 days"><s-heading>{money(d.cashFlow.knownExpenses30d)}</s-heading><s-text color="subdued">{d.cashFlow.expenseCount} recorded expense entries</s-text></s-section></s-grid-item>
    </s-grid>
    <s-section heading="Business Control Tower · rule-based alerts">
      {d.alerts.length ? d.alerts.map((a, i) => <s-banner key={`${a.title}-${i}`} tone={a.level === "critical" ? "critical" : "warning"} heading={a.title}>{a.detail}</s-banner>) : <s-banner tone="success" heading="No configured operational alerts">No low-stock or payout mismatch signals were found in the imported data and manual records currently available. This is not an AI-generated audit.</s-banner>}
      <s-paragraph>These alerts use imported snapshots and saved records. Automated AI diagnosis, action execution and background hourly report generation are not enabled by this module.</s-paragraph>
    </s-section>
    <s-section heading="Channel operations snapshot">
      <s-table><s-table-header-row><s-table-header>Channel</s-table-header><s-table-header>Orders · 30 days</s-table-header><s-table-header>Gross order value</s-table-header><s-table-header>Refunds</s-table-header><s-table-header>Inventory</s-table-header><s-table-header>Last sync</s-table-header></s-table-header-row>
        <s-table-row><s-table-cell>Shopify</s-table-cell><s-table-cell>Open profit dashboard</s-table-cell><s-table-cell>See Shopify dashboard</s-table-cell><s-table-cell>See refund reconciliation</s-table-cell><s-table-cell>Product catalogue</s-table-cell><s-table-cell>Live on page load</s-table-cell></s-table-row>
        <s-table-row><s-table-cell>WooCommerce</s-table-cell><s-table-cell>{d.channels.woo.orders}</s-table-cell><s-table-cell>{money(d.channels.woo.revenue, d.channels.woo.currency)}</s-table-cell><s-table-cell>{money(d.channels.woo.refunds, d.channels.woo.currency)}</s-table-cell><s-table-cell>{d.channels.woo.products} products</s-table-cell><s-table-cell>{date(d.channels.woo.lastSyncedAt)}</s-table-cell></s-table-row>
        <s-table-row><s-table-cell>eBay</s-table-cell><s-table-cell>{d.channels.ebay.orders}</s-table-cell><s-table-cell>{money(d.channels.ebay.revenue, d.channels.ebay.currency)}</s-table-cell><s-table-cell>{money(d.channels.ebay.refunds, d.channels.ebay.currency)}</s-table-cell><s-table-cell>{d.channels.ebay.listings} listings</s-table-cell><s-table-cell>{date(d.channels.ebay.lastSyncedAt)}</s-table-cell></s-table-row>
      </s-table>
      <s-paragraph>WooCommerce and eBay values are based on imported records from the last 30 days. Shopify metrics remain in the existing Profit Dashboard. Currency totals are not combined.</s-paragraph>
      <s-stack direction="inline" gap="base"><s-button href="/app/commerce-profit">Unified channel contribution</s-button><s-button href="/app/woocommerce">WooCommerce connection</s-button><s-button href="/app/ebay">eBay operations</s-button></s-stack>
    </s-section>
    <s-section heading="Inventory control and low-stock watch">
      <s-paragraph>Current stock alerts are read-only snapshots. Adjustments entered here create an audit note and do not write quantities back to marketplaces.</s-paragraph>
      {d.inventory.lowWooStock.length + d.inventory.lowEbayStock.length === 0 ? <s-text color="subdued">No low-stock items in the imported WooCommerce/eBay snapshots.</s-text> : <s-table><s-table-header-row><s-table-header>Channel</s-table-header><s-table-header>Product</s-table-header><s-table-header>SKU</s-table-header><s-table-header>Units</s-table-header></s-table-header-row>
        {d.inventory.lowWooStock.map(p => <s-table-row key={`woo-${p.id}`}><s-table-cell>WooCommerce</s-table-cell><s-table-cell>{p.name}</s-table-cell><s-table-cell>{p.sku || "—"}</s-table-cell><s-table-cell>{p.stockQuantity}</s-table-cell></s-table-row>)}
        {d.inventory.lowEbayStock.map(p => <s-table-row key={`ebay-${p.id}`}><s-table-cell>eBay</s-table-cell><s-table-cell>{p.title || "Untitled listing"}</s-table-cell><s-table-cell>{p.sku}</s-table-cell><s-table-cell>{p.quantity}</s-table-cell></s-table-row>)}
      </s-table>}
      <Form method="post"><input type="hidden" name="intent" value="inventory-adjustment"/><s-stack direction="inline" gap="base"><s-select label="Channel" name="channel"><s-option value="Shopify">Shopify</s-option><s-option value="WooCommerce">WooCommerce</s-option><s-option value="eBay">eBay</s-option></s-select><s-text-field label="SKU" name="sku" required/><s-number-field label="Adjustment (+/- units)" name="quantity" required/><s-text-field label="Reason" name="reason" required/><s-text-field label="Reference" name="reference"/><s-button submit>Log adjustment</s-button></s-stack></Form>
    </s-section>
    <s-section heading="Supplier and landed-cost management">
      <s-paragraph>Record supplier contacts and purchase orders. Landed cost is calculated from merchandise, freight, duties and other entered costs; per-SKU allocation and automatic inventory receipt are not yet enabled.</s-paragraph>
      <Form method="post"><input type="hidden" name="intent" value="supplier"/><s-stack direction="inline" gap="base"><s-text-field label="Supplier name" name="name" required/><s-email-field label="Email" name="email"/><s-select label="Currency" name="currency"><s-option value="USD">USD</s-option><s-option value="GBP">GBP</s-option><s-option value="EUR">EUR</s-option><s-option value="PKR">PKR</s-option><s-option value="CAD">CAD</s-option><s-option value="AUD">AUD</s-option></s-select><s-text-field label="Notes" name="notes"/><s-button submit>Save supplier</s-button></s-stack></Form>
      {d.suppliers.length > 0 && <Form method="post"><input type="hidden" name="intent" value="purchase-order"/><s-stack direction="inline" gap="base"><s-select label="Supplier" name="supplierId" required>{d.suppliers.map(s => <s-option key={s.id} value={s.id}>{s.name}</s-option>)}</s-select><s-text-field label="PO reference" name="reference" required/><s-select label="Currency" name="currency"><s-option value="USD">USD</s-option><s-option value="GBP">GBP</s-option><s-option value="EUR">EUR</s-option><s-option value="PKR">PKR</s-option></s-select><s-number-field label="Merchandise subtotal" name="subtotal" min={0}/><s-number-field label="Freight" name="freight" min={0}/><s-number-field label="Duties" name="duties" min={0}/><s-number-field label="Other costs" name="otherCosts" min={0}/><s-date-field label="Expected delivery" name="expectedAt"/><s-button submit>Create draft PO</s-button></s-stack></Form>}
      {d.purchaseOrders.length > 0 && <s-table><s-table-header-row><s-table-header>Reference</s-table-header><s-table-header>Supplier</s-table-header><s-table-header>Status</s-table-header><s-table-header>Landed total</s-table-header><s-table-header>Expected</s-table-header></s-table-header-row>{d.purchaseOrders.map(p => <s-table-row key={p.id}><s-table-cell>{p.reference}</s-table-cell><s-table-cell>{p.supplier.name}</s-table-cell><s-table-cell>{p.status}</s-table-cell><s-table-cell>{money(p.subtotal + p.freight + p.duties + p.otherCosts, p.currency)}</s-table-cell><s-table-cell>{date(p.expectedAt)}</s-table-cell></s-table-row>)}</s-table>}
    </s-section>
    <s-section heading="Marketplace payout reconciliation">
      <s-paragraph>Enter a marketplace settlement and the matching bank deposit. The app flags differences; bank feeds and automatic marketplace settlement imports are not connected in this release.</s-paragraph>
      <Form method="post"><input type="hidden" name="intent" value="settlement"/><s-stack direction="inline" gap="base"><s-select label="Channel" name="channel"><s-option value="Shopify">Shopify</s-option><s-option value="WooCommerce">WooCommerce</s-option><s-option value="eBay">eBay</s-option></s-select><s-text-field label="Settlement reference" name="externalRef" required/><s-select label="Currency" name="currency"><s-option value="USD">USD</s-option><s-option value="GBP">GBP</s-option><s-option value="EUR">EUR</s-option><s-option value="PKR">PKR</s-option><s-option value="CAD">CAD</s-option><s-option value="AUD">AUD</s-option></s-select><s-number-field label="Expected payout" name="expectedAmount" min={0} required/><s-number-field label="Bank received" name="receivedAmount" min={0} required/><s-date-field label="Settlement date" name="settlementDate"/><s-text-field label="Notes" name="notes"/><s-button submit>Compare payout</s-button></s-stack></Form>
      {d.settlements.length > 0 && <s-table><s-table-header-row><s-table-header>Channel / reference</s-table-header><s-table-header>Date</s-table-header><s-table-header>Expected</s-table-header><s-table-header>Received</s-table-header><s-table-header>Difference</s-table-header><s-table-header>Status</s-table-header></s-table-header-row>{d.settlements.map(s => <s-table-row key={s.id}><s-table-cell>{s.channel} · {s.externalRef}</s-table-cell><s-table-cell>{date(s.settlementDate)}</s-table-cell><s-table-cell>{money(s.expectedAmount, s.currency)}</s-table-cell><s-table-cell>{money(s.receivedAmount, s.currency)}</s-table-cell><s-table-cell>{money(s.expectedAmount - s.receivedAmount, s.currency)}</s-table-cell><s-table-cell>{s.status}</s-table-cell></s-table-row>)}</s-table>}
    </s-section>
    <s-section heading="Competitor price intelligence">
      <s-paragraph>Track competitor observations and compare them with your own product pricing. Price collection is manual; automated competitor scraping or marketplace monitoring is not enabled.</s-paragraph>
      <Form method="post"><input type="hidden" name="intent" value="competitor-price"/><s-stack direction="inline" gap="base"><s-text-field label="Your SKU" name="sku" required/><s-text-field label="Competitor" name="competitorName" required/><s-text-field label="Product URL (HTTPS)" name="productUrl" type="url"/><s-number-field label="Observed price" name="observedPrice" min={0} required/><s-select label="Currency" name="currency"><s-option value="USD">USD</s-option><s-option value="GBP">GBP</s-option><s-option value="EUR">EUR</s-option><s-option value="PKR">PKR</s-option></s-select><s-button submit>Save observation</s-button></s-stack></Form>
      {d.competitorPrices.length > 0 && <s-table><s-table-header-row><s-table-header>SKU</s-table-header><s-table-header>Competitor</s-table-header><s-table-header>Price</s-table-header><s-table-header>Observed</s-table-header></s-table-header-row>{d.competitorPrices.map(p => <s-table-row key={p.id}><s-table-cell>{p.sku}</s-table-cell><s-table-cell>{p.productUrl ? <a href={p.productUrl} target="_blank" rel="noreferrer">{p.competitorName}</a> : p.competitorName}</s-table-cell><s-table-cell>{money(p.observedPrice, p.currency)}</s-table-cell><s-table-cell>{date(p.observedAt)}</s-table-cell></s-table-row>)}</s-table>}
    </s-section>
    <s-section heading="Cash-flow planning and product lifecycle">
      <s-banner tone="warning" heading="Directional estimate only">Imported WooCommerce and eBay gross order value averages {money(d.cashFlow.dailyImportedGross)} per day over the last 30 days. A simple 30-day run-rate is {money(d.cashFlow.simple30DayGrossForecast)} before COGS, fees, tax, refunds, ad spend, settlement timing and currency conversion. This is not a cash balance or cash-flow forecast.</s-banner>
      <s-paragraph>Returns intelligence is currently based on imported refund totals. Advanced return-reason classification, resellable-stock tracking, product lifecycle cohorts and automated supplier recommendations require richer line-level channel data.</s-paragraph>
      <s-stack direction="inline" gap="base"><s-button href="/app/commerce-profit">Product and channel contribution</s-button><s-button href="/app/products">Product profitability</s-button><s-button href="/app/expenses">Expense manager</s-button><s-button href="/app/insights">AI profit manager</s-button></s-stack>
    </s-section>
  </s-page>;
}

export const headers: HeadersFunction = (args) => boundary.headers(args);
