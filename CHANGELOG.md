# Changelog

What changed for users of the npm package, the HTTP API and the remote MCP server.

## 0.4.4 (2026-12-22)

- **The npm package is now one file without dependencies.** It takes 2 MB instead of 138 MB, so the first `npx` start no longer runs into the time MCP clients wait for a server. It works on Node.js 20.12 and newer.
- **Money-flow reports cover open markets only.** `get_whale_trades` and `get_smart_money` drop finished games, and their rankings skip outcomes whose result is practically known. Pass `includeClosed: true` to get everything.
- **Shorter answers.** Reports list the 50 newest trades by default (it was 200), without transaction hashes and condition IDs, and JSON is no longer indented. Flows now cover every large trade found, whatever the `limit`: `count` says how many there were, `listed` how many are shown, and `topWallet` names the wallet behind each flow.
- **Any polymarket.com link works** in `slug`: market, event or game. For an event with several markets the answer is a free list to choose from.
- `analyze_market` finds finished markets and says which outcome won.
- `wallet_status` shows the USDC balance right away. A call without a wallet names its price and what to set up; a payment refused because the wallet is short names its address and balance.
- `get_smart_money` and `get_top_traders` fail without a charge when trader records cannot be read, instead of returning a report without them.
- Requests from the package carry its version in the `User-Agent` header.

## 0.4.3 (2026-12-21)

- **Trader records count losing positions that were never redeemed.** Winners get redeemed and show up as closed, losers often do not, so win rates and tiers up to 0.4.2 were too high.
- The free trial is one call per day (it was three).
- Paid calls no longer count towards the request limit.

## 0.4.2 (2026-12-06)

- Free trial: the first calls of the day need no wallet.
- `/openapi.json` and an A2A agent card, for agents that look for services on their own.

## 0.4.1 (2026-11-27)

- `/llms.txt` and an MCP server card.

## 0.4.0 (2026-11-25)

- New tools: `get_trader_profile`, `get_top_traders` and `get_smart_money`.

## 0.3.1 (2026-11-25)

- Every tool argument is documented, and tools are marked as read-only.

## 0.3.0 (2026-11-24)

- First release: `get_market_movers`, `get_whale_trades` and `analyze_market` over MCP and HTTP, paid per call in USDC on Base via x402.
