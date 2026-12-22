// Meme Coin Scanner: Degen Telegram bot
// Runs on GitHub Actions every 5 minutes. No dependencies (Node 20+ has fetch).
//
// Each run:
//   1. Reads Telegram messages: /start subscribes, /stop unsubscribes, /status lists monitored tokens.
//   2. Monitors earlier picks and sends SELL alerts with the reason.
//   3. Scans DexScreener for movers, deep-checks the best ones (RugCheck / GoPlus),
//      and sends one new pick with its CA, reasons and a link to the website.
//   4. Saves state to data/degen-bot-state.json (the workflow commits it).
//
// Secrets (GitHub → Settings → Secrets and variables → Actions):
//   TELEGRAM_BOT_TOKEN  required, from @BotFather
//   TELEGRAM_CHAT_ID    optional, your own chat ID or a channel like @mychannel (always receives alerts)
// Variables (optional):
//   SITE_URL            defaults to the GitHub Pages v13 page

import fs from "node:fs";

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const OWNER_CHAT = (process.env.TELEGRAM_CHAT_ID || "").trim();
const SITE_URL = process.env.SITE_URL || "https://scangem.github.io/meme-coin-scanner/meme-coin-scanner-v13.html";
const STATE_FILE = "data/degen-bot-state.json";
const API = "https://api.dexscreener.com";
const PICK_MIN_SCORE = 65;          // momentum lane (older, proven movers)
const EARLY_MIN_SCORE = 55;         // early lane (fresh launches: less history, so a slightly lower bar; hard safety rules are unchanged)
const MIN_MINUTES_BETWEEN_PICKS = 30;
const MAX_EARLY_PER_RUN = 6, MAX_MOM_PER_RUN = 2;   // target: 10+ picks per hour even when GitHub delays runs
const RETRY_MINUTES = 15;           // a token that was only "not strong enough yet" is re-checked after this
const MAX_ACTIVE = 40;
const EARLY = {minAgeMin:5, maxAgeH:8, minMcap:8000, maxMcap:Infinity, minLiq:3000, minTrades1h:10, minBuyRatio:.55};
const MONITOR_HOURS = 48;

if (!TOKEN) { console.error("TELEGRAM_BOT_TOKEN secret is missing."); process.exit(1); }

const SEARCH_TERMS = ["pump","meme","pepe","doge","inu","cat","frog","trump","ai","moon","bonk","sol","coin","baby","king","wif","goat","pumpswap","raydium","fart"];
const LAUNCHPAD_FILE = "data/launchpad-feed.json"; // brand-new launches, refreshed every 5 min by the launchpad workflow
const FEEDS = ["/token-profiles/latest/v1","/token-boosts/latest/v1","/community-takeovers/latest/v1"];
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
function loadState(){
  try { return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")); }
  catch { return {lastUpdateId:0, subscribers:[], picks:[], lastPickAt:0, recentKeys:[]}; }
}
function saveState(s){ fs.mkdirSync("data", {recursive:true}); fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2)); }
const siteLink = (chain, addr) => `${SITE_URL}?token=${encodeURIComponent(chain + ":" + addr)}`;

/* ---------- Telegram ---------- */
async function tg(method, body){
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
      await tg("sendMessage", {chat_id:chat, parse_mode:"HTML", disable_web_page_preview:true, text:`<b>Monitoring</b>\n\n${lines}`});
    }
  }
}

/* ---------- GeckoTerminal firehose: thousands of new pools, no key needed ---------- */
const GT = "https://api.geckoterminal.com/api/v2";
const GT_CHAIN = {solana:"solana", eth:"ethereum", bsc:"bsc", base:"base", arbitrum:"arbitrum", polygon_pos:"polygon", optimism:"optimism", avax:"avalanche"};
const GT_JOBS = [["solana","new_pools",6],["solana","trending_pools",1],["bsc","new_pools",3],["base","new_pools",3],["eth","new_pools",2],["arbitrum","new_pools",1],["polygon_pos","new_pools",1],["optimism","new_pools",1],["avax","new_pools",1]];  // 19 calls, under the free 30/min limit
function gtToPair(net, d, tokens){
  const a = d.attributes || {}, rel = d.relationships || {};
  const baseId = rel.base_token?.data?.id || ""; const addr = baseId.slice(net.length + 1);
  if (!addr) return null;
  const tk = tokens.get(baseId) || {};
  const n = (a.name || "").split(" / ");
  const num = x => x == null ? 0 : Number(x) || 0;
  const tx = k => a.transactions?.[k] ? {buys:a.transactions[k].buys || 0, sells:a.transactions[k].sells || 0} : undefined;
  const pc = a.price_change_percentage || {};
  return {chainId:GT_CHAIN[net], dexId:rel.dex?.data?.id, pairAddress:a.address, url:`https://www.geckoterminal.com/${net}/pools/${a.address}`,
    baseToken:{address:addr, symbol:tk.symbol || n[0] || "?", name:tk.name || n[0] || "?"}, quoteToken:{symbol:n[1] || ""},
    priceUsd:a.base_token_price_usd, liquidity:{usd:num(a.reserve_in_usd)}, marketCap:num(a.market_cap_usd), fdv:num(a.fdv_usd),
    volume:{m5:num(a.volume_usd?.m5), h1:num(a.volume_usd?.h1), h6:num(a.volume_usd?.h6), h24:num(a.volume_usd?.h24)},
    priceChange:{m5:num(pc.m5), h1:num(pc.h1), h6:num(pc.h6), h24:num(pc.h24)},
    txns:{m5:tx("m5"), h1:tx("h1"), h6:tx("h6"), h24:tx("h24")}, pairCreatedAt:a.pool_created_at ? Date.parse(a.pool_created_at) : null,
    info:{imageUrl:tk.image_url || "", websites:[], socials:[]}};
}
async function gtPools(){
  const out = [];
  const jobs = GT_JOBS.flatMap(([net, kind, pages]) => Array.from({length:pages}, (_, i) => [net, kind, i + 1]));
  let fails = 0;
  for (const [net, kind, pg] of jobs) {
    try {
      let d; try { d = await getJSON(`${GT}/networks/${net}/${kind}?page=${pg}&include=base_token`, 1); } catch { await sleep(8000); d = await getJSON(`${GT}/networks/${net}/${kind}?page=${pg}&include=base_token`, 1); }
      const toks = new Map((d.included || []).filter(x => x.type === "token").map(x => [x.id, x.attributes]));
      for (const x of d.data || []) { const p = gtToPair(net, x, toks); if (p) out.push(p); }
    } catch { if (++fails >= 4) break; }
    await sleep(2300);
  }
  return out;
}

/* ---------- Scan ---------- */
async function scan(){
  const urls = [...FEEDS, ...SEARCH_TERMS.map(q => `/latest/dex/search?q=${q}`)];
  const res = await Promise.allSettled(urls.map(u => getJSON(API + u)));
  const tokens = new Map(), pairs = [];
  res.forEach((r, i) => {
    if (r.status !== "fulfilled") return;
    if (urls[i].startsWith("/latest/dex/search")) pairs.push(...(r.value.pairs || []));
    else for (const t of (Array.isArray(r.value) ? r.value : [])) if (t.chainId && t.tokenAddress) tokens.set(t.chainId + ":" + t.tokenAddress, t);
  });
  // Fresh launches from the launchpad feed (pump.fun, bonk.fun, LaunchLab, four.meme...). These are the early ones.
  try {
    const lf = JSON.parse(fs.readFileSync(LAUNCHPAD_FILE, "utf8"));
    const fresh = (lf.tokens || []).filter(x => x.address && x.chain && Date.now() - (x.createdAt || 0) < 8 * 3600000)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 150);
    for (const x of fresh) tokens.set(x.chain + ":" + x.address, {chainId:x.chain, tokenAddress:x.address});
  } catch {}
  // GeckoTerminal: the newest pools on every chain. Newest ~150 get enriched by DexScreener (socials, real liquidity).
  let gt = [];
  try { gt = await gtPools(); } catch (e) { console.log("geckoterminal:", e.message); }
  console.log("GeckoTerminal pools:", gt.length);
  pairs.push(...gt);
  gt.filter(p => p.pairCreatedAt && Date.now() - p.pairCreatedAt < 8 * 3600000 && (p.marketCap || p.fdv || 0) >= 4000)
    .sort((a, b) => b.pairCreatedAt - a.pairCreatedAt).slice(0, 150)
    .forEach(p => { const k = p.chainId + ":" + p.baseToken.address; if (!tokens.has(k)) tokens.set(k, {chainId:p.chainId, tokenAddress:p.baseToken.address}); });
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
// Memory between scans: market cap, liquidity and trading speed per token, so the bot can see direction, not just a snapshot.
let SNAPS = {};
function recordSnaps(rows){
  const now = Date.now();
  for (const t of rows) {
    if (!t.mcap || t.mcap < 5000 || !t.created || now - t.created > 12 * 3600000) continue;
    const a = (SNAPS[t.key] ||= []);
    if (a.length && now - a[a.length - 1].at < 3 * 60000) continue;
    a.push({at:now, mc:Math.round(t.mcap), liq:Math.round(t.liq), tr5:t.m5 ? t.m5.b + t.m5.s : 0});
    if (a.length > 8) a.shift();
  }
  const keys = Object.keys(SNAPS);
  for (const k of keys) if (now - SNAPS[k][SNAPS[k].length - 1].at > 3 * 3600000) delete SNAPS[k];
  if (keys.length > 300) for (const k of keys.sort((x, y) => SNAPS[x][SNAPS[x].length - 1].at - SNAPS[y][SNAPS[y].length - 1].at).slice(0, keys.length - 300)) delete SNAPS[k];
}
function trendOf(key){
  const a = SNAPS[key]; if (!a || a.length < 2) return null;
  const f = a[0], l = a[a.length - 1], mins = (l.at - f.at) / 60000; if (mins < 4) return null;
  const mcG = (l.mc / f.mc - 1) * 100, liqG = f.liq ? (l.liq / f.liq - 1) * 100 : 0;
  let bonus = 0, note = "";
  if (mcG > 5 && liqG > -5) { bonus = Math.min(8, mcG / 5); note = `Market cap grew ${mcG.toFixed(0)}% over my last ${Math.round(mins)} min of scans while liquidity held`; }
  else if (mcG < -15) { bonus = -8; note = `Market cap fell ${Math.abs(mcG).toFixed(0)}% over my last ${Math.round(mins)} min of scans`; }
  if (liqG < -20) { bonus -= 8; note = `Liquidity fell ${Math.abs(liqG).toFixed(0)}% over my last ${Math.round(mins)} min of scans`; }
  return {bonus, note, mcG, liqG, up: bonus > 0};
}
// Two lanes. EARLY catches fresh launches before they run; MOMENTUM keeps the older, proven movers.
// Returns {lane, score} or null. There is no market cap ceiling on the momentum lane any more.
function moverScore(t){
  const ageH = t.created ? (Date.now() - t.created) / 3600000 : 99;
  const trades1 = t.h1 ? t.h1.b + t.h1.s : 0, trades5 = t.m5 ? t.m5.b + t.m5.s : 0;
  const mc = t.mcap || 0;
  const hasSocial = t.hasX || t.hasTg || t.hasWeb;
  const br1 = trades1 ? t.h1.b / trades1 : 0;
  const br5 = trades5 >= 6 ? t.m5.b / trades5 : br1;

  // ---- EARLY lane ----
  const ageMin = ageH * 60;
  if (ageMin >= EARLY.minAgeMin && ageH <= EARLY.maxAgeH && mc >= EARLY.minMcap && mc <= EARLY.maxMcap && t.liq >= EARLY.minLiq
      && t.vol1 >= 500 && (trades1 >= EARLY.minTrades1h || trades5 >= 8) && br1 >= EARLY.minBuyRatio && (t.c5 ?? 0) > -12 && (t.c1 ?? 0) > -25 && mc / t.liq <= 40) {
    // skip vertical charts: buying a token that already went 5x in an hour or +60% in 5 min is chasing the top
    if ((t.c1 ?? 0) <= 400 && (t.c5 ?? 0) <= 60) {
      const wash = t.liq > 0 && t.vol1 / t.liq > 25;                       // volume 25x liquidity in 1h smells like wash trading
      const avgTrade = trades1 ? t.vol1 / trades1 : 0;
      const accel = trades1 >= 10 ? (trades5 * 12) / trades1 : 1;          // >1 means trading is speeding up vs the hourly average
      const tr = trendOf(t.key);
      const velocity = Math.min(60, trades1) / 60 + Math.min(20, trades5) / 20;       // 0..2
      const score = br1 * 35 + br5 * 20 + velocity * 12 + Math.min(Math.max(t.c1 ?? 0, 0), 150) / 12
        + Math.min(3, t.vol1 / Math.max(1, t.liq)) * 6 + Math.max(0, 3 - ageH) * 3 + (hasSocial ? 6 : 0) + (t.liq / mc >= .08 ? 6 : 0)
        + Math.max(-6, Math.min(8, (accel - 1) * 6))                        // reward accelerating activity, punish fading activity
        + (tr ? tr.bonus : 0)                                               // reward tokens whose market cap and liquidity keep growing across scans
        - (wash ? 15 : 0) - (avgTrade && avgTrade < 8 ? 8 : 0)              // penalise suspected wash trading and dust-size trades
        - ((t.c5 ?? 0) > 35 ? 5 : 0);                                       // small penalty for entering after a fresh spike
      return {lane:"early", score};
    }
  }

  // ---- MOMENTUM lane ----
  if (ageH > 24 || t.liq < 8000 || t.vol1 < 5000 || trades1 < 40) return null;
  if (!hasSocial) return null;
  if (mc && mc / t.liq > 50) return null;
  if (br1 < .52 || !(t.c1 > 0) || (t.c5 ?? 0) < -15) return null;
  return {lane:"momentum", score: br1 * 40 + br5 * 20 + Math.min(t.c1, 200) / 10 + Math.min(3, t.vol1 / t.liq) * 8 + Math.max(0, 6 - ageH) * 1.5 + Math.log10(t.liq) * 2};
}

/* ---------- Deep check (same rules as the website) ---------- */
const rugcheck = a => getJSON(`https://api.rugcheck.xyz/v1/tokens/${a}/report`);
async function goplus(chain, a){ const d = await getJSON(`https://api.gopluslabs.io/api/v1/token_security/${GOPLUS_CHAIN[chain]}?contract_addresses=${a}`); return (d.result || {})[a.toLowerCase()] || null; }
function solTop10(d){ const k = d.knownAccounts || {}; const pool = h => ["AMM","LOCKER"].includes(k[h.owner]?.type) || ["AMM","LOCKER"].includes(k[h.address]?.type);
  return (d.topHolders || []).filter(h => !pool(h)).slice(0, 10).reduce((a, h) => a + (h.pct || 0), 0); }
async function deepCheck(t, lane = "momentum"){
  const good = [], warn = [], bad = [], hard = []; let pts = 0, dep = "", base = {};
  const G = (p, m) => { pts += p; good.push(m); }, W = (p, m) => { pts -= p; warn.push(m); }, B = (p, m) => { pts -= p; bad.push(m); };
  const br = Math.round(t.h1.b / (t.h1.b + t.h1.s) * 100);
  if (br >= 60) G(8, `Strong buy pressure: ${br}% buys in the last hour (${t.h1.b + t.h1.s} trades)`); else G(3, `More buys than sells: ${br}% buys in 1h`);
  G(Math.min(8, t.c1 / 15), `Up ${pct(t.c1)} in 1h with ${fmt(t.vol1)} volume`);
  if (t.liq >= 50000) G(8, `Healthy liquidity: ${fmt(t.liq)}`); else if (t.liq >= 20000) G(4, `OK liquidity: ${fmt(t.liq)}`); else W(4, `Thin liquidity: ${fmt(t.liq)}`);
  if (t.hasX && t.hasTg) G(4, "Has both X and Telegram"); else if (t.hasX) G(2, "Has an X account");
  if (t.mcap && t.mcap / t.liq > 25) W(6, `Market cap is ${Math.round(t.mcap / t.liq)}x liquidity`);
  const tr = trendOf(t.key);
  if (tr?.note) { if (tr.bonus > 0) G(5, tr.note); else W(6, tr.note); }
  if (lane === "early") {
    const ageMin = Math.round((Date.now() - t.created) / 60000);
    G(6, `Early entry: launched ${ageMin < 90 ? ageMin + " min" : (ageMin / 60).toFixed(1) + " h"} ago at ${fmt(t.mcap)} market cap`);
    if (t.liq >= 8000 && t.mcap && t.liq / t.mcap >= .08) G(3, `Liquidity is ${(t.liq / t.mcap * 100).toFixed(0)}% of market cap`);
  }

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
    for (let i = 0; i < byChain[c].length; i += 30) {
      try { const d = await getJSON(`${API}/tokens/v1/${c}/${byChain[c].slice(i, i + 30).map(p => p.address).join(",")}`); pairs.push(...(Array.isArray(d) ? d : d.pairs || [])); } catch {}
    }
    if (!pairs.length) continue;
    for (const p of byChain[c]) {
      const pair = pairs.filter(x => (x.baseToken?.address || "").toLowerCase() === p.address.toLowerCase()).sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0];
      if (!pair) continue;
      const pr = Number(pair.priceUsd) || 0, liq = pair.liquidity?.usd || 0, m5 = pair.txns?.m5 || {}, c5 = pair.priceChange?.m5;
      p.last = {price:pr, liq, mcap:pair.marketCap || pair.fdv || 0, at:Date.now()};
      p.peak = Math.max(p.peak || 0, pr);
      const fromPick = (pr / p.pickPrice - 1) * 100, fromPeak = (pr / p.peak - 1) * 100, liqDrop = (1 - liq / p.pickLiq) * 100;
      const reasons = [];
      if (liqDrop >= 30 && p.pickLiq) reasons.push(["liq", `Liquidity dropped ${liqDrop.toFixed(0)}% since the pick (${fmt(p.pickLiq)} → ${fmt(liq)}). The dev may be pulling liquidity.`]);
      const early = p.lane === "early", peakLimit = early ? -45 : -35, pickLimit = early ? -40 : -30;
      if (fromPeak <= peakLimit) reasons.push(["peak", `Price is down ${Math.abs(fromPeak).toFixed(0)}% from its top since the pick. Momentum has turned.`]);
      if (fromPick <= pickLimit) reasons.push(["pick", `Price is ${Math.abs(fromPick).toFixed(0)}% below the pick price. The setup failed.`]);
      if (fromPick >= 100 && fromPeak <= -25) reasons.push(["trail", `Profit protection: it hit ${pct((p.peak / p.pickPrice - 1) * 100)} at the top and has given back ${Math.abs(fromPeak).toFixed(0)}%. Consider locking in what is left.`]);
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
      } else if (fromPick >= 300 && !p.sent.x4) {
        p.sent.x4 = Date.now(); p.sent.x2 = p.sent.x2 || Date.now();
        await broadcast(state, `🚀 <b>$${esc(p.symbol)} is up ${fromPick.toFixed(0)}% since the pick.</b>\nYour initial is already out, so this is house money. Watch for a drop from the top.\n<code>${esc(p.address)}</code>\n\n<i>Not financial advice.</i>`, [[{text:"Open in scanner", url:siteLink(p.chain, p.address)}]]);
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
async function pick(state){
  const active = state.picks.filter(p => p.status !== "done").length;
  if (active >= MAX_ACTIVE) return console.log("Max active picks reached.");
  const now = Date.now();
  const rows = await scan();
  SNAPS = state.snaps || {}; recordSnaps(rows); state.snaps = SNAPS;
  state.checked ||= {};                       // key -> {at, final}: final=true means a hard safety fail (never re-check)
  for (const k in state.checked) if (now - state.checked[k].at > 6 * 3600000) delete state.checked[k];
  const seen = new Set(state.picks.map(p => p.key));
  const skip = k => seen.has(k) || (state.checked[k] && (state.checked[k].final || now - state.checked[k].at < RETRY_MINUTES * 60000));
  const ok = t => t.chain === "solana" || GOPLUS_CHAIN[t.chain];
  const scored = rows.map(t => ({t, m:moverScore(t)})).filter(x => x.m && !skip(x.t.key) && ok(x.t));
  const pickLane = (lane, n) => scored.filter(x => x.m.lane === lane).sort((a, b) => b.m.score - a.m.score).slice(0, n).map(x => ({t:x.t, lane}));
  const cands = [...pickLane("early", 18), ...pickLane("momentum", 4)];
  console.log(`Scanned ${rows.length} tokens, ${cands.length} candidates (${cands.filter(c => c.lane === "early").length} early).`);
  const passed = {early:[], momentum:[]};
  for (const {t, lane} of cands) {
    try {
      const r = await deepCheck(t, lane);
      console.log(lane, t.symbol, t.chain, fmt(t.mcap), r.score, r.hard.join(","));
      const min = lane === "early" ? EARLY_MIN_SCORE : PICK_MIN_SCORE;
      state.checked[t.key] = {at:Date.now(), final:r.hard.length > 0};
      if (!r.hard.length && r.score >= min) passed[lane].push({t, r, lane});
    } catch (e) { console.log(t.symbol, "check failed:", e.message); state.checked[t.key] = {at:Date.now(), final:false}; }
    await sleep(400);
  }
  let sent = 0;
  const room = Math.max(0, MAX_ACTIVE - active);
  const send = [...passed.early.sort((a, b) => b.r.score - a.r.score).slice(0, MAX_EARLY_PER_RUN), ...passed.momentum.sort((a, b) => b.r.score - a.r.score).slice(0, MAX_MOM_PER_RUN)].slice(0, room);
  for (const b of send) { await sendPick(state, b.t, b.r, b.lane); sent++; }
  console.log(`Passed deep checks: ${passed.early.length} early, ${passed.momentum.length} momentum. Sent ${sent}.`);
}
async function sendPick(state, t, r, lane){
  state.picks.unshift({key:t.key, lane, chain:t.chain, address:t.address, symbol:t.symbol, name:t.name, url:t.url, pickedAt:Date.now(), pickPrice:t.price, pickLiq:t.liq, pickMcap:t.mcap, peak:t.price, last:{price:t.price, liq:t.liq, mcap:t.mcap}, score:r.score, base:r.base, status:"mon"});
  if (lane === "early") state.lastEarlyAt = Date.now(); else state.lastPickAt = Date.now();
  const lines = [...r.good.map(m => "✅ " + esc(m)), ...r.warn.map(m => "⚠️ " + esc(m)), ...r.bad.map(m => "❌ " + esc(m))].slice(0, 11).join("\n");
  const tier = r.score >= 85 ? "A (strongest)" : r.score >= 72 ? "B (solid)" : "C (speculative)";
  const stop = lane === "early" ? 40 : 30;
  const plan = `\n<b>Plan</b>\nConviction: <b>${tier}</b>. Take your initial out at 2x and let the rest ride. I'll alert you on a ${stop}% drop from entry, a ${lane === "early" ? 45 : 35}% drop from the top, liquidity pulls, dev selling and heavy dumps.`;
  const head = lane === "early" ? "🌱 <b>EARLY pick" : "🔥 <b>Momentum pick";
  const risk = lane === "early" ? "\n\n<i>Early picks are fresh launches: bigger upside, bigger risk. Use a small size.</i>" : "";
  await broadcast(state,
    `${head}: $${esc(t.symbol)}</b> · ${esc(t.name)}\n${chainName(t.chain)} · Score <b>${r.score}/100</b>\n\n<b>CA</b> (tap to copy)\n<code>${esc(t.address)}</code>\n\nPrice ${price(t.price)} · MC ${fmt(t.mcap)} · Liq ${fmt(t.liq)}\n${r.dep ? "Deployer: " + r.dep + "\n" : ""}\n<b>Why I picked it</b>\n${lines}\n${plan}\n\nHope say you go dey so you can sell at the right time.${risk}\n\n<i>Not financial advice. A pick is a screen result, not a promise. DYOR.</i>`,
    [[{text:"Check it on the website", url:siteLink(t.chain, t.address)}]]);
}

/* ---------- Run ---------- */
const state = loadState();
state.subscribers ||= []; state.picks ||= [];
try { await handleCommands(state); } catch(e) { console.log("commands:", e.message); }
try { await monitor(state); } catch(e) { console.log("monitor:", e.message); }
try { await pick(state); } catch(e) { console.log("pick:", e.message); }
saveState(state);
console.log(`Done. ${recipients(state).length} recipient(s), ${state.picks.filter(p => p.status !== "done").length} token(s) monitored.`);
