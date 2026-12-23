import { Hono, type Context } from "hono";
import { getConnInfo } from "@hono/node-server/conninfo";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import type { FacilitatorClient } from "@x402/core/server";
import { bazaarResourceServerExtension, declareDiscoveryExtension } from "@x402/extensions/bazaar";
import * as pm from "./polymarket.js";
import { TtlCache } from "./http.js";
import type { Ledger } from "./payments.js";
import { TOOLS } from "./tools.js";
import { remoteMcp, type McpOutcome } from "./remote-mcp.js";
import { TERMS } from "./terms.js";
import { freeTrial, TRIAL_HEADER } from "./trial.js";
import { agentCard, glamaJson, llmsTxt, openApi, robotsTxt, serverCard } from "./discovery.js";

export type AppOptions = {
  payTo: string;
  network: `${string}:${string}`;
  facilitator: FacilitatorClient;
  paymentsOff?: boolean; // local dev only
  ledger?: Ledger;
  freeRatePerMin?: number; // per-IP limit; settled payments do not count
  trustProxy?: "none" | "xff" | "fly"; // where the client IP comes from
  syncFacilitatorOnStart?: boolean;
  freeTrialPerDay?: number; // free paid-tool calls per client IP per UTC day (0 = off)
  log?: (line: Record<string, unknown>) => void;
};

const SERVICE = { serviceName: "onchain-signals", tags: ["polymarket", "prediction-markets", "polymarket-traders", "win-rate", "smart-money", "whales", "leaderboard", "crypto", "analytics", "mcp"] };

// What the HTTP API sells, derived from the shared tool definitions.
export const CATALOG = Object.fromEntries(
  Object.values(TOOLS).map((t) => [
    t.route,
    {
      price: t.price,
      description: t.description,
      query: Object.fromEntries(
        Object.entries(t.input).filter(([k]) => !t.route.includes(`:${k}`)).map(([k, z]) => [k, (z as any).description ?? ""]),
      ),
    },
  ]),
);

/** Fixed-window per-key limiter, in memory (fine for one instance). */
export function rateLimiter(perMin: number, now = () => Date.now()) {
  const hits = new Map<string, { start: number; n: number }>();
  const check = (key: string) => {
    const t = now();
    const h = hits.get(key);
    if (!h || t - h.start >= 60_000) {
      hits.set(key, { start: t, n: 1 });
      if (hits.size > 10_000) hits.delete(hits.keys().next().value!);
      return { ok: true, retryAfter: 0 };
    }
    h.n++;
    return h.n <= perMin ? { ok: true, retryAfter: 0 } : { ok: false, retryAfter: Math.ceil((h.start + 60_000 - t) / 1000) };
  };
  /** Give one hit back, so it does not count towards the limit. */
  const refund = (key: string) => {
    const h = hits.get(key);
    if (h && h.n > 0) h.n--;
  };
  return Object.assign(check, { refund });
}

/** Client IP. Proxy headers are trusted only when configured, otherwise anyone could spoof them. */
export function clientIp(c: Context, trust: AppOptions["trustProxy"] = "none") {
  if (trust === "fly") {
    const ip = c.req.header("fly-client-ip");
    if (ip) return ip;
  }
  if (trust === "xff") {
    const ip = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
    if (ip) return ip;
  }
  try {
    return getConnInfo(c).remote.address ?? "unknown";
  } catch {
    return "unknown";
  }
}

/** JSON-RPC methods, tool names and client name of an MCP POST, read from a clone so the handler still gets the body. */
export async function mcpSummary(req: Request): Promise<{ rpc?: string[]; tools?: string[]; client?: string; payment?: true } | undefined> {
  if (Number(req.headers.get("content-length") ?? 0) > 64_000) return undefined;
  try {
    const body = await req.clone().json();
    const msgs = (Array.isArray(body) ? body : [body]).filter((m) => m && typeof m === "object");
    const rpc = msgs.map((m) => String(m.method ?? "response")).slice(0, 10);
    const tools = msgs.filter((m) => m.method === "tools/call").map((m) => String(m.params?.name ?? "?").slice(0, 64));
    const payment = msgs.some((m) => m.method === "tools/call" && m.params?._meta?.["x402/payment"]);
    const ci = msgs.find((m) => m.method === "initialize")?.params?.clientInfo;
    return {
      rpc,
      ...(tools.length ? { tools } : {}),
      ...(payment ? { payment } : {}),
      ...(ci?.name ? { client: `${String(ci.name).slice(0, 64)}${ci.version ? `/${String(ci.version).slice(0, 32)}` : ""}` } : {}),
    };
  } catch {
    return undefined;
  }
}

const clamp = (v: string | undefined, def: number, lo: number, hi: number) => {
  const n = Number(v ?? def);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def;
};

const flag = (v: string | undefined) => v === "true" || v === "1";

export function createApp(o: AppOptions) {
  const app = new Hono();
  const log = o.log ?? ((l) => console.log(JSON.stringify(l)));
  const trial = o.freeTrialPerDay ? freeTrial(o.freeTrialPerDay) : undefined;
  const mcpOutcomes = new WeakMap<Request, McpOutcome[]>(); // filled by /mcp, read by the request log and the rate limiter
  const mcpPayments = new WeakSet<Request>(); // /mcp requests whose tool call carries a payment
  const httpPayment = (c: Context) => Boolean(c.req.header("payment-signature") || c.req.header("x-payment"));
  const paidPath = (p: string) => p.startsWith("/v1/");

  // One JSON line per request: enough for uptime/error/revenue monitoring from logs.
  // For /mcp it also records the JSON-RPC methods, called tools and client name, so real agents can be told apart from crawlers.
  app.use(async (c, next) => {
    const t0 = performance.now();
    const rpc = c.req.method === "POST" && c.req.path === "/mcp" ? await mcpSummary(c.req.raw) : undefined;
    if (rpc?.payment) mcpPayments.add(c.req.raw);
    await next();
    const outcome = mcpOutcomes.get(c.req.raw);
    log({
      ts: new Date().toISOString(), method: c.req.method, path: c.req.path, status: c.res.status,
      ms: Math.round(performance.now() - t0), paid: c.res.headers.has("payment-response"),
      trial: c.res.headers.has(TRIAL_HEADER) || undefined,
      ua: c.req.header("user-agent")?.slice(0, 160) || undefined,
      ...rpc,
      ...(outcome ? { outcome } : {}),
    });
  });

  // Any upstream failure becomes a 5xx, and x402 never settles a payment for a response >= 400.
  app.onError((err, c) => {
    if (err instanceof pm.SeveralMarkets) return c.json({ error: "several_markets", message: err.message }, 404);
    console.error(err);
    return c.json({ error: "upstream_error", message: err.message }, 502);
  });

  const index = () => ({
    name: "onchain-signals",
    about: "Pay-per-call prediction-market intelligence for AI agents. No API keys: pay per request in USDC via x402.",
    network: o.network,
    payTo: o.payTo || null,
    terms: "/terms",
    disclaimer: "Data and analytics only, not financial advice. Source: Polymarket public APIs; not affiliated with Polymarket.",
    mcp: { endpoint: "/mcp", transport: "streamable-http", payment: "x402 per tool call", serverCard: "/.well-known/mcp.json", registry: "io.github.glibey/onchain-signals", npm: "onchain-signals-mcp" },
    llms: "/llms.txt",
    openapi: "/openapi.json",
    ...(trial ? { freeTrial: { callsPerDay: trial.perDay, scope: "per client IP, any paid tool, HTTP or MCP; only successful calls count", header: TRIAL_HEADER } } : {}),
    resources: Object.entries(CATALOG).map(([route, r]) => {
      const [method, path] = route.split(" ");
      return { method, path: path.replace(/:(\w+)/g, "{$1}"), ...r };
    }),
  });

  // Per-IP rate limit. This middleware sees every path, /v1/* and /mcp included, so paying clients need care:
  // requests carrying a payment have their own bucket, and a settled payment gives back both its own hit and the
  // unpaid request that fetched the price. Only forged or failed payments can therefore run into the limit.
  const limit = rateLimiter(o.freeRatePerMin ?? 60);
  const paymentLimit = rateLimiter(o.freeRatePerMin ?? 60);
  const free = new Hono();
  free.use(async (c, next) => {
    const key = clientIp(c, o.trustProxy);
    const hasPayment = (paidPath(c.req.path) && httpPayment(c)) || mcpPayments.has(c.req.raw);
    const r = (hasPayment ? paymentLimit : limit)(key);
    if (!r.ok) {
      c.header("retry-after", String(r.retryAfter));
      return c.json({ error: "rate_limited", retryAfterSeconds: r.retryAfter }, 429);
    }
    await next();
    if (!hasPayment) return;
    const settled = c.res.status < 400 && (c.res.headers.has("payment-response") || mcpOutcomes.get(c.req.raw)?.includes("paid"));
    if (settled) {
      paymentLimit.refund(key);
      limit.refund(key);
    }
  });
  free.get("/", (c) => c.json(index()));
  free.get("/.well-known/x402", (c) => c.json(index()));
  free.get("/terms", (c) => c.text(TERMS));
  const origin = (c: Context) => new URL(c.req.url).origin;
  free.get("/llms.txt", (c) => c.text(llmsTxt(origin(c), trial?.perDay)));
  free.get("/.well-known/mcp.json", (c) => c.json(serverCard(origin(c))));
  free.get("/.well-known/mcp/server-card.json", (c) => c.json(serverCard(origin(c))));
  free.get("/robots.txt", (c) => c.text(robotsTxt(origin(c))));
  free.get("/openapi.json", (c) => c.json(openApi(origin(c))));
  free.get("/.well-known/openapi.json", (c) => c.json(openApi(origin(c))));
  free.get("/.well-known/glama.json", (c) => c.json(glamaJson()));
  for (const p of ["/.well-known/agent-card.json", "/.well-known/agent.json"]) free.get(p, (c) => c.json(agentCard(origin(c))));
  // The server can be fine while Polymarket refuses the data behind the trader reports, so /health asks for it, at most
  // once a minute. The HTTP status stays 200 either way: restarting or replacing this server would not help.
  const checks = new TtlCache(60_000, 1);
  free.get("/health", async (c) => {
    const traderRecords = await checks.get("traderRecords", () => pm.checkTraderRecords().then(() => "ok", (e: Error) => `failing: ${e.message}`));
    return c.json({ ok: traderRecords === "ok", traderRecords, cache: { hits: pm.cache.hits, misses: pm.cache.misses } });
  });
  app.route("/", free);

  // Paywall
  if (o.paymentsOff) {
    console.warn("⚠️  X402_DISABLED=1: paid endpoints are FREE. Never use this in production.");
  } else {
    const resourceServer = new x402ResourceServer(o.facilitator)
      .register(o.network, new ExactEvmScheme())
      .registerExtension(bazaarResourceServerExtension);

    if (o.ledger) {
      const ledger = o.ledger;
      resourceServer.onAfterSettle(async ({ result, requirements, paymentPayload }) => {
        if (!result.success) return;
        const url = (paymentPayload as any).resource?.url as string | undefined;
        try {
          ledger.record({
            route: !url ? "unknown" : url.startsWith("http") ? new URL(url).pathname : url, // mcp://tool/<name>
            payer: result.payer ?? "unknown",
            amount: String(requirements.amount),
            asset: String(requirements.asset),
            network: String(result.network ?? requirements.network),
            tx: result.transaction,
          });
        } catch (e) {
          console.error("ledger write failed (payment already settled):", e);
        }
      });
    }

    const routes = Object.fromEntries(
      Object.values(TOOLS).map((t) => [
        t.route,
        {
          accepts: [{ scheme: "exact", price: t.price, network: o.network, payTo: o.payTo, maxTimeoutSeconds: 60 }],
          description: t.description,
          mimeType: "application/json",
          ...SERVICE,
          // Bazaar: lets facilitators list us so agents can discover and call the endpoint on their own.
          extensions: declareDiscoveryExtension({
            // Query params travel as strings; list them that way so indexers validate them as such.
            ...(t.example.query ? { input: Object.fromEntries(Object.entries(t.example.query).map(([k, v]) => [k, String(v)])) } : {}),
            output: { example: t.example.output },
          }),
        },
      ]),
    );
    const pay = paymentMiddleware(routes as any, resourceServer, undefined, undefined, o.syncFacilitatorOnStart ?? true);
    app.use(async (c, next) => {
      // Free trial: an unpaid request with quota left skips the paywall. A request that carries a payment always pays.
      const key = clientIp(c, o.trustProxy);
      if (trial && c.req.method === "GET" && paidPath(c.req.path) && !httpPayment(c) && trial.remaining(key) > 0) {
        await next();
        if (c.res.status < 400) c.res.headers.set(TRIAL_HEADER, String(trial.consume(key)));
        return;
      }
      return pay(c, next);
    });

    // Remote MCP: the same tools, paid per call inside MCP.
    const mcp = remoteMcp({ resourceServer, payTo: o.payTo, network: o.network, catalog: index, trial });
    app.all("/mcp", (c) => mcp(c.req.raw, clientIp(c, o.trustProxy), (out) => mcpOutcomes.set(c.req.raw, out)));
  }

  // Paid HTTP endpoints
  app.get("/v1/markets/movers", async (c) => {
    const window = c.req.query("window") === "1w" ? "1w" : "1d";
    return c.json(await pm.movers({
      window,
      limit: clamp(c.req.query("limit"), 20, 1, 50),
      minVolume: clamp(c.req.query("minVolume"), 10_000, 0, 1e12),
    }));
  });

  app.get("/v1/whales", async (c) =>
    c.json(await pm.whales({
      minUsd: clamp(c.req.query("min"), 10_000, 100, 1e9),
      limit: clamp(c.req.query("limit"), 50, 1, 500),
      includeClosed: flag(c.req.query("includeClosed")),
    })),
  );

  app.get("/v1/market/:slug", async (c) => {
    const data = await pm.market(c.req.param("slug"), clamp(c.req.query("min"), 5_000, 100, 1e9));
    return data ? c.json(data) : c.json({ error: "not_found" }, 404);
  });

  app.get("/v1/trader/:wallet", async (c) => {
    const data = await pm.trader(c.req.param("wallet"));
    return data ? c.json(data) : c.json({ error: "not_found", detail: "unknown or inactive wallet" }, 404);
  });

  app.get("/v1/traders/top", async (c) => {
    const q = (k: string) => c.req.query(k);
    const period = (["day", "week", "month", "all"] as const).find((p) => p === q("period")) ?? "month";
    const category = pm.CATEGORIES.find((x) => x === q("category")) ?? "overall";
    return c.json(await pm.topTraders({
      period, category, sortBy: q("sortBy") === "volume" ? "volume" : "pnl", limit: clamp(q("limit"), 10, 1, 25),
    }));
  });

  app.get("/v1/smart-money", async (c) => {
    const slug = c.req.query("slug") || undefined;
    const data = await pm.smartMoney({
      minUsd: clamp(c.req.query("min"), 10_000, 1000, 1e9),
      limit: clamp(c.req.query("limit"), 50, 1, 500),
      includeClosed: flag(c.req.query("includeClosed")),
      slug,
    });
    return data ? c.json(data) : c.json({ error: "not_found" }, 404);
  });

  return app;
}
