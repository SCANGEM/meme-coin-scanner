/**
 * SCANGEM Alert Engine — secure Cloudflare Worker foundation.
 *
 * Helius API key is stored only as a Cloudflare Worker secret:
 *   HELIUS_API_KEY
 *
 * Telegram webhook support remains dormant until KV and Telegram secrets
 * are configured and a deliberate cutover from GitHub Actions polling occurs.
 */

const SITE_URL = "https://scangem.github.io/meme-coin-scanner/meme-coin-scanner-v13.html";
const STATE_KEY = "telegram:state";
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };
const launchHistoryCache = new Map();
const launchHistoryRate = new Map();
const zerionTestCache = { at: 0, data: null };
const SITE_ORIGIN = "https://scangem.github.io";

function validSolanaAddress(value) {
  return typeof value === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value);
}

function corsHeaders(origin) {
  const headers = { ...JSON_HEADERS, "access-control-allow-methods": "GET, OPTIONS", "access-control-allow-headers": "Content-Type" };
  if (origin === SITE_ORIGIN) headers["access-control-allow-origin"] = SITE_ORIGIN;
  headers["vary"] = "Origin";
  return headers;
}

async function pumpLaunchHistory(address, apiKey) {
  const url = `https://mainnet.helius-rpc.com/v1/parsed-events/scan?api-key=${encodeURIComponent(apiKey)}`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      address,
      match: {
        programs: [{
          programId: "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
          instructions: ["create", "create_v2"],
          scope: "transaction"
        }]
      },
      returnShape: "count",
      limit: 1,
      budget: { maxScannedTransactions: 3000 },
    })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error) {
    const err = new Error("Helius scan request failed");
    err.upstreamStatus = response.status;
    throw err;
  }
  const scan = data.scan || {};
  const moreHistory = Boolean(data.paginationToken);
  return {
    status: moreHistory ? "partial" : "checked",
    provider: "Helius",
    network: "Solana mainnet",
    launchpad: "Pump.fun",
    address,
    sampledLaunches: Number(scan.matchedTransactions || 0),
    matchedTransactions: Number(scan.matchedTransactions || 0),
    scannedTransactions: Number(scan.scannedTransactions || 0),
    creditsCharged: Number(scan.creditsCharged || 0),
    stoppedOn: scan.stoppedOn || scan.stopped_on || "unknown",
    moreHistory,
    note: moreHistory
      ? "Partial history: the scan returned a pagination token. Additional history may contain more launches."
      : "No further matching Pump.fun create transactions were found in the scanned wallet history."
  };
}


const pumpActivityCache = new Map();
async function pumpDeveloperActivity(address, apiKey) {
  const url = `https://mainnet.helius-rpc.com/v1/parsed-events/scan?api-key=${encodeURIComponent(apiKey)}`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      address,
      match: {
        programs: [{
          programId: "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
          scope: "transaction"
        }]
      },
      limit: 100,
      budget: { maxScannedTransactions: 2000 }
    })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error) {
    const err = new Error("Parsed trading-history scan failed");
    err.upstreamStatus = response.status;
    throw err;
  }
  const rows = Array.isArray(data.data) ? data.data : [];
  const trades = [];
  for (const row of rows) {
    const parsed = row.parsed || {};
    const instructions = Array.isArray(row.instructions)
      ? row.instructions
      : (Array.isArray(parsed.instructions) ? parsed.instructions : []);
    for (const ix of instructions) {
      const program = String(ix.programName || "").toLowerCase();
      const name = String(ix.instructionName || "").toLowerCase();
      if (!program.includes("pump") && !["buy","buy_exact_sol_in","buy_v2","buy_exact_quote_in_v2","sell","sell_v2"].includes(name)) continue;
      const side = name.startsWith("buy") ? "buy" : name.startsWith("sell") ? "sell" : null;
      if (!side) continue;
      const args = ix.decoded?.args || {};
      const accounts = Array.isArray(ix.decoded?.accounts) ? ix.decoded.accounts : [];
      const mintAccount = accounts.find(a => /^(mint|base_mint|token_mint)$/i.test(String(a.name || "")));
      const mint = args.mint || args.base_mint || args.token_mint || mintAccount?.pubkey || null;
      trades.push({
        side,
        instruction: name,
        mint: typeof mint === "string" ? mint : null,
        blockTime: Number(row.blockTime || parsed.blockTime || 0) || null,
        signature: row.signature || null
      });
    }
  }
  const scan = data.scan || {};
  return {
    status: data.paginationToken ? "partial" : "checked",
    wallet: address,
    trades,
    tradeCount: trades.length,
    scannedTransactions: Number(scan.scannedTransactions || 0),
    matchedTransactions: Number(scan.matchedTransactions || rows.length),
    creditsCharged: Number(scan.creditsCharged || 0),
    stoppedOn: scan.stoppedOn || "unknown",
    moreHistory: Boolean(data.paginationToken),
    note: "Pump.fun trade instructions only. A buy or sell is not automatically proof of a developer exit; token and wallet roles must be reconciled before risk scoring."
  };
}


const developerProfileCache = new Map();
async function pumpDeveloperProfile(address, apiKey) {
  // Bound each profile lookup to 3 pages (up to 300 transactions) to
  // control Helius usage while looking further back for creator activity.
  const maxHistoryPages = 3;
  const rowsBySignature = new Map();
  let paginationToken = null;
  let pagesScanned = 0;
  let moreHistory = false;
  let historyPageError = null;

  while (pagesScanned < maxHistoryPages) {
    const requestBody = {
      address,
      limit: 100,
      sortOrder: "desc",
      commitment: "confirmed",
      status: "succeeded",
      tokenAccounts: "balanceChanged"
    };
    if (paginationToken) requestBody.paginationToken = paginationToken;

    const response = await fetch(`https://mainnet.helius-rpc.com/v1/parsed-events/transaction-history?api-key=${encodeURIComponent(apiKey)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(requestBody)
    });
    const page = await response.json().catch(() => ({}));
    if (!response.ok || page.error) {
      const err = new Error("Parsed developer history request failed");
      err.upstreamStatus = response.status;
      if (pagesScanned > 0) {
        historyPageError = "A later history page failed; results include only successfully retrieved pages.";
        break;
      }
      throw err;
    }

    pagesScanned++;
    const pageRows = Array.isArray(page.data) ? page.data : [];
    for (const row of pageRows) {
      const signature = row?.signature || row?.parsed?.signature;
      const key = signature || `page-${pagesScanned}-row-${rowsBySignature.size}`;
      if (!rowsBySignature.has(key)) rowsBySignature.set(key, row);
    }

    paginationToken = page.paginationToken || null;
    if (!paginationToken) break;
  }

  moreHistory = Boolean(paginationToken);
  const rows = [...rowsBySignature.values()];
  const launches = [];
  const tradeEvents = [];
  const tokenMovements = [];
  let walletRoleMatched = 0;
  let unverifiedTradeInstructionCount = 0;
  const unverifiedTradeSamples = [];
  const addressRoleCounts = {};
  const verifiedTradeRoles = new Set(["user", "buyer", "seller", "authority", "owner"]);
  const verifiedCreatorRoles = new Set(["creator"]);

  for (const row of rows) {
    const parsed = row.parsed || {};
    const instructions = Array.isArray(parsed.instructions)
      ? parsed.instructions
      : (Array.isArray(row.instructions) ? row.instructions : []);
    const blockTime = Number(parsed.blockTime || row.blockTime || 0) || null;
    const signature = row.signature || parsed.signature || null;
    const summary = parsed.summary || {};
    for (const ix of instructions) {
      const program = String(ix.programName || "").toLowerCase();
      if (!program.includes("pump")) continue;
      const name = String(ix.instructionName || "").toLowerCase();
      const args = ix.decoded?.args || {};
      const accounts = Array.isArray(ix.decoded?.accounts) ? ix.decoded.accounts : [];
      // Record only the supplied address's exact decoded account roles.
      // Substring matching is unsafe: configuration labels must never be
      // mistaken for trader/creator roles.
      for (const account of accounts) {
        if (!account || account.pubkey !== address) continue;
        const accountRole = String(account.name || "unknown").trim().toLowerCase();
        addressRoleCounts[accountRole] = (addressRoleCounts[accountRole] || 0) + 1;
      }
      const role = accounts.find(a =>
        a && a.pubkey === address &&
        verifiedCreatorRoles.has(String(a.name || "").trim().toLowerCase())
      );
      if (role) walletRoleMatched++;
      // Event instructions mirror the trade instruction; never count them as a second trade.
      if (name.endsWith("event")) continue;
      const wrappedSolMint = "So11111111111111111111111111111111111111112";
      const namedMintAccounts = accounts.filter(a =>
        a && /^(mint|base_mint|quote_mint|token_mint)$/i.test(String(a.name || "")) &&
        typeof a.pubkey === "string"
      );
      // PumpSwap commonly represents the traded token as either base_mint
      // or quote_mint. Select the non-wSOL side rather than assuming base_mint.
      const mintAccount = namedMintAccounts.find(a => a.pubkey !== wrappedSolMint) || null;
      // Pump.fun create/create_v2 expose the token creator as a decoded argument.
      // The "user" account is the transaction payer/signer and is NOT sufficient
      // by itself to prove creator identity.
      const creatorAccount = accounts.find(a =>
        a && verifiedCreatorRoles.has(String(a.name || "").trim().toLowerCase())
      );
      const creatorArg = typeof args.creator === "string" ? args.creator : null;
      const verifiedCreator = creatorArg === address
        ? "decoded_creator_argument"
        : creatorAccount?.pubkey === address
          ? "decoded_creator_account"
          : null;
      const argMintCandidates = [args.mint, args.base_mint, args.quote_mint, args.token_mint]
        .filter(value => typeof value === "string" && value !== wrappedSolMint);
      const mint = mintAccount?.pubkey || argMintCandidates[0] || null;
      if ((name === "create" || name === "create_v2") && verifiedCreator && typeof mint === "string") {
        launches.push({
          mint,
          instruction: name,
          blockTime,
          signature,
          creatorRole: verifiedCreator,
          creatorVerified: true
        });
      }
      if (/^(buy|buy_|sell|sell_)/.test(name)) {
        const userRole = accounts.find(a =>
          a && a.pubkey === address &&
          verifiedTradeRoles.has(String(a.name || "").trim().toLowerCase())
        );
        if (userRole) {
          tradeEvents.push({
            side: name.startsWith("buy") ? "buy" : "sell",
            instruction: name,
            mint: typeof mint === "string" ? mint : null,
            blockTime,
            signature,
            walletRole: userRole.name,
            walletRoleVerified: true
          });
        } else {
          unverifiedTradeInstructionCount++;
          if (unverifiedTradeSamples.length < 20) {
            unverifiedTradeSamples.push({
              side: name.startsWith("buy") ? "buy" : "sell",
              instruction: name,
              mint: typeof mint === "string" ? mint : null,
              blockTime,
              signature,
              walletAccountMatches: accounts
                .filter(a => a && (a.pubkey === address || a.address === address))
                .map(a => ({ name: String(a.name || "unknown"), pubkey: a.pubkey || null, address: a.address || null })),
              keyAccounts: accounts
                .filter(a => a && /(^(user|base_mint|quote_mint|mint|token_mint|pool)$)/i.test(String(a.name || "")))
                .slice(0, 8)
                .map(a => ({ name: String(a.name || "unknown"), pubkey: a.pubkey || null, address: a.address || null })),
              decodedArgKeys: Object.keys(args || {}).slice(0, 30),
              decodedArgs: Object.fromEntries(Object.entries(args || {}).slice(0, 12))
            });
          }
        }
      }
    }

    const transfers = Array.isArray(parsed.tokenTransfers)
      ? parsed.tokenTransfers
      : (Array.isArray(row.tokenTransfers) ? row.tokenTransfers : []);
    for (const transfer of transfers) {
      if (!transfer || transfer.fromUserAccount !== address && transfer.toUserAccount !== address) continue;
      tokenMovements.push({
        mint: transfer.mint || null,
        amount: Number(transfer.tokenAmount || transfer.amount || 0) || null,
        direction: transfer.toUserAccount === address ? "received" : "sent",
        counterparty: transfer.toUserAccount === address
          ? transfer.fromUserAccount || null
          : transfer.toUserAccount || null,
        blockTime,
        signature
      });
    }
  }

  const uniqueLaunches = [...new Map(launches.map(item => [item.signature + ":" + item.mint, item])).values()];
  const uniqueTrades = [...new Map(tradeEvents.map(item => [item.signature + ":" + item.side + ":" + item.mint, item])).values()];

  // Join verified creator launches to verified sell instructions for the same mint.
  // Transaction-level balance checks are deliberately capped to four unique sells
  // across the profile so a wallet scan cannot fan out into dozens of RPC requests.
  const developerExitAnalysis = [];
  for (const launch of uniqueLaunches) {
    const sells = uniqueTrades
      .filter(item => item.side === "sell" && item.mint === launch.mint &&
        item.blockTime && launch.blockTime && item.blockTime >= launch.blockTime)
      .sort((a, b) => a.blockTime - b.blockTime);
    const uniqueSellSignatures = [...new Set(sells.map(item => item.signature).filter(Boolean))];
    const episodes = [];
    for (const sell of sells) {
      const last = episodes[episodes.length - 1];
      if (!last || sell.blockTime - last.endedAt > 120) {
        episodes.push({
          startedAt: sell.blockTime,
          endedAt: sell.blockTime,
          instructionCount: 1,
          transactionSignatures: sell.signature ? [sell.signature] : []
        });
      } else {
        last.endedAt = sell.blockTime;
        last.instructionCount++;
        if (sell.signature && !last.transactionSignatures.includes(sell.signature)) {
          last.transactionSignatures.push(sell.signature);
        }
      }
    }
    const firstSell = sells[0] || null;
    const lastSell = sells[sells.length - 1] || null;
    developerExitAnalysis.push({
      mint: launch.mint,
      creatorVerified: true,
      launchSignature: launch.signature,
      launchTime: launch.blockTime,
      verifiedSellInstructionCount: sells.length,
      uniqueSellTransactionCount: uniqueSellSignatures.length,
      firstSellTime: firstSell?.blockTime || null,
      secondsToFirstSell: firstSell && launch.blockTime
        ? Math.max(0, firstSell.blockTime - launch.blockTime)
        : null,
      lastSellTime: lastSell?.blockTime || null,
      sellingDurationSeconds: firstSell && lastSell
        ? Math.max(0, lastSell.blockTime - firstSell.blockTime)
        : 0,
      sellEpisodes: episodes,
      transactionBalanceEvidence: [],
      balanceEvidenceStatus: uniqueSellSignatures.length ? "not_checked_sample_pending" : "no_verified_sell_transactions",
      note: "Sell instructions are counted only when the wallet matches a decoded user/seller role. Instruction count is not the same as independent sell decisions."
    });
  }

  const transactionChecks = [];
  const signaturesToCheck = [...new Set(developerExitAnalysis.flatMap(item => {
    const sells = uniqueTrades
      .filter(trade => trade.side === "sell" && trade.mint === item.mint &&
        trade.blockTime && item.launchTime && trade.blockTime >= item.launchTime)
      .sort((a, b) => a.blockTime - b.blockTime);
    const signatures = [...new Set(sells.map(trade => trade.signature).filter(Boolean))];
    return signatures.length <= 4 ? signatures : [signatures[0], signatures[Math.floor((signatures.length - 1) / 2)], signatures[signatures.length - 1]];
  }))].slice(0, 4);

  for (let i = 0; i < signaturesToCheck.length; i += 2) {
    const batch = signaturesToCheck.slice(i, i + 2);
    const results = await Promise.all(batch.map(signature =>
      heliusTransactionEvidence(signature, apiKey, address)
    ));
    for (const result of results) {
      if (!result || result.status !== "parsed" || result.failed || !result.walletActivity) continue;
      const matchingAssets = result.walletActivity.assets.filter(asset =>
        developerExitAnalysis.some(item => item.mint === asset.mint)
      );
      for (const asset of matchingAssets) {
        transactionChecks.push({
          signature: result.signature,
          blockTime: result.blockTime,
          mint: asset.mint,
          activity: asset.activity,
          percentBalanceReduced: asset.percentBalanceReduced,
          counterpartMatched: asset.counterpartMatched,
          walletIsSigner: result.walletActivity.isSigner,
          walletIsFeePayer: result.walletActivity.isFeePayer
        });
      }
    }
  }

  for (const analysis of developerExitAnalysis) {
    const checks = transactionChecks.filter(item => item.mint === analysis.mint);
    analysis.transactionBalanceEvidence = checks;
    const fullExit = checks.some(item =>
      item.activity === "full_exit_swap_evidence" && item.counterpartMatched
    );
    const partialExit = checks.some(item =>
      item.activity === "partial_exit_swap_evidence" && item.counterpartMatched
    );
    analysis.fullExitObservedInSample = fullExit;
    analysis.partialSwapExitObservedInSample = partialExit;
    analysis.balanceEvidenceStatus = fullExit
      ? "full_exit_swap_evidence_observed"
      : partialExit
        ? "partial_swap_exit_evidence_observed"
        : checks.length
          ? "transactions_checked_no_matching_swap_exit"
          : analysis.uniqueSellTransactionCount
            ? "transaction_checks_unavailable_or_no_wallet_balance_record"
            : "no_verified_sell_transactions";
  }

  // Aggregate only evidence-backed behaviour across verified creator launches.
  // A repeated early-exit pattern requires at least two distinct launches with
  // both an early verified sell and sampled full-exit swap evidence.
  const launchesWithVerifiedSells = developerExitAnalysis.filter(item => item.uniqueSellTransactionCount > 0);
  const earlySellLaunches = developerExitAnalysis.filter(item =>
    Number.isFinite(item.secondsToFirstSell) && item.secondsToFirstSell <= 30 * 60
  );
  const sampledFullExitLaunches = developerExitAnalysis.filter(item =>
    item.fullExitObservedInSample === true
  );
  const launchesWithEarlyFullExitEvidence = developerExitAnalysis.filter(item =>
    Number.isFinite(item.secondsToFirstSell) &&
    item.secondsToFirstSell <= 30 * 60 &&
    item.fullExitObservedInSample === true
  );
  const repeatedEarlyExitPattern = launchesWithEarlyFullExitEvidence.length >= 2
    ? "repeated_early_full_exit_evidence_across_verified_launches"
    : earlySellLaunches.length >= 2
      ? "repeated_early_sell_activity_full_exit_not_confirmed_across_two_launches"
      : earlySellLaunches.length === 1
        ? "single_early_sell_launch_observed"
        : "no_repeated_early_sell_pattern_observed";

  const developerHistoryIntelligence = {
    creatorIdentityBasis: "decoded_creator_role_or_argument_verified",
    verifiedLaunchCountInSample: uniqueLaunches.length,
    launchesWithVerifiedSells: launchesWithVerifiedSells.length,
    launchesWithFirstSellWithin30Minutes: earlySellLaunches.length,
    launchesWithSampledFullExitEvidence: sampledFullExitLaunches.length,
    launchesWithEarlyFullExitEvidence: launchesWithEarlyFullExitEvidence.length,
    repeatedEarlyExitPattern,
    historicalPeakMarketCapStatus: "unavailable",
    historicalPeakMarketCapNote: "No reliable historical market-cap high-water-mark source is connected to this analysis. SCANGEM will not estimate or invent prior launch ATH values.",
    historyCoverage: moreHistory || historyPageError ? "partial_recent_history" : "completed_300_transaction_window_or_wallet_history_end",
    note: "This summary covers only launches verified in the scanned history window. Sampled full-exit evidence is transaction-specific and does not prove malicious intent. A completed scan is not proof of every launch the creator has ever made."
  };

  const scanComplete = !moreHistory && !historyPageError;
  return {
    status: scanComplete ? "checked" : "partial",
    wallet: address,
    historySampled: rows.length,
    historyLimit: maxHistoryPages * 100,
    historyPagesScanned: pagesScanned,
    moreHistory,
    historyPageError,
    launches: uniqueLaunches,
    launchCountInSample: uniqueLaunches.length,
    developerHistoryIntelligence,
    developerExitAnalysis,
    transactionBalanceChecksPerformed: signaturesToCheck.length,
    transactionBalanceChecks: transactionChecks,
    pumpTradeInstructions: uniqueTrades,
    tradeInstructionCount: uniqueTrades.length,
    unverifiedTradeInstructionCount,
    unverifiedTradeSamples,
    walletRoleMatchedInstructions: walletRoleMatched,
    suppliedAddressRoleCounts: addressRoleCounts,
    suppliedAddressRoleClassification: Object.keys(addressRoleCounts).length === 0
      ? "no_decoded_account_role_match"
      : Object.keys(addressRoleCounts).every(role => role === "sharing_config" || role === "global_config")
        ? "configuration_role_only_observed"
        : Object.keys(addressRoleCounts).some(role => verifiedCreatorRoles.has(role) || verifiedTradeRoles.has(role))
          ? "verified_creator_or_trader_role_observed"
          : "other_decoded_roles_only",
    tokenMovements,
    tokenMovementCount: tokenMovements.length,
    note: "Scans up to three pages (300 transactions) of recent parsed wallet history. Each page is a separate Helius Parsed Events history request. Trade counts include only wallet-role-verified buy/sell instructions; mirrored event records and unverified instructions are excluded. A limited diagnostic sample exposes relevant wallet, user, mint and decoded-argument fields for unverified trades. Launch detection still requires a decoded creator role and may miss launches. If moreHistory is true, older records remain unscanned. No Degen score is changed."
  };
}



/* ---------- GeckoTerminal historical price high-water mark ---------- */
const historicalPeakCache = new Map();
const historicalPeakRate = new Map();
const historicalPeakCooldown = new Map();

function historicalCoverageMetrics(candles, getTime, intervalSeconds, requestedWindowSeconds = null) {
  const timestamps = candles.map(row => {
    const raw = getTime(row);
    if (typeof raw === "number" || (typeof raw === "string" && raw.trim() !== "" && Number.isFinite(Number(raw)))) {
      const value = Number(raw);
      return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
    }
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
  }).filter(value => Number.isFinite(value)).sort((a, b) => a - b);
  const unique = [...new Set(timestamps)];
  const historyStart = unique.length ? unique[0] : null;
  const historyEnd = unique.length ? unique[unique.length - 1] : null;
  const observedSpanSeconds = historyStart !== null && historyEnd !== null
    ? Math.max(0, historyEnd - historyStart) + intervalSeconds
    : null;
  const expectedCandlesInObservedSpan = observedSpanSeconds !== null && intervalSeconds > 0
    ? Math.max(1, Math.floor(Math.max(0, historyEnd - historyStart) / intervalSeconds) + 1)
    : null;
  const candleDensityPercent = expectedCandlesInObservedSpan
    ? Math.min(100, Math.round(unique.length / expectedCandlesInObservedSpan * 1000) / 10)
    : null;
  const historyCoveragePercent = requestedWindowSeconds && observedSpanSeconds !== null
    ? Math.min(100, Math.round(observedSpanSeconds / requestedWindowSeconds * 1000) / 10)
    : null;
  const historyCoverageStatus = historyCoveragePercent === null
    ? "observed_span_only"
    : historyCoveragePercent >= 80
      ? "broad"
      : historyCoveragePercent >= 30
        ? "partial"
        : "limited";
  return {
    historyStart,
    historyEnd,
    observedSpanSeconds,
    observedSpanHours: observedSpanSeconds === null ? null : Math.round(observedSpanSeconds / 360) / 10,
    expectedCandlesInObservedSpan,
    candleDensityPercent,
    historyCoveragePercent,
    historyCoverageStatus
  };
}
async function dexPaprikaHistoricalTokenPeak(mint, heliusApiKey, dexPaprikaApiKey) {
  if (!dexPaprikaApiKey) throw new Error("DEXPAPRIKA_API_KEY is not configured.");
  const headers = { "accept": "application/json", "authorization": dexPaprikaApiKey };
  const poolsUrl = new URL("https://api.dexpaprika.com/networks/solana/pools/search");
  poolsUrl.searchParams.set("token_address", mint);
  poolsUrl.searchParams.set("limit", "20");
  poolsUrl.searchParams.set("order_by", "liquidity_usd");
  poolsUrl.searchParams.set("sort", "desc");
  const poolsResponse = await fetch(poolsUrl.toString(), { headers });
  const poolsPayload = await poolsResponse.json().catch(() => ({}));
  if (!poolsResponse.ok) {
    const error = new Error("DexPaprika pool lookup failed");
    error.upstreamStatus = poolsResponse.status;
    error.provider = "DexPaprika";
    throw error;
  }
  const pools = (Array.isArray(poolsPayload.results) ? poolsPayload.results : [])
    .filter(item => item && (item.id || item.address))
    .sort((a, b) => Number(b.liquidity_usd || 0) - Number(a.liquidity_usd || 0))
    .slice(0, 5);
  if (!pools.length) {
    return {
      status: "unavailable", mint, provider: "DexPaprika",
      historyWindow: "last_7_days",
      historicalPeakMarketCapStatus: "unavailable",
      historicalPeakMarketCap: null,
      note: "DexPaprika did not return an indexed Solana pool for this token. No historical market-cap or FDV claim is made."
    };
  }

  const parseRows = payload => Array.isArray(payload)
    ? payload
    : Array.isArray(payload.ohlcv)
      ? payload.ohlcv
      : Array.isArray(payload.data) ? payload.data : [];
  const getHigh = row => Number(Array.isArray(row) ? row[2] : row.high);
  const getTime = row => Array.isArray(row) ? row[0] : (row.timestamp || row.time_open);
  const parseTime = value => {
    if (typeof value === "number") return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
  };
  const fetchPoolCandles = async (pool, interval) => {
    const poolAddress = String(pool.id || pool.address);
    const url = new URL("https://api.dexpaprika.com/networks/solana/pools/" + encodeURIComponent(poolAddress) + "/ohlcv");
    url.searchParams.set("start", "-7d");
    url.searchParams.set("interval", interval);
    url.searchParams.set("limit", "1000");
    const response = await fetch(url.toString(), { headers });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) return { candles: [], errorStatus: response.status };
    const candles = parseRows(payload).filter(row =>
      Number.isFinite(getHigh(row)) && getHigh(row) > 0 && getTime(row) != null
    );
    return { candles, errorStatus: null };
  };

  const readPool = async pool => {
    const poolAddress = String(pool.id || pool.address);
    const [tenMinute, hourly] = await Promise.all([
      fetchPoolCandles(pool, "10m"),
      fetchPoolCandles(pool, "1h")
    ]);
    const tenMinutePeak = tenMinute.candles.length
      ? tenMinute.candles.reduce((best, row) => getHigh(row) > getHigh(best) ? row : best)
      : null;
    const hourlyPeak = hourly.candles.length
      ? hourly.candles.reduce((best, row) => getHigh(row) > getHigh(best) ? row : best)
      : null;
    const createdAt = pool.created_at || pool.createdAt || null;
    const createdAtSeconds = createdAt ? parseTime(createdAt) : null;
    const nowSeconds = Math.floor(Date.now() / 1000);
    const tenMinuteCoverage = tenMinute.candles.length
      ? historicalCoverageMetrics(tenMinute.candles, getTime, 600, 7 * 86400)
      : null;
    const hourlyCoverage = hourly.candles.length
      ? historicalCoverageMetrics(hourly.candles, getTime, 3600, 7 * 86400)
      : null;
    // Compare returned candles with expected intervals since pool creation.
    // Keep this separate from seven-day coverage and density within returned spans.
    const poolAgeSeconds = createdAtSeconds != null ? Math.max(0, nowSeconds - createdAtSeconds) : null;
    const expectedTenMinuteSinceCreation = poolAgeSeconds != null ? Math.max(1, Math.floor(poolAgeSeconds / 600) + 1) : null;
    const expectedHourlySinceCreation = poolAgeSeconds != null ? Math.max(1, Math.floor(poolAgeSeconds / 3600) + 1) : null;
    const poolLifetimeCoveragePercent10m = expectedTenMinuteSinceCreation
      ? Math.min(100, Math.round(tenMinute.candles.length / expectedTenMinuteSinceCreation * 1000) / 10) : null;
    const poolLifetimeCoveragePercent1h = expectedHourlySinceCreation
      ? Math.min(100, Math.round(hourly.candles.length / expectedHourlySinceCreation * 1000) / 10) : null;
    const candidates = [];
    if (tenMinutePeak) candidates.push({ row: tenMinutePeak, interval: "10m" });
    if (hourlyPeak) candidates.push({ row: hourlyPeak, interval: "1h" });
    const peak = candidates.length
      ? candidates.reduce((best, item) => getHigh(item.row) > getHigh(best.row) ? item : best)
      : null;
    return {
      pool, poolAddress, createdAt, createdAtSeconds,
      poolAgeHoursAtLookup: createdAtSeconds != null ? Math.max(0, (nowSeconds - createdAtSeconds) / 3600) : null,
      tenMinuteCandles: tenMinute.candles,
      hourlyCandles: hourly.candles,
      tenMinuteCoverage,
      hourlyCoverage,
      expectedTenMinuteSinceCreation,
      expectedHourlySinceCreation,
      poolLifetimeCoveragePercent10m,
      poolLifetimeCoveragePercent1h,
      tenMinuteErrorStatus: tenMinute.errorStatus,
      hourlyErrorStatus: hourly.errorStatus,
      peakPriceUsd: peak ? getHigh(peak.row) : null,
      peakTimeRaw: peak ? getTime(peak.row) : null,
      peakInterval: peak ? peak.interval : null
    };
  };

  // Five pools, two intervals each; concurrency is capped at three pools.
  const poolResults = [];
  for (let i = 0; i < pools.length; i += 3) {
    poolResults.push(...await Promise.all(pools.slice(i, i + 3).map(readPool)));
  }
  const usablePools = poolResults.filter(item => item.peakPriceUsd != null);
  if (!usablePools.length) {
    return {
      status: "unavailable", mint, provider: "DexPaprika",
      poolCountFound: pools.length,
      poolCountChecked: poolResults.length,
      poolCoverageDetails: poolResults.map(item => ({
        poolAddress: item.poolAddress,
        upstreamStatus10m: item.tenMinuteErrorStatus,
        upstreamStatus1h: item.hourlyErrorStatus
      })),
      historyWindow: "last_7_days",
      historicalPeakMarketCapStatus: "unavailable",
      historicalPeakMarketCap: null,
      note: "DexPaprika returned no usable 10-minute or hourly USD candles for the five most liquid indexed pools checked."
    };
  }

  const peakPool = usablePools.reduce((best, item) => item.peakPriceUsd > best.peakPriceUsd ? item : best);
  const peakTime = parseTime(peakPool.peakTimeRaw);
  const supplyResponse = await fetch("https://mainnet.helius-rpc.com/?api-key=" + encodeURIComponent(heliusApiKey), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0", id: "scangem-historical-supply",
      method: "getTokenSupply", params: [mint, { commitment: "confirmed" }]
    })
  });
  const supplyPayload = await supplyResponse.json().catch(() => ({}));
  const supplyValue = supplyPayload.result?.value || null;
  const currentSupply = supplyValue
    ? Number(supplyValue.uiAmountString || (Number(supplyValue.amount) / Math.pow(10, Number(supplyValue.decimals || 0))))
    : null;
  const fdvProxy = Number.isFinite(currentSupply) && currentSupply > 0 ? peakPool.peakPriceUsd * currentSupply : null;
  const poolCoverageDetails = poolResults.map(item => ({
    poolAddress: item.poolAddress,
    liquidityUsdAtLookup: Number(item.pool && item.pool.liquidity_usd || 0) || null,
    poolCreatedAt: item.createdAt,
    poolAgeHoursAtLookup: item.poolAgeHoursAtLookup,
    candleCount10m: item.tenMinuteCandles.length,
    candleCount1h: item.hourlyCandles.length,
    historyStart10m: item.tenMinuteCoverage ? item.tenMinuteCoverage.historyStart : null,
    historyEnd10m: item.tenMinuteCoverage ? item.tenMinuteCoverage.historyEnd : null,
    observedSpanHours10m: item.tenMinuteCoverage ? item.tenMinuteCoverage.observedSpanHours : null,
    historyCoveragePercent10m: item.tenMinuteCoverage ? item.tenMinuteCoverage.historyCoveragePercent : null,
    candleDensityPercent10m: item.tenMinuteCoverage ? item.tenMinuteCoverage.candleDensityPercent : null,
    poolLifetimeCoveragePercent10m: item.poolLifetimeCoveragePercent10m,
    expectedTenMinuteSinceCreation: item.expectedTenMinuteSinceCreation,
    observedSpanHours1h: item.hourlyCoverage ? item.hourlyCoverage.observedSpanHours : null,
    historyCoveragePercent1h: item.hourlyCoverage ? item.hourlyCoverage.historyCoveragePercent : null,
    candleDensityPercent1h: item.hourlyCoverage ? item.hourlyCoverage.candleDensityPercent : null,
    poolLifetimeCoveragePercent1h: item.poolLifetimeCoveragePercent1h,
    expectedHourlySinceCreation: item.expectedHourlySinceCreation,
    peakPrice10m: item.tenMinuteCandles.length ? Math.max(...item.tenMinuteCandles.map(getHigh)) : null,
    peakPrice1h: item.hourlyCandles.length ? Math.max(...item.hourlyCandles.map(getHigh)) : null,
    upstreamStatus10m: item.tenMinuteErrorStatus,
    upstreamStatus1h: item.hourlyErrorStatus
  }));
  const qualifiedCoveragePools = poolResults.map(item => {
    const ageHours = item.poolAgeHoursAtLookup;
    const lifetimeValues = [item.poolLifetimeCoveragePercent10m, item.poolLifetimeCoveragePercent1h]
      .filter(value => value != null && Number.isFinite(Number(value)));
    const poolLifetimeCoveragePercent = lifetimeValues.length ? Math.max(...lifetimeValues.map(Number)) : null;
    const densityValues = [item.tenMinuteCoverage?.candleDensityPercent, item.hourlyCoverage?.candleDensityPercent]
      .filter(value => value != null && Number.isFinite(Number(value)));
    const bestDensityPercent = densityValues.length ? Math.max(...densityValues.map(Number)) : null;
    const sevenDayValues = [item.tenMinuteCoverage?.historyCoveragePercent, item.hourlyCoverage?.historyCoveragePercent]
      .filter(value => value != null && Number.isFinite(Number(value)));
    const sevenDayCoveragePercent = sevenDayValues.length ? Math.max(...sevenDayValues.map(Number)) : null;
    const hasMeaningfulSample = item.hourlyCandles.length >= 6 || item.tenMinuteCandles.length >= 12;
    const qualifies = hasMeaningfulSample && poolLifetimeCoveragePercent != null &&
      bestDensityPercent != null && bestDensityPercent >= 60;
    return { poolAddress: item.poolAddress, ageHours, poolLifetimeCoveragePercent, sevenDayCoveragePercent, bestDensityPercent, hasMeaningfulSample, qualifies };
  });
  const qualifiedPoolCount = qualifiedCoveragePools.filter(item => item.qualifies).length;
  const bestLifetimeCoverage = qualifiedCoveragePools.reduce((best, item) =>
    item.qualifies && item.poolLifetimeCoveragePercent != null && item.poolLifetimeCoveragePercent > best
      ? item.poolLifetimeCoveragePercent : best, 0);
  const bestDensity = qualifiedCoveragePools.reduce((best, item) =>
    item.qualifies && item.bestDensityPercent != null && item.bestDensityPercent > best
      ? item.bestDensityPercent : best, 0);
  const bestSevenDayCoverage = qualifiedCoveragePools.reduce((best, item) =>
    item.sevenDayCoveragePercent != null && item.sevenDayCoveragePercent > best
      ? item.sevenDayCoveragePercent : best, 0);
  const oldestPoolAgeHours = qualifiedCoveragePools.reduce((best, item) =>
    item.ageHours != null && item.ageHours > best ? item.ageHours : best, 0);
  let evidenceGrade = "weak";
  let evidenceReason = "The returned sample is too small, sparse, or lacks pool-creation timing needed to assess lifetime coverage.";
  if (oldestPoolAgeHours >= 72 && qualifiedPoolCount >= 2 && bestLifetimeCoverage >= 80 && bestDensity >= 75) {
    evidenceGrade = "strong";
    evidenceReason = "At least two pools have meaningful samples; the best qualifying pool has strong candle-count coverage since creation and good density. Seven-day coverage is reported separately.";
  } else if (qualifiedPoolCount >= 1 && bestLifetimeCoverage >= 70 && bestDensity >= 60) {
    evidenceGrade = "moderate";
    evidenceReason = "At least one pool has a meaningful sample with reasonable candle-count coverage since creation and adequate density. Seven-day history and cross-pool coverage remain separate limitations.";
  }
  const evidenceConfidence = {
    grade: evidenceGrade,
    label: evidenceGrade.charAt(0).toUpperCase() + evidenceGrade.slice(1),
    qualifiedPoolCount,
    poolsChecked: poolResults.length,
    oldestPoolAgeHours: oldestPoolAgeHours || null,
    coverageBasis: "returned_candle_count_vs_expected_candles_since_pool_creation",
    bestPoolLifetimeCoveragePercent: bestLifetimeCoverage || null,
    bestPoolSevenDayCoveragePercent: bestSevenDayCoverage || null,
    bestCandleDensityPercent: bestDensity || null,
    peakReliability: evidenceGrade === "weak" ? "low" : evidenceGrade === "moderate" ? "limited" : "higher",
    historicalPeakClaimAllowed: false,
    reason: evidenceReason,
    limitation: "Pool-lifetime coverage measures returned candles against expected intervals since pool creation. Seven-day coverage measures the requested seven-day window. Neither proves all-venue ATH coverage or historical circulating market cap."
  };
  // Headline metrics describe the interval that actually supplied the peak.
  const peakCoverage = peakPool.peakInterval === "1h"
    ? (peakPool.hourlyCoverage || {})
    : (peakPool.tenMinuteCoverage || {});
  const peakSourceCandles = peakPool.peakInterval === "1h"
    ? peakPool.hourlyCandles
    : peakPool.tenMinuteCandles;
  const data = {
    status: "checked", mint, provider: "DexPaprika",
    fallbackUsed: true, primaryProvider: "GeckoTerminal",
    poolAddress: peakPool.poolAddress,
    peakSourcePoolLiquidityUsdAtLookup: Number(peakPool.pool.liquidity_usd || 0) || null,
    peakSourceInterval: peakPool.peakInterval,
    peakSourceHistoryStart: peakCoverage.historyStart ?? null,
    peakSourceHistoryEnd: peakCoverage.historyEnd ?? null,
    peakSourceObservedSpanHours: peakCoverage.observedSpanHours ?? null,
    peakSourceCandleCount: peakSourceCandles.length,
    peakSourceExpectedCandlesInObservedSpan: peakCoverage.expectedCandlesInObservedSpan ?? null,
    peakSourceCandleDensityPercent: peakCoverage.candleDensityPercent ?? null,
    peakSourceSevenDayCoveragePercent: peakCoverage.historyCoveragePercent ?? null,
    peakSourceCoverageStatus: peakCoverage.historyCoverageStatus ?? "unavailable",
    poolCountFound: pools.length, poolCountChecked: poolResults.length,
    poolCountWithCandles: usablePools.length,
    poolSelection: "up_to_5_highest_liquidity_indexed_pools",
    intervalCrossCheck: ["10m", "1h"],
    poolCoverageDetails,
    evidenceConfidence,
    timeframe: "7d requested", requestedHistoryDays: 7,
    candleInterval: peakPool.peakInterval,
    candleIntervalSeconds: peakPool.peakInterval === "1h" ? 3600 : 600,
    candleCount: peakSourceCandles.length,
    ...peakCoverage,
    historicalPeakPriceUsd: peakPool.peakPriceUsd,
    historicalPeakPriceTime: peakTime,
    currentTotalSupply: Number.isFinite(currentSupply) ? currentSupply : null,
    supplySnapshot: "current_onchain_total_supply",
    historicalPeakMarketCapStatus: "unavailable",
    historicalPeakMarketCap: null,
    historicalFdvProxy: fdvProxy,
    historicalFdvProxyStatus: fdvProxy === null ? "unavailable_supply" : "estimate_using_current_supply",
    historyCoverage: "free_tier_last_7_days_only",
    note: "DexPaprika fallback: SCANGEM compared 10-minute and hourly candles for up to five of the most liquid indexed pools. Pool creation timestamps and candle spans help distinguish a newly created pool from a short returned sample. Candles represent observed OHLCV intervals; empty intervals are not automatically treated as provider data loss. Peak is the highest observed candle high across the checked pools and intervals, not an all-venue all-time high. FDV proxy uses current total supply, not historical circulating supply."
  };
  historicalPeakCache.set(mint, { at: Date.now(), data });
  return { ...data, cached: false };
}

async function historicalTokenPeak(mint, heliusApiKey) {
  const cached = historicalPeakCache.get(mint);
  if (cached && Date.now() - cached.at < 60 * 60 * 1000) return { ...cached.data, cached: true };

  const cooldown = historicalPeakCooldown.get(mint);
  if (cooldown && Date.now() < cooldown.until) {
    const error = new Error("GeckoTerminal rate limit cooldown is active.");
    error.upstreamStatus = 429;
    error.retryAfterSeconds = Math.ceil((cooldown.until - Date.now()) / 1000);
    error.upstreamEndpoint = cooldown.endpoint;
    throw error;
  }
  const headers = { "accept": "application/json;version=20230203" };
  const poolsResponse = await fetch(
    "https://api.geckoterminal.com/api/v2/networks/solana/tokens/" + encodeURIComponent(mint) + "/pools?page=1",
    { headers }
  );
  const poolsPayload = await poolsResponse.json().catch(() => ({}));
  if (!poolsResponse.ok) {
    const error = new Error("Historical pool lookup unavailable");
    error.upstreamStatus = poolsResponse.status;
    error.upstreamEndpoint = "token_pools";
    if (poolsResponse.status === 429) {
      const retry = Number(poolsResponse.headers.get("retry-after") || 60);
      error.retryAfterSeconds = Number.isFinite(retry) && retry > 0 ? Math.min(3600, retry) : 60;
      historicalPeakCooldown.set(mint, { until: Date.now() + error.retryAfterSeconds * 1000, endpoint: error.upstreamEndpoint });
    }
    throw error;
  }
  const pools = Array.isArray(poolsPayload.data) ? poolsPayload.data : [];
  const matchingPools = pools.filter(pool => {
    const base = String(pool.relationships?.base_token?.data?.id || "").replace(/^solana_/, "");
    const quote = String(pool.relationships?.quote_token?.data?.id || "").replace(/^solana_/, "");
    // The token-pools endpoint is scoped to this mint. When relationships are
    // present, still require an exact base/quote match before selecting a pool.
    return (!base && !quote) || base === mint || quote === mint;
  });
  const pool = matchingPools.sort((a, b) =>
    Number(b.attributes?.reserve_in_usd || 0) - Number(a.attributes?.reserve_in_usd || 0)
  )[0];
  if (!pool) {
    return {
      status: "unavailable",
      mint,
      provider: "GeckoTerminal",
      historicalPeakMarketCapStatus: "unavailable",
      historicalPeakMarketCap: null,
      note: "No indexed liquidity pool was found for this token. No historical market-cap or FDV claim is made."
    };
  }

  const attrs = pool.attributes || {};
  const poolAddress = attrs.address || String(pool.id || "").split("_").slice(1).join("_");
  if (!poolAddress) throw new Error("Pool address missing from historical data response");
  const createdAt = attrs.pool_created_at ? Date.parse(attrs.pool_created_at) / 1000 : 0;
  const ageSeconds = createdAt ? Math.max(0, Date.now() / 1000 - createdAt) : 0;
  const timeframe = ageSeconds > 40 * 86400 ? "day" : ageSeconds > 3 * 86400 ? "hour" : "minute";
  const ohlcvUrl = new URL(
    "https://api.geckoterminal.com/api/v2/networks/solana/pools/" +
    encodeURIComponent(poolAddress) + "/ohlcv/" + timeframe
  );
  ohlcvUrl.searchParams.set("aggregate", timeframe === "minute" ? "5" : "1");
  ohlcvUrl.searchParams.set("limit", "1000");
  ohlcvUrl.searchParams.set("currency", "usd");
  ohlcvUrl.searchParams.set("token", mint);
  const candlesResponse = await fetch(ohlcvUrl.toString(), { headers });
  const candlesPayload = await candlesResponse.json().catch(() => ({}));
  if (!candlesResponse.ok) {
    const error = new Error("Historical candle lookup unavailable");
    error.upstreamStatus = candlesResponse.status;
    error.upstreamEndpoint = "pool_ohlcv";
    if (candlesResponse.status === 429) {
      const retry = Number(candlesResponse.headers.get("retry-after") || 60);
      error.retryAfterSeconds = Number.isFinite(retry) && retry > 0 ? Math.min(3600, retry) : 60;
      historicalPeakCooldown.set(mint, { until: Date.now() + error.retryAfterSeconds * 1000, endpoint: error.upstreamEndpoint });
    }
    throw error;
  }
  const candleRows = candlesPayload.data?.attributes?.ohlcv_list;
  const candles = Array.isArray(candleRows) ? candleRows.filter(row =>
    Array.isArray(row) && row.length >= 6 && Number.isFinite(Number(row[2])) && Number(row[2]) > 0
  ) : [];
  if (!candles.length) {
    return {
      status: "unavailable",
      mint,
      provider: "GeckoTerminal",
      poolAddress,
      historicalPeakMarketCapStatus: "unavailable",
      historicalPeakMarketCap: null,
      note: "The pool was found, but no usable historical USD candles were returned."
    };
  }
  const peak = candles.reduce((best, row) =>
    Number(row[2]) > Number(best[2]) ? row : best
  );
  const candleIntervalSeconds = timeframe === "minute" ? 300 : timeframe === "hour" ? 3600 : 86400;
  const coverage = historicalCoverageMetrics(candles, row => row[0], candleIntervalSeconds);
  const supplyResponse = await fetch("https://mainnet.helius-rpc.com/?api-key=" + encodeURIComponent(heliusApiKey), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "scangem-historical-supply",
      method: "getTokenSupply",
      params: [mint, { commitment: "confirmed" }]
    })
  });
  const supplyPayload = await supplyResponse.json().catch(() => ({}));
  const supplyValue = supplyPayload.result?.value || null;
  const currentSupply = supplyValue
    ? Number(supplyValue.uiAmountString || (Number(supplyValue.amount) / Math.pow(10, Number(supplyValue.decimals || 0))))
    : null;
  const peakPriceUsd = Number(peak[2]);
  const fdvProxy = Number.isFinite(currentSupply) && currentSupply > 0
    ? peakPriceUsd * currentSupply
    : null;
  const data = {
    status: "checked",
    mint,
    provider: "GeckoTerminal",
    poolAddress,
    poolCreatedAt: attrs.pool_created_at || null,
    timeframe,
    candleInterval: timeframe === "minute" ? "5m" : timeframe === "hour" ? "1h" : "1d",
    candleIntervalSeconds,
    candleCount: candles.length,
    ...coverage,
    peakSourceInterval: timeframe === "minute" ? "5m" : timeframe === "hour" ? "1h" : "1d",
    peakSourceHistoryStart: coverage.historyStart ?? null,
    peakSourceHistoryEnd: coverage.historyEnd ?? null,
    peakSourceObservedSpanHours: coverage.observedSpanHours ?? null,
    peakSourceCandleCount: candles.length,
    peakSourceExpectedCandlesInObservedSpan: coverage.expectedCandlesInObservedSpan ?? null,
    peakSourceCandleDensityPercent: coverage.candleDensityPercent ?? null,
    peakSourceSevenDayCoveragePercent: coverage.historyCoveragePercent ?? null,
    peakSourceCoverageStatus: coverage.historyCoverageStatus ?? "observed_span_only",
    historicalPeakPriceUsd: peakPriceUsd,
    historicalPeakPriceTime: Number(peak[0]),
    currentTotalSupply: Number.isFinite(currentSupply) ? currentSupply : null,
    supplySnapshot: "current_onchain_total_supply",
    historicalPeakMarketCapStatus: "unavailable",
    historicalPeakMarketCap: null,
    historicalFdvProxy: fdvProxy,
    historicalFdvProxyStatus: fdvProxy === null ? "unavailable_supply" : "estimate_using_current_supply",
    note: "Historical peak is the highest high in the returned GeckoTerminal USD candles for the selected pool, not a guaranteed all-time high across every venue. FDV proxy multiplies that historical price by current total supply; it is not historical circulating market cap and may differ if supply changed."
  };
  historicalPeakCache.set(mint, { at: Date.now(), data });
  return { ...data, cached: false };
}

const transactionEvidenceCache = new Map();
async function heliusTransactionEvidence(signature, apiKey, wallet = null) {
  const response = await fetch(`https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(apiKey)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "scangem-dev-evidence",
      method: "getTransaction",
      params: [signature, {
        encoding: "jsonParsed",
        commitment: "confirmed",
        maxSupportedTransactionVersion: 1
      }]
    })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.error) {
    const providerError = payload.error || {};
    return {
      status: "provider_error",
      upstreamStatus: response.status,
      providerErrorCode: Number(providerError.code || 0) || null,
      providerMessage: String(providerError.message || "Helius returned an unrecognized RPC error.").replace(/[\\r\\n\\t]+/g, " ").slice(0, 240),
      note: "The request reached Helius, but the RPC method returned an error. No developer-risk conclusion was made."
    };
  }
  const tx = payload.result;
  if (!tx) return { status: "not_found_or_not_confirmed", signature };
  const message = tx.transaction?.message || {};
  const accountKeys = Array.isArray(message.accountKeys) ? message.accountKeys : [];
  const signers = accountKeys.filter(k => k && k.signer).map(k => typeof k === "string" ? k : k.pubkey);
  const tokenMap = new Map();
  for (const [side, rows] of [["before", tx.meta?.preTokenBalances || []], ["after", tx.meta?.postTokenBalances || []]]) {
    for (const row of rows) {
      const key = `${row.accountIndex}:${row.mint}:${row.owner || ""}`;
      const item = tokenMap.get(key) || { accountIndex: row.accountIndex, mint: row.mint, owner: row.owner || null, decimals: row.uiTokenAmount?.decimals ?? null, before: 0, after: 0 };
      item[side] = Number(row.uiTokenAmount?.uiAmountString ?? row.uiTokenAmount?.uiAmount ?? 0);
      tokenMap.set(key, item);
    }
  }
  const tokenBalanceChanges = [...tokenMap.values()].map(item => ({
    accountIndex: item.accountIndex,
    mint: item.mint,
    owner: item.owner,
    decimals: item.decimals,
    before: item.before,
    after: item.after,
    change: item.after - item.before
  }));
  const instructions = (Array.isArray(message.instructions) ? message.instructions : []).map(ix => ({
    program: ix.program || null,
    programId: ix.programId || null,
    parsedType: ix.parsed?.type || null,
    info: ix.parsed?.info || null,
    accounts: Array.isArray(ix.accounts) ? ix.accounts : null
  }));
  const feePayer = typeof accountKeys[0] === "string" ? accountKeys[0] : accountKeys[0]?.pubkey || null;
  let walletActivity = null;
  if (wallet) {
    const ownByMint = new Map();
    const othersByMint = new Map();
    for (const change of tokenBalanceChanges) {
      if (!change.mint) continue;
      if (change.owner === wallet) {
        const item = ownByMint.get(change.mint) || { before: 0, after: 0 };
        item.before += change.before;
        item.after += change.after;
        ownByMint.set(change.mint, item);
      } else if (change.owner) {
        const item = othersByMint.get(change.mint) || { positiveIncrease: 0 };
        if (change.change > 0) item.positiveIncrease += change.change;
        othersByMint.set(change.mint, item);
      }
    }
    const assets = [...ownByMint.entries()].map(([mint, item]) => {
      const change = item.after - item.before;
      const otherIncrease = othersByMint.get(mint)?.positiveIncrease || 0;
      const counterpartMatched = change < 0 && otherIncrease >= Math.abs(change) * 0.9;
      let activity = "no_material_change";
      if (change > 0) activity = "acquired_or_received";
      else if (change < 0 && item.after === 0) activity = counterpartMatched ? "full_exit_swap_evidence" : "full_balance_outflow";
      else if (change < 0) activity = counterpartMatched ? "partial_exit_swap_evidence" : "partial_balance_outflow";
      return {
        mint,
        before: item.before,
        after: item.after,
        change,
        percentBalanceReduced: item.before > 0 && change < 0 ? Math.round((Math.abs(change) / item.before) * 10000) / 100 : 0,
        otherOwnerIncrease: otherIncrease,
        counterpartMatched,
        activity
      };
    }).filter(item => item.activity !== "no_material_change");
    walletActivity = {
      wallet,
      isFeePayer: feePayer === wallet,
      isSigner: signers.includes(wallet),
      assets,
      note: "Classification uses owner-level pre/post token balances. A matching increase in another owner is swap evidence, not definitive proof of a market sale; transfers and liquidity operations can produce similar balance changes. This single transaction cannot establish developer identity or repeated behaviour."
    };
  }
  return {
    status: "parsed",
    signature,
    blockTime: tx.blockTime || null,
    slot: tx.slot || null,
    feePayer,
    signers,
    failed: Boolean(tx.meta?.err),
    transactionError: tx.meta?.err || null,
    tokenBalanceChanges,
    instructions,
    walletActivity,
    note: "Signer status alone does not prove developer ownership. Compare the wallet against token balance changes and parsed instruction roles."
  };
}


const walletBehaviourCache = new Map();
async function heliusWalletBehaviour(address, apiKey) {
  const historyResponse = await fetch(`https://mainnet.helius-rpc.com/v1/parsed-events/transaction-history?api-key=${encodeURIComponent(apiKey)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      address,
      limit: 100,
      sortOrder: "desc",
      commitment: "confirmed",
      status: "succeeded",
      tokenAccounts: "balanceChanged"
    })
  });
  const history = await historyResponse.json().catch(() => ({}));
  if (!historyResponse.ok || history.error) {
    const err = new Error("Wallet behaviour history request failed");
    err.upstreamStatus = historyResponse.status;
    throw err;
  }
  const rows = Array.isArray(history.data) ? history.data : [];
  const signatures = [...new Set(rows.map(row => row.signature).filter(Boolean))].slice(0, 12);
  const evidence = [];
  // Keep the number of individual transaction lookups deliberately small to protect free-tier usage.
  for (let i = 0; i < signatures.length; i += 3) {
    const batch = signatures.slice(i, i + 3);
    const results = await Promise.all(batch.map(signature => heliusTransactionEvidence(signature, apiKey, address)));
    for (const result of results) {
      if (result && result.status === "parsed" && !result.failed && result.walletActivity) {
        evidence.push({
          signature: result.signature,
          blockTime: result.blockTime,
          assets: result.walletActivity.assets
        });
      }
    }
  }
  const byMint = new Map();
  for (const tx of evidence) {
    for (const asset of tx.assets) {
      const item = byMint.get(asset.mint) || { mint: asset.mint, events: [] };
      if (asset.activity === "acquired_or_received") {
        item.events.push({ type: "inflow_observed", blockTime: tx.blockTime, signature: tx.signature, amount: asset.change });
      } else if (asset.activity === "partial_exit_swap_evidence" || asset.activity === "full_exit_swap_evidence") {
        item.events.push({
          type: asset.activity,
          blockTime: tx.blockTime,
          signature: tx.signature,
          amount: Math.abs(asset.change),
          percentBalanceReduced: asset.percentBalanceReduced
        });
      } else if (asset.activity === "partial_balance_outflow" || asset.activity === "full_balance_outflow") {
        item.events.push({
          type: "outflow_unconfirmed",
          blockTime: tx.blockTime,
          signature: tx.signature,
          amount: Math.abs(asset.change),
          percentBalanceReduced: asset.percentBalanceReduced
        });
      }
      byMint.set(asset.mint, item);
    }
  }
  const tokenBehaviour = [...byMint.values()].map(item => {
    item.events.sort((a, b) => Number(a.blockTime || 0) - Number(b.blockTime || 0));
    const inflows = item.events.filter(event => event.type === "inflow_observed" && event.blockTime);
    const exits = item.events.filter(event => event.type === "partial_exit_swap_evidence" || event.type === "full_exit_swap_evidence");
    const firstInflow = inflows[0] || null;
    const firstExitAfterInflow = firstInflow
      ? exits.find(event => event.blockTime && event.blockTime >= firstInflow.blockTime) || null
      : null;
    const holdingSeconds = firstInflow && firstExitAfterInflow
      ? firstExitAfterInflow.blockTime - firstInflow.blockTime
      : null;

    // Several swaps close together may be one liquidation sequence, not separate decisions.
    // Group swap-supported exits for this mint when consecutive events are within 120 seconds.
    const sortedExits = exits.slice().sort((a, b) => Number(a.blockTime || 0) - Number(b.blockTime || 0));
    const swapExitEpisodes = [];
    for (const event of sortedExits) {
      const previous = swapExitEpisodes[swapExitEpisodes.length - 1];
      const eventTime = Number(event.blockTime || 0);
      const previousTime = previous ? Number(previous.lastEventAt || 0) : 0;
      if (!previous || !eventTime || !previousTime || eventTime - previousTime > 120) {
        swapExitEpisodes.push({
          startedAt: event.blockTime,
          endedAt: event.blockTime,
          lastEventAt: event.blockTime,
          transactionCount: 1,
          fullExitObserved: event.type === "full_exit_swap_evidence",
          transactionSignatures: event.signature ? [event.signature] : [],
          combinedBalanceReductionPercent: Number(event.percentBalanceReduced || 0)
        });
      } else {
        previous.endedAt = event.blockTime;
        previous.lastEventAt = event.blockTime;
        previous.transactionCount += 1;
        previous.fullExitObserved = previous.fullExitObserved || event.type === "full_exit_swap_evidence";
        if (event.signature && !previous.transactionSignatures.includes(event.signature)) {
          previous.transactionSignatures.push(event.signature);
        }
        const priorRetained = 1 - (previous.combinedBalanceReductionPercent / 100);
        const eventRetained = 1 - (Number(event.percentBalanceReduced || 0) / 100);
        previous.combinedBalanceReductionPercent = Math.round((1 - priorRetained * eventRetained) * 10000) / 100;
      }
    }
    for (const episode of swapExitEpisodes) {
      delete episode.lastEventAt;
      episode.durationSeconds = episode.startedAt && episode.endedAt
        ? Math.max(0, episode.endedAt - episode.startedAt)
        : null;
      episode.combinedBalanceReductionPercent = Math.min(100, episode.combinedBalanceReductionPercent);
    }

    return {
      mint: item.mint,
      observedInflowCount: inflows.length,
      swapEvidenceExitCount: exits.length,
      swapExitEpisodeCount: swapExitEpisodes.length,
      confirmedSwapExitCount: exits.filter(event => event.type === "full_exit_swap_evidence").length,
      partialSwapExitCount: exits.filter(event => event.type === "partial_exit_swap_evidence").length,
      firstObservedInflowAt: firstInflow ? firstInflow.blockTime : null,
      firstObservedExitAfterInflowAt: firstExitAfterInflow ? firstExitAfterInflow.blockTime : null,
      observedHoldingSeconds: holdingSeconds,
      swapExitEpisodes,
      events: item.events
    };
  }).sort((a, b) => b.swapEvidenceExitCount - a.swapEvidenceExitCount);
  const tokensWithSwapExits = tokenBehaviour.filter(item => item.swapEvidenceExitCount > 0).length;
  const totalSwapExitEpisodes = tokenBehaviour.reduce((sum, item) => sum + Number(item.swapExitEpisodeCount || 0), 0);
  const repeatedAcrossTokens = tokensWithSwapExits >= 2;
  const repeatedWithinToken = tokenBehaviour.some(item => Number(item.swapExitEpisodeCount || 0) >= 2);
  const walletExitPattern = {
    classification: repeatedAcrossTokens
      ? "swap_exit_activity_across_multiple_tokens"
      : repeatedWithinToken
        ? "multiple_separated_exit_episodes_on_one_token"
        : tokensWithSwapExits === 1
          ? "single_token_exit_activity_observed"
          : "no_swap_supported_exit_pattern_observed",
    tokensWithObservedSwapExits: tokensWithSwapExits,
    totalSwapExitEpisodes,
    repeatedAcrossTokens,
    repeatedWithinToken,
    developerPatternConfirmed: false,
    note: "Repeated activity is a wallet-level observation only. It is not evidence that the wallet is a developer, that the tokens are launches by the same developer, or that any activity is malicious. More history and independent creator-role verification are required."
  };
  return {
    status: history.paginationToken ? "partial" : "sampled",
    wallet: address,
    historyRowsAvailable: rows.length,
    transactionLookupsAttempted: signatures.length,
    transactionEvidenceCount: evidence.length,
    moreHistory: Boolean(history.paginationToken),
    tokensWithObservedSwapExits: tokensWithSwapExits,
    walletExitPattern,
    tokenBehaviour,
    identity: {
      developerVerified: false,
      note: "This endpoint analyses wallet activity only. It does not establish that the wallet created or controls any token."
    },
    note: "A maximum of 12 recent transactions were inspected to limit API usage. Positive balance changes are labelled inflows, not proven buys. Exit counts require a matching increase in another token holder's balance. Holding duration is only an observed window when both an inflow and later exit appear in this sample; missing earlier history can hide the true entry."
  };
}


function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

async function readState(env) {
  const raw = await env.SCANGEM_KV.get(STATE_KEY);
  if (!raw) return { subscribers: [], picks: [], updatedAt: null };
  try {
    const value = JSON.parse(raw);
    return {
      subscribers: Array.isArray(value.subscribers) ? value.subscribers.map(String) : [],
      picks: Array.isArray(value.picks) ? value.picks : [],
      updatedAt: value.updatedAt || null
    };
  } catch {
    return { subscribers: [], picks: [], updatedAt: null };
  }
}

async function writeState(env, state) {
  state.updatedAt = new Date().toISOString();
  await env.SCANGEM_KV.put(STATE_KEY, JSON.stringify(state));
}

async function telegram(env, method, payload) {
  const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.ok) {
    console.error("Telegram API error", method, response.status, result.description || "");
  }
  return result;
}

async function reply(env, chatId, text) {
  return telegram(env, "sendMessage", {
    chat_id: chatId,
    text,
    disable_web_page_preview: true
  });
}

async function handleTelegramUpdate(update, env) {
  const message = update && (update.message || update.edited_message);
  if (!message || !message.text || !message.chat) return;
  const chatId = String(message.chat.id);
  const command = message.text.trim().split(/\s|@/)[0].toLowerCase();
  const state = await readState(env);

  if (command === "/start") {
    if (!state.subscribers.includes(chatId)) state.subscribers.push(chatId);
    await writeState(env, state);
    await reply(env, chatId,
      "You're subscribed to SCANGEM Degen alerts.\n\n" +
      "I'll send token alerts when the monitoring engine is connected.\n\n" +
      "/status — subscription and monitoring status\n" +
      "/stop — turn alerts off\n\n" +
      "Not financial advice. Meme coins are high risk; always do your own research."
    );
    return;
  }

  if (command === "/stop") {
    state.subscribers = state.subscribers.filter(id => id !== chatId);
    await writeState(env, state);
    await reply(env, chatId, "SCANGEM alerts are off. Send /start any time to subscribe again.");
    return;
  }

  if (command === "/status") {
    const active = state.picks.filter(p => p && p.status !== "done");
    const status = state.subscribers.includes(chatId) ? "Subscribed" : "Not subscribed";
    await reply(env, chatId,
      `SCANGEM Alert Engine\nSubscription: ${status}\nTokens in synced monitor state: ${active.length}\n\nThe background scanner migration is not active yet.`
    );
  }
}


const solscanHistoryCache = new Map();
const solscanHistoryPending = new Map();
const solscanHistoryRate = new Map();
const SOLSCAN_PROGRAMS = [
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
];
async function solscanGet(path, params, key) {
  const url = new URL("https://pro-api.solscan.io/v2.0/" + path);
  for (const [k,v] of Object.entries(params)) url.searchParams.set(k,String(v));
  const r = await fetch(url,{headers:{token:key},signal:AbortSignal.timeout(10000)});
  const body = await r.json().catch(()=>null);
  if (!r.ok || !body || body.success !== true) {
    const e = new Error("Solscan request failed"); e.status = r.status; throw e;
  }
  return body.data;
}
async function queryVerifiedDeployments(wallet,key,excludeMint) {
  // Authenticate independently before attempting the protected transaction-history endpoint.
  try { await solscanGet("account/detail",{address:wallet},key); }
  catch(e){ e.stage="account-detail"; throw e; }
  const found = new Map(), cursors = new Set();
  let cursor = null, complete = false, pages = 0, truncated = false;
  for (; pages < 3; pages++) {
    const params = {address:wallet,encoding:"jsonParsed",status:true,limit:100};
    if(cursor) params.cursor=cursor;
    let page;
    try { page = await solscanGet("account/transactions/enhanced",params,key); }
    catch(e){e.stage="transaction-history";throw e;}
    const transactions=Array.isArray(page)?page:page?.transactions;
    if(!Array.isArray(transactions)) throw new Error("Unexpected transaction schema");
    for(const tx of transactions) {
      if(tx.meta?.err !== null) continue;
      const message=tx.transaction?.message;
      const keys=message?.accountKeys || [];
      if(!keys.some(k=>typeof k==="object" && k.pubkey===wallet && k.signer===true)) continue;
      const sig=tx.transaction?.signatures?.[0];
      if(typeof sig!=="string" || !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(sig)) continue;
      const ix=[...(message?.instructions||[]),...(tx.meta?.innerInstructions||[]).flatMap(x=>x.instructions||[])];
      for(const x of ix) {
        if(!SOLSCAN_PROGRAMS.includes(x.programId) || !["initializeMint","initializeMint2"].includes(x.parsed?.type)) continue;
        const mint=x.parsed?.info?.mint;
        if(!validSolanaAddress(mint)||mint===excludeMint||found.has(mint)) continue;
        if(found.size>=10){truncated=true;break;}
        found.set(mint,{mint,signature:sig});
      }
    }
    if(Array.isArray(page)){truncated=true;pages++;break;}
    if(!page.cursor){complete=true;pages++;break;}
    if(cursors.has(String(page.cursor))) throw new Error("Repeated pagination cursor");
    cursor=String(page.cursor);cursors.add(cursor);
    if(truncated){pages++;break;}
  }
  const launches=[];
  for(const item of found.values()) {
    try {
      const m=await solscanGet("token/meta",{address:item.mint},key);
      if(m?.address!==item.mint||m.creator!==wallet||m.create_tx!==item.signature) continue;
      launches.push({mint:item.mint,symbol:typeof m.symbol==="string"?m.symbol.slice(0,30):"",name:typeof m.name==="string"?m.name.slice(0,80):"",transaction:item.signature,createdTime:Number(m.created_time)||null,peakMarketCap:null,marketCapStatus:"unverified",transactionUrl:"https://solscan.io/tx/"+item.signature});
    } catch(e) {
      if(e.status===401||e.status===403||e.status===429){e.stage="token-metadata";throw e;}
      // Metadata unavailable: omit the unverified candidate and mark partial.
      truncated=true;
    }
  }
  return {wallet,launches,complete:complete&&!truncated,pages,scope:"Solscan indexed SPL mint initializations; maximum 3 pages and 10 candidates. Peak market cap is not verified."};
}
async function cachedVerifiedDeployments(wallet,key,excludeMint) {
  const cacheKey=wallet+":"+excludeMint, now=Date.now(), hit=solscanHistoryCache.get(cacheKey);
  if(hit&&now-hit.at<3600000)return hit.data;
  if(solscanHistoryPending.has(cacheKey))return solscanHistoryPending.get(cacheKey);
  const task=queryVerifiedDeployments(wallet,key,excludeMint).then(data=>{
    if(solscanHistoryCache.size>=100)solscanHistoryCache.delete(solscanHistoryCache.keys().next().value);
    solscanHistoryCache.set(cacheKey,{at:Date.now(),data});return data;
  }).finally(()=>solscanHistoryPending.delete(cacheKey));
  solscanHistoryPending.set(cacheKey,task);return task;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if(url.pathname==="/solscan-deployer-history" && request.method==="OPTIONS") return new Response(null,{status:204,headers:corsHeaders(request.headers.get("Origin"))});
    if(url.pathname==="/solscan-deployer-history" && request.method==="GET"){
      const origin=request.headers.get("Origin");
      const reply=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{...corsHeaders(origin),"Cache-Control":"no-store"}});
      if(origin&&origin!==SITE_ORIGIN)return reply({ok:false,error:"Origin not allowed"},403);
      if(!env.SOLSCAN_API_KEY)return reply({ok:false,error:"Solscan key not configured"},503);
      const wallet=url.searchParams.get("wallet"),mint=url.searchParams.get("mint");
      if(!validSolanaAddress(wallet)||!validSolanaAddress(mint))return reply({ok:false,error:"Invalid address"},400);
      const bucket=Math.floor(Date.now()/60000), id=wallet+":"+bucket;
      if(solscanHistoryRate.size>500)for(const k of solscanHistoryRate.keys())if(!k.endsWith(":"+bucket))solscanHistoryRate.delete(k);
      const count=solscanHistoryRate.get(id)||0;
      if(count>=3)return reply({ok:false,error:"Try again later"},429);
      solscanHistoryRate.set(id,count+1);
      try{return reply({ok:true,...await cachedVerifiedDeployments(wallet,env.SOLSCAN_API_KEY,mint)});}
      catch(e){const stage=e.stage||"unknown";const auth=e.status===401||e.status===403;return reply({ok:false,error:auth?(stage==="account-detail"?"Solscan API key rejected or inactive (HTTP "+e.status+")":"Solscan endpoint access denied: "+stage+" (HTTP "+e.status+")"):e.status===429?"Solscan rate limit reached":"Solscan history unavailable ("+stage+")",stage},502);}
    }


    if (request.method === "GET" && url.pathname === "/health") {
      return json({
        ok: true,
        service: "SCANGEM Alert Engine",
        phase: "secure-backend-foundation",
        heliusApiKeyConfigured: Boolean(env.HELIUS_API_KEY),
        zerionApiKeyConfigured: Boolean(env.ZERION_API_KEY),
        kvConfigured: Boolean(env.SCANGEM_KV),
        telegramBotTokenConfigured: Boolean(env.TELEGRAM_BOT_TOKEN),
        telegramWebhookSecretConfigured: Boolean(env.TELEGRAM_WEBHOOK_SECRET),
        note: "The existing GitHub Actions Telegram polling bot remains unchanged."
      });
    }

    if (request.method === "GET" && url.pathname === "/coinstats-test") {
      if (!env.Coinstate_api) {
        return json({ ok: false, provider: "CoinStats", error: "coinstate_api secret is not configured. Check the exact Cloudflare secret name." }, 503);
      }
      try {
        const response = await fetch("https://api.coinstats.app/v1/usage/credits", {
          headers: { "accept": "application/json", "X-API-KEY": env.Coinstate_api }
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || data.errors) {
          const firstError = Array.isArray(data.errors) ? data.errors[0] : data.error;
          const rawMessage = typeof firstError === "string"
            ? firstError
            : firstError && (firstError.detail || firstError.title || firstError.message);
          return json({
            ok: false,
            provider: "CoinStats",
            status: response.status,
            error: response.status === 401 || response.status === 403
              ? "CoinStats rejected the API key or its permissions."
              : response.status === 429
                ? "CoinStats rate-limited this request."
                : "CoinStats usage check failed.",
            providerMessage: typeof rawMessage === "string" ? rawMessage.replace(/[\\r\\n\\t]+/g, " ").slice(0, 300) : null,
            retryAfter: response.headers.get("retry-after")
          }, 502);
        }
        return json({
          ok: true,
          provider: "CoinStats",
          authentication: "ok",
          usage: data.data || data,
          note: "Read-only credit check. CoinStats documents this endpoint as free and non-credit-consuming."
        });
      } catch {
        return json({ ok: false, provider: "CoinStats", error: "Unable to reach CoinStats API." }, 502);
      }
    }

    if (request.method === "GET" && url.pathname === "/zerion-test") {
      if (!env.ZERION_API_KEY) {
        return json({ ok: false, provider: "Zerion", error: "ZERION_API_KEY secret is not configured." }, 503);
      }
      const now = Date.now();
      if (zerionTestCache.data && now - zerionTestCache.at < 15 * 60 * 1000) {
        return json({ ...zerionTestCache.data, cached: true });
      }
      try {
        const address = "0x42b9df65b219b3dd36ff330a4dd8f327a6ada990";
        const authorization = "Basic " + btoa(env.ZERION_API_KEY + ":");
        const response = await fetch("https://api.zerion.io/v1/wallets/" + address + "/portfolio", {
          headers: { "accept": "application/json", "authorization": authorization }
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || data.errors) {
          const firstError = Array.isArray(data.errors) ? data.errors[0] : data.error;
          const rawMessage = typeof firstError === "string"
            ? firstError
            : firstError && (firstError.detail || firstError.title || firstError.message);
          const safeMessage = typeof rawMessage === "string"
            ? rawMessage.replace(/[\r\n\t]+/g, " ").slice(0, 300)
            : null;
          const rateHeaders = {
            retryAfter: response.headers.get("retry-after"),
            rateLimit: response.headers.get("ratelimit-limit") || response.headers.get("x-ratelimit-limit"),
            rateLimitRemaining: response.headers.get("ratelimit-remaining") || response.headers.get("x-ratelimit-remaining"),
            rateLimitReset: response.headers.get("ratelimit-reset") || response.headers.get("x-ratelimit-reset")
          };
          return json({
            ok: false,
            provider: "Zerion",
            status: response.status,
            error: response.status === 401 || response.status === 403
              ? "Zerion rejected the API key or its permissions."
              : response.status === 429
                ? "Zerion rate-limited this request."
                : "Zerion portfolio test request failed.",
            providerMessage: safeMessage,
            rateLimit: Object.fromEntries(Object.entries(rateHeaders).filter(([, value]) => value !== null))
          }, 502);
        }
        const result = {
          ok: true,
          provider: "Zerion",
          endpoint: "wallet portfolio",
          authentication: "ok",
          responseReceived: Boolean(data.data),
          note: "API key accepted. This was a read-only test using a public sample wallet."
        };
        zerionTestCache.at = now;
        zerionTestCache.data = result;
        return json({ ...result, cached: false });
      } catch {
        return json({ ok: false, provider: "Zerion", error: "Unable to reach Zerion API." }, 502);
      }
    }

    if (request.method === "GET" && url.pathname === "/helius-test") {
      if (!env.HELIUS_API_KEY) {
        return new Response(JSON.stringify({ ok: false, provider: "Helius", error: "HELIUS_API_KEY secret is not configured." }), {
          status: 503, headers: corsHeaders(origin)
        });
      }
      try {
        const response = await fetch(`https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(env.HELIUS_API_KEY)}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" })
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok || result.error || result.result !== "ok") {
          return json({ ok: false, provider: "Helius", status: response.status, error: result.error?.message || "Helius health check did not return ok." }, 502);
        }
        return json({ ok: true, provider: "Helius", network: "Solana mainnet", result: "ok" });
      } catch {
        return json({ ok: false, provider: "Helius", error: "Unable to reach Helius RPC." }, 502);
      }
    }


    if (url.pathname === "/madeonsol-check" && request.method === "OPTIONS") {
      return new Response(null,{status:204,headers:corsHeaders(request.headers.get("Origin"))});
    }
    if (url.pathname === "/madeonsol-check" && request.method === "GET") {
      const origin=request.headers.get("Origin");
      const reply=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{...corsHeaders(origin),"Content-Type":"application/json","Cache-Control":"no-store"}});
      if(origin && origin!==SITE_ORIGIN) return reply({ok:false,error:"Origin not allowed"},403);
      if(!env.MADEONSOL_KEY) return reply({ok:false,status:"unconfigured"},503);
      const mint=(url.searchParams.get("mint")||"").trim();
      if(!validSolanaAddress(mint)) return reply({ok:false,error:"Invalid mint"},400);
      const client=request.headers.get("CF-Connecting-IP")||"unknown";
      const now=Date.now();
      if(!globalThis.madeonRate) globalThis.madeonRate=new Map();
      if(!globalThis.madeonCache) globalThis.madeonCache=new Map();
      const cache=globalThis.madeonCache, rates=globalThis.madeonRate;
      const hit=cache.get(mint);
      if(hit && now-hit.at<60000) return reply(hit.data);
      if(rates.size>500) for(const [k,v] of rates) if(now-v.at>60000) rates.delete(k);
      const rate=rates.get(client);
      if(rate && now-rate.at<60000 && rate.n>=12) return reply({ok:false,status:"rate_limited"},429);
      rates.set(client,rate&&now-rate.at<60000?{at:rate.at,n:rate.n+1}:{at:now,n:1});
      async function read(path){
        try{
          const res=await fetch("https://madeonsol.com/api/v1/tokens/"+encodeURIComponent(mint)+"/"+path,{headers:{Authorization:"Bearer "+env.MADEONSOL_KEY,Accept:"application/json"},signal:AbortSignal.timeout(8000)});
          if(!res.ok) return {status:res.status===401?"authentication_failed":res.status===403?"forbidden_or_tier_unavailable":res.status===404?"not_found":res.status===429?"rate_limited":"upstream_error",httpStatus:res.status};
          return {status:"ok",data:await res.json()};
        }catch{return {status:"unavailable"};}
      }
      const [b,r]=await Promise.all([read("bundle"),read("risk")]);
      const bundle=b.data?.bundle;
      const raw=bundle?.held_pct_of_supply;
      const pct=typeof raw==="number"&&raw>=0&&raw<=1?raw*100:null;
      const score=r.data?.score;
      const data={ok:b.status==="ok"||r.status==="ok",sources:{bundle:b.status,risk:r.status},upstreamStatus:{bundle:b.httpStatus??null,risk:r.httpStatus??null},bundlePct:pct,riskScore:typeof score==="number"?score:null,riskBand:typeof r.data?.band==="string"?r.data.band.slice(0,40):null};
      if(b.status==="ok" && pct!==null){if(cache.size>=200) cache.delete(cache.keys().next().value);cache.set(mint,{at:now,data});}
      return reply(data,data.ok?200:503);
    }

    if (url.pathname === "/helius-pump-history" && request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request.headers.get("Origin")) });
    }

    if (request.method === "GET" && url.pathname === "/helius-pump-history") {
      const origin = request.headers.get("Origin");
      if (origin && origin !== SITE_ORIGIN) {
        return json({ ok: false, error: "Origin not allowed." }, 403);
      }
      if (!env.HELIUS_API_KEY) {
        return json({ ok: false, error: "HELIUS_API_KEY secret is not configured." }, 503);
      }
      const address = (url.searchParams.get("address") || "").trim();
      if (!validSolanaAddress(address)) {
        return new Response(JSON.stringify({ ok: false, provider: "Helius", error: "Provide a valid Solana wallet address in the address query parameter." }), {
          status: 400, headers: corsHeaders(origin)
        });
      }
      const now = Date.now();
      const cached = launchHistoryCache.get(address);
      if (cached && now - cached.at < 15 * 60 * 1000) {
        return new Response(JSON.stringify({ ok: true, cached: true, ...cached.data }), {
          status: 200, headers: corsHeaders(origin)
        });
      }
      const client = request.headers.get("CF-Connecting-IP") || "unknown";
      const rate = launchHistoryRate.get(client) || { at: now, count: 0 };
      if (now - rate.at > 60 * 1000) { rate.at = now; rate.count = 0; }
      rate.count += 1;
      launchHistoryRate.set(client, rate);
      if (rate.count > 8) {
        return new Response(JSON.stringify({ ok: false, error: "Rate limit reached. Try again in a minute." }), {
          status: 429, headers: corsHeaders(origin)
        });
      }
      try {
        const data = await pumpLaunchHistory(address, env.HELIUS_API_KEY);
        launchHistoryCache.set(address, { at: now, data });
        return new Response(JSON.stringify({ ok: true, cached: false, ...data }), {
          status: 200, headers: corsHeaders(origin)
        });
      } catch (error) {
        console.error("Helius launch-history check failed", error && error.message, error && error.upstreamStatus);
        return new Response(JSON.stringify({
          ok: false,
          provider: "Helius",
          error: "Launch history is temporarily unavailable. Existing RugCheck results are unchanged.",
          upstreamStatus: Number(error && error.upstreamStatus || 0) || null
        }), {
          status: 502, headers: corsHeaders(origin)
        });
      }
    }


    if (url.pathname === "/helius-pump-activity" && request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request.headers.get("Origin")) });
    }

    if (request.method === "GET" && url.pathname === "/helius-pump-activity") {
      const origin = request.headers.get("Origin");
      if (origin && origin !== SITE_ORIGIN) return new Response(JSON.stringify({ok:false,error:"Origin not allowed."}), {status:403,headers:corsHeaders(origin)});
      if (!env.HELIUS_API_KEY) return new Response(JSON.stringify({ok:false,error:"HELIUS_API_KEY secret is not configured."}), {status:503,headers:corsHeaders(origin)});
      const address = (url.searchParams.get("address") || "").trim();
      if (!validSolanaAddress(address)) return new Response(JSON.stringify({ok:false,error:"Provide a valid Solana wallet address."}), {status:400,headers:corsHeaders(origin)});
      const now = Date.now();
      const cached = pumpActivityCache.get(address);
      if (cached && now - cached.at < 15 * 60 * 1000) return new Response(JSON.stringify({ok:true,cached:true,...cached.data}), {status:200,headers:corsHeaders(origin)});
      const client = request.headers.get("CF-Connecting-IP") || "unknown";
      const rate = launchHistoryRate.get(client) || {at:now,count:0};
      if (now - rate.at > 60 * 1000) { rate.at = now; rate.count = 0; }
      rate.count += 1;
      launchHistoryRate.set(client,rate);
      if (rate.count > 8) return new Response(JSON.stringify({ok:false,error:"Rate limit reached. Try again in a minute."}), {status:429,headers:corsHeaders(origin)});
      try {
        const data = await pumpDeveloperActivity(address,env.HELIUS_API_KEY);
        pumpActivityCache.set(address,{at:now,data});
        return new Response(JSON.stringify({ok:true,cached:false,...data}), {status:200,headers:corsHeaders(origin)});
      } catch (error) {
        console.error("Pump.fun developer activity scan failed",error && error.message,error && error.upstreamStatus);
        return new Response(JSON.stringify({ok:false,error:"Developer trading history is temporarily unavailable.",upstreamStatus:Number(error && error.upstreamStatus || 0) || null}), {status:502,headers:corsHeaders(origin)});
      }
    }


    if (url.pathname === "/historical-token-peak" && request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request.headers.get("Origin")) });
    }

    if (request.method === "GET" && url.pathname === "/historical-token-peak") {
      const origin = request.headers.get("Origin");
      if (origin && origin !== SITE_ORIGIN) return new Response(JSON.stringify({ ok: false, error: "Origin not allowed." }), { status: 403, headers: corsHeaders(origin) });
      if (!env.HELIUS_API_KEY) return new Response(JSON.stringify({ ok: false, error: "HELIUS_API_KEY secret is not configured." }), { status: 503, headers: corsHeaders(origin) });
      const mint = (url.searchParams.get("mint") || "").trim();
      if (!validSolanaAddress(mint)) return new Response(JSON.stringify({ ok: false, error: "Provide a valid Solana token mint." }), { status: 400, headers: corsHeaders(origin) });
      const cachedPeak = historicalPeakCache.get(mint);
      if (cachedPeak && Date.now() - cachedPeak.at < 60 * 60 * 1000) {
        return new Response(JSON.stringify({ ok: true, ...cachedPeak.data, cached: true }), { status: 200, headers: corsHeaders(origin) });
      }
      const now = Date.now();
      const client = request.headers.get("CF-Connecting-IP") || "unknown";
      for (const key of ["global", client]) {
        const rate = historicalPeakRate.get(key) || { at: now, count: 0 };
        if (now - rate.at > 60 * 1000) { rate.at = now; rate.count = 0; }
        rate.count += 1;
        historicalPeakRate.set(key, rate);
        if (rate.count > (key === "global" ? 4 : 2)) {
          return new Response(JSON.stringify({ ok: false, error: "Historical data rate limit reached. Try again in a minute." }), { status: 429, headers: corsHeaders(origin) });
        }
      }
      try {
        const data = await historicalTokenPeak(mint, env.HELIUS_API_KEY);
        return new Response(JSON.stringify({ ok: true, ...data }), { status: 200, headers: corsHeaders(origin) });
      } catch (error) {
        console.error("Historical token peak lookup failed", error && error.message, error && error.upstreamStatus);
        if ((Number(error && error.upstreamStatus) === 429 || Number(error && error.upstreamStatus) >= 500) && env.DEXPAPRIKA_API_KEY) {
          try {
            const fallback = await dexPaprikaHistoricalTokenPeak(mint, env.HELIUS_API_KEY, env.DEXPAPRIKA_API_KEY);
            return new Response(JSON.stringify({ ok: true, ...fallback, fallbackUsed: true, primaryProvider: "GeckoTerminal" }), {
              status: 200, headers: corsHeaders(origin)
            });
          } catch (fallbackError) {
            console.error("DexPaprika historical fallback failed", fallbackError && fallbackError.message, fallbackError && fallbackError.upstreamStatus);
            return new Response(JSON.stringify({
              ok: false,
              error: "GeckoTerminal is unavailable and DexPaprika fallback could not return historical candles.",
              primaryProvider: "GeckoTerminal",
              fallbackProvider: "DexPaprika",
              upstreamStatus: Number(fallbackError && fallbackError.upstreamStatus || 0) || null,
              primaryUpstreamStatus: Number(error && error.upstreamStatus || 0) || null,
              note: "No historical market-cap claim is made when neither provider returns usable data."
            }), { status: 502, headers: corsHeaders(origin) });
          }
        }
        return new Response(JSON.stringify({
          ok: false,
          error: Number(error && error.upstreamStatus) === 429
            ? "GeckoTerminal rate limit reached. SCANGEM has paused repeat requests for this token."
            : "Historical token price data is temporarily unavailable.",
          upstreamStatus: Number(error && error.upstreamStatus || 0) || null,
          upstreamEndpoint: error && error.upstreamEndpoint || null,
          retryAfterSeconds: Number(error && error.retryAfterSeconds || 0) || null,
          note: "No historical market-cap claim is made when the data provider is unavailable."
        }), { status: 502, headers: corsHeaders(origin) });
      }
    }

    if (url.pathname === "/helius-developer-profile" && request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request.headers.get("Origin")) });
    }

    if (request.method === "GET" && url.pathname === "/helius-developer-profile") {
      const origin = request.headers.get("Origin");
      if (origin && origin !== SITE_ORIGIN) return new Response(JSON.stringify({ ok: false, error: "Origin not allowed." }), { status: 403, headers: corsHeaders(origin) });
      if (!env.HELIUS_API_KEY) return new Response(JSON.stringify({ ok: false, error: "HELIUS_API_KEY secret is not configured." }), { status: 503, headers: corsHeaders(origin) });
      const address = (url.searchParams.get("address") || "").trim();
      if (!validSolanaAddress(address)) return new Response(JSON.stringify({ ok: false, error: "Provide a valid Solana wallet address." }), { status: 400, headers: corsHeaders(origin) });
      const now = Date.now();
      const cached = developerProfileCache.get(address);
      if (cached && now - cached.at < 15 * 60 * 1000) return new Response(JSON.stringify({ ok: true, cached: true, ...cached.data }), { status: 200, headers: corsHeaders(origin) });
      const client = request.headers.get("CF-Connecting-IP") || "unknown";
      const rate = launchHistoryRate.get(client) || { at: now, count: 0 };
      if (now - rate.at > 60 * 1000) { rate.at = now; rate.count = 0; }
      rate.count += 1;
      launchHistoryRate.set(client, rate);
      if (rate.count > 8) return new Response(JSON.stringify({ ok: false, error: "Rate limit reached. Try again in a minute." }), { status: 429, headers: corsHeaders(origin) });
      try {
        const data = await pumpDeveloperProfile(address, env.HELIUS_API_KEY);
        developerProfileCache.set(address, { at: now, data });
        return new Response(JSON.stringify({ ok: true, cached: false, ...data }), { status: 200, headers: corsHeaders(origin) });
      } catch (error) {
        console.error("Developer profile history failed", error && error.message, error && error.upstreamStatus);
        return new Response(JSON.stringify({ ok: false, error: "Developer history is temporarily unavailable.", upstreamStatus: Number(error && error.upstreamStatus || 0) || null }), { status: 502, headers: corsHeaders(origin) });
      }
    }

    if (url.pathname === "/helius-wallet-behaviour" && request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request.headers.get("Origin")) });
    }

    if (request.method === "GET" && url.pathname === "/helius-wallet-behaviour") {
      const origin = request.headers.get("Origin");
      if (origin && origin !== SITE_ORIGIN) return new Response(JSON.stringify({ ok: false, error: "Origin not allowed." }), { status: 403, headers: corsHeaders(origin) });
      if (!env.HELIUS_API_KEY) return new Response(JSON.stringify({ ok: false, error: "HELIUS_API_KEY secret is not configured." }), { status: 503, headers: corsHeaders(origin) });
      const address = (url.searchParams.get("address") || "").trim();
      if (!validSolanaAddress(address)) return new Response(JSON.stringify({ ok: false, error: "Provide a valid Solana wallet address." }), { status: 400, headers: corsHeaders(origin) });
      const now = Date.now();
      const cached = walletBehaviourCache.get(address);
      if (cached && now - cached.at < 15 * 60 * 1000) return new Response(JSON.stringify({ ok: true, cached: true, ...cached.data }), { status: 200, headers: corsHeaders(origin) });
      try {
        const data = await heliusWalletBehaviour(address, env.HELIUS_API_KEY);
        walletBehaviourCache.set(address, { at: now, data });
        return new Response(JSON.stringify({ ok: true, cached: false, ...data }), { status: 200, headers: corsHeaders(origin) });
      } catch (error) {
        console.error("Helius wallet behaviour analysis failed", error && error.message, error && error.upstreamStatus);
        return new Response(JSON.stringify({ ok: false, error: "Wallet behaviour analysis is temporarily unavailable.", upstreamStatus: Number(error && error.upstreamStatus || 0) || null }), { status: 502, headers: corsHeaders(origin) });
      }
    }

    if (url.pathname === "/helius-transaction" && request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request.headers.get("Origin")) });
    }

    if (request.method === "GET" && url.pathname === "/helius-transaction") {
      const origin = request.headers.get("Origin");
      if (origin && origin !== SITE_ORIGIN) return new Response(JSON.stringify({ ok: false, error: "Origin not allowed." }), { status: 403, headers: corsHeaders(origin) });
      if (!env.HELIUS_API_KEY) return new Response(JSON.stringify({ ok: false, error: "HELIUS_API_KEY secret is not configured." }), { status: 503, headers: corsHeaders(origin) });
      const signature = (url.searchParams.get("signature") || "").trim();
      const wallet = (url.searchParams.get("wallet") || "").trim() || null;
      if (!/^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(signature)) return new Response(JSON.stringify({ ok: false, error: "Provide a valid Solana transaction signature." }), { status: 400, headers: corsHeaders(origin) });
      if (wallet && !validSolanaAddress(wallet)) return new Response(JSON.stringify({ ok: false, error: "Provide a valid Solana wallet address for wallet-level analysis." }), { status: 400, headers: corsHeaders(origin) });
      const now = Date.now();
      const cacheKey = signature + ":" + (wallet || "");
      const cached = transactionEvidenceCache.get(cacheKey);
      if (cached && now - cached.at < 30 * 60 * 1000) return new Response(JSON.stringify({ ok: true, cached: true, ...cached.data }), { status: 200, headers: corsHeaders(origin) });
      try {
        const data = await heliusTransactionEvidence(signature, env.HELIUS_API_KEY, wallet);
        transactionEvidenceCache.set(cacheKey, { at: now, data });
        return new Response(JSON.stringify({ ok: true, cached: false, ...data }), { status: 200, headers: corsHeaders(origin) });
      } catch (error) {
        console.error("Helius transaction evidence lookup failed", error && error.message, error && error.upstreamStatus);
        return new Response(JSON.stringify({ ok: false, error: "Transaction evidence is temporarily unavailable.", upstreamStatus: Number(error && error.upstreamStatus || 0) || null }), { status: 502, headers: corsHeaders(origin) });
      }
    }


    if (request.method === "POST" && url.pathname === "/telegram/webhook") {
      if (!env.SCANGEM_KV || !env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET) {
        return json({ ok: false, error: "Worker bindings or Telegram secrets are missing." }, 503);
      }
      const supplied = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
      if (supplied !== env.TELEGRAM_WEBHOOK_SECRET) {
        return json({ ok: false, error: "Unauthorized." }, 401);
      }
      let update;
      try { update = await request.json(); }
      catch { return json({ ok: false, error: "Invalid JSON." }, 400); }
      try {
        await handleTelegramUpdate(update, env);
        return json({ ok: true });
      } catch (error) {
        console.error("Webhook handler failed", error && error.message);
        return json({ ok: false }, 500);
      }
    }

    return json({ error: "Not found. Try GET /health." }, 404);
  }
};
