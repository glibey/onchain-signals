// The npm package the way its users run it: one file, outside this repository, paying a local copy of the API.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildPackage } from "../scripts/build-npm.mjs";
import { createApp } from "../src/app.js";
import { VERSION } from "../src/tools.js";

const NETWORK = "eip155:8453";
const KEY = generatePrivateKey();
const dir = mkdtempSync(join(tmpdir(), "onchain-signals-mcp-"));
const agents = new Set<string | null>();
const settle = vi.fn(async (_payment: any) => ({ success: true, transaction: "0xtx", network: NETWORK, payer: "0x0" }));
let server: ReturnType<typeof serve>, api = "";

beforeAll(async () => {
  await buildPackage(dir);
  vi.stubGlobal("fetch", async () => new Response("[]")); // Polymarket; the package runs in its own process
  const facilitator = {
    settle,
    verify: async () => ({ isValid: true, payer: "0x0" }),
    getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: "exact", network: NETWORK }], extensions: [], signers: {} }),
  };
  const app = createApp({ payTo: "0x000000000000000000000000000000000000dEaD", network: NETWORK, facilitator: facilitator as any, log: () => {} });
  const fetch = (r: Request) => (agents.add(r.headers.get("user-agent")), app.fetch(r));
  api = await new Promise((ok) => (server = serve({ fetch, port: 0 }, (info) => ok(`http://localhost:${info.port}`))));
});

afterAll(() => {
  vi.unstubAllGlobals();
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Calls one tool of a freshly started package. */
async function call(env: Record<string, string>, name: string) {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(dir, "dist/mcp.js")], env: { API_URL: api, ...env }, stderr: "ignore" }));
  const r: any = await client.callTool({ name, arguments: {} });
  const info = { version: client.getServerVersion()!.version, tools: (await client.listTools()).tools.length };
  await client.close();
  return { ...info, isError: Boolean(r.isError), text: r.content[0].text as string };
}

describe("npm package", () => {
  it("has no dependencies and keeps the licenses of what it bundles", () => {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    expect(pkg).toMatchObject({ name: "onchain-signals-mcp", version: VERSION, mcpName: "io.github.glibey/onchain-signals" });
    expect(["dependencies", "devDependencies", "scripts"].filter((k) => k in pkg)).toEqual([]);
    const licenses = readFileSync(join(dir, "THIRD-PARTY-LICENSES.txt"), "utf8");
    for (const name of ["viem", "@x402/evm", "@modelcontextprotocol/sdk", "zod"]) expect(licenses).toMatch(new RegExp(`^${name} [\\d.]+ \\(`, "m"));
  });

  it("starts on its own and tells the API which version is calling", async () => {
    expect(await call({}, "list_services")).toMatchObject({ version: VERSION, tools: 8, isError: false });
    expect([...agents]).toEqual([`onchain-signals-mcp/${VERSION}`]);
  });

  it("names the price and what to set up when there is no wallet", async () => {
    const r = await call({}, "get_market_movers");
    expect(r.isError).toBe(true);
    for (const part of ["$0.01 in USDC on Base", "CLIENT_PRIVATE_KEY", "CLIENT_ALLOW_MAINNET=1"]) expect(r.text).toContain(part);
    expect(JSON.parse((await call({}, "wallet_status")).text)).toMatchObject({ wallet: null, usdcBalance: null, note: expect.stringContaining("CLIENT_PRIVATE_KEY") });
  });

  it("does not spend real money until allowed to, then pays", async () => {
    const refused = await call({ CLIENT_PRIVATE_KEY: KEY }, "get_market_movers");
    expect(refused).toMatchObject({ isError: true, text: expect.stringContaining("CLIENT_ALLOW_MAINNET=1") });
    expect(settle).not.toHaveBeenCalled();
    const paid = await call({ CLIENT_PRIVATE_KEY: KEY, CLIENT_ALLOW_MAINNET: "1" }, "get_market_movers");
    expect(JSON.parse(paid.text)).toMatchObject({ paid: { usd: 0.01, tx: "0xtx" }, data: { window: "1d", count: 0 } });
    expect(settle).toHaveBeenCalledTimes(1);
    expect(settle.mock.calls[0][0].payload.authorization.from).toBe(privateKeyToAccount(KEY).address);
  });
});
