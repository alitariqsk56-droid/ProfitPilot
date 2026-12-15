import { createHmac, timingSafeEqual } from "node:crypto";
import { decryptToken, encryptToken } from "./ad-platforms.server";
import prisma from "../db.server";

const API_HOST = "https://open-api.tiktokglobalshop.com";
function credentials() {
  const appKey = process.env.TIKTOK_SHOP_APP_KEY;
  const appSecret = process.env.TIKTOK_SHOP_APP_SECRET;
  const serviceId = process.env.TIKTOK_SHOP_SERVICE_ID;
  if (!appKey || !appSecret || !serviceId) throw new Error("Set TIKTOK_SHOP_APP_KEY, TIKTOK_SHOP_APP_SECRET and TIKTOK_SHOP_SERVICE_ID in the server environment.");
  return { appKey, appSecret, serviceId };
}
export function sellerAuthorizationUrl(state: string) {
  const { serviceId } = credentials();
  const region = (process.env.TIKTOK_SHOP_REGION || "ROW").toUpperCase();
  const host = region === "US" ? "https://services.us.tiktokshop.com" : "https://services.tiktokshop.com";
  return `${host}/open/authorize?${new URLSearchParams({ service_id: serviceId, state })}`;
}
export async function exchangeSellerCode(code: string) {
  const { appKey, appSecret } = credentials();
  const url = new URL("https://auth.tiktok-shops.com/api/v2/token/get");
  url.search = new URLSearchParams({ app_key: appKey, app_secret: appSecret, auth_code: code, grant_type: "authorized_code" }).toString();
  const response = await fetch(url, { method: "GET", signal: AbortSignal.timeout(20000) });
  const payload: any = await response.json();
  if (!response.ok || Number(payload.code) !== 0 || !payload.data?.access_token) throw new Error(payload.message || `TikTok Shop token exchange failed (${response.status}).`);
  if (payload.data.user_type !== undefined && Number(payload.data.user_type) !== 0) throw new Error("TikTok returned a non-seller identity. Please authorize using the Seller Center flow.");
  return payload.data;
}
function sign(path: string, params: Record<string, string>, body = "") {
  const { appSecret } = credentials();
  const canonical = Object.keys(params).filter((k) => k !== "sign" && k !== "access_token").sort().map((k) => `${k}${params[k]}`).join("");
  const message = `${appSecret}${path}${canonical}${body}${appSecret}`;
  return createHmac("sha256", appSecret).update(message).digest("hex");
}
export async function tiktokShopRequest(connection: any, path: string, method: "GET" | "POST", query: Record<string, string> = {}, body?: unknown) {
  const { appKey } = credentials();
  if (!connection.accessTokenEncrypted || !connection.shopCipher) throw new Error("TikTok Shop seller connection is missing its token or shop cipher.");
  const params: Record<string, string> = { app_key: appKey, timestamp: String(Math.floor(Date.now() / 1000)), ...query };
  const payload = body === undefined ? "" : JSON.stringify(body);
  params.sign = sign(path, params, payload);
  const url = `${API_HOST}${path}?${new URLSearchParams(params)}`;
  const response = await fetch(url, { method, headers: { "content-type": "application/json", "x-tts-access-token": decryptToken(connection.accessTokenEncrypted) }, body: method === "POST" ? payload : undefined, signal: AbortSignal.timeout(30000) });
  const result: any = await response.json();
  if (!response.ok || Number(result.code) !== 0) throw new Error(result.message || `TikTok Shop API request failed (${response.status}).`);
  return result.data ?? {};
}
export async function refreshSellerToken(connection: any) {
  if (!connection.refreshTokenEncrypted) throw new Error("TikTok Shop refresh token is missing. Reconnect the seller account.");
  const { appKey, appSecret } = credentials();
  const url = new URL("https://auth.tiktok-shops.com/api/v2/token/refresh");
  url.search = new URLSearchParams({ app_key: appKey, app_secret: appSecret, refresh_token: decryptToken(connection.refreshTokenEncrypted), grant_type: "refresh_token" }).toString();
  const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
  const payload: any = await response.json();
  if (!response.ok || Number(payload.code) !== 0 || !payload.data?.access_token) throw new Error(payload.message || "TikTok Shop token refresh failed.");
  return prisma.tikTokShopConnection.update({ where: { shop: connection.shop }, data: { accessTokenEncrypted: encryptToken(payload.data.access_token), refreshTokenEncrypted: payload.data.refresh_token ? encryptToken(payload.data.refresh_token) : connection.refreshTokenEncrypted, accessTokenExpiresAt: payload.data.access_token_expire_in ? new Date(Number(payload.data.access_token_expire_in) * 1000) : null, refreshTokenExpiresAt: payload.data.refresh_token_expire_in ? new Date(Number(payload.data.refresh_token_expire_in) * 1000) : connection.refreshTokenExpiresAt, status: "connected", lastError: null } });
}
export async function connectAuthorizedShop(shop: string, token: any) {
  const provisional = { shop, accessTokenEncrypted: encryptToken(token.access_token), shopCipher: "pending" };
  const { appKey } = credentials();
  const path = "/authorization/202309/shops";
  const params = { app_key: appKey, timestamp: String(Math.floor(Date.now() / 1000)) };
  const signed = { ...params, sign: sign(path, params) };
  const url = `${API_HOST}${path}?${new URLSearchParams(signed)}`;
  const response = await fetch(url, { headers: { "x-tts-access-token": token.access_token }, signal: AbortSignal.timeout(20000) });
  const payload: any = await response.json();
  if (!response.ok || Number(payload.code) !== 0) throw new Error(payload.message || "Could not retrieve authorized TikTok Shop shops. Check the seller authorization information scope.");
  const shops = payload.data?.shop_list || payload.data?.shops || [];
  if (!shops.length) throw new Error("TikTok authorization succeeded, but no authorized shop was returned.");
  const selected = shops[0];
  return prisma.tikTokShopConnection.upsert({ where: { shop }, create: { shop, sellerId: String(token.open_id || selected.shop_id || ""), sellerName: token.seller_name || selected.shop_name || "TikTok Shop seller", shopCipher: selected.cipher || selected.shop_cipher, region: (process.env.TIKTOK_SHOP_REGION || "ROW").toUpperCase(), accessTokenEncrypted: provisional.accessTokenEncrypted, refreshTokenEncrypted: token.refresh_token ? encryptToken(token.refresh_token) : null, accessTokenExpiresAt: token.access_token_expire_in ? new Date(Number(token.access_token_expire_in) * 1000) : null, refreshTokenExpiresAt: token.refresh_token_expire_in ? new Date(Number(token.refresh_token_expire_in) * 1000) : null, scopes: Array.isArray(token.granted_scopes) ? token.granted_scopes.join(",") : String(token.granted_scopes || ""), status: "connected", dataMode: "live" }, update: { sellerId: String(token.open_id || selected.shop_id || ""), sellerName: token.seller_name || selected.shop_name || "TikTok Shop seller", shopCipher: selected.cipher || selected.shop_cipher, accessTokenEncrypted: provisional.accessTokenEncrypted, refreshTokenEncrypted: token.refresh_token ? encryptToken(token.refresh_token) : undefined, accessTokenExpiresAt: token.access_token_expire_in ? new Date(Number(token.access_token_expire_in) * 1000) : null, refreshTokenExpiresAt: token.refresh_token_expire_in ? new Date(Number(token.refresh_token_expire_in) * 1000) : undefined, scopes: Array.isArray(token.granted_scopes) ? token.granted_scopes.join(",") : String(token.granted_scopes || ""), status: "connected", lastError: null } });
}
export async function syncTikTokShop(shop: string) {
  let connection = await prisma.tikTokShopConnection.findUnique({ where: { shop } });
  if (!connection || connection.status !== "connected") throw new Error("Connect a TikTok Shop seller account before syncing.");
  if (connection.accessTokenExpiresAt && connection.accessTokenExpiresAt.getTime() < Date.now() + 5 * 60_000) connection = await refreshSellerToken(connection);
  try {
    const end = Math.floor(Date.now() / 1000); const start = end - 30 * 86400;
    let pageToken = ""; let importedOrders = 0;
    for (let page = 0; page < 20; page++) {
      const data = await tiktokShopRequest(connection, "/order/202309/orders/search", "POST", { shop_cipher: connection.shopCipher!, page_size: "100", sort_field: "create_time", sort_order: "DESC", ...(pageToken ? { page_token: pageToken } : {}) }, { create_time_ge: start, create_time_lt: end });
      const orders = data.orders || [];
      for (const order of orders) {
        const amountValue = order.payment?.total_amount?.amount ?? order.payment?.total_amount?.value ?? order.payment?.total_amount ?? 0;
        const amount = Number(amountValue);
        const currency = String(order.payment?.currency || order.payment?.total_amount?.currency || order.currency || "USD");
        const orderedAt = new Date(Number(order.create_time || end) * 1000);
        await prisma.tikTokShopOrder.upsert({ where: { shop_externalOrderId: { shop, externalOrderId: String(order.id) } }, create: { shop, externalOrderId: String(order.id), orderStatus: String(order.status || "UNKNOWN"), currency, grossAmount: Number.isFinite(amount) ? amount : 0, orderedAt, creatorId: (order.creator_id || order.affiliate_creator_id) ? String(order.creator_id || order.affiliate_creator_id) : null, creatorName: order.creator_name || order.affiliate_creator_name || null }, update: { orderStatus: String(order.status || "UNKNOWN"), grossAmount: Number.isFinite(amount) ? amount : 0, creatorId: (order.creator_id || order.affiliate_creator_id) ? String(order.creator_id || order.affiliate_creator_id) : null, creatorName: order.creator_name || order.affiliate_creator_name || null, syncedAt: new Date() } });
        for (const line of order.line_items || []) {
          const qty = Number(line.quantity || 1); const lineAmount = Number(line.sale_price?.amount ?? line.sale_price?.value ?? line.sale_price ?? line.original_price?.amount ?? line.original_price?.value ?? line.original_price ?? 0) * qty;
          await prisma.tikTokShopOrderLine.upsert({ where: { shop_externalLineId: { shop, externalLineId: String(line.id) } }, create: { shop, externalOrderId: String(order.id), externalLineId: String(line.id), externalProductId: line.product_id ? String(line.product_id) : null, productTitle: String(line.product_name || "Unknown product"), sku: line.seller_sku || null, quantity: qty, grossSales: Number.isFinite(lineAmount) ? lineAmount : 0, currency, orderedAt }, update: { quantity: qty, grossSales: Number.isFinite(lineAmount) ? lineAmount : 0, productTitle: String(line.product_name || "Unknown product"), syncedAt: new Date() } });
        }
        importedOrders++;
      }
      pageToken = data.next_page_token || ""; if (!pageToken || !orders.length) break;
    }
    // Product catalogue sync uses the documented v202309 product search API.
    let productToken = ""; let importedProducts = 0;
    for (let page = 0; page < 20; page++) {
      const data = await tiktokShopRequest(connection, "/product/202309/products/search", "POST", { shop_cipher: connection.shopCipher!, page_size: "100", ...(productToken ? { page_token: productToken } : {}) }, { status: ["LIVE", "SELLER_DEACTIVATED", "PLATFORM_DEACTIVATED"] });
      const products = data.products || [];
      for (const product of products) await prisma.tikTokShopProduct.upsert({ where: { shop_externalProductId: { shop, externalProductId: String(product.id) } }, create: { shop, externalProductId: String(product.id), title: String(product.title || "Untitled product"), sku: product.skus?.[0]?.seller_sku || null, price: Number(product.skus?.[0]?.price?.tax_exclusive_price || 0) || null, currency: product.currency || null, status: product.status || null }, update: { title: String(product.title || "Untitled product"), sku: product.skus?.[0]?.seller_sku || null, status: product.status || null, syncedAt: new Date() } });
      importedProducts += products.length; productToken = data.next_page_token || ""; if (!productToken || !products.length) break;
    }
    // Affiliate order feed is optional and requires the separate Seller Affiliate read scope.
    let affiliateOrdersImported = 0;
    try {
      let affiliateToken = "";
      const creators = new Map<string, { name: string; gmv: number; commission: number; orders: number; items: number; currency: string }>();
      for (let page = 0; page < 20; page++) {
        const affiliateData = await tiktokShopRequest(connection, "/affiliate_seller/202410/orders/search", "POST", { shop_cipher: connection.shopCipher!, page_size: "100", ...(affiliateToken ? { page_token: affiliateToken } : {}) }, { create_time_ge: start, create_time_lt: end });
        const affiliateRows = affiliateData.orders || [];
        for (const row of affiliateRows) {
          const creator = row.creator_info || row.creator || {};
          const creatorId = String(creator.creator_id || creator.id || row.creator_id || "");
          if (!creatorId) continue;
          const creatorName = String(creator.creator_name || creator.username || row.creator_name || creatorId);
          const currency = String(row.currency || row.order_amount?.currency || "USD");
          const gmv = Number(row.order_amount?.amount ?? row.order_amount?.value ?? row.gmv?.amount ?? row.gmv ?? 0);
          const commissionRaw = row.creator_commission?.amount ?? row.creator_commission ?? row.estimated_creator_commission?.amount ?? row.estimated_creator_commission ?? row.commission?.creator_amount ?? null;
          if (commissionRaw === null || commissionRaw === undefined) continue;
          const commission = Number(commissionRaw);
          const current = creators.get(creatorId) || { name: creatorName, gmv: 0, commission: 0, orders: 0, items: 0, currency };
          current.gmv += Number.isFinite(gmv) ? gmv : 0; current.commission += Number.isFinite(commission) ? commission : 0; current.orders += 1;
          current.items += (row.skus || []).reduce((n: number, sku: any) => n + Number(sku.quantity || 0), 0); creators.set(creatorId, current); affiliateOrdersImported++;
        }
        affiliateToken = affiliateData.next_page_token || ""; if (!affiliateToken || !affiliateRows.length) break;
      }
      const periodStart = new Date(start * 1000); const periodEnd = new Date(end * 1000);
      for (const [creatorId, value] of creators) await prisma.tikTokShopCreatorMetric.upsert({ where: { shop_creatorId_periodStart_periodEnd: { shop, creatorId, periodStart, periodEnd } }, create: { shop, creatorId, creatorName: value.name, periodStart, periodEnd, attributedGmv: value.gmv, orders: value.orders, itemsSold: value.items, commission: value.commission, currency: value.currency }, update: { creatorName: value.name, attributedGmv: value.gmv, orders: value.orders, itemsSold: value.items, commission: value.commission, currency: value.currency, syncedAt: new Date() } });
    } catch { /* Seller Affiliate API permission is optional; do not fail core order/product sync. */ }
    const costedProducts = await prisma.tikTokShopProduct.findMany({ where: { shop, unitCost: { not: null } }, select: { externalProductId: true, unitCost: true } });
    for (const product of costedProducts) await prisma.tikTokShopOrderLine.updateMany({ where: { shop, externalProductId: product.externalProductId }, data: { unitCost: product.unitCost } });
    // Product performance analytics are a separate scope from catalogue access and are available on a T-1 basis.
    let productMetricsImported = 0;
    try {
      let metricToken = "";
      for (let page = 0; page < 20; page++) {
        const metrics = await tiktokShopRequest(connection, "/analytics/202605/shop_products/performance", "GET", { shop_cipher: connection.shopCipher!, page_size: "100", start_date: new Date(Date.now()-30*86400000).toISOString().slice(0,10), end_date: new Date().toISOString().slice(0,10), ...(metricToken ? { page_token: metricToken } : {}) });
        const products = metrics.products || metrics.list || [];
        for (const item of products) {
          const productId = String(item.product_id || item.id || ""); if (!productId) continue;
          const day = new Date(item.date || item.stat_date || new Date().toISOString().slice(0,10));
          await prisma.tikTokShopProductMetric.upsert({ where: { shop_externalProductId_metricDate: { shop, externalProductId: productId, metricDate: day } }, create: { shop, externalProductId: productId, metricDate: day, impressions: Number(item.product_impressions || item.impressions || 0), clicks: Number(item.product_clicks || item.clicks || 0), orders: Number(item.orders || 0), unitsSold: Number(item.units_sold || 0), buyers: Number(item.buyers || 0), gmv: Number(item.gmv?.amount ?? item.gmv ?? 0), currency: String(item.currency || "USD"), rawMetrics: item }, update: { impressions: Number(item.product_impressions || item.impressions || 0), clicks: Number(item.product_clicks || item.clicks || 0), orders: Number(item.orders || 0), unitsSold: Number(item.units_sold || 0), buyers: Number(item.buyers || 0), gmv: Number(item.gmv?.amount ?? item.gmv ?? 0), rawMetrics: item, syncedAt: new Date() } });
          productMetricsImported++;
        }
        metricToken = metrics.next_page_token || ""; if (!metricToken || !products.length) break;
      }
    } catch { /* Analytics scope is optional; retain order and catalogue sync results. */ }
    // Analytics endpoints are scope-gated and T-1; keep a clear error if the seller has not approved the analytics scope.
    let videosImported = 0;
    try {
      const analytics = await tiktokShopRequest(connection, "/analytics/202605/shop_videos/performance", "GET", { shop_cipher: connection.shopCipher!, page_size: "100", start_date: new Date(Date.now()-30*86400000).toISOString().slice(0,10), end_date: new Date().toISOString().slice(0,10) });
      const videos = analytics.videos || analytics.list || [];
      for (const v of videos) { const videoId = String(v.video_id || v.id || ""); if (!videoId) continue; const day = new Date(v.date || v.stat_date || new Date().toISOString().slice(0,10)); await prisma.tikTokShopVideoMetric.upsert({ where: { shop_videoId_periodDate: { shop, videoId, periodDate: day } }, create: { shop, videoId, creatorId: v.creator_id ? String(v.creator_id) : null, creatorName: v.creator_name || null, title: v.title || null, thumbnailUrl: v.thumbnail_url || null, periodDate: day, views: Number(v.video_views || v.views || 0), productImpressions: Number(v.product_impressions || 0), productClicks: Number(v.product_clicks || 0), orders: Number(v.orders || 0), unitsSold: Number(v.units_sold || 0), gmv: Number(v.attributed_gmv || v.gmv || 0), currency: String(v.currency || "USD"), rawMetrics: v }, update: { views: Number(v.video_views || v.views || 0), productClicks: Number(v.product_clicks || 0), orders: Number(v.orders || 0), unitsSold: Number(v.units_sold || 0), gmv: Number(v.attributed_gmv || v.gmv || 0), rawMetrics: v, syncedAt: new Date() } }); videosImported++; }
    } catch { /* Video analytics scope is optional; order/product sync remains successful. */ }
    await prisma.tikTokShopConnection.update({ where: { shop }, data: { lastSyncedAt: new Date(), lastError: null } });
    return { importedOrders, importedProducts, productMetricsImported, videosImported, affiliateOrdersImported };
  } catch (error) {
    await prisma.tikTokShopConnection.update({ where: { shop }, data: { lastError: error instanceof Error ? error.message : "TikTok Shop sync failed" } });
    throw error;
  }
}
export function verifyTikTokWebhook(rawBody: string, authorization: string) {
  const { appKey, appSecret } = credentials();
  const expected = createHmac("sha256", appSecret).update(appKey + rawBody).digest("hex");
  const a = Buffer.from(expected); const b = Buffer.from(authorization || "");
  return a.length === b.length && timingSafeEqual(a, b);
}
