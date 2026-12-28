// Pure policy: no network, no secret, no production changes.
const finite = x => typeof x === "number" && Number.isFinite(x);
export function assessLaunch(e = {}) {
  const reasons = [], missing = [];
  let penalty = 0, reject = false;
  const add = (code, detail, points = 0, block = false) => {
    reasons.push({code, detail}); penalty += points; reject ||= block;
  };
  if (finite(e.bundleHeldPct)) {
    if (e.bundleHeldPct > 15) add("bundle_supply", "Launch bundle holds " + e.bundleHeldPct + "% of supply", 0, true);
    else if (e.sameSlot === true && e.bundleHeldPct > 5) add("same_slot_supply", "Same-slot bundle holds " + e.bundleHeldPct + "%", 0, true);
    else if (e.bundleHeldPct > 5) add("bundle_concentration", "Bundle holds " + e.bundleHeldPct + "%", 10);
  } else missing.push("bundle_holdings");
  if (e.bundleExited === false) add("bundle_not_exited", "Bundle wallets still hold supply");
  if (finite(e.riskScore)) {
    if (e.riskScore >= 75) add("provider_risk", "Provider risk score " + e.riskScore, 0, true);
    else if (e.riskBand === "caution") add("provider_caution", "Provider flags caution", 12);
  } else missing.push("risk_score");
  if (e.deployer) {
    if (finite(e.deployer.priorLaunches)) add("deployer_history", e.deployer.priorLaunches + " prior launches");
    if (finite(e.deployer.verifiedRugs) && e.deployer.verifiedRugs > 0) add("verified_prior_rugs", e.deployer.verifiedRugs + " verified prior rugs", 0, true);
  } else missing.push("deployer_history");
  const w = e.wallets;
  if (w && finite(w.total) && w.total > 0) {
    if (finite(w.bundlers) && w.bundlers / w.total > .3) add("wallet_bundlers", w.bundlers + "/" + w.total + " classified wallets are bundlers", 0, true);
    if (finite(w.dumpers) && w.dumpers / w.total > .4) add("wallet_dumpers", w.dumpers + "/" + w.total + " classified wallets are dumpers", 8);
  } else missing.push("wallet_classification");
  return {reject, penalty, reasons, missing, coverage: missing.length ? "partial" : "available"};
}
