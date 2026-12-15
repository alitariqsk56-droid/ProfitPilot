import type { LoaderFunctionArgs } from "react-router";
import { redirect } from "react-router";
import { randomBytes } from "node:crypto";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { ebayAuthorizationUrl } from "../lib/ebay.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const state = randomBytes(32).toString("hex");
  await prisma.oAuthState.create({ data: { state, shop: session.shop, provider: "ebay_seller", expiresAt: new Date(Date.now() + 10 * 60_000) } });
  return redirect(ebayAuthorizationUrl(state));
};
