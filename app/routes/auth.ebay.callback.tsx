import type { LoaderFunctionArgs } from "react-router";
import { redirect } from "react-router";
import prisma from "../db.server.js";
import { exchangeEbayCode, saveEbayConnection } from "../lib/ebay.server.js";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const url = new URL(request.url);
  const state = url.searchParams.get("state") || "";
  const code = url.searchParams.get("code") || "";
  const oauth = await prisma.oAuthState.findUnique({ where: { state } });
  if (!oauth || oauth.provider !== "ebay_seller" || oauth.expiresAt < new Date()) {
    throw new Response("eBay authorization state is invalid or expired. Return to the Shopify app and connect again.", { status: 400 });
  }
  await prisma.oAuthState.delete({ where: { id: oauth.id } });
  if (url.searchParams.has("error") || !code) {
    throw new Response(`eBay authorization was declined: ${url.searchParams.get("error_description") || url.searchParams.get("error") || "No authorization code was returned."}`, { status: 400 });
  }
  try {
    const token = await exchangeEbayCode(code);
    await saveEbayConnection(oauth.shop, token);
    return redirect("/app/ebay?connected=1");
  } catch (error) {
    const message = error instanceof Error ? error.message : "eBay authorization failed.";
    await prisma.ebayConnection.updateMany({ where: { shop: oauth.shop }, data: { status: "error", lastError: message } });
    throw new Response(message, { status: 502 });
  }
};
