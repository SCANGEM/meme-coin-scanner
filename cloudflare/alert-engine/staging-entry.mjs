import { BotState, runScheduledBot } from "./bot-staging.mjs";
export { BotState };
export default {
 async fetch(){return Response.json({service:"scangem-bot-staging",dryRun:true});},
 async scheduled(_event,env,ctx){ctx.waitUntil(runScheduledBot(env));}
};
