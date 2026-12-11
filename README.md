# Pre-Swap Token Check — Long Tail (Consumer Apps)


**Live demo:** https://pre-swap-check-production.up.railway.app

Paste a Solana token address, get a plain-language safety verdict **before you
buy**: liquidity depth, mint/freeze authority, holder concentration, pool age
and sell pressure — one clear answer (safety score 0–100 + verdict), with every
warning flag explained in plain English and backed by the exact metric,
threshold and data source that triggered it. No jargon, no wallet connection
needed to check.

The same check is also a **Solana Blink (Action)**: share
`/api/actions/check?address=<mint>` anywhere Blinks unfurl, see the verdict in
the card, and optionally sign a tiny memo transaction that records the verdict
on-chain.

> Data by Coingecko API. Automated risk signals only — not financial advice.

## Quick start

Requirements: Node.js ≥ 18. **Zero dependencies** — nothing to `npm install`.

```bash
# 1. Put your Coingecko Analyst key in the repo root .env (./.env):
cp .env.example ./.env   # then edit ./.env and fill in COINGECKO_API_KEY
#    (never commit a real key; ./.env is git-ignored)

# 2. Run the web app + API + Blink server:
node server.mjs              # http://localhost:3000  (override with PORT=…)

# 3. Or use the CLI:
node check.mjs DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263   # BONK, live
node check.mjs --fixture risky                                  # offline demo
```

**Fixture mode:** with no `COINGECKO_API_KEY` set, the server and CLI run
fully offline against synthetic fixtures from `./packages/core/fixtures/`
(the API response says `"mode": "fixture"`). Fixture numbers are demo data,
never real market data. With a key, mode is `live-analyst`.

Environment variables (see `.env.example`):

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `COINGECKO_API_KEY` | for live mode | — | Coingecko Analyst key, read from `./.env`, server-side only |
| `COINGECKO_PLAN` | no | `analyst` | `analyst` → pro-api host; `demo` → public host |
| `PORT` | no | `3000` | HTTP port |
| `SOLANA_RPC_URL` | no | `https://api.mainnet-beta.solana.com` | RPC for mint/freeze authority + Blink blockhash |

The API key never reaches the browser: the UI only calls this server's own
`/api/check`, and the key is used exclusively in server-side requests.

## Endpoints

| Route | Description |
|---|---|
| `GET /` | One-page web UI: paste a mint address → verdict card (score, plain-language verdict, key facts, flags with evidence) |
| `GET /api/check?address=<mint>` | JSON verdict: `{address, mode, score, verdict, verdict_plain, flags[{rule, severity, metric, value, threshold, source, plain}], evidence, attribution, disclaimer}` |
| `GET /api/actions/check?address=<mint>` | Solana Action (Blink) `ActionGetResponse`: `icon`, `title`, `description`, `label`, `links.actions`. Without `address`, returns a parameterized action so users can type a mint in the Blink |
| `POST /api/actions/check?address=<mint>` | Body `{"account": "<wallet>"}` → `ActionPostResponse` `{transaction, message}`: unsigned base64 legacy transaction with one Memo instruction recording the verdict |
| `OPTIONS /api/actions/check` | CORS preflight (204) |
| `GET /actions.json` | Blink discovery rules |
| `GET /icon.svg` | Blink icon |
| `GET /healthz` | `{ok, mode}` |

Action responses carry `Access-Control-Allow-Origin: *`,
`X-Action-Version: 2.4` and
`X-Blockchain-Ids: solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` (mainnet-beta).

Addresses are validated as base58, 32–44 characters, decoding to exactly
32 bytes; anything else gets HTTP 400. Results are cached in memory for
60 seconds per address to save API credits.

Example:

```bash
curl "http://localhost:3000/api/check?address=DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"
curl "http://localhost:3000/api/actions/check?address=DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"
curl -X POST -H 'Content-Type: application/json' \
  -d '{"account":"<your-wallet-address>"}' \
  "http://localhost:3000/api/actions/check?address=DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"
```

## How Coingecko API is used

All market/security data comes from the Coingecko **onchain** API (Solana
network), via the shared zero-dependency client in
`./packages/core/src/coingecko.mjs` (Analyst key → `pro-api.coingecko.com`,
`x-cg-pro-api-key` header):

| Endpoint | Used for |
|---|---|
| `GET /onchain/networks/solana/tokens/{address}` (`tokenInfo`) | Symbol/name, price, market cap / FDV |
| `GET /onchain/networks/solana/tokens/{address}/pools` (`tokenPools`) | Liquidity per pool (`reserve_in_usd`), pool age (`pool_created_at`), 24h price change; DEX id from `relationships.dex.data.id` |
| `GET /onchain/networks/solana/tokens/{address}/top_holders` (`topHolders`) | Holder concentration: `data.attributes.holders[].percentage`, summed over the top 10 |
| `GET /onchain/networks/solana/pools/{pool}/trades` (`poolTrades`) | Recent buy/sell mix on the deepest pool → sell-pressure flag |

The deterministic risk engine (`./packages/core/src/risk.mjs`) turns these
into a 0–100 safety score and verdict (`looks-clean` / `caution` / `high-risk`
/ `avoid`). Every flag carries `{rule, severity, metric, value, threshold,
source}`, where `source` names the Coingecko endpoint above — so each number
on the card can be traced back to the API call that produced it.

Attribution: **Data by Coingecko API** (shown in the UI footer, on every
verdict card, in the JSON `attribution` field, and in the Blink card/memo).

## How Solana is used

- **Mint/freeze authority via Solana RPC.** Coingecko `tokenInfo` does not
  include mint/freeze authority, so the server reads them directly from chain
  with `getAccountInfo` (jsonParsed) on the mint account
  (`mintAuthorities` in the core client) and merges them into the token data
  before scoring. A live mint authority is the single strongest rug signal,
  so it is checked on-chain, not assumed.
- **Solana Blink (Actions).** `GET /api/actions/check` returns a standard
  Action card; `POST` returns an unsigned transaction the user's wallet signs.
  The transaction is a legacy Solana transaction serialized **manually**
  (compact-u16 lengths, message header, account keys, instruction encoding —
  no web3.js dependency) containing one instruction to the Memo program
  (`MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`) whose data is e.g.
  `PreSwapCheck Bonk score=56/100 verdict=caution mint=DezX… Data by Coingecko API`.
  The fee payer/signer is the `account` from the POST body; the
  `recentBlockhash` is fetched fresh from Solana RPC (`getLatestBlockhash`).
  Signing it costs only the network fee and leaves a public, timestamped
  record of the verdict the user saw before buying.
- Everything is Solana mainnet-beta; token/pool/holder data is Solana-network
  onchain data from Coingecko.

## How the score works (and its limits)

Rules (conservative, explainable — see `risk.mjs`): live mint authority
(critical), live freeze authority (high), top-10 holder concentration
(>30/40/50%), thin absolute liquidity (<$50k/$10k), liquidity-vs-market-cap
ratio, brand-new/young top pool (<1h/<24h), sell pressure (>70% of recent
trades), extreme 24h move (>200%). Deductions: critical −40, high −22,
medium −10, low −4.

Known limits, stated honestly:

- Top-holder percentages are reported raw; pool, exchange and treasury
  wallets can appear among top holders, so large established tokens can score
  `caution` on concentration/liquidity-ratio alone. Treat flags as prompts to
  look closer, not as proof of a scam.
- A clean score means "no major red flags in these signals", never "safe".
- Live checks take a few seconds (four Coingecko calls + one RPC call,
  parallelized where possible; 60s cache per address).

## Project layout

```
consumer-pre-swap-check/
├── server.mjs      # web UI + /api/check + Blink (zero-dep Node http)
├── check.mjs       # CLI version of the same check
├── .env.example    # copy to ./.env, fill in your own key
└── README.md
./packages/core/  # shared: Coingecko client, risk engine, env loader, fixtures
```

## Screenshot

_Screenshot placeholder — not captured yet._ (TODO before submission: capture
the verdict card for a live token and the Blink card, and embed them here.)

## Attribution

Data by Coingecko API. Solana is a trademark of the Solana Foundation; this is
an independent hackathon project, not affiliated with Coingecko or Solana.

## Screenshots

![Home](screenshots/01-home.png)

![Live BONK verdict](screenshots/02-bonk-verdict.png)

![Blink Action JSON](screenshots/03-blink-action.png)
