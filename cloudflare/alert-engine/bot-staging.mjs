import { createMadeOnSol } from "./madeon-sol-client.mjs";
// Staging only. Not connected to production.
async function runBot(env,state){
const TOKEN = env.TELEGRAM_BOT_TOKEN;
const OWNER_CHAT = (env.TELEGRAM_CHAT_ID || "").trim();
const SITE_URL = env.SITE_URL || "https://scangem.github.io/meme-coin-scanner/meme-coin-scanner-v13.html";
const STATE_FILE = "data/degen-bot-state.json";
const API = "https://api.dexscreener.com";
const PICK_MIN_SCORE = 65;
const MIN_MINUTES_BETWEEN_PICKS = 30;
const MAX_ACTIVE = 8;
const MONITOR_HOURS = 48;



const SEARCH_TERMS = ["pump","meme","pepe","doge","inu","cat","frog","trump","ai","moon"];
const FEEDS = ["/token-profiles/latest/v1","/token-boosts/latest/v1"];
const SKIP = new Set(["SOL","WSOL","USDC","USDT","ETH","WETH","BNB","WBNB"]);
const GOPLUS_CHAIN = {ethereum:"1",bsc:"56",base:"8453",arbitrum:"42161",polygon:"137",optimism:"10",avalanche:"43114"};
const CHAIN_NAMES = {solana:"Solana",ethereum:"Ethereum",bsc:"BSC",base:"Base",arbitrum:"Arbitrum",polygon:"Polygon",optimism:"Optimism",avalanche:"Avalanche"};

/* ---------- helpers ---------- */
const sleep = ms => new Promise(r => setTimeout(r, ms));
const chainName = c => CHAIN_NAMES[c] || c;
const esc = s => String(s ?? "").replace(/[&<>]/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;"}[c]));
const short = a => a ? a.slice(0,4) + "…" + a.slice(-4) : "";
function fmt(n){ n = Number(n); if (!isFinite(n)) return "–"; const a = Math.abs(n);
  if (a >= 1e9) return "$" + (n/1e9).toFixed(2) + "B"; if (a >= 1e6) return "$" + (n/1e6).toFixed(2) + "M";
  if (a >= 1e3) return "$" + (n/1e3).toFixed(1) + "K"; return "$" + n.toFixed(0); }
function price(p){ p = Number(p); if (!p) return "–"; if (p >= 1) return "$" + p.toFixed(4); return "$" + p.toPrecision(4); }
const pct = n => typeof n === "number" && isFinite(n) ? (n > 0 ? "+" : "") + n.toFixed(n >= 100 || n <= -100 ? 0 : 1) + "%" : "–";
async function getJSON(url, tries = 2){
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url, {headers:{"accept":"application/json"}}); if (r.ok) return await r.json(); if (r.status !== 429) throw new Error("HTTP " + r.status); }
    catch(e) { if (i === tries - 1) throw e; }
    await sleep(1500);
  }
  throw new Error("failed " + url);
}
const siteLink = (chain, addr) => `${SITE_URL}?token=${encodeURIComponent(chain + ":" + addr)}`;

/* ---------- Telegram ---------- */
async function tg(method, body){
 if(env.BOT_DRY_RUN !== "false") return {ok:true,result:[]};
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify(body)});
  const d = await r.json().catch(() => ({}));
  if (!d.ok) console.log("Telegram", method, "failed:", d.description || r.status);
  return d;
}
function recipients(state){ return [...new Set([OWNER_CHAT, ...state.subscribers].filter(Boolean).map(String))]; }
async function broadcast(state, html, buttons){
  for (const chat of recipients(state)) {
    const d = await tg("sendMessage", {chat_id:chat, text:html, parse_mode:"HTML", disable_web_page_preview:true, reply_markup: buttons ? {inline_keyboard:buttons} : undefined});
    if (!d.ok && /blocked|deactivated|not found/i.test(d.description || "")) state.subscribers = state.subscribers.filter(c => String(c) !== chat);
    else if (!d.ok) throw new Error("Telegram delivery rejected: " + (d.error_code || "unknown"));
    await sleep(60);
  }
}
async function handleCommands(state){
  const d = await tg("getUpdates", {offset:state.lastUpdateId + 1, timeout:0, allowed_updates:["message"]});
  for (const u of d.result || []) {
    state.lastUpdateId = Math.max(state.lastUpdateId, u.update_id);
    const m = u.message; if (!m?.text) continue;
    const chat = String(m.chat.id), cmd = m.text.trim().split(/\s|@/)[0].toLowerCase();
    if (cmd === "/start") {
      if (!state.subscribers.includes(chat)) state.subscribers.push(chat);
      await tg("sendMessage", {chat_id:chat, parse_mode:"HTML", disable_web_page_preview:true, text:
        `<b>You're on Degen alerts.</b>\n\nI scan every chain, deep-check the hottest new tokens and send you one pick at a time with the CA and the reasons. Then I keep monitoring it and tell you when to sell, with the reason.\n\nHope say you go dey so you can sell at the right time.\n\n/status: tokens I'm monitoring\n/stop: turn alerts off\n\n<i>Not financial advice. Meme coins can go to zero. Do your own research.</i>`});
    } else if (cmd === "/stop") {
      state.subscribers = state.subscribers.filter(c => c !== chat);
      await tg("sendMessage", {chat_id:chat, text:"Alerts off. Send /start any time to turn them back on."});
    } else if (cmd === "/status") {
      const live = state.picks.filter(p => p.status !== "done");
      const lines = live.length ? live.map(p => `• <b>$${esc(p.symbol)}</b> (${chainName(p.chain)}) ${pct((p.last.price / p.pickPrice - 1) * 100)} since pick${p.status === "sell" ? " · SELL ALERT sent" : ""}\n<code>${esc(p.address)}</code>`).join("\n\n") : "No tokens under monitoring right now. I'll send a pick when one passes every check.";
      await tg("sendMessage", {chat_id:chat, parse_mode:"HTML", disable_web_page_preview:true, text:`<b>Monitoring</b>\n\n${lines}${forensicLine}`});
    }
  }
}

/* ---------- Scan ---------- */
async function scan(){
  const urls = [...FEEDS, ...SEARCH_TERMS.map(q => `/latest/dex/search?q=${q}`)];
  const res = await Promise.allSettled(urls.map(u => getJSON(API + u)));
  if (!res.some(r => r.status === "fulfilled")) throw new Error("All discovery feeds failed");
  const tokens = new Map(), pairs = [];
  res.forEach((r, i) => {
    if (r.status !== "fulfilled") return;
    if (urls[i].startsWith("/latest/dex/search")) pairs.push(...(r.value.pairs || []));
    else for (const t of (Array.isArray(r.value) ? r.value : [])) if (t.chainId && t.tokenAddress) tokens.set(t.chainId + ":" + t.tokenAddress, t);
  });
  const byChain = {};
  for (const t of tokens.values()) (byChain[t.chainId] ||= []).push(t.tokenAddress);
  for (const c in byChain) for (let i = 0; i < byChain[c].length; i += 30) {
    try { const d = await getJSON(`${API}/tokens/v1/${c}/${byChain[c].slice(i, i + 30).join(",")}`); pairs.push(...(Array.isArray(d) ? d : d.pairs || [])); } catch {}
  }
  const best = new Map();
  for (const p of pairs) {
    const a = p.baseToken?.address; if (!a || SKIP.has((p.baseToken.symbol || "").toUpperCase())) continue;
    const k = p.chainId + ":" + a.toLowerCase(), cur = best.get(k);
    if (!cur || (p.liquidity?.usd || 0) > (cur.liquidity?.usd || 0)) best.set(k, p);
  }
  return [...best.values()].map(toRow);
}
function toRow(p){
  const tx = p.txns || {}, pc = p.priceChange || {}, s = p.info?.socials || [];
  const has = t => s.some(x => (x.type || "").toLowerCase() === t);
  return {key:p.chainId + ":" + p.baseToken.address.toLowerCase(), chain:p.chainId, address:p.baseToken.address, symbol:p.baseToken.symbol, name:p.baseToken.name,
    price:Number(p.priceUsd) || 0, liq:p.liquidity?.usd || 0, mcap:p.marketCap || p.fdv || 0, created:p.pairCreatedAt, url:p.url,
    vol1:p.volume?.h1 || 0, vol24:p.volume?.h24 || 0, h1:tx.h1 ? {b:tx.h1.buys, s:tx.h1.sells} : null, m5:tx.m5 ? {b:tx.m5.buys, s:tx.m5.sells} : null,
    c5:pc.m5, c1:pc.h1, c24:pc.h24, hasX:has("twitter") || has("x"), hasTg:has("telegram"), hasWeb:!!p.info?.websites?.length};
}
function moverScore(t){
  const ageH = t.created ? (Date.now() - t.created) / 3600000 : 99;
  if (ageH > 24 || t.liq < 8000 || t.vol1 < 5000 || !t.h1 || t.h1.b + t.h1.s < 40) return -1;
  if (!(t.hasX || t.hasTg || t.hasWeb)) return -1;
  if (t.mcap && t.mcap / t.liq > 50) return -1;
  const br1 = t.h1.b / (t.h1.b + t.h1.s), br5 = t.m5 && t.m5.b + t.m5.s >= 8 ? t.m5.b / (t.m5.b + t.m5.s) : br1;
  if (br1 < .52 || !(t.c1 > 0) || (t.c5 ?? 0) < -15) return -1;
  return br1 * 40 + br5 * 20 + Math.min(t.c1, 200) / 10 + Math.min(3, t.vol1 / t.liq) * 8 + Math.max(0, 6 - ageH) * 1.5 + Math.log10(t.liq) * 2;
}

/* ---------- Deep check (same rules as the website) ---------- */
const rugcheck = a => getJSON(`https://api.rugcheck.xyz/v1/tokens/${a}/report`);
async function goplus(chain, a){ const d = await getJSON(`https://api.gopluslabs.io/api/v1/token_security/${GOPLUS_CHAIN[chain]}?contract_addresses=${a}`); return (d.result || {})[a.toLowerCase()] || null; }
function solTop10(d){ const k = d.knownAccounts || {}; const pool = h => ["AMM","LOCKER"].includes(k[h.owner]?.type) || ["AMM","LOCKER"].includes(k[h.address]?.type);
  return (d.topHolders || []).filter(h => !pool(h)).slice(0, 10).reduce((a, h) => a + (h.pct || 0), 0); }
async function deepCheck(t){
  const good = [], warn = [], bad = [], hard = []; let pts = 0, dep = "", base = {};
  const G = (p, m) => { pts += p; good.push(m); }, W = (p, m) => { pts -= p; warn.push(m); }, B = (p, m) => { pts -= p; bad.push(m); };
  const br = Math.round(t.h1.b / (t.h1.b + t.h1.s) * 100);
  if (br >= 60) G(8, `Strong buy pressure: ${br}% buys in the last hour (${t.h1.b + t.h1.s} trades)`); else G(3, `More buys than sells: ${br}% buys in 1h`);
  G(Math.min(8, t.c1 / 15), `Up ${pct(t.c1)} in 1h with ${fmt(t.vol1)} volume`);
  if (t.liq >= 50000) G(8, `Healthy liquidity: ${fmt(t.liq)}`); else if (t.liq >= 20000) G(4, `OK liquidity: ${fmt(t.liq)}`); else W(4, `Thin liquidity: ${fmt(t.liq)}`);
  if (t.hasX && t.hasTg) G(4, "Has both X and Telegram"); else if (t.hasX) G(2, "Has an X account");
  if (t.mcap && t.mcap / t.liq > 25) W(6, `Market cap is ${Math.round(t.mcap / t.liq)}x liquidity`);

  if (t.chain === "solana") {
    const d = await rugcheck(t.address);
    if (d.rugged) hard.push("rugged");
    if (d.mintAuthority) hard.push("mint authority on");
    if (d.freezeAuthority) hard.push("freeze authority on");
    if (!d.mintAuthority && !d.freezeAuthority) G(8, "Mint and freeze authority are off");
    const lp = Math.max(0, ...(d.markets || []).map(m => Number(m.lp?.lpLockedPct || 0)));
    if (lp >= 90) G(10, `Liquidity ${Math.round(lp)}% locked or burned`); else if (lp >= 50) W(5, `Only ${Math.round(lp)}% of liquidity locked`); else B(12, `Liquidity mostly unlocked (${Math.round(lp)}% locked)`);
    const top10 = solTop10(d);
    if (top10 > 50) hard.push("top 10 hold > 50%"); else if (top10 > 30) W(6, `Top 10 wallets hold ${top10.toFixed(0)}%`); else G(8, `Supply spread out: top 10 hold ${top10.toFixed(0)}%`);
    const ins = Number(d.graphInsidersDetected || 0);
    if (ins >= 25) hard.push("many insiders"); else if (ins >= 8) W(6, `${ins} linked insider wallets`);
    if ((d.totalHolders || 0) >= 500) G(4, `${Number(d.totalHolders).toLocaleString()} holders`);
    const sup = Number(d.token?.supply || 0), cp = sup ? Number(d.creatorBalance || 0) / sup * 100 : 0;
    if (cp > 10) hard.push("dev holds > 10%"); else if (cp > 3) W(5, `Dev still holds ${cp.toFixed(1)}%`);
    const others = (d.creatorTokens || []).filter(x => x.mint !== t.address);
    const best = others.reduce((m, x) => Math.max(m, Number(x.marketCap || 0)), 0);
    if (others.length >= 8) hard.push("serial deployer");
    else if (!others.length) { G(5, "First launch from this deployer wallet"); dep = `First launch from <code>${short(d.creator)}</code>`; }
    else if (best >= 1e6) { G(10, `Deployer's best earlier token is at ${fmt(best)} market cap now`); dep = `<code>${short(d.creator)}</code> launched ${others.length} before, best now ${fmt(best)} MC`; }
    else if (best >= 1e5) { G(4, `Deployer's best earlier token is at ${fmt(best)} now`); dep = `<code>${short(d.creator)}</code> launched ${others.length} before, best now ${fmt(best)} MC`; }
    else { W(6, `Deployer launched ${others.length} before, all small now`); dep = `<code>${short(d.creator)}</code> launched ${others.length} before, all under $100K now`; }
    base = {creatorBal:Number(d.creatorBalance || 0), top10};
  } else if (GOPLUS_CHAIN[t.chain]) {
    const g = await goplus(t.chain, t.address);
    if (!g) throw new Error("no GoPlus data");
    if (g.is_honeypot === "1" || g.cannot_sell_all === "1") hard.push("honeypot");
    const bt = Number(g.buy_tax || 0) * 100, st = Number(g.sell_tax || 0) * 100;
    if (bt > 10 || st > 10) hard.push("high tax"); else if (bt || st) W(3, `Tax: buy ${bt.toFixed(1)}%, sell ${st.toFixed(1)}%`); else G(6, "No buy or sell tax");
    if (g.owner_change_balance === "1" || g.hidden_owner === "1" || g.can_take_back_ownership === "1") hard.push("owner powers");
    if (g.is_mintable === "1") B(10, "Owner can mint more tokens");
    if (g.is_open_source === "0") B(8, "Contract not verified");
    if (g.is_honeypot === "0" && g.is_open_source === "1") G(6, "Not a honeypot, contract verified");
    const hs = (g.holders || []).filter(h => !h.is_locked && h.is_contract !== 1 && !/dead|0x0{30,}/i.test(h.address)).slice(0, 10);
    const top10 = hs.reduce((a, h) => a + Number(h.percent || 0) * 100, 0);
    if (top10 > 50) hard.push("top 10 hold > 50%"); else if (top10 > 30) W(6, `Top 10 wallets hold ${top10.toFixed(0)}%`); else if (top10 >= 2) G(6, `Top 10 wallets hold ${top10.toFixed(0)}%`);
    if (!hs.length || top10 < 2) W(10, "Holder data incomplete");
    if (!g.lp_holders?.length) W(8, "LP lock status unknown");
    else { const l = g.lp_holders.filter(h => h.is_locked === 1 || /dead|0x0{30,}/i.test(h.address)).reduce((a, h) => a + Number(h.percent || 0) * 100, 0); if (l >= 90) G(10, `Liquidity ${l.toFixed(0)}% locked or burned`); else if (l < 50) B(12, `Liquidity mostly unlocked (${l.toFixed(0)}% locked)`); }
    const cp = Number(g.creator_percent || 0) * 100;
    if (cp > 10) hard.push("dev holds > 10%"); else if (cp > 3) W(5, `Dev still holds ${cp.toFixed(1)}%`);
    dep = g.creator_address ? `<code>${short(g.creator_address)}</code> holds ${cp.toFixed(1)}%` : "";
  } else hard.push("chain not covered");
  return {score:Math.max(0, Math.min(97, Math.round(35 + pts))), good, warn, bad, hard, dep, base};
}

/* ---------- Monitoring ---------- */
async function monitor(state){
  const live = state.picks.filter(p => p.status !== "done");
  const byChain = {};
  for (const p of live) (byChain[p.chain] ||= []).push(p);
  for (const c in byChain) {
    let pairs = [];
    try { const d = await getJSON(`${API}/tokens/v1/${c}/${byChain[c].map(p => p.address).join(",")}`); pairs = Array.isArray(d) ? d : d.pairs || []; } catch { continue; }
    for (const p of byChain[c]) {
      const pair = pairs.filter(x => (x.baseToken?.address || "").toLowerCase() === p.address.toLowerCase()).sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0];
      if (!pair) continue;
      const pr = Number(pair.priceUsd) || 0, liq = pair.liquidity?.usd || 0, m5 = pair.txns?.m5 || {}, c5 = pair.priceChange?.m5;
      p.last = {price:pr, liq, mcap:pair.marketCap || pair.fdv || 0, at:Date.now()};
      p.peak = Math.max(p.peak || 0, pr);
      const fromPick = (pr / p.pickPrice - 1) * 100, fromPeak = (pr / p.peak - 1) * 100, liqDrop = (1 - liq / p.pickLiq) * 100;
      const reasons = [];
      if (liqDrop >= 30) reasons.push(["liq", `Liquidity dropped ${liqDrop.toFixed(0)}% since the pick (${fmt(p.pickLiq)} → ${fmt(liq)}). The dev may be pulling liquidity.`]);
      if (fromPeak <= -35) reasons.push(["peak", `Price is down ${Math.abs(fromPeak).toFixed(0)}% from its top since the pick. Momentum has turned.`]);
      if (fromPick <= -30) reasons.push(["pick", `Price is ${Math.abs(fromPick).toFixed(0)}% below the pick price. The setup failed.`]);
      const t5 = (m5.buys || 0) + (m5.sells || 0);
      if (t5 >= 30 && m5.sells >= 2 * m5.buys && (c5 ?? 0) < -10) reasons.push(["dump", `Heavy dumping: ${m5.sells} sells vs ${m5.buys} buys in 5 min, price ${pct(c5)}.`]);
      if (p.chain === "solana" && p.base?.creatorBal > 0) {
        try { const d = await rugcheck(p.address); const bal = Number(d.creatorBalance || 0);
          if (d.rugged) reasons.push(["rug", "RugCheck now marks this token as rugged."]);
          if (bal < p.base.creatorBal * .5) reasons.push(["dev", `The deployer wallet sold ${Math.round((1 - bal / p.base.creatorBal) * 100)}% of its tokens.`]);
        } catch {}
      }
      p.sent ||= {};
      const fresh = reasons.filter(([k]) => Date.now() - (p.sent[k] || 0) > 30 * 60000);
      if (fresh.length) {
        fresh.forEach(([k]) => p.sent[k] = Date.now());
        p.status = "sell";
        await broadcast(state,
          `🚨 <b>SELL ALERT: $${esc(p.symbol)}</b> (${chainName(p.chain)})\n\n${fresh.map(([, r]) => "• " + esc(r)).join("\n")}\n\nNow ${price(pr)} · ${pct(fromPick)} since pick · Liq ${fmt(liq)}\n<code>${esc(p.address)}</code>\n\n<i>Not financial advice.</i>`,
          [[{text:"Open in scanner", url:siteLink(p.chain, p.address)}]]);
      } else if (fromPick >= 100 && !p.sent.x2) {
        p.sent.x2 = Date.now();
        await broadcast(state, `💰 <b>$${esc(p.symbol)} is up ${fromPick.toFixed(0)}% since the pick.</b>\nMany degens take their initial out here.\n<code>${esc(p.address)}</code>\n\n<i>Not financial advice.</i>`, [[{text:"Open in scanner", url:siteLink(p.chain, p.address)}]]);
      }
      if (Date.now() - p.pickedAt > MONITOR_HOURS * 3600000) p.status = "done";
    }
  }
  state.picks = state.picks.filter(p => p.status !== "done" || Date.now() - p.pickedAt < 7 * 86400000).slice(0, 30);
}

/* ---------- Pick ---------- */
async function pick(state,env){
  const forensics=createMadeOnSol(env);
  const rows = await scan();
  state.lastScan = {at:new Date().toISOString(),tokens:rows.length};
  const active = state.picks.filter(p => p.status !== "done").length;
  if (active >= MAX_ACTIVE) return console.log("Max active picks reached.");
  if (Date.now() - (state.lastPickAt || 0) < MIN_MINUTES_BETWEEN_PICKS * 60000) return console.log("Waiting between picks.");
  const seen = new Set([...state.picks.map(p => p.key), ...(state.recentKeys || [])]);
  const cands = rows.map(t => [t, moverScore(t)]).filter(([t, s]) => s > 0 && !seen.has(t.key) && (t.chain === "solana" || GOPLUS_CHAIN[t.chain])).sort((a, b) => b[1] - a[1]).slice(0, 6).map(x => x[0]);
  console.log(`Scanned ${rows.length} tokens, ${cands.length} candidates.`);
  let best = null;
  for (const t of cands) {
    try {
      const r = await deepCheck(t);
      if (!r.hard.length && r.score >= PICK_MIN_SCORE && t.chain === "solana") {
        const f = await forensics.inspect(t.address);
        r.forensics = f;
        state.lastForensics = {at:new Date().toISOString(), sources:f.sources, coverage:f.coverage};
        console.log("MadeOnSol",t.symbol,JSON.stringify(f.sources),f.coverage,"reject",f.reject);
        if (f.sources.bundle !== "ok" || f.evidence.bundleHeldPct === null) r.hard.push("Launch bundle evidence unavailable");
        if (f.reject) r.hard.push(...f.reasons.map(x=>x.detail));
        else {
          r.score = Math.max(0,r.score-f.penalty);
          r.warn.push(...f.reasons.map(x=>x.detail));
          if (f.coverage !== "available") r.warn.push("Launch forensics incomplete: "+f.missing.join(", "));
        }
      }
      console.log(t.symbol,t.chain,r.score,r.hard.join(","));
      if (!r.hard.length && r.score >= PICK_MIN_SCORE && (!best || r.score > best.r.score)) best={t,r};
      state.recentKeys=[...(state.recentKeys||[]),t.key].slice(-200);
    } catch(e) { console.log(t.symbol, "check failed:", e.message); }
    
  }
  if (!best) return console.log("No token passed every check this run.");
  const {t, r} = best;
  state.picks.unshift({key:t.key, chain:t.chain, address:t.address, symbol:t.symbol, name:t.name, url:t.url, pickedAt:Date.now(), pickPrice:t.price, pickLiq:t.liq, peak:t.price, last:{price:t.price, liq:t.liq, mcap:t.mcap}, score:r.score, base:r.base, forensics:r.forensics, status:"mon"});
  state.lastPickAt = Date.now();
  const lines = [...r.good.map(m => "✅ " + esc(m)), ...r.warn.map(m => "⚠️ " + esc(m)), ...r.bad.map(m => "❌ " + esc(m))].slice(0, 10).join("\n");
  const forensicLine = r.forensics ? "\\n\\nLaunch forensics: "+esc(r.forensics.coverage)+" coverage; bundle held "+esc(String(r.forensics.evidence.bundleHeldPct))+"%. "+(r.forensics.missing.length?"Missing: "+esc(r.forensics.missing.join(", ")):"") : "";
  await broadcast(state,
    `🔥 <b>Scanner pick: $${esc(t.symbol)}</b> · ${esc(t.name)}\n${chainName(t.chain)} · Score <b>${r.score}/100</b>\n\n<b>CA</b> (tap to copy)\n<code>${esc(t.address)}</code>\n\nPrice ${price(t.price)} · MC ${fmt(t.mcap)} · Liq ${fmt(t.liq)}\n${r.dep ? "Deployer: " + r.dep + "\n" : ""}\n<b>Why I picked it</b>\n${lines}\n\nHope say you go dey so you can sell at the right time. I'll keep monitoring and alert you if I see a bad move.\n\n<i>Not financial advice. A pick is a screen result, not a promise. DYOR.</i>`,
    [[{text:"Check it on the website", url:siteLink(t.chain, t.address)}]]);
}


state.subscribers ||= []; state.picks ||= [];
if(env.BOT_DRY_RUN === "false") await handleCommands(state);
await monitor(state);
await pick(state,env);
return state;
}
export class BotState {
 constructor(state,env){this.state=state;this.env=env;this.queue=Promise.resolve();}
 async fetch(request){
 if(new URL(request.url).pathname==="/health" && request.method==="GET"){
 const last=await this.state.storage.get("last-run");
 return Response.json({ok:!!last?.ok,dryRun:this.env.BOT_DRY_RUN!=="false",lastRun:last?.at||null,scanAt:last?.scan?.at||null,scanned:last?.scan?.tokens??null,forensics:last?.forensics??null},{status:last?.ok?200:503,headers:{"cache-control":"no-store"}});
 }
 if(new URL(request.url).pathname==="/bootstrap" && request.method==="POST"){
 if(new URL(request.url).hostname!=="bot.internal" || request.headers.get("x-scangem-bootstrap")!=="1") return new Response("Forbidden",{status:403});
 if(this.env.BOT_DRY_RUN!=="true") return new Response("Dry run required",{status:409});
 if(await this.state.storage.get("bootstrap-complete")) return Response.json({ok:true,initialized:true});
 let incoming;try{incoming=await request.json();}catch{return new Response("Invalid JSON",{status:400});}
 if(!incoming||!Array.isArray(incoming.picks)||!Array.isArray(incoming.subscribers)||!Number.isSafeInteger(incoming.lastUpdateId)||incoming.lastUpdateId<0) return new Response("Invalid state",{status:400});
 await this.state.storage.transaction(async txn=>{if(await txn.get("bootstrap-complete")) return;await txn.put("bot-dry-run",incoming);await txn.put("bootstrap-complete",true);});
 return Response.json({ok:true,picks:incoming.picks.length,subscribers:incoming.subscribers.length});
 }
 if(request.method!=="POST") return new Response("Method not allowed",{status:405});
 const job=this.queue.then(async()=>{
 const dryRun=this.env.BOT_DRY_RUN!=="false";
 if(!dryRun&&!this.env.TELEGRAM_BOT_TOKEN) return Response.json({ok:false,error:"Token missing"},{status:503});
 const key=dryRun?"bot-dry-run":"bot";
 const state=await this.state.storage.get(key)||{lastUpdateId:0,subscribers:[],picks:[],lastPickAt:0,recentKeys:[]};
 try{
 await runBot(this.env,state);
 await this.state.storage.put(key,state);
 await this.state.storage.put("last-run",{at:new Date().toISOString(),ok:true,dryRun,candidates:state.picks.length,scan:state.lastScan,forensics:state.lastForensics||null});
 return Response.json({ok:true,dryRun});
 }catch(e){
 console.error("Bot run failed",String(e));
 await this.state.storage.put("last-run",{at:new Date().toISOString(),ok:false,dryRun,scan:state.lastScan||null});
 return Response.json({ok:false},{status:500});
 }
 });
 this.queue=job.catch(()=>{});return job;
 }
}
export async function runScheduledBot(env){
 const id=env.BOT_STATE.idFromName("scangem-bot");
 const response=await env.BOT_STATE.get(id).fetch("https://bot.internal/run",{method:"POST"});
 if(!response.ok) throw new Error("Bot run failed: "+response.status);
}
