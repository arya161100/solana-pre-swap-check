#!/usr/bin/env node
// Pre-swap token check (Consumer track prototype CLI; web/Blink UI wraps this).
// Usage: node check.mjs <solana-token-address> | --fixture healthy|risky|caution
import { CoingeckoClient } from "./packages/core/src/coingecko.mjs";
import { assessToken } from "./packages/core/src/risk.mjs";
import { FIXTURES } from "./packages/core/fixtures/tokens.mjs";

const arg = process.argv[2] ?? "--fixture";
const fixtureName = arg === "--fixture" ? (process.argv[3] ?? "risky") : null;
const client = new CoingeckoClient({ fixtures: FIXTURES });

let input;
if (fixtureName) {
  input = FIXTURES[fixtureName];
  if (!input) { console.error(`Unknown fixture: ${fixtureName}`); process.exit(1); }
} else {
  const [token, pools, holders] = await Promise.all([
    client.tokenInfo(arg), client.tokenPools(arg), client.topHolders(arg),
  ]);
  const topPool = pools.data?.[0]?.attributes?.address;
  const trades = topPool ? await client.poolTrades(topPool) : { data: [] };
  input = { token, pools, holders, trades };
}

const r = assessToken(input);
const e = r.evidence;
const plain = {
  "looks-clean": "No major red flags found. Still do your own research.",
  caution: "Some warning signs. Check the flags before you buy.",
  "high-risk": "Serious red flags. Most buyers would lose money here.",
  avoid: "Avoid. This token shows multiple rug-risk signals.",
}[r.verdict];

console.log(`${e.symbol ?? "?"} — safety score ${r.score}/100 (${r.verdict})`);
console.log(plain);
console.log(`Price $${e.price_usd} · Market cap $${e.market_cap_usd?.toLocaleString()} · Liquidity $${e.total_liquidity_usd.toLocaleString()} · Top-10 holders ${e.top10_holder_pct}%`);
for (const f of r.flags) console.log(`  ⚠ [${f.severity}] ${f.rule}: ${f.metric}=${f.value} (threshold ${f.threshold}, via ${f.source})`);
console.log(`Mode: ${client.mode} · Data by Coingecko API`);
