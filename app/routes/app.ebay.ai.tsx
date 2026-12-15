import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
export async function action({request}:ActionFunctionArgs){
 await authenticate.admin(request);const f=await request.formData();const title=String(f.get("title")||"").trim().slice(0,180);const details=String(f.get("details")||"").trim().slice(0,4000);const marketplace=String(f.get("marketplace")||"US").slice(0,8);
 if(!title)return Response.json({ok:false,message:"Enter a product title."},{status:400});
 if(!process.env.GROQ_API_KEY)return Response.json({ok:false,message:"AI listing assistant is disabled. Add GROQ_API_KEY to the server environment. Provider usage may incur charges and free limits can change."},{status:503});
 const r=await fetch("https://api.groq.com/openai/v1/chat/completions",{method:"POST",headers:{Authorization:`Bearer ${process.env.GROQ_API_KEY}`,"Content-Type":"application/json"},body:JSON.stringify({model:process.env.GROQ_MODEL||"llama-3.3-70b-versatile",temperature:0.4,messages:[{role:"system",content:"Write truthful eBay listing copy. Never invent product specifications, condition, warranty, certifications or compatibility. Mark missing facts as questions. Output Improved title, Description, Item specifics to verify, Search keywords."},{role:"user",content:`Marketplace: ${marketplace}\nTitle: ${title}\nVerified details: ${details||"Not supplied"}`}]}),signal:AbortSignal.timeout(30000)});
 const j=await r.json().catch(()=>({})) as any;if(!r.ok)return Response.json({ok:false,message:j.error?.message||`AI provider returned ${r.status}`},{status:502});
 return Response.json({ok:true,content:j.choices?.[0]?.message?.content||"No listing content returned."});
}
