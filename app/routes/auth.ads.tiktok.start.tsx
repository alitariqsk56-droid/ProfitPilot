import type { LoaderFunctionArgs } from "react-router";
import { redirect } from "react-router";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { providerConfig } from "../lib/ad-platforms.server";
import { randomBytes } from "node:crypto";
export const loader=async({request}:LoaderFunctionArgs)=>{const {session}=await authenticate.admin(request);const cfg=providerConfig("tiktok");const state=randomBytes(24).toString("hex");await prisma.oAuthState.create({data:{state,shop:session.shop,provider:"tiktok",expiresAt:new Date(Date.now()+10*60*1000)}});const callback=new URL("/auth/ads/tiktok/callback",process.env.SHOPIFY_APP_URL||new URL(request.url).origin).toString();let url="";
url=`https://business-api.tiktok.com/portal/auth?${new URLSearchParams({app_id:cfg.clientId,redirect_uri:callback,state})}`;
return redirect(url);};
