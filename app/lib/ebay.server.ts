import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import prisma from "../db.server";

const DEFAULT_SCOPES = [
  "https://api.ebay.com/oauth/api_scope/sell.fulfillment.readonly",
  "https://api.ebay.com/oauth/api_scope/sell.inventory",
  "https://api.ebay.com/oauth/api_scope/sell.finances",
  "https://api.ebay.com/oauth/api_scope/commerce.identity.readonly",
].join(" ");

function encryptionKey() {
  const value = process.env.APP_ENCRYPTION_KEY;
  if (!value || !/^[a-f0-9]{64}$/i.test(value)) throw new Error("APP_ENCRYPTION_KEY must be a 32-byte hex key before connecting eBay.");
  return Buffer.from(value, "hex");
}
export function encryptEbaySecret(value: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return `enc:v1:${iv.toString("hex")}:${cipher.getAuthTag().toString("hex")}:${encrypted.toString("hex")}`;
}
function decryptEbaySecret(value: string) {
  const [, version, iv, tag, data] = value.split(":");
  if (version !== "v1" || !iv || !tag || !data) throw new Error("Stored eBay credentials have an unsupported format.");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(iv, "hex"));
  decipher.setAuthTag(Buffer.from(tag, "hex"));
  return Buffer.concat([decipher.update(Buffer.from(data, "hex")), decipher.final()]).toString("utf8");
}
export const ebayEnvironment = () => process.env.EBAY_ENVIRONMENT === "sandbox" ? "sandbox" : "production";
const apiBase = (environment: string) => environment === "sandbox" ? "https://api.sandbox.ebay.com" : "https://api.ebay.com";
const authBase = (environment: string) => environment === "sandbox" ? "https://auth.sandbox.ebay.com" : "https://auth.ebay.com";
// The Finances API uses the apiz host, unlike Fulfillment and Inventory APIs.
const financeApiBase = (environment: string) => environment === "sandbox" ? "https://apiz.sandbox.ebay.com" : "https://apiz.ebay.com";
function requiredEnv(name: string) { const value = process.env[name]; if (!value) throw new Error(`${name} is not configured.`); return value; }
export function ebayAuthorizationUrl(state: string) {
  const environment = ebayEnvironment();
  const params = new URLSearchParams({ client_id: requiredEnv("EBAY_CLIENT_ID"), response_type: "code", redirect_uri: requiredEnv("EBAY_REDIRECT_URI"), scope: process.env.EBAY_SCOPES || DEFAULT_SCOPES, state });
  return `${authBase(environment)}/oauth2/authorize?${params.toString()}`;
}
async function tokenRequest(body: URLSearchParams, environment = ebayEnvironment()) {
  const credentials = Buffer.from(`${requiredEnv("EBAY_CLIENT_ID")}:${requiredEnv("EBAY_CLIENT_SECRET")}`).toString("base64");
  const response = await fetch(`${apiBase(environment)}/identity/v1/oauth2/token`, { method: "POST", headers: { Authorization: `Basic ${credentials}`, "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" }, body, signal: AbortSignal.timeout(20000) });
  const json = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) throw new Error(`eBay token exchange failed (${response.status}): ${String(json.error_description || json.error || "Unknown OAuth error")}`);
  return json;
}
export async function exchangeEbayCode(code: string) {
  const data = await tokenRequest(new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: requiredEnv("EBAY_REDIRECT_URI") }));
  return { accessToken: String(data.access_token || ""), refreshToken: String(data.refresh_token || ""), expiresIn: Number(data.expires_in || 7200), refreshExpiresIn: Number(data.refresh_token_expires_in || 0), scope: String(data.scope || "") };
}
async function refreshEbayAccessToken(connection: { id: string; refreshTokenEncrypted: string; environment: string }) {
  const refreshToken = decryptEbaySecret(connection.refreshTokenEncrypted);
  const data = await tokenRequest(new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, scope: process.env.EBAY_SCOPES || DEFAULT_SCOPES }), connection.environment);
  const accessToken = String(data.access_token || "");
  if (!accessToken) throw new Error("eBay did not return a refreshed access token.");
  await prisma.ebayConnection.update({ where: { id: connection.id }, data: { accessTokenEncrypted: encryptEbaySecret(accessToken), accessTokenExpiresAt: new Date(Date.now() + Number(data.expires_in || 7200) * 1000), status: "connected", lastError: null } });
  return accessToken;
}
async function accessToken(connection: { id: string; accessTokenEncrypted: string; refreshTokenEncrypted: string; accessTokenExpiresAt: Date | null; environment: string }) {
  if (connection.accessTokenExpiresAt && connection.accessTokenExpiresAt.getTime() > Date.now() + 60_000) return decryptEbaySecret(connection.accessTokenEncrypted);
  return refreshEbayAccessToken(connection);
}
async function ebayGet<T>(connection: Parameters<typeof accessToken>[0], path: string) {
  const token = await accessToken(connection);
  const response = await fetch(`${apiBase(connection.environment)}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "Content-Language": "en-US" }, signal: AbortSignal.timeout(25000) });
  if (response.status === 401) throw new Error("eBay authorization expired or lacks the required API scope. Reconnect the eBay account.");
  if (response.status === 204) return {} as T;
  if (!response.ok) { const body = await response.text().catch(() => ""); throw new Error(`eBay API returned ${response.status}: ${body.slice(0, 220)}`); }
  return response.json() as Promise<T>;
}
async function ebayFinanceGet<T>(connection: Parameters<typeof accessToken>[0], path: string) {
  const token = await accessToken(connection);
  const response = await fetch(`${financeApiBase(connection.environment)}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "Content-Language": "en-US", "X-EBAY-C-MARKETPLACE-ID": process.env.EBAY_MARKETPLACE_ID || "EBAY_US" }, signal: AbortSignal.timeout(25000) });
  if (response.status === 401) throw new Error("eBay Finances authorization expired or lacks the sell.finances scope. Reconnect the eBay account.");
  if (response.status === 204) return {} as T;
  if (!response.ok) { const body = await response.text().catch(() => ""); throw new Error(`eBay Finances API returned ${response.status}: ${body.slice(0, 220)}`); }
  return response.json() as Promise<T>;
}
const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const dateOrNow = (v: unknown) => { const d = new Date(String(v || "")); return Number.isNaN(d.getTime()) ? new Date() : d; };
export async function syncEbayData(shop: string) {
  const connection = await prisma.ebayConnection.findUnique({ where: { shop } });
  if (!connection) throw new Error("Connect an eBay seller account first.");
  let ordersProcessed = 0, listingsProcessed = 0, financeProcessed = 0, payoutsProcessed = 0;
  try {
    const credentials = { id: connection.id, accessTokenEncrypted: connection.accessTokenEncrypted, refreshTokenEncrypted: connection.refreshTokenEncrypted, accessTokenExpiresAt: connection.accessTokenExpiresAt, environment: connection.environment };
    for (let offset = 0; offset < 500; offset += 100) {
      const page = await ebayGet<{ orders?: Array<Record<string, any>>; total?: number }>(credentials, `/sell/fulfillment/v1/order?limit=100&offset=${offset}&filter=creationdate:%5B${encodeURIComponent(new Date(Date.now() - 90 * 86400000).toISOString())}..%5D`);
      const orders = page.orders || [];
      for (const order of orders) {
        const total = order.pricingSummary?.total || {};
        const subtotal = order.pricingSummary?.priceSubtotal || {};
        const shipping = order.pricingSummary?.deliveryCost || {};
        const tax = order.pricingSummary?.totalTax || {};
        const refunds = Array.isArray(order.refunds) ? order.refunds.reduce((sum: number, r: any) => sum + num(r.refundAmount?.value), 0) : 0;
        const currency = String(total.currency || subtotal.currency || connection.currency || "USD");
        await prisma.ebayOrderSnapshot.upsert({ where: { connectionId_externalId: { connectionId: connection.id, externalId: String(order.orderId) } }, create: { connectionId: connection.id, externalId: String(order.orderId), orderNumber: String(order.orderId), orderStatus: String(order.orderFulfillmentStatus || order.orderPaymentStatus || "UNKNOWN"), paymentStatus: order.orderPaymentStatus ? String(order.orderPaymentStatus) : null, fulfillmentStatus: String(order.orderFulfillmentStatus || "UNKNOWN"), currency, total: num(total.value), subtotal: num(subtotal.value), shipping: num(shipping.value), tax: num(tax.value), refunded: refunds, createdAtSource: dateOrNow(order.creationDate), updatedAtSource: order.lastModifiedDate ? dateOrNow(order.lastModifiedDate) : null }, update: { orderStatus: String(order.orderFulfillmentStatus || order.orderPaymentStatus || "UNKNOWN"), paymentStatus: order.orderPaymentStatus ? String(order.orderPaymentStatus) : null, fulfillmentStatus: String(order.orderFulfillmentStatus || "UNKNOWN"), currency, total: num(total.value), subtotal: num(subtotal.value), shipping: num(shipping.value), tax: num(tax.value), refunded: refunds, createdAtSource: dateOrNow(order.creationDate), updatedAtSource: order.lastModifiedDate ? dateOrNow(order.lastModifiedDate) : null, syncedAt: new Date() } });
        for (const line of Array.isArray(order.lineItems) ? order.lineItems : []) {
          const linePrice = line.lineItemCost || line.total || {};
          const lineItemId = String(line.lineItemId || line.legacyItemId || `${line.sku || "line"}-${line.title || "item"}`);
          await prisma.ebayOrderLineSnapshot.upsert({ where: { connectionId_orderExternalId_lineItemId: { connectionId: connection.id, orderExternalId: String(order.orderId), lineItemId } }, create: { connectionId: connection.id, orderExternalId: String(order.orderId), lineItemId, sku: line.sku ? String(line.sku) : null, title: String(line.title || "eBay item"), quantity: Math.max(1, Math.trunc(num(line.quantity) || 1)), unitPrice: num(linePrice.value), currency: String(linePrice.currency || currency), itemId: line.legacyItemId ? String(line.legacyItemId) : null }, update: { sku: line.sku ? String(line.sku) : null, title: String(line.title || "eBay item"), quantity: Math.max(1, Math.trunc(num(line.quantity) || 1)), unitPrice: num(linePrice.value), currency: String(linePrice.currency || currency), itemId: line.legacyItemId ? String(line.legacyItemId) : null, syncedAt: new Date() } });
        }
        ordersProcessed++;
      }
      if (orders.length < 100 || offset + 100 >= Number(page.total || 0)) break;
    }
    // Inventory API exposes SKU-level inventory. Offer API enriches each SKU with price/title when available.
    const offersBySku = new Map<string, Record<string, any>>();
    for (let offset = 0; offset < 500; offset += 100) {
      const page = await ebayGet<{ offers?: Array<Record<string, any>>; total?: number }>(credentials, `/sell/inventory/v1/offer?limit=100&offset=${offset}`);
      for (const offer of page.offers || []) offersBySku.set(String(offer.sku || ""), offer);
      if ((page.offers || []).length < 100 || offset + 100 >= Number(page.total || 0)) break;
    }
    for (let offset = 0; offset < 500; offset += 100) {
      const page = await ebayGet<{ inventoryItems?: Array<Record<string, any>>; total?: number }>(credentials, `/sell/inventory/v1/inventory_item?limit=100&offset=${offset}`);
      const items = page.inventoryItems || [];
      for (const item of items) {
        const sku = String(item.sku || ""); if (!sku) continue;
        const offer = offersBySku.get(sku); const listingPrice = offer?.pricingSummary?.price || {};
        const product = item.product || {};
        await prisma.ebayListingSnapshot.upsert({ where: { connectionId_sku: { connectionId: connection.id, sku } }, create: { connectionId: connection.id, sku, title: product.title || null, quantity: item.availability?.shipToLocationAvailability?.quantity ?? null, price: listingPrice.value == null ? null : num(listingPrice.value), currency: listingPrice.currency || null, condition: item.condition || null, imageUrl: product.imageUrls?.[0] || null, listingStatus: offer?.status || "inventory_item", rawJson: JSON.stringify({ item, offer }) }, update: { title: product.title || null, quantity: item.availability?.shipToLocationAvailability?.quantity ?? null, price: listingPrice.value == null ? null : num(listingPrice.value), currency: listingPrice.currency || null, condition: item.condition || null, imageUrl: product.imageUrls?.[0] || null, listingStatus: offer?.status || "inventory_item", rawJson: JSON.stringify({ item, offer }), syncedAt: new Date() } });
        listingsProcessed++;
      }
      if (items.length < 100 || offset + 100 >= Number(page.total || 0)) break;
    }
    let financeError: string | null = null;
    try {
      const from = new Date(Date.now() - 90 * 86400000).toISOString();
      const to = new Date().toISOString();
      const filter = encodeURIComponent(`transactionDate:[${from}..${to}]`);
      for (let offset = 0; offset < 1000; offset += 100) {
        const page = await ebayFinanceGet<{ transactions?: Array<Record<string, any>>; total?: number }>(credentials, `/sell/finances/v1/transaction?filter=${filter}&limit=100&offset=${offset}`);
        const transactions = page.transactions || [];
        for (const tx of transactions) {
          const amount = tx.amount || {};
          const transactionId = String(tx.transactionId || "");
          if (!transactionId) continue;
          const transactionData = { orderId: tx.orderId ? String(tx.orderId) : null, transactionType: tx.transactionType ? String(tx.transactionType) : null, amount: num(amount.value), currency: String(amount.currency || connection.currency || "USD"), transactionDate: dateOrNow(tx.transactionDate), feeType: tx.feeType ? String(tx.feeType) : null, transactionStatus: tx.transactionStatus ? String(tx.transactionStatus) : null, bookingEntry: tx.bookingEntry ? String(tx.bookingEntry) : null, payoutId: tx.payoutId ? String(tx.payoutId) : null, rawJson: JSON.stringify(tx) };
          await prisma.ebayFinanceTransaction.upsert({ where: { connectionId_externalId: { connectionId: connection.id, externalId: transactionId } }, create: { connectionId: connection.id, externalId: transactionId, ...transactionData }, update: { ...transactionData, syncedAt: new Date() } });
          financeProcessed++;
        }
        if (transactions.length < 100 || offset + 100 >= Number(page.total || 0)) break;
      }
    } catch (error) { financeError = error instanceof Error ? error.message : "Finance transaction sync failed."; }

    // Payouts and undistributed funds are separate resources from Fulfillment orders.
    // A 204 response means there are currently no matching records/funds.
    try {
      for (let offset = 0; offset < 1000; offset += 100) {
        const page = await ebayFinanceGet<{ payouts?: Array<Record<string, any>>; total?: number }>(credentials, `/sell/finances/v1/payout?limit=100&offset=${offset}`);
        const payouts = page.payouts || [];
        for (const payout of payouts) {
          const payoutId = String(payout.payoutId || ""); if (!payoutId) continue;
          const amount = payout.amount || {}; const instrument = payout.payoutInstrument || {};
          const data = { payoutStatus: payout.payoutStatus ? String(payout.payoutStatus) : null, amount: num(amount.value), currency: String(amount.currency || connection.currency || "USD"), payoutDate: payout.payoutDate ? dateOrNow(payout.payoutDate) : null, transactionCount: payout.transactionCount == null ? null : Math.trunc(num(payout.transactionCount)), bankReference: payout.bankReference ? String(payout.bankReference) : null, payoutInstrumentType: instrument.instrumentType ? String(instrument.instrumentType) : null, payoutInstrumentLastFour: instrument.accountLastFour ? String(instrument.accountLastFour) : null, rawJson: JSON.stringify(payout) };
          await prisma.ebayPayoutSnapshot.upsert({ where: { connectionId_externalId: { connectionId: connection.id, externalId: payoutId } }, create: { connectionId: connection.id, externalId: payoutId, ...data }, update: { ...data, syncedAt: new Date() } });
          payoutsProcessed++;
        }
        if (payouts.length < 100 || offset + 100 >= Number(page.total || 0)) break;
      }
      const funds = await ebayFinanceGet<Record<string, any>>(credentials, `/sell/finances/v1/seller_funds_summary`);
      await prisma.ebayFundsSummarySnapshot.upsert({ where: { connectionId: connection.id }, create: { connectionId: connection.id, totalFunds: num(funds.totalFunds?.value ?? funds.totalFunds), availableFunds: num(funds.availableFunds?.value ?? funds.availableFunds), processingFunds: num(funds.processingFunds?.value ?? funds.processingFunds), fundsOnHold: num(funds.fundsOnHold?.value ?? funds.fundsOnHold), currency: String(funds.totalFunds?.currency || funds.availableFunds?.currency || connection.currency || "USD"), rawJson: JSON.stringify(funds) }, update: { totalFunds: num(funds.totalFunds?.value ?? funds.totalFunds), availableFunds: num(funds.availableFunds?.value ?? funds.availableFunds), processingFunds: num(funds.processingFunds?.value ?? funds.processingFunds), fundsOnHold: num(funds.fundsOnHold?.value ?? funds.fundsOnHold), currency: String(funds.totalFunds?.currency || funds.availableFunds?.currency || connection.currency || "USD"), rawJson: JSON.stringify(funds), capturedAt: new Date() } });
    } catch (error) { financeError = [financeError, error instanceof Error ? error.message : "Payout/funds sync failed."].filter(Boolean).join("; "); }
    await prisma.ebayConnection.update({ where: { id: connection.id }, data: { lastSyncedAt: new Date(), lastError: financeError, status: "connected" } });
    return { ordersProcessed, listingsProcessed, financeProcessed, payoutsProcessed, financeError };
  } catch (error) {
    const message = error instanceof Error ? error.message : "eBay synchronization failed.";
    await prisma.ebayConnection.update({ where: { id: connection.id }, data: { lastError: message, status: "error" } });
    throw error;
  }
}
export async function saveEbayConnection(shop: string, token: Awaited<ReturnType<typeof exchangeEbayCode>>) {
  if (!token.accessToken || !token.refreshToken) throw new Error("eBay did not return both access and refresh tokens. Check your OAuth scopes and application settings.");
  await prisma.ebayConnection.upsert({ where: { shop }, create: { shop, accessTokenEncrypted: encryptEbaySecret(token.accessToken), refreshTokenEncrypted: encryptEbaySecret(token.refreshToken), accessTokenExpiresAt: new Date(Date.now() + token.expiresIn * 1000), refreshTokenExpiresAt: token.refreshExpiresIn ? new Date(Date.now() + token.refreshExpiresIn * 1000) : null, environment: ebayEnvironment(), status: "connected", currency: "USD" }, update: { accessTokenEncrypted: encryptEbaySecret(token.accessToken), refreshTokenEncrypted: encryptEbaySecret(token.refreshToken), accessTokenExpiresAt: new Date(Date.now() + token.expiresIn * 1000), refreshTokenExpiresAt: token.refreshExpiresIn ? new Date(Date.now() + token.refreshExpiresIn * 1000) : null, environment: ebayEnvironment(), status: "connected", lastError: null } });
}
export async function disconnectEbay(shop: string) { await prisma.ebayConnection.deleteMany({ where: { shop } }); }
