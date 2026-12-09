/* LongTail Scout — autonomous research agent for long-tail Solana tokens.
   The agent scans on a schedule, scores & ranks tokens, writes a daily research
   brief, and keeps an exportable decision journal (watch / monitor / reject + reason).
   Data: CoinGecko public API (keyless by default) + public Solana JSON-RPC (read-only).
   No wallet connect, no signing, no API keys in code. An optional CoinGecko key the
   user pastes in Settings lives only in their own localStorage.
   Pure scoring/brief/journal functions are exported for Node tests (see test.js). */
"use strict";

/* ---------------- Pure helpers (Node-testable) ---------------- */
const clamp = (v, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, v));
const fmtUsd = (v) => {
  if (v == null || !isFinite(v)) return "—";
  if (Math.abs(v) >= 1e9) return "$" + (v / 1e9).toFixed(2) + "B";
  if (Math.abs(v) >= 1e6) return "$" + (v / 1e6).toFixed(2) + "M";
  if (Math.abs(v) >= 1e3) return "$" + (v / 1e3).toFixed(1) + "K";
  if (Math.abs(v) >= 1) return "$" + v.toFixed(2);
  if (Math.abs(v) >= 0.01) return "$" + v.toFixed(4);
  return "$" + v.toPrecision(3);
};
const fmtPct = (v) => (v == null || !isFinite(v) ? "—" : (v > 0 ? "+" : "") + v.toFixed(2) + "%");
const fmtNum = (v) => (v == null || !isFinite(v) ? "—" : Number(v).toLocaleString("en-US"));
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
const csvCell = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;

/* Market-cap band fit: Scout hunts the long tail — big enough to trade, small
   enough to still move. Sweet spot $1M–$500M scores highest. */
function mcapBandScore(mcap) {
  if (!mcap || mcap <= 0) return 0;
  const log = Math.log10(mcap); // 6 = $1M, 8.7 ≈ $500M
  if (log >= 6 && log <= 8.7) return 100;
  if (log < 6) return clamp(100 - (6 - log) * 45); // micro-caps: steep penalty
  return clamp(100 - (log - 8.7) * 35); // large caps: gentle penalty (not long-tail)
}
function mcapBandLabel(mcap) {
  if (!mcap) return "unknown";
  if (mcap < 1e6) return "micro (<$1M)";
  if (mcap < 5e7) return "small ($1M–$50M)";
  if (mcap < 5e8) return "long-tail ($50M–$500M)";
  if (mcap < 5e9) return "mid ($500M–$5B)";
  return "large (>$5B)";
}

/* Daily volatility from the 7d sparkline: sd of log returns, scaled to a day. */
function dailyVolatilityPct(spark) {
  if (!spark || spark.length <= 10) return 0;
  const rets = [];
  for (let i = 1; i < spark.length; i++) {
    if (spark[i] > 0 && spark[i - 1] > 0) rets.push(Math.log(spark[i] / spark[i - 1]));
  }
  if (rets.length <= 5) return 0;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
  const pointsPerDay = spark.length / 7;
  return sd * 100 * Math.sqrt(Math.max(1, pointsPerDay));
}

/* Transparent Scout scoring. Every component is 0–100 and shown in the UI.
   Scout Score = 0.30·Liquidity + 0.30·Momentum + 0.20·Stability + 0.20·BandFit
   Risk flags are separate hard gates that can force a Reject regardless of score. */
function scoreToken(c) {
  const volMcap = c.market_cap > 0 ? (c.total_volume || 0) / c.market_cap : 0;
  const liquidity = volMcap > 0 ? clamp(50 + 35 * Math.log10(volMcap / 0.05)) : 0;

  const p24 = c.price_change_percentage_24h ?? 0;
  const p7 = c.price_change_percentage_7d_in_currency ?? 0;
  const momentum = clamp(0.4 * (50 + 50 * Math.tanh(p24 / 10)) + 0.6 * (50 + 50 * Math.tanh(p7 / 25)));

  const spark = (c.sparkline_in_7d && c.sparkline_in_7d.price) || [];
  const dailyVolPct = dailyVolatilityPct(spark);
  const stability = clamp(100 - (dailyVolPct / 15) * 100); // 15%/day vol → 0

  const bandFit = mcapBandScore(c.market_cap || 0);
  const scoutScore = clamp(0.3 * liquidity + 0.3 * momentum + 0.2 * stability + 0.2 * bandFit);

  const flags = [];
  if (liquidity < 30) flags.push("thin liquidity (vol/mcap " + volMcap.toFixed(3) + ")");
  if (dailyVolPct > 12) flags.push("extreme volatility (" + dailyVolPct.toFixed(1) + "%/day)");
  if ((c.market_cap || 0) > 0 && c.market_cap < 1e6) flags.push("micro market cap " + fmtUsd(c.market_cap));
  if (p7 < -35) flags.push("steep 7d drawdown " + fmtPct(p7));
  if (c.fully_diluted_valuation && c.market_cap && c.fully_diluted_valuation / c.market_cap > 3)
    flags.push("heavy dilution (FDV " + (c.fully_diluted_valuation / c.market_cap).toFixed(1) + "× mcap)");

  return { volMcap, liquidity, momentum, stability, bandFit, scoutScore, dailyVolPct, flags,
           band: mcapBandLabel(c.market_cap || 0) };
}

/* The agent's decision rule — deterministic and explained, never a black box. */
function decide(c, s) {
  const reasons = [];
  if (s.liquidity < 25) reasons.push("liquidity score " + Math.round(s.liquidity) + " < 25 — too thin to research safely");
  if (s.dailyVolPct > 15) reasons.push("daily volatility " + s.dailyVolPct.toFixed(1) + "% > 15% — unstable");
  if (reasons.length) return { decision: "reject", reason: reasons.join("; ") };

  if (s.scoutScore >= 65 && s.momentum >= 55 && s.liquidity >= 50) {
    return { decision: "watch", reason: "Scout Score " + Math.round(s.scoutScore) + " (momentum " + Math.round(s.momentum) +
      ", liquidity " + Math.round(s.liquidity) + ", " + s.band + ") — qualifies for the watchlist" };
  }
  if (s.scoutScore < 40) {
    return { decision: "reject", reason: "Scout Score " + Math.round(s.scoutScore) + " < 40 — weak across liquidity/momentum/stability/band" };
  }
  const weak = [];
  if (s.momentum < 55) weak.push("momentum " + Math.round(s.momentum));
  if (s.liquidity < 50) weak.push("liquidity " + Math.round(s.liquidity));
  if (s.stability < 50) weak.push("stability " + Math.round(s.stability));
  return { decision: "monitor", reason: "Scout Score " + Math.round(s.scoutScore) + " — close, but " +
    (weak.length ? weak.join(", ") + " below watch thresholds" : "not yet at watch thresholds") + "; re-check next scan" };
}

/* Pegged-asset heuristic (disclosed): a token is excluded from the scan
   universe when it behaves like a peg — either priced within 2% of $1 with a
   7d move under 2%, or near-zero 7d volatility (< 0.6%/day) with a 7d move
   under 2% (catches EUR/gold-pegged tokens the $1 rule misses).
   Scout researches long-tail risk assets, so pegged tokens are excluded
   before ranking. */
function isStablecoin(c) {
  const p7 = Math.abs(c.price_change_percentage_7d_in_currency ?? 99);
  if (p7 >= 2) return false;
  if (Math.abs((c.current_price || 0) - 1) < 0.02) return true;
  const spark = (c.sparkline_in_7d && c.sparkline_in_7d.price) || [];
  return dailyVolatilityPct(spark) < 0.6;
}

/* Rank a universe: drop stablecoins, score everything, sort by Scout Score,
   attach decisions. */
function rankUniverse(coins) {
  return coins
    .filter((c) => !isStablecoin(c))
    .map((c) => { const s = scoreToken(c); return { ...c, s, d: decide(c, s) }; })
    .sort((a, b) => b.s.scoutScore - a.s.scoutScore);
}

/* Daily research brief (Markdown) generated by the agent from one scan. */
function buildBrief(ranked, meta) {
  const watch = ranked.filter((t) => t.d.decision === "watch");
  const monitor = ranked.filter((t) => t.d.decision === "monitor");
  const reject = ranked.filter((t) => t.d.decision === "reject");
  const movers = [...ranked].sort((a, b) => (b.price_change_percentage_24h ?? -1e9) - (a.price_change_percentage_24h ?? -1e9)).slice(0, 5);
  const thin = ranked.filter((t) => t.s.liquidity < 30);
  const L = [];
  L.push("# LongTail Scout — Daily Research Brief");
  L.push("");
  L.push("- Generated: " + meta.generatedAt);
  L.push("- Data mode: " + (meta.dataMode === "live" ? "Live CoinGecko data" : "SAMPLE data (CoinGecko snapshot " + meta.capturedAt + ") — not live prices"));
  L.push("- Universe: " + ranked.length + " Solana-ecosystem tokens scanned · " + watch.length + " watch · " + monitor.length + " monitor · " + reject.length + " reject");
  if (meta.solana) L.push("- Solana network: slot " + fmtNum(meta.solana.slot) + " · epoch " + fmtNum(meta.solana.epoch) + " · ~" + fmtNum(meta.solana.tps) + " TPS (read-only RPC)");
  L.push("");
  L.push("## Agent watchlist (highest Scout Scores)");
  L.push("");
  if (watch.length) {
    L.push("| # | Token | Price | Mcap | 24h | 7d | Scout | Why |");
    L.push("|---|---|---|---|---|---|---|---|");
    watch.slice(0, 10).forEach((t, i) => L.push(`| ${i + 1} | ${t.name} (${String(t.symbol).toUpperCase()}) | ${fmtUsd(t.current_price)} | ${fmtUsd(t.market_cap)} | ${fmtPct(t.price_change_percentage_24h)} | ${fmtPct(t.price_change_percentage_7d_in_currency)} | ${Math.round(t.s.scoutScore)} | ${t.d.reason} |`));
  } else L.push("No token cleared the watch thresholds in this scan. The agent keeps monitoring — thresholds are not lowered to fill the list.");
  L.push("");
  L.push("## Biggest 24h movers");
  L.push("");
  movers.forEach((t) => L.push(`- ${t.name} (${String(t.symbol).toUpperCase()}): ${fmtPct(t.price_change_percentage_24h)} in 24h, ${fmtPct(t.price_change_percentage_7d_in_currency)} in 7d · Scout ${Math.round(t.s.scoutScore)} · decision: ${t.d.decision}`));
  L.push("");
  L.push("## Rejected this scan (with reasons)");
  L.push("");
  if (reject.length) reject.slice(0, 10).forEach((t) => L.push(`- ${t.name} (${String(t.symbol).toUpperCase()}): ${t.d.reason}`));
  else L.push("- None.");
  L.push("");
  L.push("## Risk notes");
  L.push("");
  L.push(`- ${thin.length} token(s) flagged for thin liquidity (liquidity score < 30).`);
  const flagged = ranked.filter((t) => t.s.flags.length);
  if (flagged.length) flagged.slice(0, 8).forEach((t) => L.push(`- ${t.name} (${String(t.symbol).toUpperCase()}): ${t.s.flags.join("; ")}`));
  else L.push("- No additional risk flags in this scan.");
  L.push("");
  L.push("## How to read this brief");
  L.push("");
  L.push("Scout Score = 30% liquidity (24h volume / market cap) + 30% momentum (24h & 7d price change) + 20% stability (inverse 7d sparkline volatility) + 20% market-cap band fit (long-tail sweet spot $1M–$500M). Pegged assets (price within 2% of $1, or near-zero 7d volatility — both with a 7d move < 2%) are excluded from the universe before ranking. Decisions: watch ≥ 65 with momentum ≥ 55 and liquidity ≥ 50; reject on hard gates (liquidity < 25, volatility > 15%/day) or score < 40; otherwise monitor. Verify any token's mint/freeze authority on Solana before acting — Scout does this read-only in the token panel.");
  L.push("");
  L.push("_Research tool, not financial advice. Data: CoinGecko API. On-chain checks: Solana JSON-RPC (read-only)._");
  return L.join("\n");
}

/* Decision journal exports. */
function journalToCsv(journal) {
  const head = ["timestamp", "scan_id", "token_id", "symbol", "name", "decision", "source", "scout_score", "liquidity", "momentum", "stability", "band_fit", "price_usd", "market_cap_usd", "data_mode", "reason"];
  const rows = journal.map((j) => [j.ts, j.scanId, j.tokenId, j.symbol, j.name, j.decision, j.source, j.scoutScore, j.liquidity, j.momentum, j.stability, j.bandFit, j.price, j.marketCap, j.dataMode, j.reason].map(csvCell).join(","));
  return head.join(",") + "\n" + rows.join("\n") + "\n";
}
function journalToMarkdown(journal) {
  const L = ["# LongTail Scout — Decision Journal", "", "Exported " + new Date().toISOString() + " · " + journal.length + " entries", ""];
  journal.forEach((j) => {
    L.push(`## ${j.symbol} — ${j.decision.toUpperCase()} (${j.source})`);
    L.push(`- When: ${j.ts} · scan ${j.scanId} · data: ${j.dataMode}`);
    L.push(`- Scout ${j.scoutScore} · liquidity ${j.liquidity} · momentum ${j.momentum} · stability ${j.stability} · band fit ${j.bandFit}`);
    L.push(`- Price ${fmtUsd(j.price)} · market cap ${fmtUsd(j.marketCap)}`);
    L.push(`- Reason: ${j.reason}`);
    L.push("");
  });
  return L.join("\n");
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { clamp, fmtUsd, fmtPct, mcapBandScore, mcapBandLabel, dailyVolatilityPct, scoreToken, decide, isStablecoin, rankUniverse, buildBrief, journalToCsv, journalToMarkdown };
}

/* ---------------- Browser app (skipped under Node) ---------------- */
if (typeof document !== "undefined") {
  const _params = new URLSearchParams(location.search);
  const CG_BASE = _params.get("cg") || "https://api.coingecko.com/api/v3";
  const RPC_FALLBACKS = ["https://api.mainnet-beta.solana.com", "https://solana-rpc.publicnode.com"];
  const CACHE_KEY = "lts.markets.v1", CACHE_TTL_MS = 5 * 60 * 1000;
  const JOURNAL_KEY = "lts.journal.v1", KEY_KEY = "lts.cgKey.v1", RPC_KEY = "lts.rpc.v1", INTERVAL_KEY = "lts.intervalMin.v1";
  const $ = (id) => document.getElementById(id);

  let ranked = [], selectedId = null, usingSample = false, sampleCapturedAt = null;
  let scanCount = 0, scanTimer = null, countdownTimer = null, nextScanAt = null;
  let solanaSnap = null, lastBrief = "";
  let journal = JSON.parse(localStorage.getItem(JOURNAL_KEY) || "[]");

  /* ----- CoinGecko (keyless default; optional user key in localStorage) ----- */
  function cgHeaders() { const k = localStorage.getItem(KEY_KEY); return k ? { "x-cg-demo-api-key": k } : {}; }
  async function fetchMarkets() {
    const url = `${CG_BASE}/coins/markets?vs_currency=usd&category=solana-ecosystem&order=market_cap_desc&per_page=100&page=1&sparkline=true&price_change_percentage=24h,7d`;
    const res = await fetch(url, { headers: cgHeaders() });
    if (!res.ok) throw new Error(`CoinGecko HTTP ${res.status}${res.status === 429 ? " (rate limited — wait a minute or add a free API key in Settings)" : ""}`);
    const data = await res.json();
    if (!Array.isArray(data) || !data.length) throw new Error("CoinGecko returned no market data");
    return data;
  }
  async function fetchMint(coinId) {
    const res = await fetch(`${CG_BASE}/coins/${encodeURIComponent(coinId)}?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false`, { headers: cgHeaders() });
    if (!res.ok) throw new Error(`CoinGecko /coins/${coinId} HTTP ${res.status}`);
    const d = await res.json();
    return (d.platforms && d.platforms.solana) || null;
  }

  /* ----- Solana RPC (read-only) ----- */
  async function rpc(method, params = []) {
    const custom = _params.get("rpc") || localStorage.getItem(RPC_KEY);
    const endpoints = custom ? [custom, ...RPC_FALLBACKS] : RPC_FALLBACKS;
    let lastErr = null;
    for (const url of endpoints) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
          const j = await res.json();
          if (j.error) throw new Error(j.error.message || "RPC error");
          $("solRpc").textContent = new URL(url).hostname;
          return j.result;
        } catch (e) { lastErr = e; if (attempt === 0) await new Promise((r) => setTimeout(r, 600)); }
      }
    }
    throw lastErr || new Error("All RPC endpoints failed");
  }
  async function loadSolana() {
    const [slotR, epochR, samplesR] = await Promise.allSettled([rpc("getSlot"), rpc("getEpochInfo"), rpc("getRecentPerformanceSamples", [4])]);
    const snap = {};
    if (slotR.status === "fulfilled") { snap.slot = slotR.value; $("solSlot").textContent = fmtNum(slotR.value); }
    else if (epochR.status === "fulfilled") { snap.slot = epochR.value.absoluteSlot; $("solSlot").textContent = fmtNum(epochR.value.absoluteSlot); }
    if (epochR.status === "fulfilled") { snap.epoch = epochR.value.epoch; $("solEpoch").textContent = fmtNum(epochR.value.epoch); $("solEpochProgress").textContent = ((epochR.value.slotIndex / epochR.value.slotsInEpoch) * 100).toFixed(1) + "%"; }
    if (samplesR.status === "fulfilled" && samplesR.value && samplesR.value.length) {
      snap.tps = Math.round(samplesR.value.reduce((a, s) => a + s.numTransactions / s.samplePeriodSecs, 0) / samplesR.value.length);
      $("solTps").textContent = fmtNum(snap.tps);
    }
    if (snap.slot) solanaSnap = snap;
    else { $("solSlot").textContent = "unavailable"; $("solRpc").textContent = "RPC unreachable"; }
  }

  /* ----- Agent scan loop ----- */
  function setStatus(text, cls) { const el = $("dataStatus"); el.textContent = text; el.className = "pill " + cls; }
  function showBanner(msg) { const b = $("banner"); b.textContent = msg; b.classList.remove("hidden"); }
  function hideBanner() { $("banner").classList.add("hidden"); }
  function logAgent(msg) {
    const box = $("agentLog");
    const line = document.createElement("div");
    line.textContent = new Date().toLocaleTimeString() + " — " + msg;
    box.prepend(line);
    while (box.children.length > 30) box.removeChild(box.lastChild);
  }

  async function runScan(reason) {
    scanCount++;
    const scanId = "scan-" + scanCount;
    logAgent(`Scan #${scanCount} started (${reason})…`);
    setStatus("Agent scanning…", "pill-live");
    try {
      let data = null, cachedAt = null;
      if (reason !== "manual") {
        const raw = localStorage.getItem(CACHE_KEY);
        if (raw) { const c = JSON.parse(raw); if (Date.now() - c.at < CACHE_TTL_MS) { data = c.data; cachedAt = c.at; } }
      }
      if (!data) { data = await fetchMarkets(); localStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), data })); cachedAt = Date.now(); }
      usingSample = false;
      ranked = rankUniverse(data);
      const ageMin = Math.max(0, Math.round((Date.now() - cachedAt) / 60000));
      setStatus(`● Live CoinGecko data${ageMin ? ` (cached ${ageMin}m)` : ""} · ${ranked.length} tokens`, "pill-live");
      hideBanner();
    } catch (err) {
      const sample = window.LTS_SAMPLE;
      if (sample && sample.coins && sample.coins.length) {
        usingSample = true; sampleCapturedAt = sample.captured_at;
        ranked = rankUniverse(sample.coins);
        setStatus("◐ Sample data (API unreachable)", "pill-sample");
        showBanner(`Live CoinGecko data could not be loaded (${err.message}). The agent is running on a real API snapshot captured ${new Date(sample.captured_at).toUTCString()}, clearly labeled SAMPLE. Press “Scan now” to retry live.`);
      } else {
        setStatus("✕ Data unavailable", "pill-error");
        showBanner(`Could not load CoinGecko data: ${err.message}. Check your connection and press “Scan now”.`);
        ranked = [];
      }
    }
    $("updatedAt").textContent = "Last scan " + new Date().toLocaleTimeString() + " · #" + scanCount;
    recordScanDecisions(scanId);
    regenerateBrief();
    renderAll();
    const w = ranked.filter((t) => t.d.decision === "watch").length;
    const r = ranked.filter((t) => t.d.decision === "reject").length;
    logAgent(`Scan #${scanCount} done: ${ranked.length} tokens ranked · ${w} watch · ${r} reject${usingSample ? " (SAMPLE data)" : ""}. Brief + journal updated.`);
    scheduleNext();
  }

  /* The agent journals its top watch calls and notable rejects every scan. */
  function recordScanDecisions(scanId) {
    if (!ranked.length) return;
    const ts = new Date().toISOString();
    const picks = [
      ...ranked.filter((t) => t.d.decision === "watch").slice(0, 5),
      ...ranked.filter((t) => t.d.decision === "reject").slice(0, 3),
    ];
    picks.forEach((t) => journal.unshift({
      ts, scanId, tokenId: t.id, symbol: String(t.symbol).toUpperCase(), name: t.name,
      decision: t.d.decision, source: "agent", reason: t.d.reason,
      scoutScore: Math.round(t.s.scoutScore), liquidity: Math.round(t.s.liquidity),
      momentum: Math.round(t.s.momentum), stability: Math.round(t.s.stability), bandFit: Math.round(t.s.bandFit),
      price: t.current_price, marketCap: t.market_cap, dataMode: usingSample ? "sample" : "live",
    }));
    journal = journal.slice(0, 500);
    localStorage.setItem(JOURNAL_KEY, JSON.stringify(journal));
  }

  function regenerateBrief() {
    lastBrief = buildBrief(ranked, {
      generatedAt: new Date().toISOString(),
      dataMode: usingSample ? "sample" : "live",
      capturedAt: sampleCapturedAt || "",
      solana: solanaSnap,
    });
    $("briefText").textContent = lastBrief;
  }

  function scheduleNext() {
    clearTimeout(scanTimer); clearInterval(countdownTimer);
    const mins = parseInt($("intervalSelect").value, 10);
    if (!mins) { $("nextScan").textContent = "Auto-scan off"; return; }
    nextScanAt = Date.now() + mins * 60000;
    scanTimer = setTimeout(() => runScan("scheduled"), mins * 60000);
    countdownTimer = setInterval(() => {
      const left = Math.max(0, nextScanAt - Date.now());
      $("nextScan").textContent = "Next scan in " + Math.floor(left / 60000) + ":" + String(Math.floor((left % 60000) / 1000)).padStart(2, "0");
    }, 1000);
    $("nextScan").textContent = "Next scan in " + mins + ":00";
  }

  /* ----- Rendering ----- */
  function scoreClass(v, invert = false) {
    const good = invert ? v < 40 : v >= 65, bad = invert ? v >= 70 : v < 35;
    return good ? "score-good" : bad ? "score-bad" : "score-mid";
  }
  function renderStats() {
    const w = ranked.filter((t) => t.d.decision === "watch").length;
    const m = ranked.filter((t) => t.d.decision === "monitor").length;
    const r = ranked.filter((t) => t.d.decision === "reject").length;
    $("statWatch").textContent = w; $("statMonitor").textContent = m; $("statReject").textContent = r;
    $("statTop").textContent = ranked.length ? String(ranked[0].symbol).toUpperCase() + " · " + Math.round(ranked[0].s.scoutScore) : "—";
    $("statJournal").textContent = journal.length;
  }
  function renderTable() {
    const q = $("searchInput").value.trim().toLowerCase();
    const dec = $("decisionFilter").value;
    const rows = ranked.filter((t) =>
      (!q || t.name.toLowerCase().includes(q) || String(t.symbol).toLowerCase().includes(q)) &&
      (dec === "all" || t.d.decision === dec));
    $("tokenRows").innerHTML = rows.map((t, i) => `
      <tr data-id="${t.id}" class="${t.id === selectedId ? "selected" : ""}">
        <td>${i + 1}</td>
        <td><span class="token-cell">${t.image ? `<img src="${esc(t.image)}" alt="" loading="lazy" onerror="this.style.display='none'">` : ""}<span>${esc(t.name)} <span class="sym">${esc(t.symbol)}</span></span></span></td>
        <td class="num">${fmtUsd(t.current_price)}</td>
        <td class="num">${fmtUsd(t.market_cap)}</td>
        <td class="num ${(t.price_change_percentage_24h ?? 0) >= 0 ? "pos" : "neg"}">${fmtPct(t.price_change_percentage_24h)}</td>
        <td class="num ${(t.price_change_percentage_7d_in_currency ?? 0) >= 0 ? "pos" : "neg"}">${fmtPct(t.price_change_percentage_7d_in_currency)}</td>
        <td class="num"><span class="score ${scoreClass(t.s.scoutScore)}">${Math.round(t.s.scoutScore)}</span></td>
        <td><span class="tag tag-${t.d.decision}">${t.d.decision}</span></td>
      </tr>`).join("");
    $("emptyState").classList.toggle("hidden", rows.length > 0);
    document.querySelectorAll("#tokenRows tr").forEach((tr) => tr.addEventListener("click", () => selectToken(tr.dataset.id)));
  }
  function bar(label, value) {
    return `<div class="bar-row"><span>${label}</span><span class="bar"><i style="width:${clamp(value)}%"></i></span><span>${Math.round(value)}</span></div>`;
  }
  function drawSpark(canvas, prices) {
    const ctx = canvas.getContext("2d");
    const w = canvas.width = canvas.clientWidth * 2, h = canvas.height = 240;
    if (!prices || prices.length < 2) { ctx.fillStyle = "#9fb0d0"; ctx.font = "24px system-ui"; ctx.fillText("No sparkline data", 20, 40); return; }
    const min = Math.min(...prices), max = Math.max(...prices), range = max - min || 1;
    ctx.strokeStyle = prices[prices.length - 1] >= prices[0] ? "#3ddc97" : "#ff6b6b"; ctx.lineWidth = 3; ctx.beginPath();
    prices.forEach((p, i) => { const x = (i / (prices.length - 1)) * (w - 16) + 8, y = h - 14 - ((p - min) / range) * (h - 28); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
    ctx.stroke();
    ctx.fillStyle = "#9fb0d0"; ctx.font = "20px system-ui";
    ctx.fillText("7d high " + fmtUsd(max), 10, 24); ctx.fillText("7d low " + fmtUsd(min), 10, h - 10);
  }
  function selectToken(id) {
    selectedId = id; renderTable();
    const t = ranked.find((x) => x.id === id);
    if (!t) return;
    $("dName").textContent = `${t.name} (${String(t.symbol).toUpperCase()})`;
    $("drawerBody").innerHTML = `
      <canvas class="spark" id="sparkCanvas"></canvas>
      <dl class="kv">
        <dt>Price</dt><dd>${fmtUsd(t.current_price)}</dd>
        <dt>Market cap (rank ${t.market_cap_rank ?? "—"})</dt><dd>${fmtUsd(t.market_cap)} · ${t.s.band}</dd>
        <dt>24h volume</dt><dd>${fmtUsd(t.total_volume)} (vol/mcap ${t.s.volMcap.toFixed(3)})</dd>
        <dt>24h / 7d change</dt><dd>${fmtPct(t.price_change_percentage_24h)} / ${fmtPct(t.price_change_percentage_7d_in_currency)}</dd>
        <dt>Daily volatility (7d)</dt><dd>${t.s.dailyVolPct.toFixed(2)}%</dd>
        <dt>From ATH</dt><dd>${fmtPct(t.ath_change_percentage)} (ATH ${fmtUsd(t.ath)})</dd>
      </dl>
      <h3>Scout Score breakdown</h3>
      ${bar("Scout Score", t.s.scoutScore)}${bar("Liquidity (30%)", t.s.liquidity)}${bar("Momentum (30%)", t.s.momentum)}
      ${bar("Stability (20%)", t.s.stability)}${bar("Band fit (20%)", t.s.bandFit)}
      <p class="muted small">Agent decision: <span class="tag tag-${t.d.decision}">${t.d.decision}</span> — ${esc(t.d.reason)}</p>
      ${t.s.flags.length ? `<p class="warn small">⚠ ${t.s.flags.map(esc).join("; ")}</p>` : ""}
      <div class="chain-box">
        <strong>Verify on Solana (read-only)</strong>
        <p class="muted" id="chainStatus">Resolving Solana mint via CoinGecko…</p>
        <div class="decision-btns">
          <input id="mintInput" type="text" placeholder="…or paste a mint address" style="flex:1;min-width:180px">
          <button class="btn small" id="mintCheckBtn" type="button">Verify mint</button>
        </div>
        <div id="chainResult"></div>
      </div>
      <form class="decision-form" id="overrideForm">
        <h3>Override the agent</h3>
        <div class="decision-btns">
          ${["watch", "monitor", "reject"].map((d) => `<button type="button" class="dbtn ${d === t.d.decision ? "active" : ""}" data-override="${d}">${d}</button>`).join("")}
        </div>
        <textarea id="overrideNote" rows="2" placeholder="Your reason (saved to the journal as a human override)…"></textarea>
        <button class="btn" type="submit">Save override to journal</button>
      </form>`;
    drawSpark($("sparkCanvas"), (t.sparkline_in_7d || {}).price);
    let override = t.d.decision;
    document.querySelectorAll("[data-override]").forEach((b) => b.addEventListener("click", () => {
      override = b.dataset.override;
      document.querySelectorAll("[data-override]").forEach((x) => x.classList.toggle("active", x === b));
    }));
    $("overrideForm").addEventListener("submit", (e) => {
      e.preventDefault();
      journal.unshift({
        ts: new Date().toISOString(), scanId: "scan-" + scanCount, tokenId: t.id,
        symbol: String(t.symbol).toUpperCase(), name: t.name, decision: override, source: "human",
        reason: $("overrideNote").value.trim() || ("Human override (agent said " + t.d.decision + ": " + t.d.reason + ")"),
        scoutScore: Math.round(t.s.scoutScore), liquidity: Math.round(t.s.liquidity), momentum: Math.round(t.s.momentum),
        stability: Math.round(t.s.stability), bandFit: Math.round(t.s.bandFit),
        price: t.current_price, marketCap: t.market_cap, dataMode: usingSample ? "sample" : "live",
      });
      localStorage.setItem(JOURNAL_KEY, JSON.stringify(journal));
      renderJournal(); renderStats();
      logAgent(`Human override saved: ${String(t.symbol).toUpperCase()} → ${override}.`);
    });
    $("mintCheckBtn").addEventListener("click", () => { const m = $("mintInput").value.trim(); if (m) checkMint(m, t); });
    (async () => {
      try {
        const mint = await fetchMint(t.id);
        if (!mint) { $("chainStatus").textContent = "CoinGecko lists no Solana mint for this token (native or bridged asset). Paste a mint to verify manually."; return; }
        $("mintInput").value = mint;
        await checkMint(mint, t);
      } catch (e) { $("chainStatus").textContent = "Mint lookup failed: " + e.message + " — paste a mint manually."; }
    })();
  }
  async function checkMint(mint, t) {
    const status = $("chainStatus"), out = $("chainResult");
    status.textContent = "Querying Solana RPC (getAccountInfo, jsonParsed)…";
    try {
      const acct = await rpc("getAccountInfo", [mint, { encoding: "jsonParsed" }]);
      if (!acct || !acct.value) throw new Error("mint account not found on Solana mainnet");
      const info = acct.value.data && acct.value.data.parsed && acct.value.data.parsed.info;
      let onchain = null, decimals = null, slot = acct.context.slot;
      if (info && info.supply != null) { decimals = info.decimals; onchain = Number(info.supply) / 10 ** decimals; }
      else { const supply = await rpc("getTokenSupply", [mint]); onchain = supply.value.uiAmount; decimals = supply.value.decimals; slot = supply.context.slot; }
      const cgTotal = t ? (t.total_supply || t.circulating_supply) : null;
      let verdict = "";
      if (cgTotal && onchain) {
        const diffPct = Math.abs(onchain - cgTotal) / cgTotal * 100;
        verdict = diffPct < 2 ? `<span class="ok">✓ On-chain supply matches CoinGecko within ${diffPct.toFixed(2)}%</span>`
          : `<span class="warn">⚠ On-chain supply differs from CoinGecko by ${diffPct.toFixed(1)}% — investigate (bridged supply, stale listing, or wrong mint).</span>`;
      }
      const authLine = info
        ? `<dt>Mint authority</dt><dd>${info.mintAuthority ? `<span class="warn">ACTIVE — supply can be inflated</span>` : `<span class="ok">renounced (null)</span>`}</dd>
           <dt>Freeze authority</dt><dd>${info.freezeAuthority ? `<span class="warn">ACTIVE — accounts can be frozen</span>` : `<span class="ok">renounced (null)</span>`}</dd>`
        : "";
      out.innerHTML = `
        <dl class="kv">
          <dt>Mint</dt><dd class="mono small">${esc(mint)}</dd>
          <dt>On-chain supply</dt><dd>${fmtNum(Math.round(onchain))}</dd>
          <dt>Decimals</dt><dd>${decimals}</dd>
          <dt>CoinGecko supply</dt><dd>${cgTotal ? fmtNum(Math.round(cgTotal)) : "—"}</dd>
          ${authLine}
          <dt>Owner program</dt><dd class="mono small">${esc(acct.value.owner)}</dd>
          <dt>At slot</dt><dd>${fmtNum(slot)}</dd>
        </dl>${verdict}
        <p class="small"><a href="https://solscan.io/token/${esc(mint)}" target="_blank" rel="noopener">View on Solscan ↗</a></p>`;
      status.textContent = "On-chain verification complete (read-only — no wallet, no signing).";
    } catch (e) { status.textContent = "RPC check failed: " + e.message; out.innerHTML = ""; }
  }
  function renderJournal() {
    const box = $("journalEntries");
    if (!journal.length) { box.innerHTML = `<p class="muted">No journal entries yet — the agent writes its first entries after the first scan.</p>`; return; }
    box.innerHTML = journal.slice(0, 60).map((j, i) => `
      <div class="log-entry">
        <span class="tag tag-${j.decision}">${j.decision}</span>
        <strong>${esc(j.name)} (${esc(j.symbol)})</strong>
        <span class="meta">· ${new Date(j.ts).toLocaleString()} · ${j.source} · Scout ${j.scoutScore} · ${fmtUsd(j.price)}${j.dataMode === "sample" ? " · (sample data)" : ""}</span>
        <p style="margin:6px 0 0">${esc(j.reason)}</p>
        <p style="margin:6px 0 0"><button class="btn btn-ghost small" data-del="${i}" type="button">Delete</button></p>
      </div>`).join("");
    box.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", () => {
      journal.splice(+b.dataset.del, 1); localStorage.setItem(JOURNAL_KEY, JSON.stringify(journal)); renderJournal(); renderStats();
    }));
  }
  function renderAll() { renderStats(); renderTable(); renderJournal(); }
  function download(name, text, type) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click();
    URL.revokeObjectURL(a.href);
  }

  /* ----- Wire up ----- */
  $("scanNowBtn").addEventListener("click", () => runScan("manual"));
  $("intervalSelect").value = localStorage.getItem(INTERVAL_KEY) || "15";
  $("intervalSelect").addEventListener("change", () => { localStorage.setItem(INTERVAL_KEY, $("intervalSelect").value); scheduleNext(); logAgent("Auto-scan interval set to " + $("intervalSelect").selectedOptions[0].text + "."); });
  ["searchInput", "decisionFilter"].forEach((id) => $(id).addEventListener("input", renderTable));
  $("drawerClose").addEventListener("click", () => {
    selectedId = null; renderTable();
    $("dName").textContent = "Select a token";
    $("drawerBody").innerHTML = `<p class="muted">Pick any ranked token to see its Scout Score breakdown, the agent's reasoning, a read-only Solana mint/freeze-authority verification, and to override the agent's call.</p>`;
  });
  $("copyBrief").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(lastBrief); logAgent("Daily brief copied to clipboard."); $("copyBrief").textContent = "Copied ✓"; setTimeout(() => ($("copyBrief").textContent = "Copy brief"), 1500); }
    catch (e) { logAgent("Clipboard blocked by the browser — use Download instead."); }
  });
  $("downloadBrief").addEventListener("click", () => download("longtail-scout-brief-" + new Date().toISOString().slice(0, 10) + ".md", lastBrief, "text/markdown"));
  $("exportCsv").addEventListener("click", () => download("longtail-scout-journal.csv", journalToCsv(journal), "text/csv"));
  $("exportMd").addEventListener("click", () => download("longtail-scout-journal.md", journalToMarkdown(journal), "text/markdown"));
  $("clearJournal").addEventListener("click", () => {
    if (confirm("Delete all decision-journal entries? Export first if you want to keep them.")) {
      journal = []; localStorage.setItem(JOURNAL_KEY, "[]"); renderJournal(); renderStats();
    }
  });
  $("settingsBtn").addEventListener("click", () => {
    $("apiKeyInput").value = localStorage.getItem(KEY_KEY) || "";
    $("rpcInput").value = localStorage.getItem(RPC_KEY) || "";
    $("settingsModal").classList.remove("hidden");
  });
  $("settingsClose").addEventListener("click", () => $("settingsModal").classList.add("hidden"));
  $("settingsSave").addEventListener("click", () => {
    const k = $("apiKeyInput").value.trim(), r = $("rpcInput").value.trim();
    k ? localStorage.setItem(KEY_KEY, k) : localStorage.removeItem(KEY_KEY);
    r ? localStorage.setItem(RPC_KEY, r) : localStorage.removeItem(RPC_KEY);
    $("settingsModal").classList.add("hidden");
    runScan("manual"); loadSolana();
  });

  logAgent("LongTail Scout online. First scan starting…");
  runScan("startup");
  loadSolana().then(() => regenerateBrief());
  setInterval(loadSolana, 30000);
}
