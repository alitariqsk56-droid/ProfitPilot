import type { ActionFunctionArgs, LoaderFunctionArgs, HeadersFunction } from "react-router";
import { Form, useActionData, useLoaderData } from "react-router";
import { authenticate } from "../shopify.server";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";
import { syncTikTokShop } from "../lib/tiktok-shop.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  const [connection, orderCount, productCount, orders, lines, products, productMetrics, videos, creators, creatives] = await Promise.all([
    prisma.tikTokShopConnection.findUnique({ where: { shop } }),
    prisma.tikTokShopOrder.count({ where: { shop } }),
    prisma.tikTokShopProduct.count({ where: { shop } }),
    prisma.tikTokShopOrder.findMany({ where: { shop }, orderBy: { orderedAt: "desc" }, take: 50 }),
    prisma.tikTokShopOrderLine.findMany({ where: { shop }, orderBy: { orderedAt: "desc" }, take: 5000 }),
    prisma.tikTokShopProduct.findMany({ where: { shop }, orderBy: { title: "asc" }, take: 500 }),
    prisma.tikTokShopProductMetric.findMany({ where: { shop }, orderBy: { metricDate: "desc" }, take: 500 }),
    prisma.tikTokShopVideoMetric.findMany({ where: { shop }, orderBy: { periodDate: "desc" }, take: 100 }),
    prisma.tikTokShopCreatorMetric.findMany({ where: { shop }, orderBy: { attributedGmv: "desc" }, take: 50 }),
    prisma.tikTokAdCreativeDaily.findMany({ where: { shop }, orderBy: { spendDate: "desc" }, take: 50 }),
  ]);
  const currencies = [...new Set(orders.map((o) => o.currency))];
  const totals = currencies.map((currency) => { const rows = orders.filter((o) => o.currency === currency); return { currency, gross: rows.reduce((n,o)=>n+o.grossAmount,0), refunds: rows.reduce((n,o)=>n+o.refundAmount,0), fees: rows.reduce((n,o)=>n+o.platformFee,0), payout: rows.reduce((n,o)=>n+(o.netPayout??0),0) }; });
  const byProduct = new Map<string, { title: string; sku: string; quantity: number; sales: number; refunds: number; cogs: number; commission: number; currency: string; costComplete: boolean }>();
  for (const line of lines) { const key = line.externalProductId || line.productTitle; const row = byProduct.get(key) || { title: line.productTitle, sku: line.sku || "—", quantity: 0, sales: 0, refunds: 0, cogs: 0, commission: 0, currency: line.currency, costComplete: true }; row.quantity += line.quantity; row.sales += line.grossSales; row.refunds += line.refundAmount; row.commission += line.creatorCommission; if (line.unitCost === null) row.costComplete = false; else row.cogs += line.unitCost * line.quantity; byProduct.set(key,row); }
  const productProfit = [...byProduct.values()].map(p=>({...p, profit: p.sales-p.refunds-p.cogs-p.commission})).sort((a,b)=>b.profit-a.profit);
  return { connection, orderCount, productCount, orders, totals, productProfit, productMetrics, videos, creators, creatives };
};
export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const form = await request.formData();
  if (form.get("intent") === "save-product-cost") {
    const productId = String(form.get("productId") || ""); const rawCost = Number(form.get("unitCost"));
    if (!productId || !Number.isFinite(rawCost) || rawCost < 0) return { ok: false, message: "Enter a valid non-negative unit cost." };
    const product = await prisma.tikTokShopProduct.findFirst({ where: { id: productId, shop: session.shop } });
    if (!product) return { ok: false, message: "Product not found for this store." };
    await prisma.tikTokShopProduct.update({ where: { id: product.id }, data: { unitCost: rawCost } });
    if (product.externalProductId) await prisma.tikTokShopOrderLine.updateMany({ where: { shop: session.shop, externalProductId: product.externalProductId }, data: { unitCost: rawCost } });
    return { ok: true, message: `Unit cost saved for ${product.title}. Historical order lines are updated with this current cost; review historical COGS if costs changed over time.` };
  }
  if (form.get("intent") !== "sync-tiktok-shop") return { ok: false, message: "Unknown action." };
  try { const result = await syncTikTokShop(session.shop); return { ok: true, message: `Sync completed: ${result.importedOrders} orders, ${result.importedProducts} products, ${result.productMetricsImported} product metric rows, ${result.affiliateOrdersImported} affiliate orders and ${result.videosImported} video records imported.` }; }
  catch (error) { return { ok: false, message: error instanceof Error ? error.message : "TikTok Shop sync failed." }; }
};
const money = (value: number, currency: string) => new Intl.NumberFormat("en-US", { style: "currency", currency, maximumFractionDigits: 2 }).format(value);
export default function TikTokShopAnalytics() {
  const data = useLoaderData<typeof loader>(); const result = useActionData<typeof action>(); const connected = data.connection?.status === "connected";
  return <s-page heading="TikTok Shop intelligence">
    <s-section>
      <s-banner tone="info" heading="Seller analytics and TikTok Ads are separate">This page uses the TikTok Shop Seller API. Your TikTok Ads connection is managed separately under Ad platform connections.</s-banner>
      {!connected && <s-banner tone="warning" heading="Seller account not connected">Connect an approved TikTok Shop Partner Center app and authorize a seller account. Live data will remain unavailable until TikTok grants the required scopes.</s-banner>}
      <s-stack direction="inline" gap="base" align="center"><s-badge tone={connected?"success":"warning"}>{data.connection?.status || "Not connected"}</s-badge><s-text>{data.connection?.sellerName || "No seller account"}</s-text><s-text>Last sync: {data.connection?.lastSyncedAt ? new Date(data.connection.lastSyncedAt).toLocaleString("en-US") : "Never"}</s-text></s-stack>
      {result && <s-banner tone={result.ok?"success":"critical"}>{result.message}</s-banner>}
      <s-stack direction="inline" gap="base"><s-button href="/auth/tiktok-shop/start" variant="primary">{connected?"Reconnect seller":"Connect TikTok Shop seller"}</s-button><Form method="post"><input type="hidden" name="intent" value="sync-tiktok-shop"/><s-button submit disabled={!connected}>Sync seller data</s-button></Form></s-stack>
      {data.connection?.lastError && <s-banner tone="critical" heading="Last synchronization error">{data.connection.lastError}</s-banner>}
    </s-section>
    <s-section heading="Seller performance">
      <s-grid gridTemplateColumns="repeat(3,minmax(0,1fr))" gap="base"><s-grid-item><s-section heading="Imported orders"><s-heading>{data.orderCount.toLocaleString()}</s-heading></s-section></s-grid-item><s-grid-item><s-section heading="Products"><s-heading>{data.productCount.toLocaleString()}</s-heading></s-section></s-grid-item><s-grid-item><s-section heading="Video records"><s-heading>{data.videos.length.toLocaleString()}</s-heading></s-section></s-grid-item></s-grid>
      {data.totals.length===0?<s-paragraph>No TikTok Shop financial records yet.</s-paragraph>:data.totals.map(t=><s-section key={t.currency} heading={`Financial summary · ${t.currency}`}><s-grid gridTemplateColumns="repeat(4,minmax(0,1fr))" gap="base"><s-grid-item><s-text>Gross sales</s-text><s-heading>{money(t.gross,t.currency)}</s-heading></s-grid-item><s-grid-item><s-text>Refunds</s-text><s-heading>{money(t.refunds,t.currency)}</s-heading></s-grid-item><s-grid-item><s-text>Platform fees</s-text><s-heading>{money(t.fees,t.currency)}</s-heading></s-grid-item><s-grid-item><s-text>Net payouts</s-text><s-heading>{money(t.payout,t.currency)}</s-heading></s-grid-item></s-grid></s-section>)}
    </s-section>
    <s-section heading="Product catalogue and unit costs">
      <s-paragraph>Enter your actual landed unit cost. This value is copied to synced order lines for contribution-profit estimates. If your cost changed over time, historical rows need manual review because a current cost is not proof of past COGS.</s-paragraph>
      {data.products.length===0?<s-paragraph>No products imported yet.</s-paragraph>:<s-table><s-table-header-row><s-table-header>Product</s-table-header><s-table-header>SKU</s-table-header><s-table-header>Price</s-table-header><s-table-header>Unit cost</s-table-header></s-table-header-row>{data.products.map(p=><s-table-row key={p.id}><s-table-cell>{p.title}</s-table-cell><s-table-cell>{p.sku||"—"}</s-table-cell><s-table-cell>{p.price!==null&&p.currency?money(p.price,p.currency):"—"}</s-table-cell><s-table-cell><Form method="post"><input type="hidden" name="intent" value="save-product-cost"/><input type="hidden" name="productId" value={p.id}/><s-stack direction="inline" gap="small"><s-text-field name="unitCost" type="number" min="0" step="0.01" defaultValue={p.unitCost===null?"":String(p.unitCost)} label="Unit cost"/><s-button submit>Save</s-button></s-stack></Form></s-table-cell></s-table-row>)}</s-table>}
    </s-section>
    <s-section heading="Product-level profitability">
      <s-banner tone="warning">This is an estimated product contribution, not a complete accounting profit figure. TikTok seller order data may not include all affiliate commission, shipping, tax, payment-fee and refund adjustments. Missing costs are flagged rather than treated as zero; affiliate commission is only subtracted after its approved data feed is connected.</s-banner><s-paragraph>Profit is calculated from imported line sales less refunds, saved unit cost and recorded creator commission. Missing product costs are clearly flagged; shipping, taxes and other order-level expenses are not silently estimated.</s-paragraph>
      {data.productProfit.length===0?<s-paragraph>Product profitability appears after order-line data syncs.</s-paragraph>:<s-table><s-table-header-row><s-table-header>Product</s-table-header><s-table-header>Units</s-table-header><s-table-header>Sales</s-table-header><s-table-header>COGS</s-table-header><s-table-header>Commission</s-table-header><s-table-header>Estimated contribution</s-table-header></s-table-header-row>{data.productProfit.map((p,i)=><s-table-row key={`${p.title}-${i}`}><s-table-cell>{p.title}<s-text>{p.sku}</s-text></s-table-cell><s-table-cell>{p.quantity}</s-table-cell><s-table-cell>{money(p.sales-p.refunds,p.currency)}</s-table-cell><s-table-cell>{p.costComplete?money(p.cogs,p.currency):"Cost missing"}</s-table-cell><s-table-cell>{money(p.commission,p.currency)}</s-table-cell><s-table-cell>{p.costComplete?money(p.profit,p.currency):"Incomplete"}</s-table-cell></s-table-row>)}</s-table>}
    </s-section>
    <s-section heading="Product traffic and conversion analytics">
      {data.productMetrics.length===0?<s-banner tone="warning">Product traffic funnel metrics require the separate TikTok Shop Analytics scope. Catalogue sync does not automatically grant analytics access.</s-banner>:<s-table><s-table-header-row><s-table-header>Product ID</s-table-header><s-table-header>Impressions</s-table-header><s-table-header>Clicks</s-table-header><s-table-header>Orders</s-table-header><s-table-header>Units</s-table-header><s-table-header>GMV</s-table-header></s-table-header-row>{data.productMetrics.map(m=><s-table-row key={m.id}><s-table-cell>{m.externalProductId}</s-table-cell><s-table-cell>{m.impressions.toLocaleString()}</s-table-cell><s-table-cell>{m.clicks.toLocaleString()}</s-table-cell><s-table-cell>{m.orders.toLocaleString()}</s-table-cell><s-table-cell>{m.unitsSold.toLocaleString()}</s-table-cell><s-table-cell>{money(m.gmv,m.currency)}</s-table-cell></s-table-row>)}</s-table>}
    </s-section>
    <s-section heading="Creator and affiliate performance">
      {data.creators.length===0?<s-banner tone="warning">Creator commission and affiliate analytics require TikTok Shop Affiliate API scopes and approved seller-side access. The data tables are ready, but no verified creator metrics have synced yet.</s-banner>:<s-table><s-table-header-row><s-table-header>Creator</s-table-header><s-table-header>Attributed GMV</s-table-header><s-table-header>Orders</s-table-header><s-table-header>Items</s-table-header><s-table-header>Commission</s-table-header></s-table-header-row>{data.creators.map(c=><s-table-row key={c.id}><s-table-cell>{c.creatorName}</s-table-cell><s-table-cell>{money(c.attributedGmv,c.currency)}</s-table-cell><s-table-cell>{c.orders}</s-table-cell><s-table-cell>{c.itemsSold}</s-table-cell><s-table-cell>{money(c.commission,c.currency)}</s-table-cell></s-table-row>)}</s-table>}
    </s-section>
    <s-section heading="Video and shoppable content performance">
      {data.videos.length===0?<s-banner tone="warning">Video analytics requires the TikTok Shop Analytics permission. TikTok documents these metrics as seller-authorized analytics and, for some endpoints, T-1 data. No demo metrics are shown.</s-banner>:<s-table><s-table-header-row><s-table-header>Video</s-table-header><s-table-header>Views</s-table-header><s-table-header>Product clicks</s-table-header><s-table-header>Orders</s-table-header><s-table-header>Attributed GMV</s-table-header></s-table-header-row>{data.videos.map(v=><s-table-row key={v.id}><s-table-cell>{v.title||v.videoId}</s-table-cell><s-table-cell>{v.views.toLocaleString()}</s-table-cell><s-table-cell>{v.productClicks.toLocaleString()}</s-table-cell><s-table-cell>{v.orders.toLocaleString()}</s-table-cell><s-table-cell>{money(v.gmv,v.currency)}</s-table-cell></s-table-row>)}</s-table>}
    </s-section>
    <s-section heading="TikTok Ads creative analytics">
      {data.creatives.length===0?<s-banner tone="info">The ad-level creative data store is added, but ad creative ingestion still requires an approved TikTok for Business Ads API connection and advertiser-level creative reporting scopes. Campaign spend alone is not presented as creative-level performance.</s-banner>:<s-table><s-table-header-row><s-table-header>Creative</s-table-header><s-table-header>Spend</s-table-header><s-table-header>Impressions</s-table-header><s-table-header>Clicks</s-table-header><s-table-header>Conversions</s-table-header></s-table-header-row>{data.creatives.map(c=><s-table-row key={c.id}><s-table-cell>{c.creativeName||c.adId}</s-table-cell><s-table-cell>{money(c.spend,c.currency)}</s-table-cell><s-table-cell>{c.impressions.toLocaleString()}</s-table-cell><s-table-cell>{c.clicks.toLocaleString()}</s-table-cell><s-table-cell>{c.conversions.toLocaleString()}</s-table-cell></s-table-row>)}</s-table>}
    </s-section>
    <s-section heading="Recent orders">{data.orders.length===0?<s-paragraph>Order records appear after seller authorization and synchronization.</s-paragraph>:<s-table><s-table-header-row><s-table-header>Order ID</s-table-header><s-table-header>Status</s-table-header><s-table-header>Gross</s-table-header><s-table-header>Refunds</s-table-header><s-table-header>Creator</s-table-header><s-table-header>Date</s-table-header></s-table-header-row>{data.orders.map(o=><s-table-row key={o.externalOrderId}><s-table-cell>{o.externalOrderId}</s-table-cell><s-table-cell>{o.orderStatus}</s-table-cell><s-table-cell>{money(o.grossAmount,o.currency)}</s-table-cell><s-table-cell>{money(o.refundAmount,o.currency)}</s-table-cell><s-table-cell>{o.creatorName||"Unknown"}</s-table-cell><s-table-cell>{new Date(o.orderedAt).toLocaleDateString("en-US")}</s-table-cell></s-table-row>)}</s-table>}</s-section>
    <s-section slot="aside" heading="Connection requirements"><s-unordered-list><s-list-item>Seller authorization and Order Information scope</s-list-item><s-list-item>Product Basic scope for catalogue synchronization</s-list-item><s-list-item>TikTok Shop Analytics scope for product and video metrics</s-list-item><s-list-item>Affiliate Seller API permissions for creator commissions</s-list-item><s-list-item>Separate TikTok for Business advertiser authorization for ad creative data</s-list-item></s-unordered-list><s-paragraph>Configure credentials in server environment variables. Never put TikTok app secrets or access tokens in browser code.</s-paragraph></s-section>
  </s-page>;
}
export const headers: HeadersFunction = (args) => boundary.headers(args);
