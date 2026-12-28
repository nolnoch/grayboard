// Slack Socket Mode client on Bun's built-in WebSocket. Written by hand
// because @slack/socket-mode drives its heartbeat through undici internals
// (undici.ping, diagnostics_channel) that Bun's undici shim doesn't have; under
// Bun it drops every connection ~2s after connecting.
//
// Protocol (docs.slack.dev/apis/events-api/using-socket-mode): open() returns a
// wss:// URL from apps.connections.open; the server sends "hello", then
// envelopes {type, envelope_id, payload}; each envelope is acked by sending
// {envelope_id} back; a slash command or interactive envelope may carry a
// response in the ack ({envelope_id, payload}). "disconnect" warns of a refresh: we connect again and
// drop the old socket once the new one says hello.

export type SocketLog = (msg: string) => void;

export type SocketOptions = {
  /** A fresh wss:// URL (apps.connections.open). */
  open: () => Promise<string>;
  /**
   * An events_api payload, called in arrival order once its envelope is acked.
   * Not awaited: a handler that needs order keeps its own queue.
   */
  onEvent: (payload: Record<string, any>) => Promise<void>;
  /**
   * A slash_commands or interactive payload. What it resolves to within
   * ackBudgetMs is sent back as the ack's payload (a view, options, an
   * ephemeral message); undefined, a rejection or a later answer acks empty.
   * Without it these envelopes are acked empty at once.
   */
  onEnvelope?: (type: EnvelopeType, payload: Record<string, any>) => Promise<Record<string, unknown> | undefined>;
  /**
   * An answer onEnvelope resolved to that never rode its ack: it came after
   * ackBudgetMs, or its connection closed first. The bridge delivers it
   * another way (lateAnswer, relay.ts), so a refusal is never lost.
   */
  onUnacked?: (type: EnvelopeType, payload: Record<string, any>, answer: Record<string, unknown>) => void;
  /** How long onEnvelope has before its envelope is acked empty. */
  ackBudgetMs?: number;
  /** Socket Mode was turned off for the app (disconnect reason link_disabled). */
  onFatal: (reason: string) => void;
  log?: SocketLog;
  /** Detail for checking Slack's behavior live (GRAYBOARD_SLACK_DEBUG). */
  debug?: SocketLog;
  /** How often to ping Slack; also the watchdog's tick. */
  pingMs?: number;
  /** Silence (no frame of any kind) after which the connection counts as dead. */
  deadMs?: number;
  maxBackoffMs?: number;
};

export type EnvelopeType = "slash_commands" | "interactive";

/** Slack redelivers an envelope not acked within 3 s; this leaves room for the trip back. */
export const ACK_BUDGET_MS = 2500;

type Conn = { ws: WebSocket; lastHeard: number; hello: boolean };

const SEEN_MAX = 1000;

export class SocketMode {
  private current: Conn | null = null;
  private pending: Conn | null = null;
  private stopped = false;
  private backoff = 1000;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private readonly seen = new Set<string>();
  private said = false;
  private firstHello!: () => void;
  private neverReady!: (e: Error) => void;
  private readonly ready = new Promise<void>((resolve, reject) => {
    this.firstHello = resolve;
    this.neverReady = reject;
  });
  private readonly o: Required<Omit<SocketOptions, "onEnvelope" | "onUnacked">> & Pick<SocketOptions, "onEnvelope" | "onUnacked">;

  constructor(opts: SocketOptions) {
    // Slack pings about every 10s (measured live), so 30s of silence is three missed pings.
    // ?? rather than spread defaults: callers pass debug: undefined when it's off.
    this.o = { pingMs: 10_000, deadMs: 30_000, maxBackoffMs: 60_000, ackBudgetMs: ACK_BUDGET_MS, ...opts, log: opts.log ?? (() => {}), debug: opts.debug ?? (() => {}) };
  }

  /**
   * Connect; resolves on the first hello and reconnects on its own after that.
   * Rejects if the client stops (or hits a fatal error) before any hello.
   */
  async start(): Promise<void> {
    this.watchdog = setInterval(() => this.tick(), this.o.pingMs);
    await this.connect();
    await this.ready;
  }

  stop(reason = "stopped before connecting"): void {
    if (!this.said) this.neverReady(new Error(reason));
    this.stopped = true;
    if (this.watchdog) clearInterval(this.watchdog);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    for (const c of [this.current, this.pending]) c?.ws.close();
    this.current = this.pending = null;
  }

  /** Whether a connection is up (said hello and hasn't closed). */
  get connected(): boolean {
    return !!this.current?.hello;
  }

  private async connect(): Promise<void> {
    if (this.stopped || this.pending) return;
    let url: string;
    try {
      url = await this.o.open();
    } catch (e) {
      // A bad or revoked app token won't fix itself.
      if ((e as { fatal?: boolean }).fatal) {
        const reason = `can't open a Socket Mode connection: ${(e as Error).message}`;
        this.stop(reason);
        this.o.onFatal(reason);
        return;
      }
      this.o.log(`socket: can't get a connection URL: ${(e as Error).message}`);
      this.retryLater();
      return;
    }
    if (this.stopped) return;
    const conn: Conn = { ws: new WebSocket(url), lastHeard: Date.now(), hello: false };
    this.pending = conn;
    const heard = () => (conn.lastHeard = Date.now());
    // Bun's client fires these for protocol-level pings and pongs (and answers
    // pings on its own); the DOM typings don't list them.
    let lastPing = Date.now();
    conn.ws.addEventListener("ping" as any, () => {
      this.o.debug(`socket: Slack pinged, ${Math.round((Date.now() - lastPing) / 1000)}s after the last ping or connect`);
      lastPing = heard();
    });
    conn.ws.addEventListener("pong" as any, heard);
    conn.ws.addEventListener("message", (ev) => {
      heard();
      this.onFrame(conn, String((ev as MessageEvent).data));
    });
    conn.ws.addEventListener("close", (ev) => this.onClose(conn, (ev as CloseEvent).code));
    conn.ws.addEventListener("error", () => {}); // close follows; handled there
  }

  private retryLater(): void {
    if (this.stopped || this.retryTimer) return;
    const delay = this.backoff;
    this.backoff = Math.min(this.backoff * 2, this.o.maxBackoffMs);
    this.o.log(`socket: reconnecting in ${Math.round(delay / 1000)}s`);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connect();
    }, delay);
  }

  private onClose(conn: Conn, code: number): void {
    if (conn === this.pending) this.pending = null;
    if (conn !== this.current) {
      // A replaced socket closing, or a new one that never said hello.
      if (!conn.hello && !this.current) this.retryLater();
      return;
    }
    this.current = null;
    if (this.stopped) return;
    this.o.log(`socket: closed (${code})`);
    this.retryLater();
  }

  private onFrame(conn: Conn, raw: string): void {
    let msg: Record<string, any>;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    switch (msg.type) {
      case "hello": {
        conn.hello = true;
        if (conn === this.pending) this.pending = null;
        const old = this.current;
        this.current = conn;
        this.backoff = 1000;
        old?.ws.close();
        this.o.log("socket: connected");
        this.said = true;
        this.firstHello();
        return;
      }
      case "disconnect": {
        if (msg.reason === "link_disabled") {
          const reason = "Socket Mode was disabled for this Slack app (link_disabled)";
          this.stop(reason);
          this.o.onFatal(reason);
          return;
        }
        // warning / refresh_requested: bring up the replacement now; the old
        // socket stays until the new one says hello.
        this.o.log(`socket: Slack asked to reconnect (${msg.reason ?? "no reason"})`);
        if (conn === this.current) void this.connect();
        return;
      }
    }
    if (!msg.envelope_id) return;
    const id = String(msg.envelope_id);
    if ((msg.type === "slash_commands" || msg.type === "interactive") && this.o.onEnvelope) {
      this.respond(conn, id, msg.type, msg.payload ?? {});
      return;
    }
    // Ack first, inside Slack's 3 s window: handling can take minutes (file
    // downloads), and a late ack makes Slack redeliver. Every envelope gets
    // acked, including types we don't handle, so Slack doesn't retry them.
    this.ack(conn, id);
    if (msg.type !== "events_api" || !msg.payload) return;
    const eventId = String(msg.payload.event_id ?? id);
    if (this.seen.has(eventId)) return;
    this.remember(eventId);
    // Called in arrival order, not awaited: the handler queues its own work.
    this.o.onEvent(msg.payload).catch((e) => this.o.log(`socket: event handler failed: ${(e as Error).message}`));
  }

  // A command or interaction: its answer rides on the ack, so the ack waits
  // for the handler, up to the budget. These carry no event_id; a redelivery
  // keeps its envelope_id, and is acked empty without running the handler
  // again (a trigger_id opens one view; a send must not go twice).
  private respond(conn: Conn, id: string, type: EnvelopeType, payload: Record<string, any>): void {
    const key = `envelope:${id}`;
    if (this.seen.has(key)) {
      this.ack(conn, id);
      return;
    }
    this.remember(key);
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      this.o.log(`socket: ${type} handler took over ${this.o.ackBudgetMs}ms; acked empty`);
      this.ack(conn, id);
    }, this.o.ackBudgetMs);
    const settle = (answer: Record<string, unknown> | undefined) => {
      const late = done;
      done = true;
      clearTimeout(timer);
      if (!late && this.ack(conn, id, answer)) return;
      if (answer) this.unacked(type, payload, answer);
    };
    this.o.onEnvelope!(type, payload).then(settle, (e) => {
      this.o.log(`socket: ${type} handler failed: ${(e as Error).message}`);
      settle(undefined);
    });
  }

  // An answer that missed its ack goes to the bridge to deliver another way.
  private unacked(type: EnvelopeType, payload: Record<string, any>, answer: Record<string, unknown>): void {
    this.o.log(`socket: a ${type} answer missed its ack; delivering it another way`);
    try {
      this.o.onUnacked?.(type, payload, answer);
    } catch (e) {
      this.o.log(`socket: couldn't deliver a late ${type} answer: ${(e as Error).message}`);
    }
  }

  // Only the connection that delivered an envelope can ack it. If it closed
  // meanwhile the ack is lost (false): Slack redelivers, and the redelivery is
  // acked.
  private ack(conn: Conn, id: string, payload?: Record<string, unknown>): boolean {
    if (conn.ws.readyState !== WebSocket.OPEN) {
      this.o.log(`socket: envelope ${id}'s connection closed before its ack; dropped`);
      return false;
    }
    conn.ws.send(JSON.stringify(payload ? { envelope_id: id, payload } : { envelope_id: id }));
    return true;
  }

  private remember(key: string): void {
    this.seen.add(key);
    if (this.seen.size > SEEN_MAX) this.seen.delete(this.seen.values().next().value!);
  }

  // Every pingMs: declare a silent connection dead, else ping it. A dead
  // socket after a sleep or network change can otherwise look open forever.
  private tick(): void {
    if (this.stopped) return;
    // A connect that never opened or closed (e.g. a stalled TLS handshake).
    const p = this.pending;
    if (p && !p.hello && Date.now() - p.lastHeard > this.o.deadMs) {
      this.o.log("socket: connect attempt stalled; retrying");
      this.pending = null;
      kill(p.ws);
      if (!this.current) this.retryLater();
    }
    const c = this.current;
    if (!c) return;
    if (Date.now() - c.lastHeard > this.o.deadMs) {
      this.o.log(`socket: nothing heard for ${Math.round(this.o.deadMs / 1000)}s; reconnecting`);
      this.current = null;
      kill(c.ws);
      this.retryLater();
      return;
    }
    try {
      (c.ws as WebSocket & { ping?: () => void }).ping?.();
    } catch {}
  }
}

// Drop a socket now, without waiting on a close handshake a dead peer won't answer.
function kill(ws: WebSocket): void {
  const w = ws as WebSocket & { terminate?: () => void };
  if (w.terminate) w.terminate();
  else w.close();
}
