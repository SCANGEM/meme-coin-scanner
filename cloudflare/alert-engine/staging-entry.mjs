import { BotState, runScheduledBot } from "./bot-staging.mjs";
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
 if(path==="/health"){
 const id=env.BOT_STATE.idFromName("scangem-bot");
 return env.BOT_STATE.get(id).fetch("https://bot.internal/health");
 }
 return Response.json({service:"scangem-bot-staging",dryRun:env.BOT_DRY_RUN!=="false"});
 },
 async scheduled(_event,env,ctx){ctx.waitUntil(runScheduledBot(env));}
};
