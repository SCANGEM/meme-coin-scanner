import { BotState, runScheduledBot } from "./bot-staging.mjs";
export { BotState };
export default {
 async fetch(request,env){
 const path=new URL(request.url).pathname;
 if(path==="/bootstrap" && request.method==="POST"){
 const id=env.BOT_STATE.idFromName("scangem-bot");
 return env.BOT_STATE.get(id).fetch(request);
 }
 if(path==="/health"){
 const id=env.BOT_STATE.idFromName("scangem-bot");
 return env.BOT_STATE.get(id).fetch("https://bot.internal/health");
 }
 return Response.json({service:"scangem-bot-staging",dryRun:env.BOT_DRY_RUN!=="false"});
 },
 async scheduled(_event,env,ctx){ctx.waitUntil(runScheduledBot(env));}
};
