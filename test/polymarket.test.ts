import { afterEach, describe, expect, it, vi } from "vitest";
import { flows, market, SeveralMarkets, shapeMarket, shapeTrade, settledPositions, smartMoney, topTraders, trackRecord, trader, whales } from "../src/polymarket.js";

const rawTrade = (o: Partial<Record<string, unknown>>) => ({
  proxy_wallet: "0xw1", side: "BUY", size: 1000, price: 0.5, timestamp: 1795514771,
  title: "Will X happen?", slug: "will-x", outcome: "Yes", condition_id: "0xc1", transaction_hash: "0xt", ...o,
});

const rawMarket = {
  slug: "will-x", question: "Will X happen?", conditionId: "0xc1", endDate: "2027-01-01T00:00:00Z",
  outcomes: '["Yes","No"]', outcomePrices: '["0.62","0.38"]', lastTradePrice: "0.62", bestBid: 0.61, bestAsk: 0.63,
  spread: 0.02, oneDayPriceChange: 0.15, oneWeekPriceChange: 0.2, volume24hr: 50000, liquidityNum: 80000,
};

afterEach(() => vi.unstubAllGlobals());

describe("shaping", () => {
  it("parses outcome arrays and prices", () => {
    const m = shapeMarket(rawMarket);
    expect(m.outcomes).toEqual([{ outcome: "Yes", price: 0.62 }, { outcome: "No", price: 0.38 }]);
    expect(m.url).toBe("https://polymarket.com/market/will-x");
  });

  it("computes trade USD as size × price", () => {
    expect(shapeTrade(rawTrade({ size: 36621.87, price: 0.67 })).usd).toBe(24536.65);
  });

  it("names a trader only if there is a name: generated ones just repeat the address", () => {
    const generated = "0x8B4bcA1D794779E66e023D44391B2A86C5ab541B-1769764313952";
    const names = [{ name: "alice" }, { name: generated, pseudonym: "Quiet-Fox" }, { name: generated }, {}];
    expect(names.map((o) => shapeTrade(rawTrade(o)).trader)).toEqual(["alice", "Quiet-Fox", null, null]);
  });
});

describe("flows", () => {
  it("nets buys against sells per outcome and names the wallet that moved the most", () => {
    const t = [
      rawTrade({ size: 20000, price: 0.5 }), // +10k Yes
      rawTrade({ size: 10000, price: 0.5, proxy_wallet: "0xw2" }), // +5k Yes
      rawTrade({ size: 16000, price: 0.5, side: "SELL" }), // -8k Yes, so the first wallet is left with +2k
      rawTrade({ size: 2000, price: 0.5, outcome: "No" }), // +1k No
      rawTrade({ size: 6000, price: 0.5, outcome: "No", side: "SELL", proxy_wallet: "0xw3" }), // -3k No
    ].map(shapeTrade);
    expect(flows(t)).toEqual([
      { market: "Will X happen?", slug: "will-x", outcome: "Yes", netUsd: 7000, trades: 3, uniqueWallets: 2, topWallet: "0xw2" },
      { market: "Will X happen?", slug: "will-x", outcome: "No", netUsd: -2000, trades: 2, uniqueWallets: 2, topWallet: "0xw3" },
    ]);
  });
});

describe("market()", () => {
  it("flags whale buying and a large 24h move", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      const body = url.includes("gamma-api")
        ? [rawMarket]
        : { data: [rawTrade({ size: 40000, price: 0.5 }), rawTrade({ size: 100, price: 0.5 })] };
      return new Response(JSON.stringify(body));
    });
    const m = await market("will-x", 5000);
    expect(m!.whaleFlow.largeTrades).toBe(1);
    expect(m!.signal.notes).toEqual(['whales net buying "Yes" ($20,000)', "large 24h move: 15.0 pts"]);
  });

  it("returns null for an unknown slug", async () => {
    vi.stubGlobal("fetch", async () => new Response("[]"));
    await expect(market("nope", 5000)).resolves.toBeNull();
  });

  it("finds a finished market and says who won instead of giving live signals", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      const over = { ...rawMarket, slug: "over", conditionId: "0xover", closed: true, outcomePrices: '["0","1"]', liquidityNum: 0, spread: 0.5 };
      if (url.includes("gamma-api")) return new Response(JSON.stringify(url.includes("closed=true") ? [over] : [])); // as Gamma does
      return new Response(JSON.stringify({ data: [rawTrade({ size: 40000, price: 0.5 })] }));
    });
    const m = (await market("over", 5000))!;
    expect(m).toMatchObject({ status: "closed", winner: "No", whaleFlow: { largeTrades: 1 } });
    expect(m.signal.notes).toEqual(['market is closed: "No" won; prices and whale flow below are history, not a signal']);
  });
});

describe("slugs and polymarket.com links", () => {
  const m = (slug: string, o = {}) => ({ ...rawMarket, slug, conditionId: `0x${slug}`, active: true, closed: false, ...o });
  const events: Record<string, any[]> = {
    single: [m("only")],
    ladder: [m("ladder", { volume24hr: 0 }), m("by-march", { volume24hr: 1 }), m("by-june", { volume24hr: 5 }), m("by-may", { closed: true }), m("person-ab", { active: false })],
    game: [m("game-total", { sportsMarketType: "totals" }), m("a-vs-b", { sportsMarketType: "moneyline" })],
    soccer: ["home", "draw", "away"].map((s) => m(s, { sportsMarketType: "moneyline" })),
    renamed: [m("renamed", { closed: true }), m("new-date")], // named like a market that is over, with another one open
    past: [m("past", { closed: true, sportsMarketType: "moneyline" }), m("past-total", { closed: true })],
    closing: [m("closing-now")], // Gamma's market lists miss a market for a moment while it closes
    huge: [...Array(25).keys()].map((i) => m(`h${i}`)),
  };
  const serve = () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      asked.push(url);
      const q = new URL(url).searchParams, slug = q.get("slug")!;
      if (url.includes("/events?")) return new Response(JSON.stringify(events[slug] ? [{ slug, markets: events[slug] }] : []));
      if (url.includes("/markets?")) return new Response(JSON.stringify(Object.values(events).flat().filter((x) => (!slug || x.slug === slug) && x.slug !== "closing-now" && String(x.closed) === q.get("closed"))));
      return new Response(JSON.stringify({ data: [] }));
    });
    return asked;
  };

  it.each([
    ["by-march", "by-march"],
    ["https://polymarket.com/market/by-march", "by-march"],
    ["https://polymarket.com/event/ladder/by-march?tid=17#comments", "by-march"],
    ["polymarket.com/uk/event/ladder/by-march/", "by-march"],
    ["https://polymarket.com/uk/event/ladder?marketSlug=by-march&outcomeIndex=1", "by-march"],
    ["https://polymarket.com/event/ladder/by-may", "by-may"], // picked, so finished is fine
    ["https://polymarket.com/event/single", "only"],
    ["single", "only"],
    ["https://polymarket.com/sports/nfl/game?outcomeIndex=1", "a-vs-b"], // who wins, not the side bets
    ["https://polymarket.com/esports/cs2/some-cup/game", "a-vs-b"],
    ["https://polymarket.com/event/past", "past"],
    ["https://polymarket.com/event/renamed", "new-date"],
    ["https://polymarket.com/event/closing", "closing-now"],
    ["https://polymarket.com/event/renamed/renamed", "renamed"],
    ["renamed", "renamed"],
    ["https://polymarket.com/sports/nfl/by-march", "by-march"], // not an event after all
  ])("%s is the market %s", async (ref, slug) => {
    serve();
    expect((await market(ref, 5000))?.slug).toBe(slug);
  });

  it("offers the open markets of an event, busiest first, instead of guessing", async () => {
    serve();
    await expect(market("https://polymarket.com/event/ladder", 5000)).rejects
      .toThrow('"ladder" is an event with 3 markets. Ask again with one of their slugs: by-june, by-march, ladder');
    await expect(smartMoney({ minUsd: 10_010, limit: 10, slug: "https://polymarket.com/event/ladder" })).rejects.toBeInstanceOf(SeveralMarkets);
    await expect(market("https://polymarket.com/sports/epl/soccer", 5000)).rejects.toThrow(/3 markets.* home, draw, away$/);
    await expect(market("https://polymarket.com/event/huge", 5000)).rejects.toThrow(/25 markets.* h0, .*h19 and 5 more$/);
  });

  it("finds nothing, rather than some random market, when no slug is left", async () => {
    const asked = serve();
    for (const ref of ["?", " ", "/", "#comments"]) await expect(market(ref, 5000)).resolves.toBeNull();
    expect(asked).toEqual([]);
    await expect(market("https://polymarket.com/", 5000)).resolves.toBeNull();
  });

  it("reports the market itself, not the link it was asked with", async () => {
    serve();
    expect((await smartMoney({ minUsd: 10_011, limit: 10, slug: "https://polymarket.com/event/single" }))!.market).toBe("only");
  });
});

describe("whales()", () => {
  const gamma = (slug: string, yes: number) => ({ ...rawMarket, slug, conditionId: `0x${slug}`, outcomePrices: JSON.stringify([`${yes}`, `${1 - yes}`]) });
  const on = (slug: string, o = {}) => rawTrade({ slug, condition_id: `0x${slug || "combo"}`, size: 40000, ...o });
  // an open market, a finished one, an open one whose result is practically known, and a combo (Polymarket gives those no slug)
  const trades = [on("live"), on("over"), on("known", { price: 0.998 }), on("", { outcome: "" })];
  const serve = (rows = trades) => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify(url.includes("gamma-api") ? [gamma("live", 0.62), gamma("known", 0.998)] : { data: rows }));
    });
    return urls;
  };

  it("covers only open markets, and ranks flows whose outcome is not decided yet", async () => {
    const urls = serve();
    const r = await whales({ minUsd: 10_001, limit: 200 });
    expect(r.trades.map((t) => t.slug)).toEqual(["live", "known"]);
    expect(r.trades[0]).not.toHaveProperty("marketOpen");
    expect(r.topFlows).toEqual([{ market: "Will X happen?", slug: "live", outcome: "Yes", netUsd: 20000, trades: 1, uniqueWallets: 1, topWallet: "0xw1", price: 0.62 }]);
    expect(r).toMatchObject({ count: 2, listed: 2, scan: { trades: 4, onOpenMarkets: 2 } });
    expect(urls.find((u) => u.includes("gamma-api"))).toContain("closed=false");
  });

  it("shortens the list of trades on open markets, not what the flows are made of", async () => {
    serve([on("over"), on("over"), on("live"), on("live", { proxy_wallet: "0xw2" }), on("live", { proxy_wallet: "0xw3" })]);
    const r = await whales({ minUsd: 10_002, limit: 1 });
    expect(r.trades.map((t) => t.slug)).toEqual(["live"]);
    expect(r).toMatchObject({ count: 3, listed: 1, topFlows: [{ netUsd: 60000, uniqueWallets: 3 }] });
    expect(Object.keys(r.trades[0])).toEqual(["wallet", "trader", "side", "outcome", "usd", "price", "time", "market", "slug"]);
  });

  it("covers everything on request and marks what is still open", async () => {
    serve();
    const r = await whales({ minUsd: 10_003, limit: 200, includeClosed: true });
    expect(r.trades.map((t) => [t.slug, t.marketOpen])).toEqual([["live", true], ["over", false], ["known", true], ["", false]]);
    expect(r.topFlows).toHaveLength(4);
    expect(r.topFlows.find((f) => f.slug === "over")).toMatchObject({ price: null, marketOpen: false });
  });

  it("asks about many markets in batches of 50", async () => {
    const urls = serve([...Array(120).keys()].map((i) => on(`m${i}`)));
    await whales({ minUsd: 10_004, limit: 200 });
    const sizes = urls.filter((u) => u.includes("gamma-api")).map((u) => u.split("condition_ids=").length - 1);
    expect(sizes).toEqual([50, 50, 20]);
  });
});

const closed = (pnl: number, i = 0) => ({ realized_pnl: pnl, first_entry_at: 1_000_000 + i, last_event_at: 1_000_000 + i + 86400 * 2, title: `M${i}`, outcome: "Yes" });

describe("trackRecord()", () => {
  it("computes win rate, profit factor and tier", () => {
    const rows = [...Array(15).keys()].map((i) => closed(100, i)).concat([...Array(5).keys()].map((i) => closed(-100, 20 + i)));
    expect(trackRecord(rows)).toMatchObject({
      wins: 15, losses: 5, winRate: 0.75, realizedPnl: 1000, avgWin: 100, avgLoss: -100, profitFactor: 3, medianHoldDays: 2, tier: "sharp",
    });
  });

  it("ignores flat positions in the win rate and needs 20 decided positions to judge", () => {
    const r = trackRecord([closed(50), closed(0), closed(-10)]);
    expect(r).toMatchObject({ wins: 1, losses: 1, winRate: 0.5, tier: "unproven" });
  });

  it("labels a net loser", () => {
    const rows = [...Array(10).keys()].map((i) => closed(50, i)).concat([...Array(10).keys()].map((i) => closed(-100, i)));
    expect(trackRecord(rows).tier).toBe("losing");
  });

  it("handles a wallet with no history", () => {
    expect(trackRecord([])).toMatchObject({ winRate: null, profitFactor: 0, tier: "unproven" });
  });
});

const W = "0x00000000000000000000000000000000000000a1";

const unredeemed = (pnl: number, i = 0) => ({ ...closed(0, i), realized_pnl: 0, total_pnl: pnl, status: "REDEEMABLE", redeemable: true });

describe("settledPositions()", () => {
  const serve = (won: any, lost: any) => vi.stubGlobal("fetch", async (url: string) =>
    new Response(JSON.stringify(url.includes("status=CLOSED") ? won : lost)));

  it("counts losing positions that were never redeemed", async () => {
    serve({ data: [...Array(20).keys()].map((i) => closed(100, i)) }, { data: [...Array(20).keys()].map((i) => unredeemed(-150, i)) });
    const r = trackRecord(await settledPositions("0xbias1"));
    expect(r).toMatchObject({ settledPositions: 40, winRate: 0.5, realizedPnl: -1000, medianHoldDays: 2, tier: "losing" });
  });

  it("keeps only the period both lists cover when one is cut off", async () => {
    const at = (p: any, entry: number, event: number) => ({ ...p, first_entry_at: entry, last_event_at: event });
    serve(
      // more closed positions exist before t=100; the second one was entered before that
      { data: [at(closed(10), 150, 200), at(closed(20), 50, 100)], pagination: { has_more: true } },
      { data: [at(unredeemed(-5), 120, 130), at(unredeemed(-7), 10, 20)], pagination: { has_more: false } },
    );
    expect((await settledPositions("0xbias2")).map((p) => p.realized_pnl)).toEqual([10, -5]);
  });
});

describe("trader()", () => {
  it("rejects malformed wallets without calling upstream", async () => {
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    await expect(trader("nope")).resolves.toBeNull();
    expect(f).not.toHaveBeenCalled();
  });

  it("asks for recent (not best) closed positions and drops auto-generated names", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      if (url.includes("status=CLOSED")) return new Response(JSON.stringify({ data: [closed(10), closed(-5)] }));
      if (url.includes("status=REDEEMABLE")) return new Response(JSON.stringify({ data: [unredeemed(-40)] }));
      if (url.includes("status=OPEN")) return new Response(JSON.stringify({ data: [
        { title: "Live", current_value: 100, unrealized_pnl: 5, redeemable: false }, { title: "Lost", current_value: 0, unrealized_pnl: -40, redeemable: true },
      ] }));
      if (url.includes("/value")) return new Response(JSON.stringify({ data: { value: 100 } }));
      if (url.includes("/trades")) return new Response(JSON.stringify({ data: [rawTrade({ name: `${W}-1759935795465`, pseudonym: "Rosy-Trinket" })] }));
      return new Response(JSON.stringify({ data: [] }));
    });
    const t = await trader(W.toUpperCase().replace("0X", "0x"));
    expect(urls.find((u) => u.includes("status=CLOSED"))).toContain("sort_by=TIMESTAMP");
    expect(t).toMatchObject({ wallet: W, name: "Rosy-Trinket", record: { wins: 1, losses: 2, realizedPnl: -35 }, openBook: { valueUsd: 100, positions: 1, unrealizedPnl: 5 }, worstTrade: { realizedPnl: -40 } });
  });
});

describe("topTraders() and smartMoney()", () => {
  const winners = { data: [...Array(20).keys()].map((i) => closed(100, i)) };
  const none = { data: [] };

  it("enriches the leaderboard with each trader's record", async () => {
    vi.stubGlobal("fetch", async (url: string) =>
      new Response(JSON.stringify(url.includes("leaderboard")
        ? { data: [{ rank: 1, user_id: W, user_name: "alice", pnl: 1000.4, volume: 5000 }] }
        : url.includes("status=CLOSED") ? winners : none)));
    const r = await topTraders({ period: "week", category: "politics", sortBy: "pnl", limit: 1 });
    expect(r.items[0]).toMatchObject({ rank: 1, name: "alice", pnl: 1000, record: { tier: "sharp", winRate: 1 } });
  });

  /** Trades on the open market will-x unless they say otherwise; `positions` answers the wallet lookups. */
  const serve = (trades: any[], positions: (url: string) => Response, markets: (url: string) => any[] = () => [rawMarket]) => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.includes("gamma-api")) return new Response(JSON.stringify(markets(url)));
      if (url.includes("/trades")) return new Response(JSON.stringify({ data: trades }));
      asked.push(new URL(url).searchParams.get("user")!);
      return positions(url);
    });
    return asked;
  };
  const ok = (url: string) => new Response(JSON.stringify(url.includes("status=CLOSED") ? winners : none));

  it("counts only proven traders in smart flow", async () => {
    serve([rawTrade({ proxy_wallet: "0xsharp", size: 40000 }), rawTrade({ proxy_wallet: "0xnew", size: 40000, outcome: "No" })],
      (url) => (url.includes("0xsharp") ? ok(url) : new Response(JSON.stringify(none))));
    const r = (await smartMoney({ minUsd: 10000, limit: 10 }))!;
    expect(r.smartTrades).toBe(1);
    expect(r.smartFlows).toEqual([expect.objectContaining({ outcome: "Yes", netUsd: 20000, price: 0.62 })]);
    expect(r.allFlows).toHaveLength(2);
    expect(r.tiers).toEqual({ sharp: 1, unproven: 1 });
  });

  it("judges every trade it found, however few it lists", async () => {
    serve([rawTrade({ proxy_wallet: "0xs1", size: 40000 }), rawTrade({ proxy_wallet: "0xs2", size: 60000 })], ok);
    const r = (await smartMoney({ minUsd: 10_012, limit: 1 }))!;
    expect(r).toMatchObject({ count: 2, smartTrades: 2, listed: 1, tiers: { sharp: 2 }, smartFlows: [{ netUsd: 50000, topWallet: "0xs2" }] });
    expect(r.trades).toEqual([expect.objectContaining({ wallet: "0xs1", traderTier: "sharp" })]);
  });

  it("does not look up traders who are only on finished markets, nor the same trader twice", async () => {
    const trades = [rawTrade({ proxy_wallet: "0xlive1" }), rawTrade({ proxy_wallet: "0xover1", slug: "over", condition_id: "0xover" })];
    const asked = serve(trades, ok);
    await smartMoney({ minUsd: 10_005, limit: 10 });
    expect(asked).toEqual(["0xlive1", "0xlive1"]); // closed and unredeemed positions
    await smartMoney({ minUsd: 10_006, limit: 10 }); // another report a moment later
    expect(asked).toHaveLength(2);
  });

  it("covers one finished market when asked for it by name", async () => {
    const over = { ...rawMarket, slug: "over-2", conditionId: "0xover2", closed: true, outcomePrices: '["1","0"]' };
    serve([rawTrade({ proxy_wallet: "0xlive2", slug: "over-2" })], ok, (url) => (url.includes("closed=true") ? [over] : []));
    const r = (await smartMoney({ minUsd: 10_007, limit: 10, slug: "over-2" }))!;
    expect(r).toMatchObject({ marketStatus: "closed", count: 1, smartFlows: [{ outcome: "Yes", price: 1 }] });
  });

  it("fails, so that nobody is charged, when Polymarket refuses the trader lookups", async () => {
    const crowd = (id: string, n: number) => [...Array(n).keys()].map((i) => rawTrade({ proxy_wallet: `0x${id}${i}` }));
    const refused = () => new Response("", { status: 429 });
    const asked = serve(crowd("a", 40), refused);
    await expect(smartMoney({ minUsd: 10_008, limit: 200 })).rejects.toThrow(/trader lookups are failing/);
    expect(asked).toHaveLength(40); // two requests for each of the first 20 wallets, then it gives up instead of asking about all 40
    // two failures out of 20 are tolerated and shown as unknown
    serve(crowd("b", 20), (url) => (/user=0xb[01]&/.test(url) ? refused() : ok(url)));
    expect((await smartMoney({ minUsd: 10_009, limit: 200 }))!.tiers).toEqual({ unknown: 2, sharp: 18 });
  });
});
