// Why Polymarket win rates computed from "closed" positions are too high. Public data, no key, no dependencies:
//
//   node win-rate-bias.mjs [wallets, default 50]
//
// Winning shares get redeemed, which closes the position. Losing shares are worthless, so many are never redeemed and
// stay out of the CLOSED list. This compares both ways of counting for the month's highest-volume traders.
const API = "https://data-api.polymarket.com/v2";
const N = Number(process.argv[2] ?? 50);
// Node's default name, "node", gets a 429 for every position request.
const headers = { "user-agent": "win-rate-bias" };

async function get(path) {
  for (let i = 0; ; i++) {
    const res = await fetch(API + path, { headers, signal: AbortSignal.timeout(15_000) });
    if (res.ok) return res.json();
    if (i === 3 || (res.status !== 429 && res.status < 500)) throw new Error(`HTTP ${res.status} for ${path}`);
    await new Promise((r) => setTimeout(r, 500 * 2 ** i));
  }
}

const stats = (pnls) => {
  const wins = pnls.filter((v) => v > 0).length;
  const decided = wins + pnls.filter((v) => v < 0).length;
  return { decided, winRate: wins / decided, pnl: pnls.reduce((a, b) => a + b, 0) };
};

async function compare({ user_id: wallet, user_name: name }) {
  const page = (status) => get(`/positions?user=${wallet}&status=${status}&sort_by=TIMESTAMP&limit=500`);
  const [closed, unredeemed, official] = await Promise.all([page("CLOSED"), page("REDEEMABLE"), get(`/user-pnl?user=${wallet}&interval=all`)]);
  // If a list has more pages, keep only positions entered in the period this page fully covers.
  const cut = [closed, unredeemed].filter((p) => p.pagination.has_more).map((p) => Math.min(...p.data.map((x) => x.last_event_at)));
  const from = Math.max(-Infinity, ...cut);
  // Polymarket's own total. It can list a fresh loss as unrealized for a few hours, hence the sum.
  const last = official.data.points.at(-1);
  const pnl = (p, key) => p.data.filter((x) => x.first_entry_at >= from).map((x) => Number(x[key]));
  const redeemed = pnl(closed, "realized_pnl");
  return {
    name: !name || /^0x/.test(name) ? wallet.slice(0, 10) : name,
    closedOnly: stats(redeemed),
    all: stats([...redeemed, ...pnl(unredeemed, "total_pnl")]),
    complete: !cut.length, // the whole history fits, so it can be checked against Polymarket's own number
    official: Number(last?.realized_market_pnl) + Number(last?.unrealized_pnl),
  };
}

const board = (await get(`/leaderboard?limit=${N}&time_period=month&category=overall&sort_by=VOLUME`)).data;
const rows = [];
let next = 0;
let failed = 0;
async function worker() {
  while (next < board.length) {
    const trader = board[next++];
    try {
      rows.push(await compare(trader));
    } catch (e) {
      failed++;
      console.error(e.message);
    }
  }
}
await Promise.all([worker(), worker(), worker(), worker(), worker()]);

const judged = rows.filter((r) => r.closedOnly.decided >= 20);
const pct = (v) => `${(v * 100).toFixed(0)}%`;
const usd = (v) => Math.round(v).toLocaleString("en-US");
const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  return (s[Math.floor((s.length - 1) / 2)] + s[Math.ceil((s.length - 1) / 2)]) / 2;
};
const gap = (r) => r.closedOnly.winRate - r.all.winRate;

console.table(judged.sort((a, b) => gap(b) - gap(a)).slice(0, 15).map((r) => ({
  trader: r.name,
  "win rate, closed only": pct(r.closedOnly.winRate),
  "win rate, all settled": pct(r.all.winRate),
  "PnL, closed only": usd(r.closedOnly.pnl),
  "PnL, all settled": usd(r.all.pnl),
})));

const profitable = judged.filter((r) => r.closedOnly.pnl > 0);
const over90 = (key) => judged.filter((r) => r[key].winRate >= 0.9).length;
const checkable = judged.filter((r) => r.complete && Number.isFinite(r.official));
const matches = (key) => checkable.filter((r) => Math.abs(r[key].pnl - r.official) <= Math.max(1, Math.abs(r.official) * 0.01)).length;
console.log(`${new Date().toISOString().slice(0, 10)}: ${board.length} wallets, ${judged.length} with 20+ decided closed positions, ${failed} failed`);
console.log(`median win rate: ${pct(median(judged.map((r) => r.closedOnly.winRate)))} closed only, ${pct(median(judged.map((r) => r.all.winRate)))} all settled`);
console.log(`win rate of 90% or more: ${over90("closedOnly")} closed only, ${over90("all")} all settled`);
console.log(`profitable on closed positions: ${profitable.length}, of which losing over all settled ones: ${profitable.filter((r) => r.all.pnl < 0).length}`);
console.log(`within 1% of Polymarket's own PnL (${checkable.length} complete histories): ${matches("all")} all settled, ${matches("closedOnly")} closed only`);
