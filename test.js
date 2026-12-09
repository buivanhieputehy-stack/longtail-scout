/* LongTail Scout — Node tests for the pure agent logic (scoring, decisions,
   brief generation, journal export) against the bundled SAMPLE snapshot.
   Run: node test.js */
"use strict";
const fs = require("fs"), path = require("path");
global.window = {};
eval(fs.readFileSync(path.join(__dirname, "sample-data.js"), "utf8"));
const S = require("./app.js");

let pass = 0, fail = 0;
function check(name, cond) { cond ? (pass++, console.log("PASS", name)) : (fail++, console.log("FAIL", name)); }

const coins = window.LTS_SAMPLE.coins;
check("sample has coins", coins.length >= 20);

const ranked = S.rankUniverse(coins);
check("rankUniverse ranks all non-stable coins", ranked.length === coins.filter((c) => !S.isStablecoin(c)).length);
check("stablecoin heuristic: $1.00 flat token excluded, volatile $1 token kept",
  S.isStablecoin({ current_price: 1.001, price_change_percentage_7d_in_currency: 0.1 }) &&
  !S.isStablecoin({ current_price: 1.0, price_change_percentage_7d_in_currency: 25 }));
check("ranked sorted by Scout Score desc", ranked.every((t, i) => i === 0 || ranked[i - 1].s.scoutScore >= t.s.scoutScore));
check("every token has a decision + reason", ranked.every((t) => ["watch", "monitor", "reject"].includes(t.d.decision) && t.d.reason.length > 10));
check("scores within 0..100", ranked.every((t) => [t.s.scoutScore, t.s.liquidity, t.s.momentum, t.s.stability, t.s.bandFit].every((v) => v >= 0 && v <= 100)));
check("hard gate: liquidity < 25 always rejects", ranked.filter((t) => t.s.liquidity < 25).every((t) => t.d.decision === "reject"));
check("watch requires score>=65, momentum>=55, liquidity>=50",
  ranked.filter((t) => t.d.decision === "watch").every((t) => t.s.scoutScore >= 65 && t.s.momentum >= 55 && t.s.liquidity >= 50));
check("mcap band: $10M = 100, $100K penalized, $50B penalized",
  S.mcapBandScore(1e7) === 100 && S.mcapBandScore(1e5) < 60 && S.mcapBandScore(5e10) < 60);
check("volatility of flat sparkline = 0", S.dailyVolatilityPct(Array(50).fill(1)) === 0);
check("volatility of wild sparkline > 0", S.dailyVolatilityPct(Array.from({ length: 50 }, (_, i) => (i % 2 ? 1.3 : 0.7))) > 5);

const brief = S.buildBrief(ranked, { generatedAt: "2026-12-09T00:00:00Z", dataMode: "sample", capturedAt: window.LTS_SAMPLE.captured_at, solana: { slot: 123, epoch: 800, tps: 3000 } });
check("brief has title + sample label + sections",
  brief.includes("Daily Research Brief") && brief.includes("SAMPLE data") && brief.includes("Agent watchlist") && brief.includes("Rejected this scan") && brief.includes("not financial advice"));
check("brief names the top-ranked token or explains empty watchlist",
  brief.includes(ranked[0].name) || brief.includes("No token cleared"));

const journal = ranked.slice(0, 3).map((t, i) => ({
  ts: "2026-12-09T00:00:00Z", scanId: "scan-1", tokenId: t.id, symbol: String(t.symbol).toUpperCase(), name: t.name,
  decision: t.d.decision, source: "agent", reason: t.d.reason, scoutScore: Math.round(t.s.scoutScore),
  liquidity: Math.round(t.s.liquidity), momentum: Math.round(t.s.momentum), stability: Math.round(t.s.stability),
  bandFit: Math.round(t.s.bandFit), price: t.current_price, marketCap: t.market_cap, dataMode: "sample",
}));
const csv = S.journalToCsv(journal);
check("CSV export: header + one row per entry", csv.startsWith("timestamp,scan_id,") && csv.trim().split("\n").length === 4);
const md = S.journalToMarkdown(journal);
check("Markdown export: entries with reasons", md.includes("Decision Journal") && journal.every((j) => md.includes(j.symbol) && md.includes(j.reason.slice(0, 20))));

console.log(`\nTop 5 by Scout Score: ${ranked.slice(0, 5).map((t) => `${t.symbol.toUpperCase()} ${Math.round(t.s.scoutScore)} (${t.d.decision})`).join(" · ")}`);
console.log(`Decisions: watch=${ranked.filter((t) => t.d.decision === "watch").length} monitor=${ranked.filter((t) => t.d.decision === "monitor").length} reject=${ranked.filter((t) => t.d.decision === "reject").length}`);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
