#!/usr/bin/env node
// Pre-Swap Token Check — Consumer track (Long Tail / Coingecko hackathon).
// Zero-dependency Node >= 18 HTTP server: web UI + JSON API + Solana Blink
// (Actions). The Coingecko API key stays server-side only; it is read from
// ./.env (repo root) via the shared core env loader and is never
// sent to the browser. Without a key the app runs in fixture mode.
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { CoingeckoClient } from "./packages/core/src/coingecko.mjs";
import { assessToken } from "./packages/core/src/risk.mjs";
import { loadEnv } from "./packages/core/src/env.mjs";
import { FIXTURES } from "./packages/core/fixtures/tokens.mjs";

// loadEnv() resolves .env relative to the CWD (./.env, ./.env, ...),
// so anchor the CWD to this app directory first: ./.env is then the
// repo root .env no matter where `node server.mjs` was launched from.
process.chdir(dirname(fileURLToPath(import.meta.url)));
loadEnv();

const PORT = Number(process.env.PORT) || 3000;
const RPC_URL = process.env.SOLANA_RPC_URL ?? "https://api.mainnet-beta.solana.com";
const MEMO_PROGRAM_ID = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const ACTION_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Content-Encoding, Accept-Encoding",
  "X-Action-Version": "2.4",
  // Solana mainnet-beta genesis hash, per the Actions spec.
  "X-Blockchain-Ids": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
};

const client = new CoingeckoClient({ fixtures: FIXTURES });

// ---------------------------------------------------------------- base58 ---
const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const B58_INDEX = new Map([...B58_ALPHABET].map((c, i) => [c, i]));

/** Decode a base58 string to bytes; returns null on any invalid character. */
export function base58Decode(str) {
  if (typeof str !== "string" || str.length === 0) return null;
  let zeros = 0;
  while (zeros < str.length && str[zeros] === "1") zeros++;
  const bytes = []; // little-endian accumulator
  for (const ch of str) {
    const val = B58_INDEX.get(ch);
    if (val === undefined) return null;
    let carry = val;
    for (let i = 0; i < bytes.length; i++) {
      carry += bytes[i] * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  const out = new Uint8Array(zeros + bytes.length);
  for (let i = 0; i < bytes.length; i++) out[zeros + i] = bytes[bytes.length - 1 - i];
  return out;
}

/** A Solana address: 32–44 base58 chars decoding to exactly 32 bytes. */
export function isValidSolanaAddress(addr) {
  if (typeof addr !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr)) return false;
  const decoded = base58Decode(addr);
  return decoded !== null && decoded.length === 32;
}

// ------------------------------------------------------- legacy tx builder ---
function compactU16(n) {
  const out = [];
  let v = n;
  for (;;) {
    let b = v & 0x7f;
    v >>= 7;
    if (v === 0) { out.push(b); break; }
    out.push(b | 0x80);
  }
  return out;
}

/**
 * Build an unsigned legacy Solana transaction containing a single Memo
 * program instruction, serialized manually (no web3.js dependency).
 * Wire format: compact-u16 sig count + 64 zero signature bytes (placeholder
 * for the wallet to fill) + message(header, account keys, blockhash, ix).
 */
export function buildMemoTransaction({ account, memo, recentBlockhash }) {
  const payer = base58Decode(account);
  const program = base58Decode(MEMO_PROGRAM_ID);
  const blockhash = base58Decode(recentBlockhash);
  if (payer?.length !== 32 || program?.length !== 32 || blockhash?.length !== 32) {
    throw new Error("account, memo program and blockhash must each decode to 32 bytes");
  }
  const memoBytes = new TextEncoder().encode(memo);
  const message = [
    1, 0, 1, // header: 1 required signature, 0 readonly signed, 1 readonly unsigned (memo program)
    ...compactU16(2), // account keys: [fee payer/signer, memo program]
    ...payer,
    ...program,
    ...blockhash,
    ...compactU16(1), // one instruction
    1, // programIdIndex -> memo program
    ...compactU16(1), 0, // instruction accounts: [signer] (signed memo)
    ...compactU16(memoBytes.length),
    ...memoBytes,
  ];
  const tx = [...compactU16(1), ...new Array(64).fill(0), ...message];
  return Buffer.from(tx).toString("base64");
}

async function getLatestBlockhash() {
  const res = await fetch(RPC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "getLatestBlockhash",
      params: [{ commitment: "finalized" }],
    }),
  });
  if (!res.ok) throw new Error(`Solana RPC ${res.status} on getLatestBlockhash`);
  const blockhash = (await res.json())?.result?.value?.blockhash;
  if (!blockhash) throw new Error("Solana RPC returned no blockhash");
  return blockhash;
}

// ------------------------------------------------------------------- check ---
const PLAIN_VERDICT = {
  "looks-clean": "No major red flags found. Still do your own research before buying.",
  caution: "Some warning signs. Read the flags below before you buy.",
  "high-risk": "Serious red flags. Most buyers would lose money here.",
  avoid: "Avoid. This token shows multiple rug-risk signals.",
};

const PLAIN_FLAG = {
  "mint-authority-live": "The creator can still mint new tokens, which can dilute your holdings to nothing.",
  "freeze-authority-live": "The creator can freeze token accounts, which can stop you from selling.",
  "holder-concentration": "A small group of wallets holds a large share of the supply — they can crash the price by selling.",
  "thin-liquidity": "There is very little money in the trading pool, so selling may be hard or move the price a lot.",
  "liquidity-mcap-ratio": "Liquidity is tiny compared with the claimed market cap — the headline value is not backed by real money.",
  "brand-new-pool": "The main trading pool was created less than an hour ago. Brand-new pools are where most rug pulls happen.",
  "young-pool": "The main trading pool is less than a day old, so there is almost no track record.",
  "sell-pressure": "Most recent trades are sells — other holders are rushing for the exit.",
  "extreme-move-24h": "The price moved extremely in the last 24 hours, a common pump-and-dump pattern.",
};

const cache = new Map(); // address -> { at, result }; 60s, saves API credits
const CACHE_MS = 60_000;

export async function checkToken(address) {
  const hit = cache.get(address);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.result;

  const [token, pools, holders, authorities] = await Promise.all([
    client.tokenInfo(address),
    client.tokenPools(address),
    client.topHolders(address),
    // Coingecko tokenInfo omits mint/freeze authority, so read them from
    // Solana RPC and merge into token.data.attributes for the risk engine.
    // In fixture mode skip RPC so the demo stays fully offline.
    client.apiKey
      ? client.mintAuthorities(address).catch(() => ({ mint_authority: null, freeze_authority: null }))
      : Promise.resolve({ mint_authority: null, freeze_authority: null }),
  ]);
  if (client.apiKey && token?.data?.attributes) {
    token.data.attributes.mint_authority = authorities.mint_authority;
    token.data.attributes.freeze_authority = authorities.freeze_authority;
  }

  // Trades from the deepest pool (by reserve), same pool the risk engine
  // picks as top pool. Dex id lives at relationships.dex.data.id.
  const poolList = pools?.data ?? [];
  const topPool = [...poolList].sort(
    (a, b) => Number(b.attributes?.reserve_in_usd ?? 0) - Number(a.attributes?.reserve_in_usd ?? 0),
  )[0];
  const topPoolAddress = topPool?.attributes?.address;
  const trades = topPoolAddress
    ? await client.poolTrades(topPoolAddress).catch(() => ({ data: [] }))
    : { data: [] };

  const r = assessToken({ token, pools, holders, trades });
  const result = {
    address,
    mode: client.mode,
    score: r.score,
    verdict: r.verdict,
    verdict_plain: PLAIN_VERDICT[r.verdict],
    flags: r.flags.map((f) => ({ ...f, plain: PLAIN_FLAG[f.rule] ?? f.rule })),
    evidence: r.evidence,
    attribution: "Data by Coingecko API",
    disclaimer: "Automated risk signals only — not financial advice. Always do your own research.",
  };
  cache.set(address, { at: Date.now(), result });
  return result;
}

// -------------------------------------------------------------------- HTTP ---
function sendJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > 64 * 1024) { reject(new Error("body too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function originOf(req) {
  const proto = req.headers["x-forwarded-proto"] ?? "http";
  return `${proto}://${req.headers.host ?? `localhost:${PORT}`}`;
}

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" rx="20" fill="#0b3d2e"/><path d="M50 18 L76 30 V50 C76 68 64 78 50 84 C36 78 24 68 24 50 V30 Z" fill="none" stroke="#4ade80" stroke-width="6"/><path d="M38 51 L47 60 L64 41" fill="none" stroke="#4ade80" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

async function handleActionGet(req, res, url) {
  const address = url.searchParams.get("address");
  const base = {
    icon: `${originOf(req)}/icon.svg`,
    type: "action",
  };
  if (!address) {
    return sendJson(res, 200, {
      ...base,
      title: "Pre-Swap Token Check",
      description: "Paste a Solana token address and get a plain-language safety verdict before you buy. Data by Coingecko API.",
      label: "Check token",
      links: {
        actions: [{
          type: "transaction",
          label: "Check token",
          href: "/api/actions/check?address={address}",
          parameters: [{ name: "address", label: "Solana token mint address", required: true }],
        }],
      },
    }, ACTION_HEADERS);
  }
  if (!isValidSolanaAddress(address)) {
    return sendJson(res, 400, { message: "Invalid Solana token address (expected 32–44 base58 characters)." }, ACTION_HEADERS);
  }
  const r = await checkToken(address);
  const symbol = r.evidence.symbol ?? "Token";
  const flagLines = r.flags.length
    ? r.flags.map((f) => `• [${f.severity}] ${f.plain} (${f.metric}=${f.value}, threshold ${f.threshold}, via ${f.source})`).join("\n")
    : "• No red flags triggered.";
  return sendJson(res, 200, {
    ...base,
    title: `${symbol} — safety score ${r.score}/100 (${r.verdict})`,
    description:
      `${r.verdict_plain}\n\n${flagLines}\n\n` +
      `Liquidity $${r.evidence.total_liquidity_usd?.toLocaleString() ?? "?"} · ` +
      `Top-10 holders ${r.evidence.top10_holder_pct ?? "?"}% · Mode: ${r.mode}\n` +
      `Data by Coingecko API. Not financial advice.`,
    label: "Record this verdict on-chain (memo)",
    links: {
      actions: [{
        type: "transaction",
        label: "Record this verdict on-chain (memo)",
        href: `/api/actions/check?address=${address}`,
      }],
    },
  }, ACTION_HEADERS);
}

async function handleActionPost(req, res, url) {
  const address = url.searchParams.get("address");
  if (!isValidSolanaAddress(address)) {
    return sendJson(res, 400, { message: "Missing or invalid ?address= Solana token address." }, ACTION_HEADERS);
  }
  let body;
  try {
    body = JSON.parse(await readBody(req) || "{}");
  } catch {
    return sendJson(res, 400, { message: "Request body must be JSON: {\"account\": \"<wallet address>\"}." }, ACTION_HEADERS);
  }
  const account = body?.account;
  if (!isValidSolanaAddress(account)) {
    return sendJson(res, 400, { message: "Invalid account: expected a Solana wallet address (32–44 base58 characters)." }, ACTION_HEADERS);
  }
  const [r, recentBlockhash] = await Promise.all([checkToken(address), getLatestBlockhash()]);
  const symbol = r.evidence.symbol ?? "TOKEN";
  const memo = `PreSwapCheck ${symbol} score=${r.score}/100 verdict=${r.verdict} mint=${address} Data by Coingecko API`;
  const transaction = buildMemoTransaction({ account, memo, recentBlockhash });
  return sendJson(res, 200, {
    transaction,
    message: `${symbol}: safety score ${r.score}/100 (${r.verdict}). Sign to record this verdict as an on-chain memo. Data by Coingecko API.`,
  }, ACTION_HEADERS);
}

export function createAppServer() {
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      if (req.method === "OPTIONS" && url.pathname.startsWith("/api/actions")) {
        res.writeHead(204, ACTION_HEADERS);
        return res.end();
      }
      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        return res.end(UI_HTML);
      }
      if (req.method === "GET" && url.pathname === "/icon.svg") {
        res.writeHead(200, { "Content-Type": "image/svg+xml", ...ACTION_HEADERS });
        return res.end(ICON_SVG);
      }
      if (req.method === "GET" && url.pathname === "/healthz") {
        return sendJson(res, 200, { ok: true, mode: client.mode });
      }
      if (req.method === "GET" && url.pathname === "/actions.json") {
        return sendJson(res, 200, {
          rules: [{ pathPattern: "/api/actions/**", apiPath: "/api/actions/**" }],
        }, ACTION_HEADERS);
      }
      if (req.method === "GET" && url.pathname === "/api/check") {
        const address = url.searchParams.get("address");
        if (!isValidSolanaAddress(address)) {
          return sendJson(res, 400, { error: "Invalid Solana token address (expected 32–44 base58 characters)." });
        }
        return sendJson(res, 200, await checkToken(address));
      }
      if (url.pathname === "/api/actions/check" && req.method === "GET") {
        return await handleActionGet(req, res, url);
      }
      if (url.pathname === "/api/actions/check" && req.method === "POST") {
        return await handleActionPost(req, res, url);
      }
      return sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      // Upstream (Coingecko/RPC) failure. Message carries status + path only,
      // never the API key.
      const message = String(err?.message ?? err).slice(0, 300);
      if (url.pathname.startsWith("/api/actions")) {
        return sendJson(res, 502, { message: `Upstream data unavailable: ${message}` }, ACTION_HEADERS);
      }
      return sendJson(res, 502, { error: `Upstream data unavailable: ${message}` });
    }
  });
}

const UI_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pre-Swap Token Check — is this Solana token safe to buy?</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
         background: #0a0f0d; color: #e7f0ea; display: flex; justify-content: center; padding: 24px 16px 48px; }
  main { width: 100%; max-width: 640px; }
  h1 { font-size: 1.6rem; margin: 8px 0 4px; }
  .sub { color: #9db8a9; margin: 0 0 20px; line-height: 1.45; }
  form { display: flex; gap: 8px; flex-wrap: wrap; }
  input { flex: 1 1 320px; padding: 12px 14px; border-radius: 10px; border: 1px solid #2a3d33;
          background: #111a15; color: #e7f0ea; font-size: 0.95rem; font-family: ui-monospace, monospace; }
  button { padding: 12px 20px; border-radius: 10px; border: 0; background: #22c55e; color: #04150a;
           font-weight: 700; font-size: 0.95rem; cursor: pointer; }
  button:disabled { opacity: 0.55; cursor: wait; }
  .sample { margin-top: 10px; font-size: 0.85rem; color: #9db8a9; }
  .sample button { padding: 0; background: none; color: #4ade80; font-weight: 600; font-size: 0.85rem; }
  .card { margin-top: 22px; border: 1px solid #2a3d33; border-radius: 16px; padding: 20px; background: #101713; }
  .score { font-size: 2.6rem; font-weight: 800; line-height: 1; }
  .verdict { font-size: 1.15rem; font-weight: 700; margin: 6px 0 2px; text-transform: capitalize; }
  .plain { color: #c9dcd1; line-height: 1.5; margin: 4px 0 14px; }
  .clean { color: #4ade80; } .caution { color: #facc15; } .risk { color: #fb923c; } .avoid { color: #f87171; }
  .facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 10px; margin: 14px 0; }
  .fact { background: #0d130f; border: 1px solid #223129; border-radius: 10px; padding: 10px 12px; }
  .fact .k { font-size: 0.72rem; text-transform: uppercase; letter-spacing: 0.06em; color: #8fae9c; }
  .fact .v { font-weight: 700; margin-top: 3px; word-break: break-word; }
  ul.flags { list-style: none; margin: 10px 0 0; padding: 0; }
  ul.flags li { border-left: 4px solid #facc15; background: #141a10; border-radius: 0 10px 10px 0;
                padding: 10px 14px; margin-bottom: 8px; line-height: 1.45; }
  ul.flags li.critical, ul.flags li.high { border-left-color: #f87171; }
  .evidence { display: block; font-size: 0.8rem; color: #9db8a9; margin-top: 3px; font-family: ui-monospace, monospace; }
  .error { margin-top: 22px; border: 1px solid #7f1d1d; background: #1c0f0f; color: #fecaca;
           border-radius: 12px; padding: 14px 16px; line-height: 1.45; }
  footer { margin-top: 28px; color: #7d9688; font-size: 0.82rem; line-height: 1.6; }
  footer a { color: #4ade80; }
</style>
</head>
<body>
<main>
  <h1>🛡 Pre-Swap Token Check</h1>
  <p class="sub">Paste a Solana token address before you buy. We check liquidity, mint/freeze
     authority, holder concentration and sell pressure — and give you one plain-language answer.</p>
  <form id="form">
    <input id="address" placeholder="Solana token mint address, e.g. DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"
           autocomplete="off" spellcheck="false" required>
    <button id="go" type="submit">Check token</button>
  </form>
  <p class="sample">Try it: <button type="button" id="sample">BONK (DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263)</button></p>
  <div id="out" aria-live="polite"></div>
  <footer>
    Data by Coingecko API · Mint/freeze authority read from Solana RPC.<br>
    Also available as a Solana Blink: <code>GET /api/actions/check?address=&lt;mint&gt;</code> —
    share it anywhere Blinks unfurl and record the verdict on-chain as a memo.<br>
    Automated risk signals only — not financial advice. Always do your own research.
  </footer>
</main>
<script>
  var form = document.getElementById("form");
  var input = document.getElementById("address");
  var out = document.getElementById("out");
  var go = document.getElementById("go");
  document.getElementById("sample").addEventListener("click", function () {
    input.value = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
    form.requestSubmit();
  });
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function money(v) { return v == null ? "—" : "$" + Number(v).toLocaleString(undefined, { maximumFractionDigits: 2 }); }
  function tone(verdict) {
    return verdict === "looks-clean" ? "clean" : verdict === "caution" ? "caution"
         : verdict === "high-risk" ? "risk" : "avoid";
  }
  form.addEventListener("submit", function (ev) {
    ev.preventDefault();
    var address = input.value.trim();
    go.disabled = true;
    out.innerHTML = '<div class="card"><p class="plain">Checking ' + esc(address) + ' …</p></div>';
    fetch("/api/check?address=" + encodeURIComponent(address))
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (res) {
        if (!res.ok) throw new Error(res.j.error || "Check failed");
        var r = res.j, e = r.evidence, t = tone(r.verdict);
        var flags = r.flags.length
          ? '<ul class="flags">' + r.flags.map(function (f) {
              return '<li class="' + esc(f.severity) + '"><strong>⚠ ' + esc(f.severity) + ":</strong> " + esc(f.plain)
                + '<span class="evidence">' + esc(f.metric) + "=" + esc(f.value)
                + " (threshold " + esc(f.threshold) + ", via " + esc(f.source) + ")</span></li>";
            }).join("") + "</ul>"
          : '<p class="plain">✅ No red flags triggered by our checks.</p>';
        out.innerHTML =
          '<section class="card">'
          + '<div class="score ' + t + '">' + esc(r.score) + '<span style="font-size:1.1rem;color:#9db8a9">/100 safety score</span></div>'
          + '<div class="verdict ' + t + '">' + esc(e.symbol || "Token") + " — " + esc(r.verdict.replace(/-/g, " ")) + "</div>"
          + '<p class="plain">' + esc(r.verdict_plain) + "</p>"
          + '<div class="facts">'
          +   '<div class="fact"><div class="k">Price</div><div class="v">' + money(e.price_usd) + "</div></div>"
          +   '<div class="fact"><div class="k">Market cap</div><div class="v">' + money(e.market_cap_usd) + "</div></div>"
          +   '<div class="fact"><div class="k">Liquidity (all pools)</div><div class="v">' + money(e.total_liquidity_usd) + "</div></div>"
          +   '<div class="fact"><div class="k">Top-10 holders</div><div class="v">' + (e.top10_holder_pct == null ? "—" : esc(e.top10_holder_pct) + "%") + "</div></div>"
          +   '<div class="fact"><div class="k">Top pool</div><div class="v">' + esc(e.top_pool ? (e.top_pool.dex || "?") + " · " + e.top_pool.age_hours + "h old" : "—") + "</div></div>"
          +   '<div class="fact"><div class="k">Mode</div><div class="v">' + esc(r.mode) + "</div></div>"
          + "</div>"
          + flags
          + '<p class="plain" style="margin-top:14px;font-size:0.85rem;color:#8fae9c">'
          +   esc(r.attribution) + " · Checked " + esc(e.assessed_at) + " · " + esc(r.disclaimer) + "</p>"
          + "</section>";
      })
      .catch(function (err) {
        out.innerHTML = '<div class="error">' + esc(err.message) + "</div>";
      })
      .finally(function () { go.disabled = false; });
  });
</script>
</body>
</html>`;

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  createAppServer().listen(PORT, () => {
    console.log(`Pre-Swap Token Check listening on http://localhost:${PORT} (mode: ${client.mode})`);
    console.log("Data by Coingecko API");
  });
}
