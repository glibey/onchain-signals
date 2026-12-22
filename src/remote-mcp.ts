// Remote MCP endpoint (Streamable HTTP, stateless) with per-tool x402 payment.
// x402-aware MCP clients (e.g. @x402/mcp createx402MCPClient) pay inside the MCP call; no local install needed.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createPaymentWrapper, type x402ResourceServer } from "@x402/mcp";
import { TOOLS, READ_ONLY, VERSION, type ToolName } from "./tools.js";
import { freeCallsPhrase, TRIAL_HEADER, trialNote, type Trial } from "./trial.js";

type Opts = { resourceServer: x402ResourceServer; payTo: string; network: `${string}:${string}`; catalog: () => unknown; trial?: Trial };

/** How a tool call ended, for the request log: trial | paid | payment_required | error | free. */
export type McpOutcome = "trial" | "paid" | "payment_required" | "error" | "free";
export function paidOutcome(r: any): McpOutcome {
  if (r?.isError) return r.structuredContent?.x402Version !== undefined || r.structuredContent?.accepts ? "payment_required" : "error";
  return r?._meta?.["x402/payment-response"] ? "paid" : "error";
}

// Not indented: whitespace is a fifth of a report, and MCP clients cut off or hide answers that are too long.
const text = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v) }] });

export function remoteMcp(o: Opts) {
  // Payment wrappers need the facilitator's supported kinds, so build them once, on first use.
  let wrappers: Promise<Record<ToolName, ReturnType<typeof createPaymentWrapper>>> | null = null;
  const getWrappers = () =>
    (wrappers ??= (async () => {
      await o.resourceServer.initialize();
      const entries = await Promise.all(
        (Object.keys(TOOLS) as ToolName[]).map(async (name) => {
          const accepts = await o.resourceServer.buildPaymentRequirements({
            scheme: "exact", network: o.network, payTo: o.payTo, price: TOOLS[name].price, maxTimeoutSeconds: 60,
          });
          return [name, createPaymentWrapper(o.resourceServer, { accepts, resource: { url: `mcp://tool/${name}`, description: TOOLS[name].description, mimeType: "application/json" } })] as const;
        }),
      );
      return Object.fromEntries(entries) as Record<ToolName, ReturnType<typeof createPaymentWrapper>>;
    })().catch((e) => {
      wrappers = null; // retry init on the next request
      throw e;
    }));

  return async (req: Request, clientKey = "unknown", onOutcomes?: (o: McpOutcome[]) => void): Promise<Response> => {
    const paid = await getWrappers();
    const server = new McpServer({ name: "onchain-signals", title: "Onchain Signals", version: VERSION });
    const trial = o.trial;
    let trialUsed = false;
    const outcomes: McpOutcome[] = [];
    const trialText = trial ? ` Free trial: ${freeCallsPhrase(trial.perDay)} free (any tool), no wallet needed.` : "";

    for (const name of Object.keys(TOOLS) as ToolName[]) {
      const t = TOOLS[name] as (typeof TOOLS)[ToolName];
      const run = async (args: any) => {
        try {
          return text(await (t.run as (a: unknown) => Promise<unknown>)(args));
        } catch (e) {
          return { ...text({ error: (e as Error).message }), isError: true };
        }
      };
      // A thrown error becomes isError, and the payment wrapper does not settle failed calls.
      const paidRun = paid[name](run) as any;
      server.registerTool(
        name,
        { title: t.title, description: `${t.description} Paid: ${t.price} per call (x402, USDC).${trialText}`, inputSchema: t.input, annotations: { title: t.title, ...READ_ONLY } },
        async (args: any, extra: any) => {
          // Free trial unless the call carries a payment; failed calls do not use up the quota.
          const hasPayment = Boolean(extra?._meta?.["x402/payment"]);
          if (!trial || hasPayment || trial.remaining(clientKey) <= 0) {
            const pr = await paidRun(args, extra);
            outcomes.push(paidOutcome(pr));
            return pr;
          }
          const r: any = await run(args);
          if (r.isError) {
            outcomes.push("error");
            return r;
          }
          outcomes.push("trial");
          trialUsed = true;
          const left = trial.consume(clientKey);
          return { ...r, content: [...r.content, { type: "text" as const, text: trialNote(left, trial.perDay, t.price) }] };
        },
      );
    }
    server.registerTool(
      "list_services",
      { title: "List services and prices", description: "Free. What onchain-signals sells and current prices.", inputSchema: {}, annotations: { title: "List services and prices", ...READ_ONLY } },
      async () => {
        outcomes.push("free");
        return text(o.catalog());
      },
    );

    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    const res = await transport.handleRequest(req);
    if (outcomes.length) onOutcomes?.(outcomes);
    if (!trialUsed || !trial) return res;
    const out = new Response(res.body, res);
    out.headers.set(TRIAL_HEADER, String(trial.remaining(clientKey)));
    return out;
  };
}
