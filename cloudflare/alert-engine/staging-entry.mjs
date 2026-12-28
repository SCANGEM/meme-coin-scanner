import { BotState, runScheduledBot } from "./bot-staging.mjs";
import { createMadeOnSol } from "./madeon-sol-client.mjs";
export { BotState };
export default {
 async fetch(request,env){
 const path=new URL(request.url).pathname;
 if(path==="/bootstrap" && request.method==="POST"){
 if(!env.TELEGRAM_BOT_TOKEN) return Response.json({ok:false,error:"bootstrap_auth_unavailable"},{status:503});
 if(request.headers.get("authorization")!=="Bearer "+env.TELEGRAM_BOT_TOKEN) return Response.json({ok:false,error:"unauthorized"},{status:401});
 const id=env.BOT_STATE.idFromName("scangem-bot");
 return env.BOT_STATE.get(id).fetch(new Request("https://bot.internal/bootstrap",{method:"POST",headers:{"content-type":"application/json","x-scangem-bootstrap":"1"},body:request.body,duplex:"half"}));
 }
 if(path==="/diagnostics/madeon" && request.method==="POST"){
 if(!env.TELEGRAM_BOT_TOKEN) return Response.json({ok:false,error:"auth_unavailable"},{status:503});
 if(request.headers.get("authorization")!=="Bearer "+env.TELEGRAM_BOT_TOKEN) return Response.json({ok:false,error:"unauthorized"},{status:401});
 const result=await createMadeOnSol(env).inspect("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
 return Response.json({configured:Boolean(env.MADEONSOL_KEY),sources:result.sources,bundleEvidence:typeof result.evidence.bundleHeldPct==="number",riskEvidence:typeof result.evidence.riskScore==="number",dryRun:env.BOT_DRY_RUN!=="false"},{headers:{"cache-control":"no-store"}});
 }
 if(path==="/health"){
 const id=env.BOT_STATE.idFromName("scangem-bot");
 return env.BOT_STATE.get(id).fetch("https://bot.internal/health");
 }
 return Response.json({service:"scangem-bot-staging",dryRun:env.BOT_DRY_RUN!=="false"});
 },
 async scheduled(_event,env,ctx){ctx.waitUntil(runScheduledBot(env));}
};
