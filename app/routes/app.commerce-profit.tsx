import type {LoaderFunctionArgs} from "react-router";
import {useLoaderData} from "react-router";
import {authenticate} from "../shopify.server";
import prisma from "../db.server";
export async function loader({request}:LoaderFunctionArgs){
 const {session,admin}=await authenticate.admin(request);const shop=session.shop;const since=new Date(Date.now()-90*86400000);
 const [woo,ebay,shopifyRes]=await Promise.all([
  prisma.wooCommerceConnection.findUnique({where:{shop},include:{orders:{where:{createdAtSource:{gte:since}},take:1000}}}),
  prisma.ebayConnection.findUnique({where:{shop},include:{orders:{where:{createdAtSource:{gte:since}},take:1000},financeTransactions:{where:{transactionDate:{gte:since}},take:3000},orderLines:true,listings:true}}),
  admin.graphql(`#graphql query UnifiedProfitOrders { orders(first:100,sortKey:CREATED_AT,reverse:true,query:"created_at:>=${since.toISOString()}"){nodes{id createdAt cancelledAt displayFinancialStatus totalPriceSet{shopMoney{amount currencyCode}} refunds{totalRefundedSet{shopMoney{amount}}}}}}`)
 ]);
 let shopify:any[]=[];try{const j=await shopifyRes.json() as any;shopify=(j.data?.orders?.nodes||[]).map((o:any)=>({currency:o.totalPriceSet.shopMoney.currencyCode,total:Number(o.totalPriceSet.shopMoney.amount),refunds:(o.refunds||[]).reduce((n:number,r:any)=>n+Number(r.totalRefundedSet.shopMoney.amount||0),0),cancelled:!!o.cancelledAt}));}catch{}
 const map:Record<string,any>={};const add=(channel:string,currency:string,total:number,refunds:number,fees=0)=>{const k=channel+"|"+currency;map[k]??={channel,currency,orders:0,revenue:0,refunds:0,fees:0,cogs:0,estimatedContribution:0};const b=map[k];b.orders++;b.revenue+=total;b.refunds+=refunds;b.fees+=fees;b.estimatedContribution+=total-refunds-fees};
 for(const o of shopify)if(!o.cancelled)add("Shopify",o.currency,o.total,o.refunds);
 for(const o of woo?.orders||[])if(!["cancelled","failed"].includes(o.status.toLowerCase()))add("WooCommerce",o.currency,o.total,o.totalRefunded);
 const ebayFee:Record<string,number>={};for(const t of ebay?.financeTransactions||[])if(t.amount<0)ebayFee[t.currency]=(ebayFee[t.currency]||0)+Math.abs(t.amount);
 const listingCost=new Map((ebay?.listings||[]).filter((x:any)=>x.unitCost!=null).map((x:any)=>[x.sku,Number(x.unitCost)]));
 for(const o of ebay?.orders||[])if(!/CANCELLED|INCOMPLETE/i.test(o.orderStatus)){
  const lines=(ebay?.orderLines||[]).filter((line:any)=>line.orderExternalId===o.externalId);
  const cogs=lines.reduce((sum:number,line:any)=>sum+(listingCost.has(line.sku)?Number(listingCost.get(line.sku))*line.quantity:0),0);
  const k="eBay|"+o.currency;add("eBay",o.currency,o.total,o.refunded);map[k].cogs+=cogs;map[k].estimatedContribution-=cogs;
 }
 for(const b of Object.values(map) as any[])if(b.channel==="eBay"){b.fees=ebayFee[b.currency]||0;b.estimatedContribution-=b.fees}
 return {rows:Object.values(map),note:"Last 90 days; capped at 100 Shopify orders and 1,000 imported orders per connected channel. Totals are grouped by currency and are not converted. eBay imported negative finance transactions are treated as fees and eBay COGS is calculated only where a SKU has a saved unit cost. Shopify/WooCommerce fees and COGS are not fully reconciled, so this is not audited net profit."};
}
const money=(n:number,c:string)=>{try{return new Intl.NumberFormat("en-US",{style:"currency",currency:c}).format(n)}catch{return `${c} ${n.toFixed(2)}`}};
export default function UnifiedCommerceProfit(){const d=useLoaderData<typeof loader>();return <s-page heading="Unified cross-channel profit"><s-section><s-banner tone="warning" heading="Estimated contribution, not audited net profit">{d.note}</s-banner>{d.rows.length?<s-table><s-table-header-row><s-table-header>Channel</s-table-header><s-table-header>Currency</s-table-header><s-table-header>Orders</s-table-header><s-table-header>Revenue</s-table-header><s-table-header>Refunds</s-table-header><s-table-header>Fees</s-table-header><s-table-header>Known COGS</s-table-header><s-table-header>Estimated contribution</s-table-header></s-table-header-row>{d.rows.map((r:any)=><s-table-row key={r.channel+r.currency}><s-table-cell>{r.channel}</s-table-cell><s-table-cell>{r.currency}</s-table-cell><s-table-cell>{r.orders}</s-table-cell><s-table-cell>{money(r.revenue,r.currency)}</s-table-cell><s-table-cell>{money(r.refunds,r.currency)}</s-table-cell><s-table-cell>{money(r.fees,r.currency)}</s-table-cell><s-table-cell>{money(r.cogs,r.currency)}</s-table-cell><s-table-cell>{money(r.estimatedContribution,r.currency)}</s-table-cell></s-table-row>)}</s-table>:<s-paragraph>No orders found. Connect and sync your channels first.</s-paragraph>}</s-section></s-page>}
