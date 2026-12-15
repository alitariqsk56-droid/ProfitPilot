import type { LoaderFunctionArgs } from "react-router";
import { redirect } from "react-router";
import prisma from "../db.server";
import { connectAuthorizedShop, exchangeSellerCode } from "../lib/tiktok-shop.server";
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const url = new URL(request.url);
  const state = url.searchParams.get("state") || "";
  const code = url.searchParams.get("code") || "";
  const oauth = await prisma.oAuthState.findUnique({ where: { state } });
  if (!oauth || oauth.provider !== "tiktok_shop_seller" || oauth.expiresAt < new Date()) throw new Response("TikTok Shop authorization state is invalid or expired. Start again from your Shopify app.", { status: 400 });
  await prisma.oAuthState.delete({ where: { id: oauth.id } });
  if (url.searchParams.has("error") || !code) throw new Response("TikTok Shop seller authorization was declined or returned no authorization code.", { status: 400 });
  try {
    const token = await exchangeSellerCode(code);
    await connectAuthorizedShop(oauth.shop, token);
    return redirect(`/app/tiktok-shop?connected=1`);
  } catch (error) {
    await prisma.tikTokShopConnection.updateMany({ where: { shop: oauth.shop }, data: { status: "error", lastError: error instanceof Error ? error.message : "TikTok Shop authorization failed" } });
    throw new Response(error instanceof Error ? error.message : "TikTok Shop authorization failed", { status: 502 });
  }
};
