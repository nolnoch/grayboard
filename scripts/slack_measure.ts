// #1736 §0 M1–M4: measures what the slash-command design depends on against a real Slack app (W1, the dev test app
// made from deploy/slack-org-manifest.yaml), with an operator at Slack and at this terminal. It connects over Socket
// Mode itself, so no grayboard server or bridge may hold the app's socket while it runs: Slack spreads envelopes over
// every open connection.
//
//   SLACK_APP_TOKEN=xapp-… SLACK_BOT_TOKEN=xoxb-… bun scripts/slack_measure.ts [--only m1,m3,m4,m2] [--command /grayboard]
//
// It writes every frame, raw, to .e2e-runs/slack-measure-<time>/frames.jsonl (gitignored: it holds real IDs), the
// results to results.json there, prints the summary to record in #1736 §0, and writes M3's and M4's payloads, reduced to
// the fields the tests read and with every Slack ID and every real name Slack could echo (see names) replaced by stand-ins, to
// tests/fixtures/slack-live/, which src/bridge/slack_live.test.ts runs through the parsers.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { SLACK_API, SlackWeb } from "../src/bridge/web.ts";

export const FIXTURE_DIR = join(import.meta.dir, "../tests/fixtures/slack-live");
/** §0 M2: the ack delays to try, in ms after the envelope arrived. */
export const DELAYS = [1000, 2000, 2500, 3000, 3500];
/** What an ack needs for the trip back to Slack: the budget is the longest delay Slack accepted, less this. */
export const ACK_MARGIN_MS = 500;
/** A command or interaction no step takes within this is acked anyway, under Slack's 3 s, so Slack never shows "did not respond". */
export const STRAY_MS = 2000;
const STEPS = ["m1", "m3", "m4", "m2"] as const;
type Step = (typeof STEPS)[number];

type Envelope = { type: string; envelope_id: string; payload: Record<string, any>; retry_attempt?: number; retry_reason?: string; received: number };

export type MeasureOptions = {
  appToken: string;
  botToken: string;
  command: string;
  steps: Step[];
  /** Tell the operator to do something at Slack; the script then waits for what it sends. */
  instruct: (text: string) => void;
  /** Ask the operator a question; resolves to the line typed, or rejects once signal aborts. */
  ask: (question: string, signal?: AbortSignal) => Promise<string>;
  runDir: string;
  fixtureDir?: string;
  apiUrl?: string;
  delays?: number[];
  /** How long to wait for the operator to do what instruct said before asking what Slack showed. */
  waitMs?: number;
  /** How long a command or interaction no step takes waits before it is acked anyway. */
  strayMs?: number;
  /** How long after a late ack to watch for Slack redelivering its envelope. */
  redeliveryMs?: number;
};

type Accept = { delay: number; accepted: boolean; seen: string; redelivered: number };
export type Results = {
  m1?: { where: string; received: boolean; channel_id?: string; channel_name?: string; seen?: string }[];
  m2?: Record<"slash_commands" | "block_suggestion" | "view_submission", Accept[]>;
  m3?: Record<string, { text: string; blocks?: unknown }>;
  m4?: { text: string; escaped: boolean };
  ackBudgetMs?: number;
};

export async function measure(o: MeasureOptions): Promise<Results> {
  const fixtures = o.fixtureDir ?? FIXTURE_DIR;
  const delays = o.delays ?? DELAYS;
  const waitMs = o.waitMs ?? 600_000;
  const strayMs = o.strayMs ?? STRAY_MS;
  const redeliveryMs = o.redeliveryMs ?? 8_000;
  const api = o.apiUrl ?? SLACK_API;
  const app = new SlackWeb(o.appToken, api);
  const bot = new SlackWeb(o.botToken, api);
  mkdirSync(o.runDir, { recursive: true });
  const frames = join(o.runDir, "frames.jsonl");
  const log = (dir: "in" | "out", frame: unknown) => appendFileSync(frames, `${JSON.stringify({ t: Date.now(), dir, frame })}\n`);

  const me = await bot.call<{ user_id: string; team: string }>("auth.test");
  o.instruct(`Connected as bot ${me.user_id} in ${me.team}. Stop any grayboard server or bridge using this app before going on.`);

  const { url } = await app.call<{ url: string }>("apps.connections.open");
  const ws = new WebSocket(url);
  const queue: Envelope[] = [];
  let envelopes = 0;
  let wake: (() => void) | null = null;
  const send = (frame: Record<string, unknown>) => (log("out", frame), ws.send(JSON.stringify(frame)));
  const strays = new Map<Envelope, ReturnType<typeof setTimeout>>();
  // An envelope no step wants. An event was acked on arrival; a first-try command is told why nothing happened, since
  // otherwise its operator sees a silent success and the script waits on.
  const discard = (e: Envelope) => {
    if (e.type === "events_api") return;
    const stray = e.type === "slash_commands" && !e.retry_attempt;
    const text = `\`${e.payload.command} ${e.payload.text ?? ""}\` arrived while the script wasn't waiting for it; run what the terminal asks for, when it asks.`;
    send({ envelope_id: e.envelope_id, ...(stray ? { payload: { response_type: "ephemeral", text } } : {}) });
  };
  const take = (e: Envelope) => (clearTimeout(strays.get(e)), strays.delete(e));
  await new Promise<void>((resolve, reject) => {
    ws.onerror = () => reject(new Error("Socket Mode connection failed"));
    ws.onmessage = (ev) => {
      const frame = JSON.parse(String(ev.data));
      log("in", frame);
      if (frame.type === "hello") return resolve();
      if (!frame.envelope_id) return;
      // An event is acked at once, as the bridge does; a command or an interaction waits for the step that wants it.
      envelopes++;
      if (frame.type === "events_api") send({ envelope_id: frame.envelope_id });
      const e: Envelope = { ...frame, received: performance.now() };
      queue.push(e);
      // Nothing drains the queue while the script waits on the operator; Slack still needs its ack in 3 s.
      if (frame.type !== "events_api") {
        strays.set(e, setTimeout(() => {
          strays.delete(e);
          const i = queue.indexOf(e);
          if (i >= 0) discard(queue.splice(i, 1)[0]!);
        }, strayMs));
      }
      wake?.();
    };
  });

  // The next envelope the predicate takes, or null after ms (never, if Infinity) or once signal aborts. Envelopes before
  // it that no step wants are discarded.
  const next = async (want: (e: Envelope) => boolean, ms = waitMs, signal?: AbortSignal): Promise<Envelope | null> => {
    const until = Date.now() + ms;
    for (;;) {
      if (signal?.aborted) return null;
      while (queue.length) {
        const e = queue.shift()!;
        take(e);
        if (want(e)) return e;
        discard(e);
      }
      const left = until - Date.now();
      if (left <= 0) return null;
      await new Promise<void>((r) => {
        const t = Number.isFinite(left) ? setTimeout(r, left) : undefined;
        const done = () => (clearTimeout(t), signal?.removeEventListener("abort", done), r());
        signal?.addEventListener("abort", done);
        wake = done;
      });
      wake = null;
    }
  };
  // Tell the operator what to do and wait for what it sends. After waitMs, ask what Slack showed while still taking a
  // late arrival: Enter repeats the instruction; anything typed is returned as seen.
  const waitFor = async (instruction: string, want: (e: Envelope) => boolean): Promise<Envelope | { seen: string }> => {
    for (;;) {
      o.instruct(instruction);
      const e = await next(want);
      if (e) return e;
      const ac = new AbortController();
      const late = next(want, Infinity, ac.signal);
      // No envelope at all since connecting: Slack is likely sending the command to another installed app with the same one.
      const collision = envelopes ? "" : ` No envelope has arrived since connecting: if another installed app also has ${o.command}, Slack may be sending it there; pick this app in the autocomplete, or rerun with --command set to a command only this app has.`;
      const answer = o.ask(`Nothing arrived in ${Math.round(waitMs / 1000)} s.${collision} Enter to keep waiting, or type what Slack showed:`, ac.signal).catch(() => null);
      const first = await Promise.race([late.then(() => null), answer]);
      ac.abort();
      // The envelope wins even if the operator answered in the same moment.
      const got = await late;
      await answer;
      if (got) return got;
      const seen = (first ?? "").trim();
      if (seen) return { seen };
    }
  };
  const need = async (name: string, instruction: string, want: (e: Envelope) => boolean): Promise<Envelope> => {
    const r = await waitFor(instruction, want);
    if ("seen" in r) throw new Error(`${name}: nothing arrived; Slack showed: ${r.seen}`);
    return r;
  };
  const ackAt = async (e: Envelope, delay: number, payload?: Record<string, unknown>) => {
    const wait = e.received + delay - performance.now();
    if (wait > 0) await Bun.sleep(wait);
    send({ envelope_id: e.envelope_id, ...(payload ? { payload } : {}) });
  };
  // Envelopes Slack sent again after a late ack, matched by what identifies the original.
  const redelivered = async (key: (e: Envelope) => unknown, of: Envelope): Promise<number> => {
    let n = 0;
    while (await next((e) => (e.retry_attempt ?? 0) > 0 && key(e) === key(of), redeliveryMs)) n++;
    return n;
  };
  const yes = async (q: string): Promise<{ ok: boolean; seen: string }> => {
    const a = (await o.ask(`${q} [y, or type what Slack showed instead]`)).trim();
    return { ok: /^y(es)?$/i.test(a), seen: a };
  };
  const cmd = (text: string) => (e: Envelope) => e.type === "slash_commands" && String(e.payload.text ?? "").trim() === text;
  const event = (e: Envelope) => e.type === "events_api" && e.payload.event?.type === "message" && !e.payload.event.bot_id && !e.payload.event.subtype;

  const results: Results = {};
  // Every real name a fixture could carry: the member name typed, each command's sender (Slack writes an autocompleted
  // member into a command's text as their username) and each mentioned member's names. A name learned late still
  // reaches a fixture written early: every fixture is rewritten whenever one is added.
  const names = new Set<string>();
  const kept = new Map<string, unknown>();
  const learn = (...xs: unknown[]) => { for (const x of xs) if (typeof x === "string" && x.trim()) names.add(x.trim()); };
  const lookup = async (blocks: unknown, text: string) => {
    const ids = new Set([...text.matchAll(/<@([UW][A-Z0-9]+)/g)].map((m) => m[1]!));
    JSON.stringify(blocks ?? null, (k, v) => (k === "user_id" && typeof v === "string" && ids.add(v), v));
    for (const user of ids) {
      const r = await bot.call<{ user: { name?: string; real_name?: string; profile?: { display_name?: string; real_name?: string } } }>("users.info", { user });
      learn(r.user.name, r.user.real_name, r.user.profile?.display_name, r.user.profile?.real_name);
    }
  };
  const fixture = (name: string, value: unknown) => {
    kept.set(name, value);
    mkdirSync(fixtures, { recursive: true });
    for (const [n, v] of kept) writeFileSync(join(fixtures, `${n}.json`), `${JSON.stringify(redact(v, [...names]), null, 2)}\n`);
  };

  for (const step of o.steps) {
    if (step === "m1") {
      results.m1 = [];
      for (const where of ["the app's Messages tab (its DM)", "a private channel the app's bot is a member of"]) {
        const e = await waitFor(`M1: run \`${o.command} m1\` in ${where}. Slack's hint shows the real usage (dm <handle> <text> | …); type m1 anyway.`, cmd("m1"));
        if ("seen" in e) {
          results.m1.push({ where, received: false, seen: e.seen });
        } else {
          await ackAt(e, 0, { response_type: "ephemeral", text: `M1: received from ${e.payload.channel_id}` });
          results.m1.push({ where, received: true, channel_id: e.payload.channel_id, channel_name: e.payload.channel_name });
        }
      }
    }

    if (step === "m3" || step === "m4") {
      // Only the fields the tests read go into a committed fixture.
      const member = step === "m3" ? (await o.ask("M3: which workspace member will you type after @? Give one word, as Slack's autocomplete matches it (their names are replaced by \"name\" in the fixtures).")).trim() : undefined;
      learn(member);
      const cases: [string, string, "message" | "command"][] = step === "m3"
        ? [
            ["m3-mangled-message", `@${member}.surname@example.com/lane hello`, "message"],
            ["m3-plain-message", `@${member} hello`, "message"],
            ["m3-mangled-command", `dm @${member}.surname@example.com/lane hello`, "command"],
            ["m3-plain-command", `dm @${member} hello`, "command"],
          ]
        : [["m4-command", "dm fe a<b & c", "command"]];
      for (const [name, typed, kind] of cases) {
        if (kind === "message") {
          const e = await need(name, `${step.toUpperCase()}: in the app's DM, send exactly: ${typed}  (let Slack turn @${member} into a mention)`, event);
          const { text, blocks } = e.payload.event;
          await lookup(blocks, text);
          fixture(name, { source: "message", typed, text, blocks });
          (results.m3 ??= {})[name] = { text, blocks };
        } else {
          const e = await need(name, `${step.toUpperCase()}: run: ${o.command} ${typed}`, (x) => x.type === "slash_commands" && String(x.payload.text ?? "").startsWith("dm "));
          await ackAt(e, 0, { response_type: "ephemeral", text: `${step.toUpperCase()}: recorded` });
          const text = String(e.payload.text);
          learn(e.payload.user_name);
          fixture(name, { source: "command", command: e.payload.command, typed, text });
          if (step === "m3") (results.m3 ??= {})[name] = { text };
          else results.m4 = { text, escaped: /&(amp|lt|gt);/.test(text) };
        }
      }
    }

    if (step === "m2") {
      const m2: NonNullable<Results["m2"]> = { slash_commands: [], block_suggestion: [], view_submission: [] };
      results.m2 = m2;
      for (const delay of delays) {
        const e = await need("M2", `M2: run \`${o.command} m2\` (ack after ${delay} ms).`, cmd("m2"));
        await ackAt(e, delay, { response_type: "ephemeral", text: `M2: acked ${delay} ms after receipt` });
        const again = await redelivered((x) => x.payload.trigger_id, e);
        const a = await yes(`M2: did Slack show "M2: acked ${delay} ms after receipt"?`);
        m2.slash_commands.push({ delay, accepted: a.ok, seen: a.seen, redelivered: again });
      }

      const open = await need("M2", `M2: run \`${o.command} m2modal\` to open the test modal.`, cmd("m2modal"));
      await ackAt(open, 0);
      await bot.call("views.open", { trigger_id: open.payload.trigger_id, view: MODAL });
      const interaction = (kind: string) => (e: Envelope) => e.type === "interactive" && e.payload.type === kind;

      for (const delay of delays) {
        const e = await need("M2", `M2: in the modal, type one letter into the picker (options acked after ${delay} ms).`, interaction("block_suggestion"));
        await ackAt(e, delay, { options: [{ text: { type: "plain_text", text: `acked after ${delay} ms` }, value: `d${delay}` }] });
        const again = await redelivered((x) => `${x.payload.action_id}:${x.payload.value}`, e);
        const a = await yes(`M2: did the picker offer "acked after ${delay} ms"?`);
        m2.block_suggestion.push({ delay, accepted: a.ok, seen: a.seen, redelivered: again });
        // Keystrokes after the one measured each sent their own; they are answered empty.
        await next(() => false, 0);
      }

      for (const delay of delays) {
        const e = await need("M2", `M2: press Submit in the modal (errors acked after ${delay} ms).`, interaction("view_submission"));
        await ackAt(e, delay, { response_action: "errors", errors: { m2_text: `acked after ${delay} ms` } });
        const again = await redelivered((x) => x.payload.view?.id, e);
        const a = await yes(`M2: did the modal stay open with the field error "acked after ${delay} ms"?`);
        m2.view_submission.push({ delay, accepted: a.ok, seen: a.seen, redelivered: again });
      }
      o.instruct("M2: close the modal.");
      results.ackBudgetMs = ackBudget(m2);
    }
  }

  for (const t of strays.values()) clearTimeout(t);
  ws.close();
  writeFileSync(join(o.runDir, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
  return results;
}

const MODAL = {
  type: "modal",
  title: { type: "plain_text", text: "M2 measurement" },
  submit: { type: "plain_text", text: "Submit" },
  close: { type: "plain_text", text: "Close" },
  blocks: [
    { type: "input", block_id: "m2_pick", label: { type: "plain_text", text: "Picker" }, optional: true, element: { type: "external_select", action_id: "pick", min_query_length: 1 } },
    { type: "input", block_id: "m2_text", label: { type: "plain_text", text: "Text" }, element: { type: "plain_text_input", action_id: "text" } },
  ],
};

/** The longest delay every interaction kind had accepted at it and at each shorter one, less the trip back. */
export function ackBudget(m2: NonNullable<Results["m2"]>): number {
  const longest = (rows: Accept[]) => {
    let ok = 0;
    for (const r of [...rows].sort((a, b) => a.delay - b.delay)) {
      if (!r.accepted) break;
      ok = r.delay;
    }
    return ok;
  };
  return Math.max(0, Math.min(...Object.values(m2).map(longest)) - ACK_MARGIN_MS);
}

/** Every Slack ID becomes a stand-in with its kind's letter (the same ID, the same stand-in), and every real name, and
 * each word of one (3 letters or more), "name". */
export function redact(value: unknown, names: string[] = []): unknown {
  const ids = new Map<string, string>();
  const words = new Set(names.flatMap((n) => [n, ...n.split(/[\s._-]+/).filter((w) => w.length >= 3)]));
  const alternation = [...words].sort((a, b) => b.length - a.length).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const name = alternation ? new RegExp(alternation, "gi") : null;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      const s = v.replace(/\b([UWBTCDGEA])[A-Z0-9]{8,}\b/g, (id, kind: string) => {
        if (!ids.has(id)) ids.set(id, `${kind}0EXAMPLE${ids.size + 1}`);
        return ids.get(id)!;
      });
      return name ? s.replace(name, "name") : s;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value);
}

export function summary(r: Results): string {
  const lines: string[] = [];
  for (const m of r.m1 ?? []) lines.push(`- M1 ${m.where}: ${m.received ? `received (channel ${m.channel_name ?? m.channel_id})` : `not received; Slack showed: ${m.seen}`}`);
  for (const [kind, rows] of Object.entries(r.m2 ?? {})) {
    lines.push(`- M2 ${kind}: ${rows.map((x) => `${x.delay} ms ${x.accepted ? "accepted" : `refused (${x.seen})`}${x.redelivered ? `, redelivered ×${x.redelivered}` : ""}`).join("; ")}`);
  }
  if (r.ackBudgetMs !== undefined) lines.push(`- ACK_BUDGET_MS: ${r.ackBudgetMs} (src/bridge/socket.ts)`);
  for (const [name, m] of Object.entries(r.m3 ?? {})) lines.push(`- M3 ${name}: text ${JSON.stringify(m.text)}`);
  if (r.m4) lines.push(`- M4: text ${JSON.stringify(r.m4.text)}: ${r.m4.escaped ? "entity-escaped, as the manifest's should_escape: true asks; Relay.onCommand decodes it (decodeCommand)" : "not escaped: the manifest's should_escape isn't true"}`);
  return lines.join("\n");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const appToken = process.env.SLACK_APP_TOKEN;
  const botToken = process.env.SLACK_BOT_TOKEN;
  if (!appToken?.startsWith("xapp-") || !botToken?.startsWith("xoxb-")) {
    console.error("set SLACK_APP_TOKEN (xapp-…) and SLACK_BOT_TOKEN (xoxb-…) to the dev test app's tokens");
    process.exit(2);
  }
  const only = flag("--only")?.split(",") ?? [...STEPS];
  const bad = only.filter((s) => !STEPS.includes(s as Step));
  if (bad.length) {
    console.error(`unknown step ${bad.join(", ")}: one of ${STEPS.join(", ")}`);
    process.exit(2);
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const runDir = join(import.meta.dir, "../.e2e-runs", `slack-measure-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  const results = await measure({
    appToken,
    botToken,
    command: flag("--command") ?? process.env.GRAYBOARD_SLACK_COMMAND ?? "/grayboard",
    steps: STEPS.filter((s) => only.includes(s)),
    instruct: (text) => console.log(`\n» ${text}`),
    // An aborted question (the awaited envelope arrived) rejects; the line the operator had begun is dropped.
    ask: (q, signal) => (signal ? rl.question(`? ${q} `, { signal }) : rl.question(`? ${q} `)),
    runDir,
  });
  rl.close();
  console.log(`\nRecord in #1736 §0:\n${summary(results)}\n\nFrames and results: ${runDir}`);
  if (results.m3 || results.m4) console.log(`Fixtures: ${FIXTURE_DIR} (check the diff for names before committing)`);
}
