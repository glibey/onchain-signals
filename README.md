# onchain-signals-mcp

[![Onchain Signals MCP server](https://mcprush.com/badge/onchain-signals-mcp/card.svg)](https://mcprush.com/to/onchain-signals-mcp?ref=badge)

Prediction-market intelligence for AI agents, paid per call in USDC via [x402](https://x402.org). No sign-up, no API keys: your agent pays a cent or two per request from its own wallet.

- **Market movers:** Polymarket markets with the biggest 1-day or 1-week price moves, filtered by volume.
- **Whale trades:** recent large trades on open markets and the net money flow per market and outcome, with current prices.
- **Market analysis:** one market's prices, spread, liquidity, whale flow and plain-language signal notes; for a finished market, which outcome won.
- **Trader track records:** win rate, realized PnL, profit factor and a skill tier for any wallet, from its most recent settled positions, including losing bets that were never redeemed.
- **Smart money:** large trades labelled with who made them, and the net flow of proven traders only.

Data comes from Polymarket's public APIs. This project is not affiliated with Polymarket. Nothing it returns is financial advice.

## Tools and prices

| Tool | Price | What it returns |
|---|---|---|
| `get_market_movers` | $0.01 | biggest price moves (`window` 1d/1w, `limit`, `minVolume`) |
| `get_whale_trades` | $0.02 | large trades on open markets + net whale flow (`min` USD, `limit`, `includeClosed`) |
| `analyze_market` | $0.01 | one market, open or finished, by slug or polymarket.com link (`slug`, `min`) |
| `get_trader_profile` | $0.05 | one wallet: track record, skill tier, open book, recent trades (`wallet`) |
| `get_top_traders` | $0.05 | leaderboard with win rates (`period`, `category`, `sortBy`, `limit`) |
| `get_smart_money` | $0.05 | large trades on open markets with trader tiers + flow of proven traders (`min`, `limit`, `includeClosed`, optional `slug`) |
| `list_services` | free | catalog and current prices |
| `wallet_status` | free | payer address, USDC balance, spend this session, receipts |

Payments settle on **Base mainnet** in USDC. Failed calls (upstream error, unknown market or wallet) are not charged.

**What the money-flow reports cover.** Most large Polymarket trades are on games that are already over, so `get_whale_trades` and `get_smart_money` keep only markets that are still open. Their flow rankings also skip outcomes priced above 0.99 or below 0.01, whose result is practically known. Pass `includeClosed: true` to get everything; each trade is then marked `marketOpen: true` or `false`.

Flows cover every large trade found; trader tiers cover the 40 wallets that moved the most money, the rest are marked `unknown`. The `trades` list is shorter, the 50 newest by default, because agents read it whole: `count` says how many trades there were, `listed` how many are shown, and a higher `limit` (up to 500) shows more. `topWallet` is the wallet that moved the most money in a flow's direction; pass it to `get_trader_profile` to see who it is.

**Links.** `slug` takes a market slug or any polymarket.com market, event or game link. A game link means the market on who wins (soccer has three: each team and the draw). If the link opens an event with several markets and picks none of them, the answer is a list of their slugs, not charged. In HTTP paths and queries, URL-encode the link.

**Free trial:** the first call per day from each client (any paid tool, over HTTP or remote MCP) is free, no wallet needed. The `x-free-trial-remaining` response header shows what is left; after that the call answers 402 with the price.

**How tiers work.** Win rate and profit factor come from a wallet's most recent settled positions (by time, not by profit), before fees. That includes losing positions still sitting in the wallet: winners get redeemed and show up as closed, losers often do not, so counting only closed positions inflates win rates. Versions up to 0.4.2 had that flaw. `sharp`: win rate ≥ 55%, profit factor ≥ 1.3 and net profitable; `profitable`: net profitable; `losing`: net loss with profit factor < 0.95; `unproven`: fewer than 20 decided positions. Past results do not predict future ones.

## Quick start

You need Node.js 20.12+ and a wallet with a little USDC on Base. **Use a dedicated wallet with a small balance:** the key you configure lets the server spend from it.

**Claude Code**

```bash
claude mcp add onchain-signals -e CLIENT_PRIVATE_KEY=0x... -e CLIENT_ALLOW_MAINNET=1 -- npx -y onchain-signals-mcp
```

**Claude Desktop / Cursor** (`claude_desktop_config.json` or `.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "onchain-signals": {
      "command": "npx",
      "args": ["-y", "onchain-signals-mcp"],
      "env": {
        "CLIENT_PRIVATE_KEY": "0x...",
        "CLIENT_ALLOW_MAINNET": "1",
        "CLIENT_SESSION_BUDGET_USD": "1"
      }
    }
  }
}
```

Without `CLIENT_PRIVATE_KEY` the free tools and the free daily call still work, and paid tools tell you their price. `wallet_status` shows the wallet's address and USDC balance, so you can check the setup before the first payment.

## Spending limits

| Variable | Default | Meaning |
|---|---|---|
| `CLIENT_ALLOW_MAINNET` | off | must be `1` to spend real USDC on Base mainnet |
| `CLIENT_MAX_USD` | `0.05` | refuse any single call priced above this |
| `CLIENT_SESSION_BUDGET_USD` | `1` | stop paying once this much was spent in one session |
| `API_URL` | hosted API | point at your own deployment |

Every paid call is probed first: the bridge reads the price from the HTTP 402 response, checks it against these limits, and only then signs the payment.

Requests name the package and its version in the `User-Agent` header (`onchain-signals-mcp/<version>`). They add nothing about you or your MCP client.

## Without the bridge

Agents that already speak x402 can skip this package:

- **HTTP API:** `GET /v1/markets/movers`, `GET /v1/whales`, `GET /v1/market/{slug}`, `GET /v1/trader/{wallet}`, `GET /v1/traders/top`, `GET /v1/smart-money` answer `402 Payment Required` with the price; pay and retry with any x402 client (for example `@x402/fetch`). The catalog is at `/.well-known/x402`.
- **Remote MCP:** Streamable HTTP at `/mcp`, with x402 payment inside each tool call (for example `createx402MCPClient` from `@x402/mcp`).

Hosted API: https://13-49-215-169.sslip.io (terms at `/terms`).

## Examples

- [`examples/smart-money-agent.mjs`](examples/smart-money-agent.mjs): a small paying agent. It finds where traders with a profitable record are putting money and looks up who leads each move, within a fixed budget (up to $0.20 per run).
- [`examples/win-rate-bias.mjs`](examples/win-rate-bias.mjs): why win rates based on closed positions are too high, measured on public data. Free, no key and no dependencies.

## Changelog

What changed between versions: [CHANGELOG.md](CHANGELOG.md).

## License

MIT
