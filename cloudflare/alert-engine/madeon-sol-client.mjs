import { assessLaunch } from "./madeon-sol-policy.mjs";
const BASE = "https://madeonsol.com/api/v1";
const validMint = s => typeof s === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
const num = x => typeof x === "number" && Number.isFinite(x) ? x : null;
export function createMadeOnSol(env, fetcher = fetch) {
  const cache = new Map();
  async function get(mint, type) {
    if (!validMint(mint)) return {status:"invalid_mint"};
    if (!env.MADEONSOL_KEY) return {status:"unconfigured"};
    const k = type + ":" + mint, old = cache.get(k);
    if (old && old.until > Date.now()) return old.value;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    let value;
    try {
      const r = await fetcher(BASE + "/tokens/" + encodeURIComponent(mint) + "/" + type, {headers:{Authorization:"Bearer " + env.MADEONSOL_KEY,Accept:"application/json"},signal:controller.signal});
      if (!r.ok) value = {status:r.status===403?"tier_unavailable":r.status===429?"rate_limited":"upstream_error"};
      else value = {status:"ok",data:await r.json()};
    } catch { value = {status:"unavailable"}; }
    finally { clearTimeout(timer); }
    if(value.status==="ok") {
      if(cache.size>=200) cache.delete(cache.keys().next().value);
      cache.set(k,{until:Date.now()+(type==="bundle"?60000:180000),value});
    }
    return value;
  }
  return {async inspect(mint) {
    // Sequential requests; no automatic paid-plan assumptions.
    const b = await get(mint,"bundle"), r = await get(mint,"risk");
    const bundle = b.data?.bundle;
    const held = num(bundle?.held_pct_of_supply);
    // Provider documents this field as a 0–1 ratio despite its name.
    const evidence = {
      bundleHeldPct: held===null ? null : held*100,
      sameSlot: bundle?.bundle_kind==="same_slot",
      bundleExited: typeof bundle?.fully_exited==="boolean" ? bundle.fully_exited : null,
      riskScore: num(r.data?.score), riskBand: r.data?.band,
    };
    const policy = assessLaunch(evidence);
    return {...policy, sources:{bundle:b.status,risk:r.status}, evidence:{
      bundleKind:bundle?.bundle_kind ?? null,bundleHeldPct:evidence.bundleHeldPct,
      walletCount:num(bundle?.wallet_count),bundleExited:evidence.bundleExited,
      riskScore:evidence.riskScore,riskBand:evidence.riskBand ?? null,
      riskFactors:Array.isArray(r.data?.factors)?r.data.factors:[],
      dev:r.data?.dev ?? null
    }};
  }};
}
