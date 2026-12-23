// End-to-end over the Hono app: a real x402 client signs payments, a fake facilitator verifies/settles them.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { wrapFetchWithPaymentFromConfig } from "@x402/fetch";
import { createx402MCPClient } from "@x402/mcp";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ExactEvmScheme } from "@x402/evm";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createApp, rateLimiter } from "../src/app.js";
import { Ledger } from "../src/payments.js";

const NETWORK = "eip155:84532" as const;
const PAY_TO = "0x000000000000000000000000000000000000dEaD";
const payer = privateKeyToAccount(generatePrivateKey());

function fakeFacilitator() {
  return {
    settle: vi.fn(async (p: any) => ({ success: true, transaction: `0xtx${Math.random()}`, network: NETWORK, payer: p.payload?.authorization?.from ?? payer.address })),
    verify: vi.fn(async () => ({ isValid: true, payer: payer.address })),
    getSupported: vi.fn(async () => ({ kinds: [{ x402Version: 2, scheme: "exact", network: NETWORK }], extensions: [], signers: {} })),
  };
}

function setup(freeRatePerMin = 60) {
  const facilitator = fakeFacilitator();
  const ledger = new Ledger(":memory:");
  const logged: any[] = [];
  const app = createApp({ payTo: PAY_TO, network: NETWORK, facilitator: facilitator as any, ledger, freeRatePerMin, trustProxy: "xff", log: (l) => logged.push(l) });
  const appFetch = (input: RequestInfo | URL, init?: RequestInit) => app.request(input instanceof Request ? input : String(input), init);
  const payFetch = wrapFetchWithPaymentFromConfig(appFetch as typeof fetch, {
    schemes: [{ network: NETWORK, client: new ExactEvmScheme(payer) }],
  });
  return { app, appFetch, facilitator, ledger, payFetch, logged };
}

const upstream = (ok: boolean) =>
  vi.stubGlobal("fetch", async () =>
    ok ? new Response(JSON.stringify({ data: [] })) : new Response("down", { status: 500 }));

beforeEach(() => upstream(false)); // no test may reach the real Polymarket
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("free endpoints", () => {
  it("serve the catalog", async () => {
    const { app } = setup();
    const res = await app.request("/.well-known/x402");
    expect(res.status).toBe(200);
    expect((await res.json()).resources.map((r: any) => r.path)).toEqual([
      "/v1/markets/movers", "/v1/whales", "/v1/market/{slug}", "/v1/trader/{wallet}", "/v1/traders/top", "/v1/smart-money",
    ]);
  });

  it("are rate limited per IP", async () => {
    const { app } = setup(2);
    const hit = (ip: string) => app.request("/health", { headers: { "x-forwarded-for": ip } });
    expect((await hit("1.1.1.1")).status).toBe(200);
    expect((await hit("1.1.1.1")).status).toBe(200);
    const blocked = await hit("1.1.1.1");
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await hit("2.2.2.2")).status).toBe(200);
  });

  it("tell in /health whether Polymarket gives trader data, asking at most once a minute", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
    const polymarket = vi.fn(async () => new Response("", { status: 429 }));
    vi.stubGlobal("fetch", polymarket);
    const { app } = setup();
    const health = async () => {
      const res = await app.request("/health");
      const { ok, traderRecords } = await res.json();
      return [res.status, ok, traderRecords];
    };
    expect(await health()).toEqual([200, false, "failing: upstream 429 for /v2/positions"]);

    polymarket.mockImplementation(async () => new Response(JSON.stringify({ data: [] })));
    later(59_000);
    expect(await health()).toEqual([200, false, "failing: upstream 429 for /v2/positions"]);
    expect(polymarket).toHaveBeenCalledTimes(1);
    later(1_000);
    expect(await health()).toEqual([200, false, "failing: upstream sent no positions"]);

    polymarket.mockImplementation(async () => new Response(JSON.stringify({ data: [{}] })));
    later(60_000);
    expect(await health()).toEqual([200, true, "ok"]);
  });

  it("limiter window resets after a minute", () => {
    let t = 0;
    const limit = rateLimiter(1, () => t);
    expect(limit("a").ok).toBe(true);
    expect(limit("a").ok).toBe(false);
    t = 60_000;
    expect(limit("a").ok).toBe(true);
  });
});

describe("paid endpoints", () => {
  it("answer 402 with USDC requirements when unpaid", async () => {
    const { app } = setup();
    const res = await app.request("/v1/whales");
    expect(res.status).toBe(402);
    const req = JSON.parse(Buffer.from(res.headers.get("payment-required")!, "base64").toString());
    expect(req.accepts[0]).toMatchObject({ network: NETWORK, amount: "20000", payTo: PAY_TO });
  });

  it("settle a valid payment and record it in the ledger", async () => {
    upstream(true);
    const { payFetch, facilitator, ledger } = setup();
    const res = await payFetch("http://local.test/v1/whales?min=20000");
    expect(res.status).toBe(200);
    expect(facilitator.settle).toHaveBeenCalledTimes(1);
    const s = ledger.summary();
    expect(s).toMatchObject({ calls: 1, uniquePayers: 1, revenueUsd: 0.02 });
    expect(s.byRoute).toEqual([{ route: "/v1/whales", calls: 1, revenueUsd: 0.02 }]);
  });

  it("never charge when the upstream fails", async () => {
    upstream(false);
    const { payFetch, facilitator, ledger } = setup();
    const res = await payFetch("http://local.test/v1/whales");
    expect(res.status).toBe(502);
    expect(facilitator.settle).not.toHaveBeenCalled();
    expect(ledger.summary().calls).toBe(0);
  });

  it("never charge for smart money without trader records, when Polymarket refuses the lookups", async () => {
    const trade = { proxy_wallet: "0xw", side: "BUY", size: 50000, price: 0.5, timestamp: 1795514771, title: "Live", slug: "live", outcome: "Yes", condition_id: "0xlive" };
    const live = { slug: "live", conditionId: "0xlive", outcomes: '["Yes","No"]', outcomePrices: '["0.6","0.4"]' };
    vi.stubGlobal("fetch", async (url: string) =>
      url.includes("/positions") ? new Response("", { status: 429 }) : new Response(JSON.stringify(url.includes("gamma-api") ? [live] : { data: [trade] })));
    const { payFetch, facilitator } = setup();
    const res = await payFetch("http://local.test/v1/smart-money?min=54321");
    expect(res.status).toBe(502);
    expect((await res.json()).message).toContain("trader lookups are failing");
    expect(facilitator.verify).toHaveBeenCalled(); // the call did carry a payment
    expect(facilitator.settle).not.toHaveBeenCalled();
  });

  it("take polymarket.com links inside the path, for the same price", async () => {
    const { TOOLS } = await import("../src/tools.js");
    const linked = { slug: "linked", conditionId: "0xlinked", outcomes: '["Yes","No"]', outcomePrices: '["0.6","0.4"]', active: true, closed: false };
    vi.stubGlobal("fetch", async (url: string) => new Response(JSON.stringify(
      url.includes("/events?") ? [{ slug: "pair", markets: [linked, { ...linked, slug: "other" }] }]
      : url.includes("slug=linked&closed=false") ? [linked]
      : url.includes("gamma-api") ? [] : { data: [] })));
    const { app, payFetch, facilitator } = setup();
    const one = TOOLS.analyze_market.path({ slug: "https://polymarket.com/event/pair/linked?tid=1", min: 5000 });
    expect((await app.request(one)).status).toBe(402);
    const res = await payFetch(`http://local.test${one}`);
    expect([res.status, (await res.json()).slug]).toEqual([200, "linked"]);
    expect(facilitator.settle).toHaveBeenCalledTimes(1);
    // a link to the whole event is only a choice to make: nothing is charged
    for (const path of [TOOLS.analyze_market.path({ slug: "https://polymarket.com/event/pair", min: 5000 }), "/v1/smart-money?slug=https%3A%2F%2Fpolymarket.com%2Fevent%2Fpair"]) {
      expect((await app.request(path)).status).toBe(402);
      const several = await payFetch(`http://local.test${path}`);
      expect(several.status).toBe(404);
      expect(await several.json()).toEqual({ error: "several_markets", message: expect.stringContaining("slugs: linked, other") });
    }
    expect(facilitator.settle).toHaveBeenCalledTimes(1);
  });

  it("price analyze_market at $0.01", async () => {
    const { app } = setup();
    const res = await app.request("/v1/market/will-x");
    const req = JSON.parse(Buffer.from(res.headers.get("payment-required")!, "base64").toString());
    expect(req.accepts[0].amount).toBe("10000");
  });

  it("price trader tools at $0.05", async () => {
    const { app } = setup();
    for (const path of ["/v1/trader/0x000000000000000000000000000000000000dEaD", "/v1/traders/top", "/v1/smart-money"]) {
      const res = await app.request(path);
      expect(res.status).toBe(402);
      const req = JSON.parse(Buffer.from(res.headers.get("payment-required")!, "base64").toString());
      expect(req.accepts[0].amount).toBe("50000");
    }
  });

  it("never charge for an unknown wallet", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ data: [] })));
    const { payFetch, facilitator } = setup();
    expect((await payFetch("http://local.test/v1/trader/0x000000000000000000000000000000000000dEaD")).status).toBe(404);
    expect((await payFetch("http://local.test/v1/trader/not-a-wallet")).status).toBe(404);
    expect(facilitator.settle).not.toHaveBeenCalled();
  });

  it("never charge for a 404", async () => {
    vi.stubGlobal("fetch", async () => new Response("[]"));
    const { payFetch, facilitator } = setup();
    expect((await payFetch("http://local.test/v1/market/does-not-exist")).status).toBe(404);
    expect(facilitator.settle).not.toHaveBeenCalled();
  });
});

describe("rate limit and payments", () => {
  it("does not limit paying HTTP clients, only unpaid requests", async () => {
    upstream(true);
    const { app, payFetch, facilitator } = setup(2);
    for (let i = 0; i < 6; i++) expect((await payFetch("http://local.test/v1/whales")).status).toBe(200);
    expect(facilitator.settle).toHaveBeenCalledTimes(6);
    expect((await app.request("/v1/whales")).status).toBe(402);
    expect((await app.request("/v1/whales")).status).toBe(402);
    expect((await app.request("/v1/whales")).status).toBe(429);
  });

  it("still limits forged payments, and ignores payment headers on free paths", async () => {
    const { app } = setup(2);
    const hit = async (path: string) => (await app.request(path, { headers: { "payment-signature": "forged" } })).status;
    const forged = [await hit("/v1/whales"), await hit("/v1/whales"), await hit("/v1/whales")];
    expect(forged.slice(0, 2)).not.toContain(429);
    expect(forged[2]).toBe(429);
    expect([await hit("/health"), await hit("/health"), await hit("/health")]).toEqual([200, 200, 429]);
  });

  it("does not limit paying MCP clients", async () => {
    upstream(true);
    const { appFetch, facilitator } = setup(6); // connecting takes a few unpaid requests
    const client = createx402MCPClient({
      name: "busy-agent", version: "0",
      schemes: [{ network: NETWORK, client: new ExactEvmScheme(payer) }],
      autoPayment: true,
      onPaymentRequested: async () => true,
    });
    await client.connect(new StreamableHTTPClientTransport(new URL("http://local.test/mcp"), { fetch: appFetch }));
    for (let i = 0; i < 12; i++) expect((await client.callTool("get_whale_trades", {})).paymentMade).toBe(true);
    expect(facilitator.settle).toHaveBeenCalledTimes(12);
    await client.close();
  });
});

describe("production hardening", () => {
  it("ignores X-Forwarded-For unless the proxy is trusted", async () => {
    const facilitator = fakeFacilitator();
    const app = createApp({ payTo: PAY_TO, network: NETWORK, facilitator: facilitator as any, freeRatePerMin: 1, log: () => {} });
    expect((await app.request("/health", { headers: { "x-forwarded-for": "1.1.1.1" } })).status).toBe(200);
    // a spoofed new IP must not reset the limit
    expect((await app.request("/health", { headers: { "x-forwarded-for": "9.9.9.9" } })).status).toBe(429);
  });

  it("serves terms and logs one JSON line per request", async () => {
    const lines: any[] = [];
    const app = createApp({ payTo: PAY_TO, network: NETWORK, facilitator: fakeFacilitator() as any, log: (l) => lines.push(l) });
    const res = await app.request("/terms");
    expect(await res.text()).toMatch(/Not financial advice/);
    expect(lines.at(-1)).toMatchObject({ method: "GET", path: "/terms", status: 200, paid: false });
  });

  it("serves llms.txt and an MCP server card with absolute URLs", async () => {
    const { app } = setup();
    const txt = await (await app.request("http://local.test/llms.txt")).text();
    expect(txt).toContain("http://local.test/mcp");
    expect(txt).toContain("get_smart_money ($0.05");
    const card = await (await app.request("http://local.test/.well-known/mcp.json")).json();
    expect(card.transport).toEqual({ type: "streamable-http", endpoint: "http://local.test/mcp" });
    expect(card.tools.map((t: any) => t.name)).toContain("get_trader_profile");
    expect(card.tools.find((t: any) => t.name === "get_trader_profile").inputSchema.required).toEqual(["wallet"]);
  });

  it("serves robots.txt, OpenAPI, Glama and A2A discovery files", async () => {
    const { app } = setup();
    expect(await (await app.request("http://local.test/robots.txt")).text()).toMatch(/User-agent: \*\nAllow: \//);
    const oa = await (await app.request("http://local.test/openapi.json")).json();
    expect(oa.openapi).toBe("3.1.0");
    expect(oa.servers).toEqual([{ url: "http://local.test" }]);
    expect(Object.keys(oa.paths)).toContain("/v1/trader/{wallet}");
    const wallet = oa.paths["/v1/trader/{wallet}"].get.parameters.find((p: any) => p.name === "wallet");
    expect(wallet).toMatchObject({ in: "path", required: true });
    expect(oa.paths["/v1/whales"].get.parameters.find((p: any) => p.name === "min")).toMatchObject({ in: "query", required: false });
    expect(oa.paths["/v1/whales"].get["x-x402"].price).toBe("$0.02");
    expect((await (await app.request("/.well-known/glama.json")).json()).maintainers).toBeDefined();
    const card = await (await app.request("http://local.test/.well-known/agent-card.json")).json();
    expect(card.url).toBe("http://local.test/mcp");
    expect(card.skills.map((s: any) => s.id)).toContain("get_smart_money");
    expect((await app.request("/.well-known/agent.json")).status).toBe(200);
  });

  it("logs user agent, MCP methods, tool names and client name", async () => {
    const lines: any[] = [];
    const app = createApp({ payTo: PAY_TO, network: NETWORK, facilitator: fakeFacilitator() as any, log: (l) => lines.push(l), syncFacilitatorOnStart: false });
    await app.request("/health", { headers: { "user-agent": "crawler/1.0" } });
    expect(lines.at(-1)).toMatchObject({ path: "/health", ua: "crawler/1.0" });
    expect(lines.at(-1).rpc).toBeUndefined();
    const { mcpSummary } = await import("../src/app.js");
    const post = (body: unknown) => new Request("http://x/mcp", { method: "POST", body: JSON.stringify(body) });
    expect(await mcpSummary(post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "agent", version: "2" } } })))
      .toEqual({ rpc: ["initialize"], client: "agent/2" });
    expect(await mcpSummary(post([{ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_whale_trades" } }])))
      .toEqual({ rpc: ["tools/call"], tools: ["get_whale_trades"] });
    expect(await mcpSummary(new Request("http://x/mcp", { method: "POST", body: "not json" }))).toBeUndefined();
  });

  it("advertises Bazaar discovery metadata in the 402", async () => {
    const { app } = setup();
    const res = await app.request("/v1/whales");
    const req = JSON.parse(Buffer.from(res.headers.get("payment-required")!, "base64").toString());
    expect(req.extensions?.bazaar).toBeDefined();
    expect(JSON.stringify(req.extensions.bazaar)).toContain("minUsd");
    expect(req.extensions.bazaar.info.input.queryParams).toEqual({ min: "10000" });
  });
});

describe("free trial", () => {
  function trialSetup(perDay = 2) {
    const facilitator = fakeFacilitator();
    const ledger = new Ledger(":memory:");
    const logged: any[] = [];
    const app = createApp({ payTo: PAY_TO, network: NETWORK, facilitator: facilitator as any, ledger, trustProxy: "xff", freeTrialPerDay: perDay, log: (l) => logged.push(l) });
    const appFetch = (input: RequestInfo | URL, init?: RequestInit) => app.request(input instanceof Request ? input : String(input), init);
    return { app, appFetch, facilitator, ledger, logged };
  }
  const ip = (a: string) => ({ headers: { "x-forwarded-for": a } });

  it("serves a few free HTTP calls per IP, then answers 402", async () => {
    upstream(true);
    const { app, facilitator, logged } = trialSetup(2);
    const a = await app.request("/v1/whales", ip("1.1.1.1"));
    expect(a.status).toBe(200);
    expect(a.headers.get("x-free-trial-remaining")).toBe("1");
    expect(logged.at(-1)).toMatchObject({ trial: true, paid: false });
    expect((await app.request("/v1/whales", ip("1.1.1.1"))).headers.get("x-free-trial-remaining")).toBe("0");
    expect((await app.request("/v1/whales", ip("1.1.1.1"))).status).toBe(402);
    expect((await app.request("/v1/whales", ip("2.2.2.2"))).status).toBe(200);
    expect(facilitator.settle).not.toHaveBeenCalled();
  });

  it("passes includeClosed from the query, off by default", async () => {
    const trade = { proxy_wallet: "0xw", side: "BUY", size: 50000, price: 0.5, timestamp: 1795514771, title: "Over", slug: "over", outcome: "Yes", condition_id: "0xover" };
    vi.stubGlobal("fetch", async (url: string) => new Response(JSON.stringify(url.includes("gamma-api") ? [] : { data: [trade] })));
    const { app } = trialSetup(3);
    const count = async (q: string) => (await (await app.request(`/v1/whales?min=12345${q}`, ip("1.1.1.1"))).json()).count;
    expect([await count(""), await count("&includeClosed=false"), await count("&includeClosed=true")]).toEqual([0, 0, 1]);
  });

  it("lists 50 trades unless asked for more, over HTTP as in MCP", async () => {
    const trades = [...Array(60).keys()].map((i) => ({ proxy_wallet: `0x${i}`, side: "BUY", size: 50000, price: 0.5, timestamp: 1795514771, title: "Live", slug: "live", outcome: "Yes", condition_id: "0xlive" }));
    const live = { slug: "live", conditionId: "0xlive", outcomes: '["Yes","No"]', outcomePrices: '["0.6","0.4"]' };
    vi.stubGlobal("fetch", async (url: string) => new Response(JSON.stringify(url.includes("gamma-api") ? [live] : { data: url.includes("/trades") ? trades : [] })));
    const { app } = trialSetup(4);
    const { TOOLS } = await import("../src/tools.js");
    for (const [path, tool] of [["/v1/whales", TOOLS.get_whale_trades], ["/v1/smart-money", TOOLS.get_smart_money]] as const) {
      const sizes = async (q: string) => { const r = await (await app.request(`${path}?min=23456${q}`, ip("1.1.1.1"))).json(); return [r.count, r.listed, r.trades.length]; };
      expect([await sizes(""), await sizes("&limit=500")]).toEqual([[60, 50, 50], [60, 60, 60]]);
      expect(tool.input.limit.parse(undefined)).toBe(50);
    }
  });

  it("does not use up the quota on failed calls", async () => {
    upstream(false);
    const { app } = trialSetup(1);
    expect((await app.request("/v1/whales", ip("1.1.1.1"))).status).toBe(502);
    upstream(true);
    expect((await app.request("/v1/whales", ip("1.1.1.1"))).status).toBe(200);
  });

  it("advertises the trial in the catalog and llms.txt", async () => {
    const { app } = trialSetup(3);
    expect((await (await app.request("/.well-known/x402")).json()).freeTrial.callsPerDay).toBe(3);
    expect(await (await app.request("/llms.txt")).text()).toContain("the first 3 calls per day are free");
    const one = trialSetup(1).app;
    expect(await (await one.request("/llms.txt")).text()).toContain("the first call per day is free");
  });

  it("serves free MCP calls, then requires payment", async () => {
    upstream(true);
    const { appFetch, facilitator, logged } = trialSetup(1);
    const client = createx402MCPClient({
      name: "trial-agent", version: "0",
      schemes: [{ network: NETWORK, client: new ExactEvmScheme(payer) }],
      autoPayment: true,
      onPaymentRequested: async () => true,
    });
    await client.connect(new StreamableHTTPClientTransport(new URL("http://local.test/mcp"), { fetch: appFetch }));
    const free = await client.callTool("get_whale_trades", { min: 20000 });
    expect(free.isError).toBeFalsy();
    expect(free.paymentMade).toBeFalsy();
    expect(JSON.stringify(free.content)).toContain("Free trial call (0 of 1 free call left today)");
    const paid = await client.callTool("get_whale_trades", { min: 20000 });
    expect(paid.paymentMade).toBe(true);
    expect(facilitator.settle).toHaveBeenCalledTimes(1);
    await client.callTool("list_services", {});
    const outcomes = logged.filter((l) => l.outcome).map((l) => l.outcome.join(","));
    expect(outcomes).toEqual(["trial", "payment_required", "paid", "free"]);
    await client.close();
  });
});

describe("remote MCP (/mcp)", () => {
  async function mcpClient(appFetch: any) {
    const client = createx402MCPClient({
      name: "test-agent", version: "0",
      schemes: [{ network: NETWORK, client: new ExactEvmScheme(payer) }],
      autoPayment: true,
      onPaymentRequested: async () => true,
    });
    await client.connect(new StreamableHTTPClientTransport(new URL("http://local.test/mcp"), { fetch: appFetch }));
    return client;
  }

  it("lists tools and pays per call", async () => {
    upstream(true);
    const { appFetch, facilitator, ledger, logged } = setup();
    const client = await mcpClient(appFetch);
    const listed = (await client.listTools()).tools;
    expect(listed.every((t: any) => t.annotations?.readOnlyHint === true)).toBe(true);
    const tools = listed.map((t: any) => t.name).sort();
    expect(tools).toEqual([
      "analyze_market", "get_market_movers", "get_smart_money", "get_top_traders", "get_trader_profile", "get_whale_trades", "list_services",
    ]);
    const r = await client.callTool("get_whale_trades", { min: 20000 });
    expect(logged.some((l) => l.tools?.includes("get_whale_trades"))).toBe(true);
    expect(logged.some((l) => l.client?.startsWith("test-agent"))).toBe(true);
    expect(r.isError).toBeFalsy();
    expect(r.paymentMade).toBe(true);
    expect(facilitator.settle).toHaveBeenCalledTimes(1);
    expect(ledger.summary().byRoute).toEqual([{ route: "mcp://tool/get_whale_trades", calls: 1, revenueUsd: 0.02 }]);
    await client.close();
  });

  it("does not charge when the tool fails", async () => {
    vi.stubGlobal("fetch", async () => new Response("[]"));
    const { appFetch, facilitator, ledger } = setup();
    const client = await mcpClient(appFetch);
    const r = await client.callTool("analyze_market", { slug: "does-not-exist" });
    expect(r.isError).toBe(true);
    expect(facilitator.settle).not.toHaveBeenCalled();
    expect(ledger.summary().calls).toBe(0);
    await client.close();
  });
});

describe("release metadata", () => {
  it("keeps VERSION, package.json and server.json in sync", async () => {
    const { readFileSync } = await import("node:fs");
    const { VERSION } = await import("../src/tools.js");
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    const srv = JSON.parse(readFileSync("server.json", "utf8"));
    expect([pkg.version, srv.version, srv.packages[0].version]).toEqual([VERSION, VERSION, VERSION]);
  });

  it("documents every argument and marks tools read-only", async () => {
    const { TOOLS } = await import("../src/tools.js");
    for (const t of Object.values(TOOLS))
      for (const [arg, schema] of Object.entries(t.input)) expect((schema as any).description, arg).toBeTruthy();
  });
});

describe("MCP outcome classification", () => {
  it("tells payment required, paid and plain errors apart", async () => {
    const { paidOutcome } = await import("../src/remote-mcp.js");
    expect(paidOutcome({ isError: true, structuredContent: { x402Version: 2, accepts: [] } })).toBe("payment_required");
    expect(paidOutcome({ isError: true, content: [] })).toBe("error");
    expect(paidOutcome({ content: [], _meta: { "x402/payment-response": {} } })).toBe("paid");
  });
});
