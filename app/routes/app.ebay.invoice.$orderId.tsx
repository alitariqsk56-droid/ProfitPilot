import type { LoaderFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { createSimplePdf } from "../lib/pdf.server";
export async function loader({request,params}:LoaderFunctionArgs){
 const {session}=await authenticate.admin(request);const c=await prisma.ebayConnection.findUnique({where:{shop:session.shop}});
 if(!c||!params.orderId)throw new Response("eBay order not found",{status:404});
 const o=await prisma.ebayOrderSnapshot.findFirst({where:{connectionId:c.id,externalId:params.orderId}});
 if(!o)throw new Response("eBay order not found",{status:404});
 const lines=await prisma.ebayOrderLineSnapshot.findMany({where:{connectionId:c.id,orderExternalId:o.externalId}});
 const m=(n:number)=>`${o.currency} ${n.toFixed(2)}`;
 const pdf=createSimplePdf(["SALES INVOICE",`Order: ${o.orderNumber||o.externalId}`,`Date: ${o.createdAtSource.toISOString().slice(0,10)}`,`Status: ${o.orderStatus}`,"",...lines.map(l=>`${l.quantity} x ${l.title} | SKU ${l.sku||"-"} | ${m(l.unitPrice*l.quantity)}`),"",`Subtotal: ${m(o.subtotal)}`,`Shipping: ${m(o.shipping)}`,`Tax: ${m(o.tax)}`,`Refunded: ${m(o.refunded)}`,`Order total: ${m(o.total)}`,"","Generated from synchronized eBay order data. Verify seller and tax details before treating as a tax invoice."]);
 return new Response(pdf,{headers:{"Content-Type":"application/pdf","Content-Disposition":`attachment; filename="ebay-invoice-${encodeURIComponent(o.orderNumber||o.externalId)}.pdf"`,"Cache-Control":"private, no-store"}});
}
