import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Form, useActionData, useLoaderData } from "react-router";
import { authenticate } from "../shopify.server";
import { boundary } from "@shopify/shopify-app-react-router/server";
import prisma from "../db.server";

function keyBytes() {
  const value = process.env.APP_ENCRYPTION_KEY;
  if (!value || !/^[a-f0-9]{64}$/i.test(value)) throw new Error("APP_ENCRYPTION_KEY must be set to a 32-byte hex key before connecting WooCommerce.");
  return Buffer.from(value, "hex");
}
function encrypt(value: string) {
  const iv = randomBytes(12); const cipher = createCipheriv("aes-256-gcm", keyBytes(), iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return `enc:v1:${iv.toString("hex")}:${cipher.getAuthTag().toString("hex")}:${encrypted.toString("hex")}`;
}
function decrypt(value: string) {
  const [, version, iv, tag, data] = value.split(":");
  if (version !== "v1" || !iv || !tag || !data) throw new Error("Stored WooCommerce credentials have an unsupported format.");
  const decipher = createDecipheriv("aes-256-gcm", keyBytes(), Buffer.from(iv, "hex"));
  decipher.setAuthTag(Buffer.from(tag, "hex"));
  return Buffer.concat([decipher.update(Buffer.from(data, "hex")), decipher.final()]).toString("utf8");
}
function normalizeUrl(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:") throw new Error("For security, your WooCommerce store must use HTTPS.");
  url.pathname = url.pathname.replace(/\/$/, ""); url.search = ""; url.hash = "";
  return url.toString().replace(/\/$/, "");
}
async function wooRequest<T>(storeUrl: string, key: string, secret: string, path: string): Promise<T> {
  const url = new URL(`${storeUrl}/wp-json/wc/v3/${path.replace(/^\//, "")}`);
  const authorization = Buffer.from(`${key}:${secret}`).toString("base64");
  const response = await fetch(url, { headers: { Accept: "application/json", Authorization: `Basic ${authorization}` }, signal: AbortSignal.timeout(20000) });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(response.status === 401 || response.status === 403 ? "WooCommerce rejected these API keys. Check that they have Read access." : `WooCommerce API returned ${response.status}: ${body.slice(0, 180)}`);
  }
  return response.json() as Promise<T>;
}
type WooOrder = { id: number; number?: string; status: string; currency: string; total: string; subtotal?: string; total_tax?: string; shipping_total?: string; date_created: string; customer_id?: number; refunds?: Array<{ total: string }> };
type WooProduct = { id: number; name: string; sku?: string; price?: string; stock_quantity?: number | null; status?: string };

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request); const shop = session.shop;
  const connection = await prisma.wooCommerceConnection.findUnique({ where: { shop }, include: { _count: { select: { orders: true, products: true } } } });
  const [orders, products] = connection ? await Promise.all([
    prisma.wooCommerceOrderSnapshot.findMany({ where: { connectionId: connection.id }, orderBy: { createdAtSource: "desc" }, take: 100 }),
    prisma.wooCommerceProductSnapshot.findMany({ where: { connectionId: connection.id }, orderBy: { name: "asc" }, take: 100 }),
  ]) : [[], []];
  const summary = orders.reduce((acc, order) => { if (order.status !== "cancelled" && order.status !== "failed") { acc.orderCount++; acc.gross += order.total; acc.refunds += order.totalRefunded; } return acc; }, { orderCount: 0, gross: 0, refunds: 0 });
  return { connection: connection ? { id: connection.id, storeUrl: connection.storeUrl, status: connection.status, currency: connection.currency, lastSyncedAt: connection.lastSyncedAt, lastError: connection.lastError, counts: connection._count } : null, orders, products, summary };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request); const shop = session.shop; const form = await request.formData();
  const intent = String(form.get("intent") || "");
  if (intent === "connect") {
    try {
      const storeUrl = normalizeUrl(String(form.get("storeUrl") || "").trim());
      const consumerKey = String(form.get("consumerKey") || "").trim(); const consumerSecret = String(form.get("consumerSecret") || "").trim();
      if (!consumerKey.startsWith("ck_") || !consumerSecret.startsWith("cs_")) throw new Error("Enter a WooCommerce REST API consumer key (ck_) and secret (cs_).");
      const store = await wooRequest<{ woocommerce_currency?: string }>(storeUrl, consumerKey, consumerSecret, "system_status");
      await prisma.wooCommerceConnection.upsert({ where: { shop }, create: { shop, storeUrl, consumerKeyEncrypted: encrypt(consumerKey), consumerSecretEncrypted: encrypt(consumerSecret), currency: store.woocommerce_currency || "USD", status: "connected" }, update: { storeUrl, consumerKeyEncrypted: encrypt(consumerKey), consumerSecretEncrypted: encrypt(consumerSecret), currency: store.woocommerce_currency || "USD", status: "connected", lastError: null } });
      return { ok: true, message: "WooCommerce connected. Use Sync store data to import orders and products." };
    } catch (error) { return { ok: false, message: error instanceof Error ? error.message : "Could not connect to WooCommerce." }; }
  }
  if (intent === "sync") {
    const connection = await prisma.wooCommerceConnection.findUnique({ where: { shop } });
    if (!connection) return { ok: false, message: "Connect a WooCommerce store first." };
    try {
      const consumerKey = decrypt(connection.consumerKeyEncrypted), consumerSecret = decrypt(connection.consumerSecretEncrypted);
      let importedOrders = 0, importedProducts = 0;
      for (let page = 1; page <= 5; page++) {
        const batch = await wooRequest<WooOrder[]>(connection.storeUrl, consumerKey, consumerSecret, `orders?per_page=100&page=${page}&orderby=date&order=desc`);
        for (const order of batch) {
          await prisma.wooCommerceOrderSnapshot.upsert({ where: { connectionId_externalId: { connectionId: connection.id, externalId: String(order.id) } }, create: { connectionId: connection.id, externalId: String(order.id), orderNumber: order.number, status: order.status, currency: order.currency || connection.currency || "USD", total: Number(order.total || 0), subtotal: Number(order.subtotal || 0), totalTax: Number(order.total_tax || 0), totalShipping: Number(order.shipping_total || 0), totalRefunded: (order.refunds || []).reduce((n, r) => n + Math.abs(Number(r.total || 0)), 0), createdAtSource: new Date(order.date_created) }, update: { orderNumber: order.number, status: order.status, currency: order.currency || connection.currency || "USD", total: Number(order.total || 0), subtotal: Number(order.subtotal || 0), totalTax: Number(order.total_tax || 0), totalShipping: Number(order.shipping_total || 0), totalRefunded: (order.refunds || []).reduce((n, r) => n + Math.abs(Number(r.total || 0)), 0), createdAtSource: new Date(order.date_created), syncedAt: new Date() } }); importedOrders++;
        }
        if (batch.length < 100) break;
      }
      for (let page = 1; page <= 5; page++) {
        const batch = await wooRequest<WooProduct[]>(connection.storeUrl, consumerKey, consumerSecret, `products?per_page=100&page=${page}&orderby=modified&order=desc`);
        for (const product of batch) {
          await prisma.wooCommerceProductSnapshot.upsert({ where: { connectionId_externalId: { connectionId: connection.id, externalId: String(product.id) } }, create: { connectionId: connection.id, externalId: String(product.id), name: product.name, sku: product.sku || null, price: product.price === "" || product.price == null ? null : Number(product.price), stockQuantity: product.stock_quantity ?? null, status: product.status || null }, update: { name: product.name, sku: product.sku || null, price: product.price === "" || product.price == null ? null : Number(product.price), stockQuantity: product.stock_quantity ?? null, status: product.status || null, syncedAt: new Date() } }); importedProducts++;
        }
        if (batch.length < 100) break;
      }
      await prisma.wooCommerceConnection.update({ where: { id: connection.id }, data: { status: "connected", lastSyncedAt: new Date(), lastError: null } });
      return { ok: true, message: `Sync complete: ${importedOrders} orders and ${importedProducts} products processed (up to 500 of each per sync).` };
    } catch (error) {
      const message = error instanceof Error ? error.message : "WooCommerce sync failed.";
      await prisma.wooCommerceConnection.update({ where: { id: connection.id }, data: { status: "error", lastError: message } });
      return { ok: false, message };
    }
  }
  return { ok: false, message: "Unknown action." };
};

const money = (value: number, currency: string) => { try { return new Intl.NumberFormat("en-US", { style: "currency", currency, maximumFractionDigits: 2 }).format(value); } catch { return `${currency} ${value.toFixed(2)}`; } };
export default function WooCommerceAnalytics() {
  const data = useLoaderData<typeof loader>(); const result = useActionData<typeof action>(); const currency = data.connection?.currency || "USD";
  return <s-page heading="Unified commerce · WooCommerce">
    <s-section>
      <s-banner tone="info" heading="One workspace for multiple sales channels">WooCommerce is being connected to the same Shopify analytics app. This first integration imports real WooCommerce orders and products; shared cross-platform attribution, customer identity matching and combined profit calculations are not yet enabled.</s-banner>
      {result && <s-banner tone={result.ok ? "success" : "critical"}>{result.message}</s-banner>}
      <s-stack direction="inline" gap="base" align="center"><s-badge tone={data.connection?.status === "connected" ? "success" : "warning"}>{data.connection?.status || "Not connected"}</s-badge><s-text>{data.connection?.storeUrl || "No WooCommerce store connected"}</s-text><s-text>Last sync: {data.connection?.lastSyncedAt ? new Date(data.connection.lastSyncedAt).toLocaleString() : "Never"}</s-text></s-stack>
      <Form method="post"><input type="hidden" name="intent" value="connect"/><s-stack direction="block" gap="base"><s-text-field label="WooCommerce store URL" name="storeUrl" type="url" placeholder="https://yourstore.com" required/><s-text-field label="REST API consumer key" name="consumerKey" type="text" required/><s-text-field label="REST API consumer secret" name="consumerSecret" type="password" required/><s-button submit variant="primary">Verify and connect store</s-button></s-stack></Form>
      <s-paragraph>Create a WooCommerce REST API key in WordPress Admin → WooCommerce → Settings → Advanced → REST API. Give it Read permission. Your credentials are encrypted before being saved.</s-paragraph>
      <Form method="post"><input type="hidden" name="intent" value="sync"/><s-button submit disabled={!data.connection}>Sync store data</s-button></Form>
      {data.connection?.lastError && <s-banner tone="critical">{data.connection.lastError}</s-banner>}
    </s-section>
    <s-section heading="WooCommerce performance snapshot"><s-grid gridTemplateColumns="repeat(3,minmax(0,1fr))" gap="base"><s-grid-item><s-text>Orders synced</s-text><s-heading>{data.connection?.counts.orders.toLocaleString() || "0"}</s-heading></s-grid-item><s-grid-item><s-text>Gross order value · latest 100</s-text><s-heading>{money(data.summary.gross, currency)}</s-heading></s-grid-item><s-grid-item><s-text>Refunds · latest 100</s-text><s-heading>{money(data.summary.refunds, currency)}</s-heading></s-grid-item></s-grid><s-text>Products synced: {data.connection?.counts.products.toLocaleString() || "0"}</s-text></s-section>
    <s-section heading="Recent WooCommerce orders">{data.orders.length === 0 ? <s-paragraph>No WooCommerce orders synced yet.</s-paragraph> : <s-table><s-table-header-row><s-table-header>Order</s-table-header><s-table-header>Date</s-table-header><s-table-header>Status</s-table-header><s-table-header>Total</s-table-header><s-table-header>Refunded</s-table-header></s-table-header-row>{data.orders.slice(0, 50).map(order => <s-table-row key={order.id}><s-table-cell>#{order.orderNumber || order.externalId}</s-table-cell><s-table-cell>{new Date(order.createdAtSource).toLocaleDateString()}</s-table-cell><s-table-cell>{order.status}</s-table-cell><s-table-cell>{money(order.total, order.currency)}</s-table-cell><s-table-cell>{money(order.totalRefunded, order.currency)}</s-table-cell></s-table-row>)}</s-table>}</s-section>
    <s-section heading="WooCommerce product catalogue">{data.products.length === 0 ? <s-paragraph>No products synced yet.</s-paragraph> : <s-table><s-table-header-row><s-table-header>Product</s-table-header><s-table-header>SKU</s-table-header><s-table-header>Price</s-table-header><s-table-header>Stock</s-table-header><s-table-header>Status</s-table-header></s-table-header-row>{data.products.map(product => <s-table-row key={product.id}><s-table-cell>{product.name}</s-table-cell><s-table-cell>{product.sku || "—"}</s-table-cell><s-table-cell>{product.price == null ? "—" : money(product.price, currency)}</s-table-cell><s-table-cell>{product.stockQuantity ?? "—"}</s-table-cell><s-table-cell>{product.status || "—"}</s-table-cell></s-table-row>)}</s-table>}</s-section>
  </s-page>;
}
export const headers: HeadersFunction = (args) => boundary.headers(args);
