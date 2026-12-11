# LongTail Scout 🛰️

**An autonomous research agent for long-tail Solana tokens.** Scout scans the Solana long tail on a schedule, scores and ranks every token with transparent formulas, decides *watch / monitor / reject* with a written reason, verifies mint & freeze authority on-chain, rewrites a daily research brief after every scan, and keeps an exportable decision journal — so you can audit exactly why the agent made each call.

Built for the CoinGecko **Long Tail** hackathon (AI Agents track). Pure static web app: no backend, no build step, no wallet, no API keys in code.

> Research tool, not financial advice. Scores are transparent heuristics over public data.

## What the agent does

1. **Scans on a schedule** — auto-scan every 5/15/30/60 minutes (configurable, with a live countdown), plus a "Scan now" button. Each scan pulls the top-100 Solana-ecosystem markets from CoinGecko.
2. **Scores & ranks transparently** — every token gets a **Scout Score** (0–100):
   - **Liquidity (30%)** — 24h volume / market cap, log-scaled.
   - **Momentum (30%)** — 24h and 7d price change (tanh-scaled).
   - **Stability (20%)** — inverse daily volatility derived from the 7d sparkline.
   - **Market-cap band fit (20%)** — the long-tail sweet spot ($1M–$500M) scores highest; micro-caps and large caps are penalized.
   - Pegged assets are excluded before ranking (disclosed heuristic: price within 2% of $1, or near-zero 7d volatility — both with a 7d move < 2%; catches USD/EUR/gold pegs).
3. **Decides with reasons** — deterministic rules, never a black box:
   - **Watch**: Scout ≥ 65, momentum ≥ 55, liquidity ≥ 50.
   - **Reject**: hard gates (liquidity < 25, or volatility > 15%/day) or Scout < 40.
   - **Monitor**: everything in between, re-checked next scan.
   - Risk flags (thin liquidity, extreme volatility, micro mcap, steep drawdown, heavy FDV dilution) are attached to each token.
4. **Verifies on Solana** — for any token, Scout resolves its Solana mint via CoinGecko and checks the mint account on-chain: supply vs CoinGecko, decimals, and whether **mint authority** and **freeze authority** are renounced or still active. Read-only RPC — no wallet connect, no signing.
5. **Writes a daily research brief** — Markdown brief regenerated after every scan: watchlist table with reasons, biggest 24h movers, rejections with reasons, risk notes, and the Solana network snapshot. Copy or download it.
6. **Keeps a decision journal** — the agent journals its top watch calls and notable rejects after every scan (decision, scores, exact reason, data mode). You can override any call; overrides are journaled as human decisions. Export the journal as **CSV** or **Markdown**.

## Quick start

No install, no build:

```bash
# any static server works, e.g.:
python3 -m http.server 8000
# then open http://localhost:8000
```

Or just open `index.html` in a browser (a local server is recommended so `fetch` behaves consistently).

**Tests** (Node, no dependencies):

```bash
node --check app.js   # syntax
node test.js          # scoring / decision / brief / export tests on the sample snapshot
```

## How CoinGecko API is used

CoinGecko is the agent's market-data core:

- `GET /coins/markets?vs_currency=usd&category=solana-ecosystem&order=market_cap_desc&per_page=100&sparkline=true&price_change_percentage=24h,7d` — the scan universe: price, market cap, 24h volume, 24h/7d changes, ATH drawdown, supply/FDV, and the 7d sparkline that powers the liquidity, momentum, stability, and band-fit scores.
- `GET /coins/{id}` — resolves each token's Solana mint address (`platforms.solana`) for the on-chain verification step.

The app works **keyless** against the public API. An optional free CoinGecko Demo key can be pasted in Settings to raise rate limits; it is stored only in the user's browser `localStorage` and sent only to CoinGecko. Responses are cached for 5 minutes to respect rate limits. If the live API is unreachable, Scout falls back to a real API snapshot captured 2026-12-06 (`sample-data.js`, long-tail subset) that is **clearly labeled SAMPLE** in the UI, the brief, and the journal — sample data is never presented as live. A `?cg=<base-url>` parameter can route traffic through a self-hosted proxy.

## How Solana is used

Solana is the agent's verification layer — real on-chain data, read-only:

- **Network snapshot** (header strip + brief): `getSlot`, `getEpochInfo`, and `getRecentPerformanceSamples` (TPS) via public JSON-RPC (`api.mainnet-beta.solana.com`, with `solana-rpc.publicnode.com` fallback; custom RPC configurable in Settings or `?rpc=`).
- **Mint verification** per token: `getAccountInfo` (jsonParsed) on the mint account returns on-chain supply, decimals, owner program, **mint authority**, and **freeze authority**; `getTokenSupply` is the fallback. Scout cross-checks on-chain supply against CoinGecko's figure and flags active mint/freeze authorities as risks (supply can be inflated / accounts can be frozen). Each check links to Solscan for manual confirmation.

No wallet is ever connected and nothing is signed — Scout only reads public chain state, which is exactly what a research agent should do before a human decides to act.

## Configuration

See `.env.example`. Everything is optional:

| Setting | Where | Default |
|---|---|---|
| CoinGecko API key | Settings dialog (localStorage) | none — keyless |
| Solana RPC URL | Settings dialog or `?rpc=` | public mainnet RPCs |
| CoinGecko proxy base | `?cg=` URL parameter | `https://api.coingecko.com/api/v3` |
| Auto-scan interval | Agent control panel | 15 min |

## Project structure

```
index.html      Agent console UI (control panel, ranking, token panel, brief, journal)
app.js          Agent logic: scan loop, scoring, decisions, brief, journal, RPC checks
                (pure functions exported for Node tests)
styles.css      Styling
sample-data.js  SAMPLE fallback: real CoinGecko snapshot (2026-12-06), long-tail subset
test.js         Node tests for scoring / decisions / brief / exports
.env.example    Optional settings (no real keys)
shots/          Screenshots of the running app (live data, 2026-12-11)
SUBMIT-TEXT.md  Hackathon submission text + demo video script
```

## Screenshots

Captured with headless Chromium against the running app with **live** CoinGecko and
Solana data on 2026-12-11 (scan of 65 ranked tokens: 0 watch / 43 monitor / 22 reject —
the agent keeps its thresholds rather than inventing a watchlist).

| | |
|---|---|
| ![Agent console: ranking, stats, agent log](shots/scout-main.png) | ![Token panel with on-chain verification](shots/scout-token-verify.png) |
| ![Daily research brief](shots/scout-brief.png) | ![Decision journal](shots/scout-journal.png) |

## Notes & limits

- Scores are heuristics for research triage, not buy/sell signals. Always verify mint/freeze authority and liquidity before acting.
- The journal and settings live in `localStorage` only — export the journal (CSV/Markdown) to keep a permanent record.
- Public CoinGecko/RPC rate limits apply; the 5-minute cache and the labeled sample fallback keep the agent honest when limits hit.

Market data by [CoinGecko](https://www.coingecko.com). On-chain data via public Solana JSON-RPC.
