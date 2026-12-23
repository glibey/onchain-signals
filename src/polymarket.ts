// Thin client over Polymarket's public APIs + the signal logic we sell.
const GAMMA = "https://gamma-api.polymarket.com";
const DATA = "https://data-api.polymarket.com/v2";

import { getJson, TtlCache, UpstreamError } from "./http.js";

type Json = Record<string, any>;

// Upstream responses are cached briefly: faster answers, fewer hits on Polymarket's limits.
export const cache = new TtlCache(Number(process.env.CACHE_TTL_MS ?? 30_000));
const get = <T = any>(url: string) => cache.get<T>(url, () => getJson<T>(url));

const num = (v: unknown) => (v == null || v === "" ? null : Number(v));
const parseArr = (v: unknown): any[] => {
  if (Array.isArray(v)) return v;
  try { return JSON.parse(String(v ?? "[]")); } catch { return []; }
};

export function shapeMarket(m: Json) {
  const outcomes = parseArr(m.outcomes);
  const prices = parseArr(m.outcomePrices).map(Number);
  return {
    slug: m.slug,
    question: m.question,
    conditionId: m.conditionId,
    endDate: m.endDate,
    outcomes: outcomes.map((o: string, i: number) => ({ outcome: o, price: prices[i] ?? null })),
    lastTradePrice: num(m.lastTradePrice),
    bestBid: num(m.bestBid),
    bestAsk: num(m.bestAsk),
    spread: num(m.spread),
    change1d: num(m.oneDayPriceChange),
    change1w: num(m.oneWeekPriceChange),
    volume24h: num(m.volume24hr),
    liquidity: num(m.liquidityNum ?? m.liquidity),
    url: `https://polymarket.com/market/${m.slug}`,
  };
}

/** A market by slug, open or closed. Gamma leaves closed markets out unless asked for them. */
async function marketBySlug(slug: string): Promise<Json | null> {
  for (const closed of [false, true]) {
    const [m] = await get<Json[]>(`${GAMMA}/markets?slug=${encodeURIComponent(slug)}&closed=${closed}`);
    if (m) return m;
  }
  return null;
}

const LISTED = 20; // slugs offered when an event has several markets

/** An event with several markets and none of them picked: nothing to sell yet, only a choice to offer (free of charge). */
export class SeveralMarkets extends Error {
  constructor(event: string, markets: Json[]) {
    const slugs = [...markets].sort((a, b) => (b.volume24hr ?? 0) - (a.volume24hr ?? 0)).map((m) => m.slug);
    const more = slugs.length > LISTED ? ` and ${slugs.length - LISTED} more` : "";
    super(`"${event}" is an event with ${slugs.length} markets. Ask again with one of their slugs: ${slugs.slice(0, LISTED).join(", ")}${more}`);
  }
}

/** The one market an event stands for: its only one (only open one, if any is open), or the one on who wins the game. */
async function marketOfEvent(slug: string): Promise<Json | null> {
  const [event] = await getJson<Json[]>(`${GAMMA}/events?slug=${encodeURIComponent(slug)}`); // up to 1 MB, so not cached
  const all: Json[] = (event?.markets ?? []).filter((m: Json) => m.active); // the others are placeholders ("Person AB")
  const open = all.filter((m) => !m.closed);
  const choice = open.length ? open : all;
  if (!choice.length) return null;
  const winner = choice.filter((m) => m.sportsMarketType === "moneyline"); // soccer has three: each team and the draw
  const one = [choice, winner].find((ms) => ms.length === 1)?.[0];
  if (!one) throw new SeveralMarkets(slug, choice);
  return (await marketBySlug(one.slug)) ?? one; // looked up again, because prices inside an event answer lag behind
}

/**
 * The market behind a slug or a polymarket.com link. Links name a market as /market/<market>, /event/<event>/<market> or
 * /event/<event>?marketSlug=<market>; the others open a whole event: /event/<event>, /sports/<league>/<event>, /esports/…
 */
async function findMarket(ref: string): Promise<Json | null> {
  const [path, query] = ref.trim().split("#")[0].split("?");
  const parts = path.split("/").filter(Boolean);
  const picked = new URLSearchParams(query).get("marketSlug");
  const slug = picked || parts.at(-1);
  if (!slug) return null; // Gamma answers an empty slug with some random market
  return picked || parts.length === 1 || parts.at(-2) === "market" || parts.at(-3) === "event"
    ? (await marketBySlug(slug)) ?? marketOfEvent(slug)
    : (await marketOfEvent(slug)) ?? marketBySlug(slug);
}

/** Markets with the biggest price moves, weighted toward ones with real volume. */
export async function movers(opts: { window: "1d" | "1w"; limit: number; minVolume: number }) {
  const raw = await get<Json[]>(
    `${GAMMA}/markets?active=true&closed=false&limit=500&order=volume24hr&ascending=false`,
  );
  const key = opts.window === "1w" ? "change1w" : "change1d";
  const items = raw
    .map(shapeMarket)
    .filter((m) => (m.volume24h ?? 0) >= opts.minVolume && m[key] != null)
    .sort((a, b) => Math.abs(b[key]!) - Math.abs(a[key]!))
    .slice(0, opts.limit);
  return { window: opts.window, count: items.length, items };
}

export type Trade = {
  wallet: string; trader: string | null; side: "BUY" | "SELL"; outcome: string;
  usd: number; price: number; time: string; market: string; slug: string; conditionId: string;
};

export function shapeTrade(t: Json): Trade {
  return {
    wallet: t.proxy_wallet,
    trader: cleanName(t.name) ?? (t.pseudonym || null),
    side: t.side,
    outcome: t.outcome,
    usd: Math.round(Number(t.size) * Number(t.price) * 100) / 100,
    price: Number(t.price),
    time: new Date(Number(t.timestamp) * 1000).toISOString(),
    market: t.title,
    slug: t.slug,
    conditionId: t.condition_id,
  };
}

/** A trade as answers list it. The market id is long and says nothing the slug does not, and agents read these lists whole. */
const row = <T extends Trade>({ conditionId, ...t }: T): Omit<T, "conditionId"> => t;

/** Net USD flow per market+outcome: BUY adds, SELL subtracts. topWallet moved the most money in the flow's direction. */
export function flows(trades: Trade[]) {
  const by = new Map<string, { market: string; slug: string; outcome: string; netUsd: number; trades: number; wallets: Map<string, number> }>();
  for (const t of trades) {
    const k = `${t.conditionId}:${t.outcome}`;
    const f = by.get(k) ?? { market: t.market, slug: t.slug, outcome: t.outcome, netUsd: 0, trades: 0, wallets: new Map() };
    const usd = t.side === "BUY" ? t.usd : -t.usd;
    f.netUsd += usd;
    f.trades += 1;
    f.wallets.set(t.wallet, (f.wallets.get(t.wallet) ?? 0) + usd);
    by.set(k, f);
  }
  return [...by.values()]
    .map(({ wallets, ...f }) => {
      const [topWallet] = [...wallets].reduce((a, b) => (Math.sign(f.netUsd) * (b[1] - a[1]) > 0 ? b : a));
      return { ...f, netUsd: Math.round(f.netUsd), uniqueWallets: wallets.size, topWallet };
    })
    .sort((a, b) => Math.abs(b.netUsd) - Math.abs(a.netUsd));
}

const SCAN = 500; // large trades read per report, so that enough are left once finished markets are dropped
const PER_LOOKUP = 50; // markets asked about in one Gamma request (keeps the URL short)

/** The still open markets among these trades, by slug. Multi-leg combos have no market of their own, so they never match. */
async function openMarkets(trades: Trade[]): Promise<Map<string, Json>> {
  const ids = [...new Set(trades.map((t) => t.conditionId))];
  const chunks = Array.from({ length: Math.ceil(ids.length / PER_LOOKUP) }, (_, i) => ids.slice(i * PER_LOOKUP, (i + 1) * PER_LOOKUP));
  const found = await Promise.all(chunks.map((c) =>
    get<Json[]>(`${GAMMA}/markets?closed=false&limit=${PER_LOOKUP}&${c.map((id) => `condition_ids=${id}`).join("&")}`)));
  return new Map(found.flat().map((m) => [m.slug, m]));
}

/** `limit` only shortens the list of trades: flows and totals always cover every large trade found. */
type ReportOpts = { minUsd: number; limit: number; includeClosed?: boolean };

/** An outcome within a cent of 0 or 1 is practically known: the game is over but not settled yet, or the money is just parked. */
const undecided = (price: number | null) => price == null || (price > 0.01 && price < 0.99);

/**
 * Recent large trades, newest first, in one market or in all of them, and a function that ranks their money flows.
 * Across all markets most large trades are on games that are already over, which says nothing about where money is
 * going now. So finished markets are dropped, and flows skip decided outcomes, unless `includeClosed` is set.
 */
async function largeTrades(o: ReportOpts, only?: Json) {
  const res = await get<{ data: Json[] }>(
    `${DATA}/trades?limit=${SCAN}&filterType=CASH&filterAmount=${o.minUsd}${only ? `&condition_id=${only.conditionId}` : ""}`,
  );
  const all = (res.data ?? []).map(shapeTrade);
  const scan = { trades: all.length, since: all.at(-1)?.time ?? null };
  const priced = <F extends { outcome: string }>(f: F, m?: Json) =>
    ({ ...f, price: m ? shapeMarket(m).outcomes.find((x) => x.outcome === f.outcome)?.price ?? null : null });
  if (only) return { trades: all, scan, topFlows: (ts: Trade[]) => flows(ts).map((f) => priced(f, only)) };

  const open = await openMarkets(all);
  const live = all.filter((t) => open.has(t.slug));
  const mark = <T extends { slug: string }>(x: T): T & { marketOpen?: boolean } => (o.includeClosed ? { ...x, marketOpen: open.has(x.slug) } : x);
  return {
    trades: (o.includeClosed ? all : live).map(mark),
    scan: { ...scan, onOpenMarkets: live.length },
    topFlows: (ts: Trade[]) =>
      flows(ts).map((f) => priced(mark(f), open.get(f.slug))).filter((f) => o.includeClosed || undecided(f.price)).slice(0, 10),
  };
}

/** Recent large ("whale") trades across all open markets, plus where the money is flowing. */
export async function whales(opts: ReportOpts) {
  const { trades, scan, topFlows } = await largeTrades(opts);
  const list = trades.slice(0, opts.limit).map(row);
  return { minUsd: opts.minUsd, count: trades.length, listed: list.length, scan, topFlows: topFlows(trades), trades: list };
}

/** One market, by slug or link: price/liquidity snapshot + whale flow + a simple, explainable signal. For a finished market, who won. */
export async function market(ref: string, minUsd: number) {
  const raw = await findMarket(ref);
  if (!raw) return null;
  const m = shapeMarket(raw);
  const winner = raw.closed ? m.outcomes.find((o) => o.price === 1)?.outcome ?? null : null;
  const res = await get<{ data: Json[] }>(`${DATA}/trades?condition_id=${m.conditionId}&limit=500`);
  const trades = (res.data ?? []).map(shapeTrade);
  const big = trades.filter((t) => t.usd >= minUsd);
  const flow = flows(big);

  const notes: string[] = [];
  if (raw.closed) {
    notes.push(`market is closed${winner ? `: "${winner}" won` : ""}; prices and whale flow below are history, not a signal`);
  } else {
    if ((m.spread ?? 0) > 0.05) notes.push("wide spread: thin book, prices may be unreliable");
    if ((m.liquidity ?? 0) < 10_000) notes.push("low liquidity");
    const lead = flow[0];
    if (lead && Math.abs(lead.netUsd) >= minUsd * 2)
      notes.push(`whales net ${lead.netUsd > 0 ? "buying" : "selling"} "${lead.outcome}" ($${Math.abs(lead.netUsd).toLocaleString("en-US")})`);
    if (m.change1d != null && Math.abs(m.change1d) >= 0.1) notes.push(`large 24h move: ${(m.change1d * 100).toFixed(1)} pts`);
  }

  return {
    status: raw.closed ? "closed" : "open",
    ...(raw.closed ? { winner } : {}),
    ...m,
    whaleFlow: { minUsd, sampledTrades: trades.length, largeTrades: big.length, byOutcome: flow },
    recentLargeTrades: big.slice(0, 20).map(row),
    signal: { notes },
  };
}

// ---- traders ------------------------------------------------------------------------------

const PARALLEL = 20; // wallets looked up at once (two requests each)

/** Run fn over items with at most `n` in flight. */
async function mapLimit<T, R>(items: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]); }
  }));
  return out;
}

const round = (v: number, d = 2) => Math.round(v * 10 ** d) / 10 ** d;

export type Tier = "sharp" | "profitable" | "break-even" | "losing" | "unproven";

/** Track record from settled positions (see settledPositions, which keeps the sample free of survivorship bias). PnL is before fees. */
export function trackRecord(settled: Json[]) {
  const pnls = settled.map((p) => Number(p.realized_pnl) || 0);
  const wins = pnls.filter((v) => v > 0), losses = pnls.filter((v) => v < 0);
  const decided = wins.length + losses.length;
  const grossWin = wins.reduce((a, b) => a + b, 0), grossLoss = -losses.reduce((a, b) => a + b, 0);
  const holds = settled
    .filter((p) => p.status !== "REDEEMABLE") // never closed, so the exit time is unknown
    .map((p) => (Number(p.last_event_at) - Number(p.first_entry_at)) / 86400)
    .filter((d) => Number.isFinite(d) && d >= 0)
    .sort((a, b) => a - b);
  const winRate = decided ? wins.length / decided : null;
  const profitFactor = grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? null : 0; // null = no losses yet
  const realizedPnl = grossWin - grossLoss;
  const tier: Tier =
    decided < 20 ? "unproven"
    : winRate! >= 0.55 && (profitFactor == null || profitFactor >= 1.3) && realizedPnl > 0 ? "sharp"
    : realizedPnl > 0 && (profitFactor == null || profitFactor >= 1.05) ? "profitable"
    : realizedPnl < 0 && profitFactor! < 0.95 ? "losing"
    : "break-even";
  return {
    settledPositions: settled.length,
    wins: wins.length,
    losses: losses.length,
    winRate: winRate == null ? null : round(winRate, 3),
    realizedPnl: Math.round(realizedPnl),
    avgWin: wins.length ? Math.round(grossWin / wins.length) : null,
    avgLoss: losses.length ? Math.round(-grossLoss / losses.length) : null,
    profitFactor: profitFactor == null ? null : round(profitFactor),
    medianHoldDays: holds.length ? round(holds[Math.floor(holds.length / 2)], 1) : null,
    tier,
  };
}

/** Polymarket's auto-generated display names ("0xabc…-1759935795465") carry no information. */
const cleanName = (n?: string | null) => (!n || /^0x[0-9a-fA-F]{40}-\d+$/.test(n) ? null : n);

const isWallet = (w: string) => /^0x[0-9a-fA-F]{40}$/.test(w);

const PAGE = 500; // upstream maximum

/**
 * A wallet's most recent settled positions, won and lost.
 *
 * CLOSED alone is badly biased: winners get redeemed (and so closed), while losing shares are worthless and mostly
 * stay in the wallet as REDEEMABLE forever. Both lists are needed. When a list is longer than one page, only positions
 * entered after the oldest event on that page are kept: from that point on both lists are complete, so neither wins
 * nor losses are over-represented. (Event times cannot be compared directly: a win's is its redemption, a loss's its last trade.)
 */
export async function settledPositions(wallet: string): Promise<Json[]> {
  // Not cached: a page can be 0.6 MB, and reports cache the small record made from it instead.
  const page = (status: string) =>
    getJson<{ data: Json[]; pagination?: { has_more?: boolean } }>(`${DATA}/positions?user=${wallet}&status=${status}&sort_by=TIMESTAMP&limit=${PAGE}`);
  const pages = await Promise.all([page("CLOSED"), page("REDEEMABLE")]);
  const cutoff = Math.max(
    -Infinity,
    ...pages.filter((p) => p.pagination?.has_more).map((p) => p.data.reduce((m, x) => Math.min(m, Number(x.last_event_at)), Infinity)),
  );
  const [closed, unredeemed] = pages.map((p) => p.data ?? []);
  return [
    ...closed,
    // Nothing was redeemed yet, so the final result is in total_pnl (partial sales + the settled remainder).
    ...unredeemed.map((p) => ({ ...p, status: "REDEEMABLE", realized_pnl: Number(p.total_pnl) })),
  ].filter((p: Json) => cutoff === -Infinity || Number(p.first_entry_at) >= cutoff);
}

// Reports ask for mostly the same wallets again and again, one report takes up to 100 requests, and Polymarket starts
// refusing all of them for a while after a few hundred within minutes (documented limit: 200 position requests per 10 s).
const recordCache = new TtlCache(10 * 60_000, 5000);
export const traderRecord = (wallet: string) => {
  const w = wallet.toLowerCase();
  return recordCache.get(w, async () => trackRecord(await settledPositions(w)));
};

/**
 * Track records of many wallets. A few failed lookups come back as null. When more than a tenth fail (usually Polymarket
 * refusing us), the whole call fails and stops asking, so nobody pays for a report without its main part.
 */
async function traderRecords(wallets: string[]) {
  let failed = 0;
  const tooMany = () => failed > wallets.length / 10;
  return mapLimit(wallets, PARALLEL, async (w) => {
    const r = tooMany() ? null : await traderRecord(w).catch(() => (failed++, null));
    if (tooMany()) throw new UpstreamError("Polymarket trader lookups are failing right now, try again in a few minutes");
    return r;
  });
}

const KNOWN_TRADER = "0x56687bf447db6ffa42ffe2204a05edaa20f55839"; // most profitable of all time, so its positions will not go away

/** Fails when Polymarket does not hand out positions, which every trader report is made of. It can refuse only those and answer the rest. */
export async function checkTraderRecords() {
  const url = `${DATA}/positions?user=${KNOWN_TRADER}&status=CLOSED&sort_by=TIMESTAMP&limit=1`;
  const { data } = await getJson<{ data?: Json[] }>(url, { timeoutMs: 4000, retries: 0 }); // /health has to answer within 5 s
  if (!data?.length) throw new UpstreamError("upstream sent no positions");
}

/** Full profile of one wallet: track record, open book, recent trades. */
export async function trader(wallet: string) {
  if (!isWallet(wallet)) return null;
  const w = wallet.toLowerCase();
  const [settled, held, value, trades] = await Promise.all([
    settledPositions(w),
    get<{ data: Json[] }>(`${DATA}/positions?user=${w}&status=OPEN&limit=100`).then((r) => r.data ?? []),
    get<{ data: Json }>(`${DATA}/value?user=${w}`).then((r) => r.data ?? {}),
    get<{ data: Json[] }>(`${DATA}/trades?user=${w}&limit=15`).then((r) => r.data ?? []),
  ]);
  if (!settled.length && !held.length && !trades.length) return null;
  const record = trackRecord(settled);
  const open = held.filter((p) => !p.redeemable); // OPEN also lists settled markets nobody redeemed
  const openPositions = open
    .map((p) => ({
      market: p.title, slug: p.slug, outcome: p.outcome,
      size: round(Number(p.current_size)), avgPrice: Number(p.avg_price), currentPrice: Number(p.current_price),
      valueUsd: Math.round(Number(p.current_value)), unrealizedPnl: Math.round(Number(p.unrealized_pnl)), endDate: p.end_date,
    }))
    .sort((a, b) => b.valueUsd - a.valueUsd);
  const best = [...settled].sort((a, b) => b.realized_pnl - a.realized_pnl)[0];
  const worst = [...settled].sort((a, b) => a.realized_pnl - b.realized_pnl)[0];
  const pos = (p?: Json) => (p ? { market: p.title, outcome: p.outcome, realizedPnl: Math.round(p.realized_pnl) } : null);
  const name = cleanName(trades[0]?.name || settled[0]?.name || open[0]?.name) ?? trades[0]?.pseudonym ?? null;

  const notes: string[] = [];
  if (record.tier === "unproven") notes.push(`only ${record.wins + record.losses} decided positions: too few to judge skill`);
  else notes.push(`${record.tier}: wins ${Math.round(record.winRate! * 100)}% of ${record.wins + record.losses} recent settled positions, profit factor ${record.profitFactor ?? "∞"}`);
  if (openPositions[0] && openPositions[0].valueUsd > 0.5 * Number(value.value ?? 0) && openPositions.length > 1)
    notes.push(`concentrated: over half the open book is in "${openPositions[0].market}"`);

  return {
    wallet: w,
    name,
    profileUrl: `https://polymarket.com/profile/${w}`,
    record: { ...record, sample: `last ${settled.length} settled positions, including losing ones never redeemed; PnL before fees` },
    openBook: {
      valueUsd: Math.round(Number(value.value ?? 0)),
      positions: open.length,
      unrealizedPnl: openPositions.reduce((a, p) => a + p.unrealizedPnl, 0),
      top: openPositions.slice(0, 10),
    },
    bestTrade: pos(best),
    worstTrade: pos(worst),
    recentTrades: trades.slice(0, 10).map(shapeTrade).map(row),
    signal: { notes },
  };
}

export const CATEGORIES = ["overall", "politics", "sports", "crypto", "culture", "economics", "tech", "finance", "weather", "mentions"] as const;

/** Polymarket leaderboard, enriched with each trader's win rate and tier from recent settled positions. */
export async function topTraders(opts: { period: "day" | "week" | "month" | "all"; category: string; sortBy: "pnl" | "volume"; limit: number }) {
  const res = await get<{ data: Json[] }>(
    `${DATA}/leaderboard?limit=${opts.limit}&time_period=${opts.period}&category=${opts.category}&sort_by=${opts.sortBy === "volume" ? "VOLUME" : "PNL"}`,
  );
  const board = res.data ?? [];
  const records = await traderRecords(board.map((r) => r.user_id));
  const items = board.map((r, i) => ({
    rank: r.rank,
    wallet: r.user_id,
    name: cleanName(r.user_name),
    pnl: Math.round(r.pnl),
    volume: Math.round(r.volume),
    record: records[i],
    profileUrl: `https://polymarket.com/profile/${r.user_id}`,
  }));
  return { ...opts, count: items.length, items };
}

/** Large trades on open markets with the trader's track record attached, and the money flow of proven traders only. */
export async function smartMoney(opts: ReportOpts & { slug?: string; enrich?: number }) {
  const only = opts.slug ? await findMarket(opts.slug) : undefined;
  if (only === null) return null;
  const { trades, scan, topFlows } = await largeTrades(opts, only);

  // Enrich the wallets that moved the most money (bounded, to keep the call fast).
  const byWallet = new Map<string, number>();
  for (const t of trades) byWallet.set(t.wallet, (byWallet.get(t.wallet) ?? 0) + t.usd);
  const wallets = [...byWallet.entries()].sort((a, b) => b[1] - a[1]).slice(0, opts.enrich ?? 40).map(([w]) => w);
  const recs = await traderRecords(wallets);
  const recOf = new Map(wallets.map((w, i) => [w, recs[i]]));

  const annotated = trades.map((t) => {
    const r = recOf.get(t.wallet);
    return { ...t, traderTier: r?.tier ?? "unknown", traderWinRate: r?.winRate ?? null, traderRealizedPnl: r?.realizedPnl ?? null };
  });
  const smart = annotated.filter((t) => t.traderTier === "sharp" || t.traderTier === "profitable");
  const tiers = annotated.reduce<Record<string, number>>((a, t) => ((a[t.traderTier] = (a[t.traderTier] ?? 0) + 1), a), {});
  const list = annotated.slice(0, opts.limit).map(row);

  return {
    minUsd: opts.minUsd,
    market: only?.slug ?? null,
    ...(only ? { marketStatus: only.closed ? "closed" : "open" } : {}),
    count: annotated.length,
    smartTrades: smart.length,
    listed: list.length,
    scan,
    tiers,
    smartFlows: topFlows(smart),
    allFlows: topFlows(trades),
    trades: list,
    method: "tier from each wallet's most recent settled positions (up to 500 closed and 500 unredeemed, so losses left in the wallet count; PnL before fees): sharp = win rate ≥55%, profit factor ≥1.3, net profit; needs ≥20 decided positions",
  };
}
