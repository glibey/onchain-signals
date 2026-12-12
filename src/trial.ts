// Free trial: each client (by IP) gets a few free paid-tool calls per UTC day, over HTTP and MCP alike,
// so an agent without a wallet can see real results before paying. Only successful calls use up the quota.
// In memory: a restart resets it, which is fine for a handful of free calls.

export type Trial = {
  perDay: number;
  remaining(key: string): number;
  consume(key: string): number; // returns what is left after this call
};

export function freeTrial(perDay: number, now = () => Date.now()): Trial {
  const used = new Map<string, number>();
  let day = "";
  const roll = () => {
    const d = new Date(now()).toISOString().slice(0, 10);
    if (d !== day) {
      day = d;
      used.clear();
    }
  };
  return {
    perDay,
    remaining(key) {
      roll();
      return Math.max(0, perDay - (used.get(key) ?? 0));
    },
    consume(key) {
      roll();
      const n = (used.get(key) ?? 0) + 1;
      used.set(key, n);
      if (used.size > 50_000) used.delete(used.keys().next().value!);
      return Math.max(0, perDay - n);
    },
  };
}

export const TRIAL_HEADER = "x-free-trial-remaining";

/** "the first call per day is" / "the first 3 calls per day are" */
export const freeCallsPhrase = (perDay: number) =>
  perDay === 1 ? "the first call per day is" : `the first ${perDay} calls per day are`;

export const trialNote = (left: number, perDay: number, price: string) =>
  `Free trial call (${left} of ${perDay} free ${perDay === 1 ? "call" : "calls"} left today). After that: ${price} per call, paid in USDC on Base via x402.`;
