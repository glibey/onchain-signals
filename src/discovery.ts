// Machine-readable descriptions of the service, so agents and crawlers that only know our URL can find out
// what we sell, what it costs and how to connect: /llms.txt (plain text for LLMs) and an MCP server card.
import { z } from "zod";
import { TOOLS, VERSION } from "./tools.js";
import { freeCallsPhrase } from "./trial.js";

const REPO = "https://github.com/glibey/onchain-signals";
const ICON = "https://raw.githubusercontent.com/glibey/onchain-signals/main/assets/icon.svg";
const httpPath = (route: string) => route.split(" ")[1].replace(/:(\w+)/g, "{$1}");

export function llmsTxt(base: string, freeTrialPerDay = 0) {
  const tools = Object.entries(TOOLS)
    .map(([name, t]) => {
      const args = Object.entries(t.input)
        .map(([k, s]) => `    - ${k}: ${(s as z.ZodTypeAny).description ?? ""}`)
        .join("\n");
      return `- ${name} (${t.price}, HTTP GET ${base}${httpPath(t.route)}): ${t.description}\n${args}`;
    })
    .join("\n");
  return `# Onchain Signals

> Pay-per-call Polymarket intelligence for AI agents: trader track records and win rates, smart money flow, whale trades, market movers and single-market analysis. No sign-up and no API keys: each call is paid in USDC on Base via x402 (HTTP 402).

Data comes from Polymarket's public APIs. Not affiliated with Polymarket. Not financial advice. Failed calls are not charged.${freeTrialPerDay ? `\n\nFree trial: ${freeCallsPhrase(freeTrialPerDay)} free (any paid tool, HTTP or MCP), no wallet needed. The response header x-free-trial-remaining shows what is left; after that the call answers 402 with the price.` : ""}

## Connect

- Remote MCP (Streamable HTTP, x402 payment inside each tool call): ${base}/mcp
- Local MCP bridge with spend limits: \`npx -y onchain-signals-mcp\` (env CLIENT_PRIVATE_KEY, CLIENT_ALLOW_MAINNET=1)
- HTTP: call any endpoint below; it answers 402 with the price in the PAYMENT-REQUIRED header; pay with any x402 client (e.g. @x402/fetch) and retry.
- Catalog (JSON): ${base}/.well-known/x402
- MCP server card: ${base}/.well-known/mcp.json
- MCP Registry name: io.github.glibey/onchain-signals
- Source and docs: ${REPO}
- Terms: ${base}/terms

## Tools

${tools}
- list_services (free): catalog and current prices.

## When to use

- "Who are the best Polymarket traders in politics this month, and do they actually win?" → get_top_traders
- "Is this wallet any good?" → get_trader_profile
- "Where are proven traders putting money right now / in this market?" → get_smart_money
- "What moved today?" → get_market_movers; "big trades?" → get_whale_trades; "tell me about this market" → analyze_market
`;
}

export function serverCard(base: string) {
  return {
    $schema: "https://static.modelcontextprotocol.io/schemas/mcp-server-card/v1.json",
    version: "1.0",
    protocolVersion: "2025-06-18",
    serverInfo: { name: "io.github.glibey/onchain-signals", title: "Onchain Signals", version: VERSION },
    description: "Pay-per-call Polymarket intelligence for AI agents: trader win rates, smart money flow, whale trades, market movers. Paid per call in USDC via x402.",
    iconUrl: ICON,
    documentationUrl: REPO,
    transport: { type: "streamable-http", endpoint: `${base}/mcp` },
    authentication: { required: false, schemes: [] },
    payment: { protocol: "x402", asset: "USDC", network: "Base", perToolCall: true },
    capabilities: { tools: { listChanged: false } },
    tools: [
      ...Object.entries(TOOLS).map(([name, t]) => ({
        name,
        title: t.title,
        description: t.description,
        price: t.price,
        inputSchema: z.toJSONSchema(z.object(t.input)),
        annotations: { readOnlyHint: true },
      })),
      { name: "list_services", title: "List services and prices", description: "Free. Catalog and current prices.", price: "free" },
    ],
    registry: { name: "io.github.glibey/onchain-signals", npm: "onchain-signals-mcp" },
  };
}

export function robotsTxt(base: string) {
  return `User-agent: *\nAllow: /\n\n# Machine-readable descriptions\n# ${base}/llms.txt\n# ${base}/openapi.json\n# ${base}/.well-known/x402\n# ${base}/.well-known/mcp.json\n`;
}

/** Glama connector ownership/metadata file for remote MCP servers. */
export function glamaJson() {
  return { $schema: "https://glama.ai/mcp/schemas/connector.json", maintainers: [{ github: "glibey" }] };
}

/** A2A agent card: lets agent directories that speak A2A list us and point to MCP/HTTP. */
export function agentCard(base: string) {
  return {
    protocolVersion: "0.3.0",
    name: "Onchain Signals",
    description: "Pay-per-call Polymarket intelligence for AI agents: trader win rates, smart money flow, whale trades, market movers. Paid per call in USDC on Base via x402. Connect over MCP or plain HTTP.",
    url: `${base}/mcp`,
    preferredTransport: "MCP",
    additionalInterfaces: [
      { url: `${base}/mcp`, transport: "MCP" },
      { url: `${base}/openapi.json`, transport: "HTTP+JSON" },
    ],
    iconUrl: ICON,
    documentationUrl: REPO,
    version: VERSION,
    provider: { organization: "onchain-signals", url: REPO },
    capabilities: { streaming: false, pushNotifications: false },
    securitySchemes: {},
    defaultInputModes: ["application/json"],
    defaultOutputModes: ["application/json"],
    skills: Object.entries(TOOLS).map(([name, t]) => ({
      id: name,
      name: t.title,
      description: `${t.description} Price: ${t.price} per call (x402, USDC on Base).`,
      tags: ["polymarket", "prediction-markets", "x402"],
    })),
  };
}

/** OpenAPI 3.1 for the paid HTTP API. Every operation answers 402 until paid via x402. */
export function openApi(base: string) {
  const paths: Record<string, unknown> = {};
  for (const [name, t] of Object.entries(TOOLS)) {
    const path = httpPath(t.route);
    const params = Object.entries(t.input).map(([k, s]) => {
      const inPath = t.route.includes(`:${k}`);
      const schema = z.toJSONSchema(s as z.ZodTypeAny) as Record<string, unknown>;
      return {
        name: k,
        in: inPath ? "path" : "query",
        required: inPath || !(s as z.ZodTypeAny).safeParse(undefined).success,
        description: (s as z.ZodTypeAny).description ?? "",
        schema: { ...schema, description: undefined },
      };
    });
    paths[path] = {
      get: {
        operationId: name,
        summary: t.title,
        description: `${t.description} Price: ${t.price} per call, paid in USDC on Base via x402.`,
        parameters: params,
        "x-x402": { price: t.price, asset: "USDC", network: "eip155:8453" },
        responses: {
          "200": { description: "Result (JSON).", content: { "application/json": { example: t.example.output } } },
          "402": { description: "Payment required. The PAYMENT-REQUIRED header carries the x402 payment requirements; pay and retry with a PAYMENT-SIGNATURE header." },
          "404": { description: "Unknown market or wallet, or an event with several markets (the message lists their slugs). Not charged." },
          "502": { description: "Upstream error. Not charged." },
        },
      },
    };
  }
  return {
    openapi: "3.1.0",
    info: {
      title: "Onchain Signals",
      version: VERSION,
      description: "Pay-per-call Polymarket intelligence for AI agents. No API keys: each request is paid in USDC on Base via x402 (HTTP 402). Not financial advice; not affiliated with Polymarket.",
      termsOfService: `${base}/terms`,
    },
    externalDocs: { url: REPO },
    servers: [{ url: base }],
    paths,
  };
}
