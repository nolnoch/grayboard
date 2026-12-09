// The server's rate limits: the core limiter (src/core/rate_limit.ts) with a
// sweep failure reported through the hosted diagnostics, and the defaults.
import { RateLimiter as CoreRateLimiter, retrySecs, type RateLimit, type StreakHooks } from "../core/rate_limit.ts";
import { hostedFailure } from "./hosted-diagnostics.ts";

export { retrySecs, type RateLimit, type StreakContext, type StreakHooks, type Take } from "../core/rate_limit.ts";

export const DEFAULT_HELLO_LIMIT: RateLimit = { burst: 60, perSec: 1 };
export const DEFAULT_HOSTED_REQUEST_LIMIT: RateLimit = { burst: 120, perSec: 20 };
// Delivery upkeep (role=subscriber: renews, inbox reads, receipts) has its own per-user bucket, so one
// user's fan-out can't throttle that user's tool calls (#845). Sized for the default 32 leases per user:
// burst = 32 leases x 5 requests (c + 1: a delivery's 4, a read, two renews and a receipt, plus one) x 1.5; rate = 32 x (0.2 idle +
// 0.25 deliveries/s x 4 requests), rounded up. docs/guide/server.md §Sizing the caps has the formula.
export const DEFAULT_HOSTED_SUBSCRIBER_LIMIT: RateLimit = { burst: 240, perSec: 40 };
export const DEFAULT_AUTH_FAIL_LIMIT: RateLimit = { burst: 60, perSec: 1 };

export class RateLimiter extends CoreRateLimiter {
  constructor(limit: RateLimit, hooks: StreakHooks, now?: () => number, maxKeys?: number) {
    super(limit, { sweepFailed: (e) => hostedFailure("rate_limit.end", e), ...hooks }, now, maxKeys);
  }
}

// One row per key per ten seconds, for a row a client's loop could otherwise write per request (#1688's
// writeRefusals): the returned check says whether `key`'s row may be written now. Past 4096 live keys it allows none,
// so the budget's own memory is bounded too.
export function rowBudget(now?: () => number): (key: string) => boolean {
  const l = new RateLimiter({ burst: 1, perSec: 0.1 }, { start() {}, end() {} }, now, 4096);
  return (key) => { l.sweep(); return l.size < 4096 && l.take(key).ok; };
}

// A limiter key for a caller (#1690 §2): a hosted caller's authContext, its user's email and its OAuth client; a
// caller with no client (a bridge session), the email alone. Emails hold no NUL, so the key splits back exactly
// (callerOf) for the streak hooks' audit rows, whose actor is the email.
export const callerKey = (email: string, client: string | null): string => client === null ? email : `${email}\u0000${client}`;
export function callerOf(key: string): { email: string; client: string | null } {
  const at = key.indexOf("\u0000");
  return at < 0 ? { email: key, client: null } : { email: key.slice(0, at), client: key.slice(at + 1) };
}
// A streak row's client detail: `client_id`, as every hosted audit names it, when the key has one.
export const clientDetail = (client: string | null): { client_id?: string } => client === null ? {} : { client_id: client };

// A hosted 429 (#1536): the JSON-RPC `rate_limited` body with `retry_after_ms`, which hosted-core's wire retries. A
// plain-text 429 on a connect's `server/discover` reads to the MCP SDK as a legacy server. `id`: the request's, null
// when the body hasn't been read.
export function rateLimitedResponse(message: string, retryAfterMs: number, id: string | number | null = null): Response {
  return Response.json({ jsonrpc: "2.0", id, error: { code: -32000, message, data: { code: "rate_limited", retry_after_ms: retryAfterMs } } },
    { status: 429, headers: { "Retry-After": String(retrySecs(retryAfterMs)) } });
}
