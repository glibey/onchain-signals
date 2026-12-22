// A small paying agent: where are Polymarket traders with a real track record putting money right now?
//
//   npm i @x402/fetch @x402/evm viem
//   CLIENT_PRIVATE_KEY=0x... CLIENT_ALLOW_MAINNET=1 node smart-money-agent.mjs [min trade in USD, default 10000]
//
// It buys one get_smart_money report ($0.05), then a $0.05 profile of the lead trader in each of the top markets
// (up to 3), so a full run costs up to $0.20. It never spends more than BUDGET_USD.
// Without a key it uses the free daily call: you get the report, but no profiles. Not financial advice.
import { wrapFetchWithPaymentFromConfig } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm";
import { privateKeyToAccount } from "viem/accounts";

const API = process.env.API_URL ?? "https://13-49-215-169.sslip.io";
const KEY = process.env.CLIENT_PRIVATE_KEY;
const BUDGET_USD = Number(process.env.BUDGET_USD ?? 0.2);
const MIN_USD = Number(process.argv[2] ?? 10_000);
const MAINNET = "eip155:8453";

let spent = 0;

const skip = (why) => {
  console.log(`  (${why})`);
  return null;
};

/** GET; on 402 check the price against the budget, then pay and retry. Returns null when we cannot or will not pay. */
async function buy(path) {
  const url = new URL(path, API).toString();
  let res = await fetch(url);
  if (res.status === 402) {
    const offer = JSON.parse(Buffer.from(res.headers.get("payment-required"), "base64").toString()).accepts[0];
    const price = Number(offer.amount) / 1e6;
    if (!KEY) return skip(`${path.split("?")[0]} costs $${price}: set CLIENT_PRIVATE_KEY to pay`);
    if (offer.network === MAINNET && process.env.CLIENT_ALLOW_MAINNET !== "1") return skip("this spends real USDC: set CLIENT_ALLOW_MAINNET=1 to allow it");
    if (spent + price > BUDGET_USD + 1e-9) return skip(`budget of $${BUDGET_USD} reached`);
    const pay = wrapFetchWithPaymentFromConfig(fetch, {
      schemes: [{ network: offer.network, client: new ExactEvmScheme(privateKeyToAccount(KEY)) }],
      // The paid request fetches the price again: accept nothing above what was just checked.
      policies: [(_version, offers) => offers.filter((o) => o.asset === offer.asset && Number(o.amount) <= Number(offer.amount))],
    });
    res = await pay(url);
    if (res.ok) spent += price;
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${path}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

const usd = (n) => `${n < 0 ? "-" : ""}$${Math.abs(Math.round(n)).toLocaleString("en-US")}`;
const pct = (n) => (n == null ? "n/a" : `${Math.round(n * 100)}%`);
const PROVEN = new Set(["sharp", "profitable"]);

const report = await buy(`/v1/smart-money?min=${MIN_USD}`);
if (!report) process.exit(1);

console.log(`${report.count} recent trades of ${usd(MIN_USD)} or more on open markets; ${report.smartTrades} by traders with a profitable record.\n`);

const buying = report.smartFlows.filter((f) => f.netUsd > 0).slice(0, 3);
if (!buying.length) console.log("Proven traders are not net buyers of any undecided outcome right now.\n");

for (const flow of buying) {
  const all = report.allFlows.find((f) => f.slug === flow.slug && f.outcome === flow.outcome);
  console.log(`${flow.market} -> ${flow.outcome} (now ${pct(flow.price)})`);
  console.log(`  proven traders: net ${usd(flow.netUsd)} from ${flow.uniqueWallets} wallet(s)${all ? `; everyone: net ${usd(all.netUsd)}` : ""}`);

  // The lead is the proven trader who bought the most of this outcome.
  const bought = new Map();
  for (const t of report.trades)
    if (t.slug === flow.slug && t.outcome === flow.outcome && t.side === "BUY" && PROVEN.has(t.traderTier))
      bought.set(t.wallet, (bought.get(t.wallet) ?? 0) + t.usd);
  const [lead] = [...bought].sort((a, b) => b[1] - a[1]);
  const p = lead && (await buy(`/v1/trader/${lead[0]}`));
  if (p) {
    const r = p.record;
    console.log(`  lead: ${p.name ?? p.wallet.slice(0, 10)}, bought ${usd(lead[1])}`);
    console.log(`  record: ${r.tier}, wins ${pct(r.winRate)} of ${r.wins + r.losses}, PnL ${usd(r.realizedPnl)}, profit factor ${r.profitFactor ?? "n/a"}`);
  }
  console.log();
}
console.log(`Spent $${spent.toFixed(2)}.`);
