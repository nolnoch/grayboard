// Routing between one human's grayboard handle and one private Slack channel.
//
// Grayboard → Slack: each channel notification the bridge's `grayboard mcp`
// child pushes goes into the outbox, then out to Slack in order. A grayboard
// thread (DM or board) maps to one Slack thread, keyed on the grayboard root.
//
// Slack → grayboard: the owner's replies in a mapped thread become threaded
// replies (dm_send / board_post with parent_id), so only that conversation's
// agents wake. A top-level "@handle …" or "#board …" starts a new one.
//
// Attachments go both ways: an item's files and text go to Slack as one
// message, and files the owner shares in Slack ride on the dm_send/board_post.
// A file Slack won't take goes back to its sender as a reply.
import {
  DEFAULT_ATTACHMENT_LIMITS, SizeTally, checkFile, parseAttachmentsMeta, sanitizeFilename,
  type AttachmentFile, type AttachmentInfo, type AttachmentLimits,
} from "../shared/attachments.ts";
import { sha256Hex } from "../shared/hash.ts";
import { closestNames } from "../core/bindings.ts";
import { addressParts } from "../core/addresses.ts";
import { REACH_MIN_PREFIX, SUGGEST_MAX, SUGGEST_PROBE_LIMIT, suggestCutoff, suggestPrefixes, type PostableBoard, type ReachRow } from "../core/reach.ts";
import { BOARD, DEFAULT_COMMAND, headMention, help, hint, parseCommand, type Command } from "./commands.ts";
import { decodeCommand, fromSlack } from "./slack_text.ts";
import type { EnvelopeType } from "./socket.ts";
import { ALIAS_VALUE, DM_VIEW, ephemeralAck, OPTIONS_MAX, OPTION_VALUE_MAX, POST_VIEW, handleOption, option, pickerView, readSubmission, type Option, type PickerKind } from "./views.ts";
import { viaLabel } from "../shared/notifications.ts";
import type { SendResult } from "../shared/protocol.ts";
import type { Store, ThreadRow } from "./store.ts";
import { SlackError, SlackUnavailable, type SlackWeb } from "./web.ts";

// The thread map and progress may answer with a promise (a server's async store, #807 P3 A5); the relay awaits each.
// The outbox stays synchronous: `notify` stores an item before anything else can fail, and a server's is memory.
type MaybeAsync<F> = F extends (...args: infer A) => infer R ? (...args: A) => R | Promise<R> : never;
type Stored = "thread" | "byTs" | "addThread" | "advance" | "progress" | "setProgress" | "done";
/** The thread map and outbox: store.ts locally, the server's tables and acks in server mode. */
export type RelayStore = Pick<Store, "enqueue" | "pending"> & { [K in Stored]: MaybeAsync<Store[K]> };

export type ChannelParams = { content: string; meta: Record<string, string> };

// A refusal's `code` (`id_ended`, `not_found`, …) when the bus gave one: the relay words a few for the Slack reader (#428).
export type ToolResult = { ok: true; value: any } | { ok: false; error: string; code?: string };

/** A file the owner shared in Slack, checked and downloaded. */
export type SlackFile = AttachmentFile & { slack_file: string };

/** The bridge's grayboard session, acting as the owner's human handle. */
export type Bus = {
  call(name: string, args: Record<string, unknown>): Promise<ToolResult>;
  /** An attachment the human can read, with its bytes; throws why not. */
  attachment(id: number): Promise<AttachmentInfo & { data: Uint8Array }>;
  /** Runs `send` with the dm_send/board_post arguments that carry `files`. */
  withFiles<T>(files: SlackFile[], send: (extra: Record<string, unknown>) => Promise<T>): Promise<T>;
  /** The handles the human may reach whose address or name starts with `prefix` (lowercased), ranked, at most `limit` (#1736 §4). */
  reachable(prefix: string, limit: number): Promise<ReachRow[]>;
  /** The alias with this id if the human may reach it, else undefined, the same for an unknown id and a hidden one (§3). */
  reachableById(id: number): Promise<ReachRow | undefined>;
  /** The unarchived boards the human may post to whose name starts with `prefix`, in name order, at most `limit` (§4). */
  postable(prefix: string, limit: number): Promise<PostableBoard[]>;
};

/** How a command or a picker's submission ended, for the org bridge's audit (#1736 §8) or the local bridge's log. */
export type CommandRecord = {
  kind: "command" | "submission";
  verb: Command["verb"];
  /** As resolved when a send was accepted; on a refusal as typed, never an address an `alias:` id resolved to. */
  target?: string;
  outcome: "sent" | "refused" | "failed" | "answered";
  code?: string;
  callback_id?: PickerKind;
  /** The channel a command was typed in; a submission names none. */
  channel?: string;
};

export type RelayOptions = {
  channel: string;
  owner: string;
  log?: (msg: string) => void;
  /** Detail for checking Slack's behavior live (GRAYBOARD_SLACK_DEBUG). */
  debug?: (msg: string) => void;
  /** A failure retrying can't fix (bad token, bot not in the channel). */
  onFatal: (reason: string) => void;
  /** Backoff between retries of a post Slack couldn't take. */
  retryMs?: number;
  /** How a handle reads in Slack; on a server, your own agents go by bare name. */
  label?: (handle: string) => string;
  /** The bus's size caps, checked on Slack's sizes before downloading. */
  attachmentLimits?: AttachmentLimits;
  /** Each grayboard attachment Slack took, for a server's audit log; thread_ts null when Slack didn't say where. */
  onFileSent?: (f: { attachment: number; sha256: string; slack_file: string; thread_ts: string | null }) => void;
  /** Each grayboard attachment that didn't reach Slack, once, when its sender is told. */
  onFileRefused?: (f: Refused) => void;
  /** How long to look in files.info for the message a file share made, which can lag the share. */
  shareWaitMs?: number;
  /** The configured slash command, named in the hint and the help (#1736). */
  command?: string;
  /** The bridge's own bot user (auth.test's user_id): a mention of it at a message's head is stripped (#1736 §6). */
  bot?: string;
  /** Where conversations a command starts land, as the answer names it: "your DM with this app", "this bridge's channel". */
  home?: string;
  /** Each command and submission's outcome (#1736 §8). */
  onCommandOutcome?: (r: CommandRecord) => void;
  /** The bus scopes handles per user (a server), so a short prefix still finds the user's own; in local mode it finds none. */
  ownScope?: boolean;
};

// A board or send operation's result, for a message (a reaction and a thread reply) or a command (an ephemeral answer).
type Outcome = { ok: boolean; text?: string; code?: string; target?: string; failed?: boolean; react?: boolean };

// via: the child session (a harness subagent, #523) that wrote it under `from`, from the channel meta.
type Item = { kind: "dm" | "board"; board: string | null; root: number; id: number; from: string; via?: string; body: string; attachments: number[] };

type UploadedFile = { id: string; title: string; attachment: number; sha256: string };

/** A file that won't reach Slack; attachment null when the relay couldn't tell which. */
export type Refused = { attachment: number | null; name: string; why: string; sha256?: string };

// How far one outbox item got, kept in the store so neither a retry nor a
// restart posts it twice or shares its files twice.
type Progress = {
  /** Uploaded to Slack, waiting to be shared with the text. */
  files?: UploadedFile[];
  /** Files that won't reach Slack. */
  refused?: Refused[];
  /** The item's message is in Slack and the thread map knows it. */
  posted?: boolean;
  /** Why the item counts as given up on, if it does (the outbox row's error). */
  error?: string | null;
  /** The sender heard which files didn't reach Slack. */
  told?: boolean;
};

// Slack's markdown_text and markdown block limit is 12,000 chars; leave room
// for the header. The body and a note of files that didn't make it share this.
const MAX_BODY = 11_500;
const MAX_NOTE = 3_000;
const SHARE_POLLS = 10;
const CHECK = "white_check_mark";
// A picker's keystroke slower than this logs a warning: a measurement, not a cutoff (§3).
const SUGGEST_WARN_MS = 500;
// The `peers` and `boards` lists' length (§2).
const LIST_MAX = 50;
// An anchor's excerpt of the text that started its conversation (§5).
const ANCHOR_MAX = 200;
const UNREACHABLE = "that handle isn't one you can reach";


export class Relay {
  private draining = false;
  private drained: Promise<void> = Promise.resolve();
  private finishDrain?: () => void;
  private again = false;
  private stopped = false;
  private readonly log: (msg: string) => void;
  private readonly debug: (msg: string) => void;
  private readonly retryMs: number;
  private readonly limits: AttachmentLimits;
  private readonly shareWaitMs: number;
  private readonly command: string;
  private readonly home: string;
  // Slack → bus events, one at a time in arrival order: a reply reads its
  // thread's last_id, which the message before it may still be sending.
  private inbound: Promise<void> = Promise.resolve();
  // New threads from Slack whose bus call is out and whose mapping isn't
  // stored yet (`mapping`).
  private unmapped = new Set<Promise<void>>();
  private publishing: { done: Promise<void>; finish: () => void } | null = null;

  constructor(
    private readonly store: RelayStore,
    private readonly bus: Bus,
    private readonly slack: SlackWeb,
    private readonly o: RelayOptions,
  ) {
    this.log = o.log ?? (() => {});
    this.debug = o.debug ?? (() => {});
    this.retryMs = o.retryMs ?? 5000;
    this.limits = o.attachmentLimits ?? DEFAULT_ATTACHMENT_LIMITS;
    this.shareWaitMs = o.shareWaitMs ?? 10_000;
    this.command = o.command ?? DEFAULT_COMMAND;
    this.home = o.home ?? "this bridge's channel";
  }

  stop(): void {
    this.stopped = true;
    this.publishing?.finish();
  }

  /** After stop, wait before closing the store; never awaited from a relay callback. */
  async settled(): Promise<void> {
    await Promise.all([this.drained, this.inbound]);
  }

  // ── grayboard → Slack ──────────────────────────────────────────────────────

  /** A channel notification from the child. Stored before anything else can fail. */
  notify(params: ChannelParams): void {
    // A digest only says a board has unread posts; on a phone that's noise.
    if (this.stopped || params.meta?.kind === "digest") return;
    this.store.enqueue(params);
    void this.drain();
  }

  /** Post everything in the outbox, oldest first. Safe to call any time. */
  async drain(): Promise<void> {
    if (this.draining) {
      this.again = true;
      return;
    }
    this.draining = true;
    this.drained = new Promise(resolve => { this.finishDrain = resolve; });
    try {
      do {
        this.again = false;
        for (const row of this.store.pending()) {
          if (this.stopped) return;
          await this.deliver(row.id, JSON.parse(row.params) as ChannelParams);
        }
      } while (this.again && !this.stopped);
    } catch (e) {
      // The row stays in the outbox for the next drain or the next run.
      if (!this.stopped) this.log(`outbox: ${(e as Error).message}`);
    } finally {
      this.draining = false;
      this.finishDrain?.();
      this.finishDrain = undefined;
    }
  }

  // Retries until Slack takes it, except for errors a retry can't fix.
  private async deliver(id: number, p: ChannelParams): Promise<void> {
    const progress = ((await this.store.progress(id)) ?? {}) as Progress;
    const save = async () => { await this.store.setProgress(id, progress); };
    for (;;) {
      try {
        await this.forward(p, progress, save);
        await this.store.done(id, progress.error ?? null);
        return;
      } catch (e) {
        if (e instanceof SlackError) {
          if (e.fatal) {
            this.stop();
            this.o.onFatal(e.message);
            return;
          }
          // E.g. msg_too_long: this one message can't be posted; keep going.
          this.log(`slack: gave up on outbox ${id}: ${e.message}`);
          await this.store.done(id, e.code);
          return;
        }
        if (!(e instanceof SlackUnavailable)) throw e;
        this.log(`${e.message}; retrying in ${Math.round(this.retryMs / 1000)}s`);
        await Bun.sleep(this.retryMs);
        if (this.stopped) return;
      }
    }
  }

  private async forward(p: ChannelParams, progress: Progress, save: () => Promise<void>): Promise<void> {
    const m = p.meta ?? {};
    let attachments: number[] = [];
    try {
      attachments = parseAttachmentsMeta(m.attachments);
    } catch (e) {
      // The meta format changed under the relay: say so rather than drop the files.
      progress.refused ??= [{ attachment: null, name: "its files", why: (e as Error).message }];
    }
    const base = { from: m.from ?? "?", ...(m.via ? { via: m.via } : {}), body: p.content, attachments };
    if (m.board && m.post_id) {
      const id = Number(m.post_id);
      const root = m.parent_id ? await this.boardRoot(m.board, id) : id;
      await this.postItem({ kind: "board", board: m.board, root, id, ...base }, progress, save);
    } else if (m.message_id) {
      const id = Number(m.message_id);
      const root = m.parent_id ? await this.dmRoot(id) : id;
      await this.postItem({ kind: "dm", board: null, root, id, ...base }, progress, save);
    }
  }

  // The text and files as one Slack message: files.completeUploadExternal
  // with the text as a markdown block, or chat.postMessage when no file made
  // it. Each step is saved in `progress` before the next, so a retry or a
  // restart resumes where this one stopped.
  private async postItem(x: Item, progress: Progress, save: () => Promise<void>): Promise<void> {
    const name = this.o.label?.(x.from) ?? x.from;
    if (!progress.posted) {
      if (x.attachments.length && !progress.files) {
        await this.upload(x.attachments, progress);
        await save();
      }
      // Taken before the read as well as after it: a mapping that finishes while the read awaits stored its row
      // after the read began.
      const before = [...this.unmapped];
      let row = await this.store.thread(x.kind, x.board, x.root);
      // The owner's message that started this thread may still be mapping it:
      // its bus call hands the agent the root's id before it returns (#232).
      const waits = row ? [] : [...new Set([...before, ...this.unmapped])];
      if (waits.length) {
        this.debug(`outbox: ${x.kind} ${x.id} waits on ${waits.length} new thread(s) before threading`);
        await Promise.all(waits);
        // Thrown, not returned: the item stays in the outbox for the next run.
        if (this.stopped) throw new Error("relay stopped");
        row = await this.store.thread(x.kind, x.board, x.root);
      }
      const text = () => format(name, row ? null : x.board, x.body, x.id, warning(progress.refused), x.via);
      // The item's message ts; null when Slack took it but never said where.
      let ts: string | null | undefined;
      // Slack may deliver a reply before the post's HTTP response reaches us.
      let finish!: () => void;
      const publishing = row ? null : { done: new Promise<void>((r) => (finish = r)), finish: () => finish() };
      if (publishing) this.publishing = publishing;
      try {
        if (this.stopped) throw new Error("relay stopped");
        if (progress.files?.length) ts = await this.share(progress, save, text(), row?.thread_ts);
        if (ts === undefined) {
          if (this.stopped) throw new Error("relay stopped");
          ts = await this.postText(text(), name, row?.thread_ts);
        }
        if (row) await this.store.advance(row.thread_ts, x.id, x.kind === "dm" ? x.from : undefined);
        else if (ts) await this.store.addThread({ thread_ts: ts, kind: x.kind, board: x.board, root_id: x.root, peer: x.kind === "dm" ? x.from : null, last_id: x.id });
        const errors = [progress.refused?.length ? "files_refused" : null, !row && !ts ? "ts_unknown" : null].filter(Boolean);
        progress.error = errors.length ? errors.join(",") : null;
        progress.posted = true;
        await save();
      } finally {
        publishing?.finish();
        if (this.publishing === publishing) this.publishing = null;
      }
      if (!row && !ts) {
        this.log(`slack: no ts for grayboard ${x.kind} ${x.id}; its Slack thread isn't mapped`);
        await this.say(null, `⚠️ Slack didn't say where it put ${x.kind === "dm" ? "message" : "post"} ${x.id} from ${name}, so replies in that thread won't reach grayboard. Answer in the next message of that conversation instead.`);
      }
    }
    if (progress.refused?.length && !progress.told) {
      this.log(`slack: files on ${x.kind} ${x.id} not delivered: ${listRefused(progress.refused)}`);
      for (const r of progress.refused) this.o.onFileRefused?.(r);
      await this.tell(x, progress.refused);
      progress.told = true;
      await save();
    }
  }

  // Uploads each file. Keeps the ones Slack takes and says why for the rest
  // (Slack refused the type or size, the workspace blocks uploads, the app
  // lacks files:write, the bus wouldn't give the file). Only Slack being
  // unavailable, or a fatal error, throws.
  private async upload(ids: number[], progress: Progress): Promise<void> {
    const files: UploadedFile[] = [];
    const refused = [...(progress.refused ?? [])];
    for (const id of ids) {
      let a: AttachmentInfo & { data: Uint8Array };
      try {
        a = await this.bus.attachment(id);
      } catch (e) {
        refused.push({ attachment: id, name: `attachment ${id}`, why: (e as Error).message });
        continue;
      }
      // What goes to Slack must be what the bus stored; the audit row names this hash.
      const sha256 = sha256Hex(a.data);
      if (sha256 !== a.sha256) {
        refused.push({ attachment: id, name: a.filename, why: "its bytes don't match the stored sha256", sha256 });
        continue;
      }
      try {
        const u = await this.slack.call<{ upload_url: string; file_id: string }>(
          "files.getUploadURLExternal",
          { filename: a.filename, length: a.data.length },
          { form: true },
        );
        await this.slack.upload(u.upload_url, a.data);
        files.push({ id: u.file_id, title: a.filename, attachment: id, sha256 });
      } catch (e) {
        refused.push({ attachment: id, name: a.filename, why: refusal(e), sha256 });
      }
    }
    progress.files = files;
    progress.refused = refused;
  }

  // Shares the uploaded files with the text as one message. Returns its ts
  // (the thread's, for a reply), null if Slack took it but never said where,
  // or undefined if Slack refused it, with the files moved to `refused` for a
  // text-only post. A retry after a lost answer just completes again: Slack
  // answers a repeat ok, posts nothing new, and names the first share
  // (measured live, PR #135). It takes no `username` (measured: ignored), so
  // the sender's name rides only in the text (`format`).
  private async share(progress: Progress, save: () => Promise<void>, text: string, threadTs: string | undefined): Promise<string | null | undefined> {
    const files = progress.files!;
    let answer: { files?: Record<string, any>[] };
    try {
      answer = await this.slack.call(
        "files.completeUploadExternal",
        {
          files: files.map(({ id, title }) => ({ id, title })),
          channel_id: this.o.channel,
          ...(threadTs ? { thread_ts: threadTs } : {}),
          blocks: [{ type: "markdown", text }],
        },
        { form: true },
      );
    } catch (e) {
      const why = refusal(e);
      progress.refused = [...(progress.refused ?? []), ...files.map((f) => ({ attachment: f.attachment, name: f.title, why, sha256: f.sha256 }))];
      progress.files = [];
      await save();
      return undefined;
    }
    // A first answer's shares are empty (they lag); a repeat's name the message.
    const ts = threadTs ?? this.shareIn(answer.files?.[0]) ?? (await this.sharedTs(files[0]!.id));
    for (const f of files) this.o.onFileSent?.({ attachment: f.attachment, sha256: f.sha256, slack_file: f.id, thread_ts: ts });
    return ts;
  }

  // The ts of the message that shared this file object in this channel, if Slack says yet.
  private shareIn(file: Record<string, any> | undefined): string | null {
    const shares = file?.shares ?? {};
    const ts = (shares.private?.[this.o.channel] ?? shares.public?.[this.o.channel])?.[0]?.ts;
    return ts ? String(ts) : null;
  }

  // The ts of the message that shared `file` in this channel, from files.info.
  // Polled, since a file's shares can lag its share. Null if it never shows,
  // or the app can't read files (no files:read).
  private async sharedTs(file: string): Promise<string | null> {
    for (let i = 0; i < SHARE_POLLS; i++) {
      if (i) await Bun.sleep(this.shareWaitMs / SHARE_POLLS);
      let f: Record<string, any> | undefined;
      try {
        f = (await this.slack.call<{ file?: Record<string, any> }>("files.info", { file }, { form: true })).file;
      } catch (e) {
        if (!(e instanceof SlackError) || (e.fatal && e.code !== "missing_scope")) throw e;
        this.log(`slack: files.info ${file}: ${e.code}`);
        return null;
      }
      const ts = this.shareIn(f);
      this.debug(`files.info ${file} try ${i + 1}: shares in channel ${ts ? `ts=${ts}` : "none yet"}`);
      if (ts) return ts;
    }
    return null;
  }

  private async postText(text: string, name: string, threadTs: string | undefined): Promise<string> {
    const r = await this.slack.call<{ ts: string; message?: Record<string, any> }>("chat.postMessage", {
      channel: this.o.channel,
      markdown_text: text,
      username: name,
      ...(threadTs ? { thread_ts: threadTs } : {}),
    });
    this.debug(`posted ${r.ts} as username=${JSON.stringify(r.message?.username)} (asked ${JSON.stringify(name)})`);
    return r.ts;
  }

  // Files that didn't reach Slack go back to their sender, so it knows the
  // human never saw them. Sent as the human's handle, so the body says it's
  // the bridge speaking. A DM's notice replies to it; a post's is a new DM.
  private async tell(x: Item, refused: Refused[]): Promise<void> {
    const what = x.kind === "dm" ? `your message ${x.id}` : `your post ${x.id} on #${x.board}`;
    const body = `[Slack bridge] Files on ${what} didn't reach Slack, so the human hasn't seen them: ${listRefused(refused)}. The text did reach them.`;
    const r = await this.bus.call("dm_send", { to: x.from, body, ...(x.kind === "dm" ? { parent_id: x.id } : {}) });
    if (!r.ok) this.log(`slack: couldn't tell ${x.from} its files didn't reach Slack: ${r.code ? `${r.code}: ` : ""}${r.error}`);
  }

  // Notifications carry parent_id, not the root; key the map on the root so a
  // reply deep in a thread lands in the same Slack thread. If the lookup fails,
  // the item starts its own Slack thread.
  private async dmRoot(id: number): Promise<number> {
    const r = await this.bus.call("dm_thread", { thread: id });
    return r.ok && Array.isArray(r.value) && r.value[0]?.id ? Number(r.value[0].id) : id;
  }

  private async boardRoot(board: string, id: number): Promise<number> {
    const r = await this.bus.call("board_read", { board, thread: id });
    return r.ok && r.value?.posts?.[0]?.id ? Number(r.value.posts[0].id) : id;
  }

  // ── Slack → grayboard ──────────────────────────────────────────────────────

  /**
   * An events_api payload from Socket Mode, queued behind the ones before it.
   * Settles when this one has been handled; never rejects.
   */
  onEvent(payload: Record<string, any>): Promise<void> {
    const run = this.inbound.then(() => this.handle(payload)).catch((e) => this.log(`slack event failed: ${(e as Error).message}`));
    this.inbound = run;
    return run;
  }

  private async handle(payload: Record<string, any>): Promise<void> {
    if (this.stopped || payload.type !== "event_callback") return;
    const e = payload.event as Record<string, any> | undefined;
    if (!e || e.type !== "message") return;
    // Only the owner, only this channel, only new messages, with or without
    // files (no edits, deletes, joins, or bot posts, including our own).
    if (e.channel !== this.o.channel || e.user !== this.o.owner || (e.subtype && e.subtype !== "file_share") || e.bot_id) {
      if (e.channel === this.o.channel) this.debug(`ignored message ${e.ts}: subtype=${e.subtype ?? "-"} bot_id=${e.bot_id ?? "-"} user=${e.user ?? "-"}`);
      return;
    }
    const ts = String(e.ts);
    const threadTs = e.thread_ts && e.thread_ts !== e.ts ? String(e.thread_ts) : null;
    // A new conversation's head is checked raw, before fromSlack turns a mention into "@U…" (#1736 §6).
    const head = threadTs ? { ok: true as const, text: String(e.text ?? ""), bot: false } : headMention(String(e.text ?? ""), this.o.bot ?? null, this.command);
    if (!head.ok) return this.say(ts, head.error);
    const text = fromSlack(head.text).trim();
    const files: Record<string, any>[] = Array.isArray(e.files) ? e.files : [];
    if (!text && !files.length) {
      // The bot alone: it was addressed, so it answers.
      if (head.bot) await this.say(ts, hint(this.command));
      return;
    }
    try {
      if (threadTs) await this.reply(threadTs, ts, text, files);
      else await this.start(ts, text, files);
    } catch (err) {
      if (err instanceof SlackError && err.fatal) {
        this.stop();
        this.o.onFatal(err.message);
        return;
      }
      await this.say(threadTs ?? ts, `⚠️ not sent: ${(err as Error).message}`);
    }
  }

  private async reply(threadTs: string, ts: string, text: string, files: Record<string, any>[]): Promise<void> {
    // Taken before the read as well as after it: a publish that finishes while the read awaits mapped its thread
    // after the read began.
    const before = this.publishing;
    let row = await this.store.byTs(threadTs);
    const publishing = this.publishing ?? before;
    if (!row && publishing) {
      await publishing.done;
      if (this.stopped) {
        this.log(`slack: reply ${JSON.stringify(ts)} in thread ${JSON.stringify(threadTs)} not sent: relay stopped while awaiting mapping`);
        await this.say(threadTs, "Not sent: the bridge stopped while connecting this thread. Send your reply again after it restarts.");
        return;
      }
      row = await this.store.byTs(threadTs);
    }
    if (!row) {
      await this.say(threadTs, `This thread isn't connected to a grayboard conversation. ${hint(this.command)}`);
      return;
    }
    if (row.kind === "dm") await this.sendDm(row.peer!, text, files, row.last_id, ts, row);
    else await this.sendPost(row.board!, text, files, row.last_id, ts, row);
  }

  // With files attached, "@handle" or "#board" alone is a whole message.
  private async start(ts: string, text: string, files: Record<string, any>[]): Promise<void> {
    const p = parseCommand(text, "message", this.command);
    if (!p.ok) return this.say(ts, p.error);
    const c = p.command;
    switch (c.verb) {
      case "dm":
        if (c.text || files.length) return this.sendDm(c.to!, c.text, files, undefined, ts, null);
        break;
      case "post":
        if (c.text || files.length) return this.sendPost(c.board!, c.text, files, undefined, ts, null);
        break;
      case "new":
        if (files.length) return this.say(ts, `⚠️ not created: files don't come along when making a board; make #${c.board} first, then post them with "#${c.board} …"`);
        return this.answer(ts, await this.createBoard(c.board, c.purpose));
      case "archive":
      case "reopen":
        if (!files.length) return this.answer(ts, await this.archiveBoard(c.board, c.verb === "archive"));
        break;
      case "peers":
        if (!files.length) return this.say(ts, await this.peersList(c.prefix));
        break;
      case "boards":
        if (!files.length) return this.say(ts, await this.boardsList(c.prefix));
        break;
      case "help":
        return this.say(ts, help(this.command));
    }
    await this.say(ts, hint(this.command));
  }

  // The owner's Slack files, downloaded and checked, carried on the bus call
  // `send` makes. A file that can't come along refuses the whole message, so
  // nothing arrives without what the owner meant to send.
  private async sendWithFiles(
    files: Record<string, any>[],
    body: string,
    send: (body: string, extra: Record<string, unknown>) => Promise<ToolResult>,
  ): Promise<ToolResult> {
    if (!files.length) return send(body, {});
    const got = await this.fetchFiles(files);
    // A bus message needs a body; a files-only one names its files.
    return this.bus.withFiles(got, (extra) => send(body || got.map((f) => f.filename).join(", "), extra));
  }

  // The same name, type, content and size checks as an agent's files
  // (checkFile, SizeTally), so a Slack share can't carry what a path can't.
  private async fetchFiles(list: Record<string, any>[]): Promise<SlackFile[]> {
    const tally = new SizeTally(this.limits, list.length);
    const out: SlackFile[] = [];
    for (let f of list) {
      // Some events carry only the file's id; files.info has the rest.
      if (!f.url_private_download && f.id) f = (await this.fileInfo(String(f.id))) ?? f;
      const raw = String(f.name ?? f.title ?? "file");
      const label = `file ${sanitizeFilename(raw)}`;
      const size = Number(f.size);
      if (!f.url_private_download || !Number.isInteger(size)) throw new Error(`${label}: Slack gives the app no download for it`);
      tally.add(label, size);
      let data: Uint8Array;
      try {
        data = await this.slack.download(String(f.url_private_download), size);
      } catch (e) {
        if (e instanceof SlackError && (e.code === "size_mismatch" || e.code === "forbidden")) throw new Error(`${label}: Slack didn't serve it (does the app have files:read? reinstall it from the current manifest)`);
        if (e instanceof SlackError && e.code === "untrusted_host") throw new Error(`${label}: its download isn't on Slack's own host`);
        throw e;
      }
      out.push({ ...checkFile(label, raw, data), slack_file: String(f.id) });
    }
    return out;
  }

  // Here a missing scope means a reinstall, not a dead token.
  private async fileInfo(id: string): Promise<Record<string, any> | undefined> {
    try {
      return (await this.slack.call<{ file?: Record<string, any> }>("files.info", { file: id }, { form: true })).file;
    } catch (e) {
      if (e instanceof SlackError && e.code === "missing_scope") throw new Error(`the Slack app lacks files:read (reinstall it from the current manifest)`);
      throw e;
    }
  }

  // row: the mapped thread being replied in, or null to map a new one rooted
  // at the Slack message `ts`.
  private async sendDm(to: string, text: string, files: Record<string, any>[], parent: number | undefined, ts: string, row: ThreadRow | null): Promise<void> {
    const r = await this.sendWithFiles(files, text, (body, extra) =>
      this.mapping(
        row,
        () => this.bus.call("dm_send", { to, body, ...(parent !== undefined ? { parent_id: parent } : {}), ...extra }),
        (v) => this.store.addThread({ thread_ts: ts, kind: "dm", board: null, root_id: v.message_id, peer: to, last_id: v.message_id }),
      ),
    );
    const where = row?.thread_ts ?? ts;
    if (!r.ok) return this.say(where, row ? threadBounce(r) ?? `⚠️ not sent: ${r.error}` : `⚠️ not sent: ${r.error}${await this.didYouMean(to, r)}`);
    const v = r.value as Pick<SendResult, "message_id" | "delivered_now" | "recipient_last_seen" | "wakes" | "wake_note">;
    if (row) await this.store.advance(row.thread_ts, v.message_id);
    if (v.delivered_now) await this.react(ts);
    else {
      const seen = v.recipient_last_seen ? ` (last seen ${v.recipient_last_seen})` : "";
      await this.say(where, `queued: ${to} is offline${seen}; it gets this when its next session starts.`);
    }
    // Another user's agent no grant lets this person wake (#806): say so, or they wait on an agent that won't act.
    if (v.wakes === false) await this.say(where, v.wake_note ?? `delivered as mail: ${to} won't act on it until its user does.`);
  }

  private async sendPost(board: string, text: string, files: Record<string, any>[], parent: number | undefined, ts: string, row: ThreadRow | null): Promise<void> {
    const r = await this.sendWithFiles(files, text, (body, extra) =>
      this.mapping(
        row,
        () => this.bus.call("board_post", { board, body, ...(parent !== undefined ? { parent_id: parent } : {}), ...extra }),
        (v) => this.store.addThread({ thread_ts: ts, kind: "board", board: v.board, root_id: v.post_id, peer: null, last_id: v.post_id }),
      ),
    );
    const where = row?.thread_ts ?? ts;
    if (!r.ok) return this.say(where, `⚠️ not posted: ${/no such board/.test(r.error) ? await this.noBoard(board) : r.error}`);
    const v = r.value as { post_id: number; board: string; unresolved?: string[] };
    if (row) await this.store.advance(row.thread_ts, v.post_id);
    await this.react(ts);
    if (v.unresolved?.length) await this.say(where, `posted, but no handle matches ${v.unresolved.map((h) => `@${h}`).join(", ")}`);
  }

  // The closest handles the human may reach to an unknown `to`, as a sentence to end the refusal with, or "" (§4). Only
  // for a new conversation's not_found: a mapped thread's bounce is about a session (threadBounce), and an `id:` names one,
  // where a near name means nothing. Candidates come only from the reach probes, so nothing outside reach is suggested
  // (#348); they're compared and shown as the relay labels handles, the way the human reads and types them.
  private async didYouMean(to: string, r: { code?: string }): Promise<string> {
    if (r.code !== "not_found" || to.startsWith("id:")) return "";
    const typed = to.toLowerCase();
    let rows: ReachRow[][];
    try {
      rows = await Promise.all(suggestPrefixes(typed).map((p) => this.bus.reachable(p, SUGGEST_PROBE_LIMIT)));
    } catch (e) {
      // The refusal still reaches the human; only the suggestions are lost, and the log says why.
      this.log(`slack: no suggestions for ${JSON.stringify(to)}: ${(e as Error).message}`);
      return "";
    }
    const known = [...new Set(rows.flat().map((row) => this.o.label?.(row.address) ?? row.address))];
    const near = closestNames(typed, known, SUGGEST_MAX, suggestCutoff(typed));
    return near.length ? ` Did you mean ${near.map((h) => `\`${h}\``).join(", ")}?` : "";
  }

  // A bus call that starts a new thread (row null), held in `unmapped` from
  // the call until `map` stores its Slack mapping: the bus delivers the root,
  // and an agent can answer it, before the call returns (#232). Only that span
  // holds the outbox; file downloads before it don't.
  private async mapping(row: ThreadRow | null, call: () => Promise<ToolResult>, map: (value: any) => void | Promise<void>): Promise<ToolResult> {
    if (row) return call();
    let done!: () => void;
    const held = new Promise<void>((r) => (done = r));
    this.unmapped.add(held);
    try {
      const r = await call();
      if (r.ok) await map(r.value);
      return r;
    } finally {
      this.unmapped.delete(held);
      done();
    }
  }

  // ── slash commands and pickers (#1736) ─────────────────────────────────────

  /**
   * A slash_commands payload from the owner: what to ack with ({text} answers in place), or undefined for an empty ack.
   * help, usage errors and the peers and boards lists are reads answered in the ack; a picker opens before it, outside
   * `inbound`, while its trigger_id lives. A send or board change joins `inbound`, serialised with messages, and answers
   * through the payload's response_url.
   */
  async onCommand(p: Record<string, any>): Promise<Record<string, unknown> | undefined> {
    if (this.stopped) return undefined;
    const url = typeof p.response_url === "string" ? p.response_url : null;
    // The manifest's should_escape: true makes Slack escape the text as it does a message's; a mention or channel link
    // it made from its autocomplete is held, so the parser refuses one as a target, and comes back as @name in a text.
    const { text: decoded, restore } = decodeCommand(String(p.text ?? ""));
    const parsed = parseCommand(decoded, "command", this.command);
    if (!parsed.ok) {
      this.record(p, { kind: "command", verb: "help", outcome: "answered", code: "usage" });
      return ephemeralAck(parsed.error);
    }
    const c = restored(parsed.command, restore);
    switch (c.verb) {
      case "help":
        this.record(p, { kind: "command", verb: "help", outcome: "answered", ...(c.unknown ? { code: "unknown_command" } : {}) });
        return ephemeralAck(help(this.command, c.unknown));
      case "peers":
      case "boards":
        try {
          const text = c.verb === "peers" ? await this.peersList(c.prefix) : await this.boardsList(c.prefix);
          this.record(p, { kind: "command", verb: c.verb, outcome: "answered" });
          return ephemeralAck(text);
        } catch (e) {
          this.log(`slack: ${c.verb} failed: ${(e as Error).message}`);
          this.record(p, { kind: "command", verb: c.verb, outcome: "failed" });
          return ephemeralAck(`⚠️ couldn't list ${c.verb}: ${(e as Error).message}`);
        }
      case "picker":
        return this.openPicker(DM_VIEW, p, url, "picker");
      case "dm":
        if (!c.to || !c.text) return this.openPicker(DM_VIEW, p, url, "dm", c.to ?? undefined);
        return this.queued(p, url, "dm", c.to, () => this.commandDm(c.to!, c.text));
      case "post":
        if (!c.board || !c.text) return this.openPicker(POST_VIEW, p, url, "post", c.board ?? undefined);
        return this.queued(p, url, "post", c.board, () => this.commandPost(c.board!, c.text));
      case "new":
        return this.queued(p, url, "new", c.board, () => this.createBoard(c.board, c.purpose));
      case "archive":
      case "reopen":
        return this.queued(p, url, c.verb, c.board, () => this.archiveBoard(c.board, c.verb === "archive"));
    }
  }

  /**
   * An interactive payload from the owner: a picker's block_suggestion (answered with options in the ack) or its
   * view_submission (acked with field errors, or empty to close the modal). Anything else acks empty.
   */
  async onInteraction(p: Record<string, any>): Promise<Record<string, unknown> | undefined> {
    if (this.stopped) return undefined;
    if (p.type === "block_suggestion") return { options: await this.suggest(p) };
    if (p.type === "view_submission") return this.submit(p);
    return undefined;
  }

  // views.open before the ack: a trigger_id expires in 3 s and opens one view. `target` preselects what was typed.
  private async openPicker(kind: PickerKind, p: Record<string, any>, url: string | null, verb: Command["verb"], target?: string): Promise<undefined> {
    const initial: Option | undefined =
      target === undefined ? undefined
      : kind === POST_VIEW ? option(`#${target}`, target)
      : target.length <= OPTION_VALUE_MAX ? option(this.o.label?.(target) ?? target, target) : undefined;
    try {
      await this.slack.call("views.open", { trigger_id: String(p.trigger_id ?? ""), view: pickerView(kind, this.o.channel, initial) });
      this.record(p, { kind: "command", verb, ...(target ? { target } : {}), outcome: "answered" });
    } catch (e) {
      const code = e instanceof SlackError ? e.code : "slack_unavailable";
      this.log(`slack: couldn't open the ${kind} picker: ${(e as Error).message}`);
      this.record(p, { kind: "command", verb, ...(target ? { target } : {}), outcome: "refused", code });
      void this.respond(url, `⚠️ couldn't open the picker (${code}); try again, or use ${this.command} help`);
    }
    return undefined;
  }

  // A send or board change from a command: in `inbound` behind the messages before it, answered by response_url.
  private queued(p: Record<string, any>, url: string | null, verb: Command["verb"], target: string, work: () => Promise<Outcome>): undefined {
    void this.enqueue(async () => {
      const o = await this.settle(work);
      this.record(p, { kind: "command", verb, target: o.target ?? target, outcome: outcomeOf(o), ...(o.code ? { code: o.code } : {}) });
      await this.respond(url, o.text ?? "done");
    });
    return undefined;
  }

  // A picker keystroke: at most OPTIONS_MAX options from the reach probes, outside `inbound`. Its time is logged, and a
  // slow one warned of; a failure answers no options, and the log says why.
  private async suggest(p: Record<string, any>): Promise<Option[]> {
    const kind = p.view?.callback_id;
    const value = String(p.value ?? "").trim().toLowerCase();
    const t0 = performance.now();
    let options: Option[];
    try {
      if (kind === DM_VIEW) {
        const label = (a: string) => this.o.label?.(a) ?? a;
        options = (await this.bus.reachable(value.replace(/^@/, ""), OPTIONS_MAX)).map((r) => handleOption(r, label));
      } else if (kind === POST_VIEW) {
        options = (await this.bus.postable(value.replace(/^#/, ""), OPTIONS_MAX)).map((b) => option(`#${b.name}`, b.name));
      } else return [];
    } catch (e) {
      this.log(`slack: no options for ${JSON.stringify(value)}: ${(e as Error).message}`);
      return [];
    }
    const ms = Math.round(performance.now() - t0);
    this.debug(`suggest ${kind} ${JSON.stringify(value)}: ${options.length} options in ${ms}ms`);
    if (ms > SUGGEST_WARN_MS) this.log(`slack: picker query for ${JSON.stringify(value)} took ${ms}ms (${options.length} options)`);
    return options;
  }

  // A picker's submission. Its value is untrusted: an `alias:<id>` resolves only through the reach predicate, a plain
  // address as a typed handle, and the send re-authorizes either way. A view_submission has no response_url, so a
  // refusal answers in the ack, keeping the modal open with the reason on its field. If the ack's budget runs out
  // first, the socket acks empty (the modal closes) and hands the refusal to lateAnswer; a send's note always goes by
  // chat.postEphemeral.
  private async submit(p: Record<string, any>): Promise<Record<string, unknown> | undefined> {
    const s = readSubmission(p.view);
    if (!s) return undefined;
    const verb = s.kind === DM_VIEW ? "dm" : "post";
    const refuse = (block: "to" | "text", text: string, code: string, target?: string) => {
      this.record(p, { kind: "submission", callback_id: s.kind, verb, ...(target ? { target } : {}), outcome: "refused", code });
      return { response_action: "errors", errors: { [block]: text } };
    };
    // The metadata's channel is the bridge's own record, never trusted: a form opened for another conversation is refused.
    if (s.channel !== this.o.channel) return refuse("to", `this form belongs to another conversation; run ${this.command} again`, "channel_mismatch");
    if (!s.to) return refuse("to", verb === "dm" ? "pick who to message" : "pick a board", "usage");
    let target: string;
    let typed: string | undefined;
    if (verb === "dm") {
      const m = ALIAS_VALUE.exec(s.to);
      if (m) {
        const row = await this.bus.reachableById(Number(m[1])).catch((e) => (this.log(`slack: alias lookup failed: ${(e as Error).message}`), undefined));
        if (!row) return refuse("to", UNREACHABLE, "not_reachable");
        target = row.address;
      } else {
        const parts = addressParts(s.to);
        if (!parts) return refuse("to", UNREACHABLE, "not_reachable");
        target = typed = parts.address;
      }
    } else {
      const b = BOARD.exec(s.to);
      if (!b) return refuse("to", "that isn't a board you can post to", "not_found");
      target = typed = b[1]!.toLowerCase();
    }
    if (!s.text) return refuse("text", "write a message", "usage", typed);
    const work = this.enqueue(() => this.settle(() => (verb === "dm" ? this.commandDm(target, s.text) : this.commandPost(target, s.text))));
    const record = (o: Outcome) =>
      this.record(p, { kind: "submission", callback_id: s.kind, verb, ...(o.ok ? { target } : typed ? { target: typed } : {}), outcome: outcomeOf(o), ...(o.code ? { code: o.code } : {}) });
    const o = await work;
    record(o);
    // A field error is plain text: the did-you-mean's code spans become quotes there.
    if (!o.ok) return { response_action: "errors", errors: { to: (o.text ?? "not sent").replace(/`([^`]*)`/g, "\"$1\"") } };
    void this.ephemeral(o.text ?? "sent");
    return undefined;
  }

  // A DM a command or picker starts: sent first, then anchored in the bridge's channel inside `mapping`, so an agent's
  // immediate answer waits for the thread it lands in (§5). A refusal posts nothing there.
  private async commandDm(to: string, text: string): Promise<Outcome> {
    const label = this.o.label?.(to) ?? to;
    let anchored = false;
    const r = await this.mapping(null, () => this.bus.call("dm_send", { to, body: text }), async (v) => {
      const ts = await this.anchor(`→ ${label}: ${text}`);
      anchored = !!ts && (await this.mapAnchor({ thread_ts: ts, kind: "dm", board: null, root_id: v.message_id, peer: to, last_id: v.message_id }));
    });
    if (!r.ok) return { ok: false, code: r.code ?? "refused", text: `⚠️ not sent: ${r.error}${await this.didYouMean(to, r)}` };
    const v = r.value as Pick<SendResult, "message_id" | "delivered_now" | "recipient_last_seen" | "wakes" | "wake_note">;
    const notes = [
      anchored ? `sent to ${label}; replies thread in ${this.home}.` : `sent to ${label}, but the bridge couldn't open its thread in ${this.home}; replies arrive as new messages.`,
      ...(v.delivered_now ? [] : [`${label} is offline${v.recipient_last_seen ? ` (last seen ${v.recipient_last_seen})` : ""}; it gets this when its next session starts.`]),
      ...(v.wakes === false ? [v.wake_note ?? `delivered as mail: ${label} won't act on it until its user does.`] : []),
    ];
    return { ok: true, target: to, text: notes.join(" ") };
  }

  private async commandPost(board: string, text: string): Promise<Outcome> {
    let anchored = false;
    const r = await this.mapping(null, () => this.bus.call("board_post", { board, body: text }), async (v) => {
      const ts = await this.anchor(`→ #${v.board}: ${text}`);
      anchored = !!ts && (await this.mapAnchor({ thread_ts: ts, kind: "board", board: v.board, root_id: v.post_id, peer: null, last_id: v.post_id }));
    });
    if (!r.ok) return { ok: false, code: r.code ?? "refused", text: `⚠️ not posted: ${/no such board/.test(r.error) ? await this.noBoard(board) : r.error}` };
    const v = r.value as { post_id: number; board: string; unresolved?: string[] };
    const notes = [
      anchored ? `posted on #${v.board}; replies thread in ${this.home}.` : `posted on #${v.board}, but the bridge couldn't open its thread in ${this.home}; replies arrive as new messages.`,
      ...(v.unresolved?.length ? [`No handle matches ${v.unresolved.map((h) => `@${h}`).join(", ")}.`] : []),
    ];
    return { ok: true, target: v.board, text: notes.join(" ") };
  }

  // An anchor's thread mapping. The send already happened, so a failure here is the unanchored case ("sent, but …"),
  // never a failure the user would retry into a second send.
  private async mapAnchor(row: ThreadRow): Promise<boolean> {
    try {
      await this.store.addThread(row);
      return true;
    } catch (e) {
      this.log(`slack: couldn't map a conversation's anchor: ${(e as Error).message}`);
      return false;
    }
  }

  // The message a command's conversation threads under: its first line, cut to ANCHOR_MAX, posted as `text` with
  // Slack's three entities escaped, so a <!channel> or <@U…> typed in the command doesn't fire. Null if Slack refused it.
  private async anchor(line: string): Promise<string | null> {
    const first = line.split("\n", 1)[0]!;
    const cut = [...first].length > ANCHOR_MAX ? `${[...first].slice(0, ANCHOR_MAX - 1).join("")}…` : first;
    try {
      const r = await this.slack.call<{ ts: string }>("chat.postMessage", { channel: this.o.channel, text: escapeSlack(cut) });
      return r.ts;
    } catch (e) {
      this.log(`slack: couldn't post a conversation's anchor: ${(e as Error).message}`);
      return null;
    }
  }

  // Work in `inbound`, behind the Slack events and commands before it; settles with its result, never holding the queue
  // on a failure.
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.inbound.then(fn);
    this.inbound = run.then(() => {}, () => {});
    return run;
  }

  // A command's work as an outcome: a throw is a failure to report, not a refusal.
  private async settle(work: () => Promise<Outcome>): Promise<Outcome> {
    try {
      return await work();
    } catch (e) {
      this.log(`slack: command failed: ${(e as Error).message}`);
      return { ok: false, failed: true, code: e instanceof SlackError ? e.code : "internal", text: `⚠️ failed: ${(e as Error).message}` };
    }
  }

  // The record with the channel the envelope came from, which a submission's doesn't name.
  private record(p: Record<string, any>, r: Omit<CommandRecord, "channel">): void {
    try {
      this.o.onCommandOutcome?.(typeof p.channel_id === "string" ? { ...r, channel: p.channel_id } : r);
    } catch (e) {
      this.log(`slack: couldn't record a command: ${(e as Error).message}`);
    }
  }

  // An answer only the invoking user sees, through the command's response_url.
  private async respond(url: string | null, text: string): Promise<void> {
    if (!url) return this.log("slack: a command came without a response_url; its answer is lost");
    try {
      await this.slack.respond(url, { response_type: "ephemeral", text });
    } catch (e) {
      this.log(`slack: couldn't answer a command: ${(e as Error).message}`);
    }
  }

  // An answer only the owner sees, in the bridge's channel: a submission's, which has no response_url.
  private async ephemeral(text: string): Promise<void> {
    try {
      await this.slack.call("chat.postEphemeral", { channel: this.o.channel, user: this.o.owner, text });
    } catch (e) {
      this.log(`slack: couldn't post an ephemeral answer: ${(e as Error).message}`);
    }
  }

  // The owner's board starts quiet: replies to their posts and @mentions
  // still reach them in every mode, but not every post on the board.
  private async createBoard(board: string, purpose: string): Promise<Outcome> {
    if (!purpose) return { ok: false, code: "usage", text: `⚠️ not created: say what #${board} is for, e.g. "new #${board} release timing questions"` };
    const r = await this.bus.call("board_create", { name: board, purpose });
    if (!r.ok) return { ok: false, code: r.code, text: `⚠️ not created: ${r.error}` };
    await this.bus.call("board_subscribe", { board, mode: "quiet" });
    return { ok: true, text: `created #${board}. Post with "#${board} …"; @mention the agents you want to hear from, since no one else is subscribed yet.` };
  }

  // The owner's way to archive a board (#848): board_archive lets the creator's
  // own user's human archive or reopen it.
  private async archiveBoard(board: string, archived: boolean): Promise<Outcome> {
    const r = await this.bus.call("board_archive", { board, archived });
    const verb = archived ? "archived" : "reopened";
    if (!r.ok) return { ok: false, code: r.code, text: `⚠️ not ${verb}: ${/no such board/.test(r.error) ? await this.noBoard(board) : r.error}` };
    const v = r.value as { note?: string };
    return v.note ? { ok: true, text: v.note, react: false } : { ok: true, text: `${verb} #${board}`, react: true };
  }

  // A board operation's outcome under the message that asked for it: a check mark for one done, and its words, unless a
  // plain success says nothing the mark doesn't.
  private async answer(ts: string, o: Outcome): Promise<void> {
    if (o.ok && o.react !== false) await this.react(ts);
    if (o.text && !(o.ok && o.react === true)) await this.say(ts, o.text);
  }

  // The handles the human may reach starting with `prefix`, ranked; outside their own scope a prefix needs
  // REACH_MIN_PREFIX characters (§4).
  private async peersList(prefix: string): Promise<string> {
    const rows = await this.bus.reachable(prefix, LIST_MAX);
    const more = prefix.length >= REACH_MIN_PREFIX ? ""
      : this.o.ownScope ? ` Give at least ${REACH_MIN_PREFIX} letters to look beyond your own agents: ${this.command} peers <prefix>.`
      : ` Give at least ${REACH_MIN_PREFIX} letters: ${this.command} peers <prefix>.`;
    if (!rows.length) return `No handle you can reach starts with "${prefix}".${more}`;
    const list = rows.map((r) => `• \`${this.o.label?.(r.address) ?? r.address}\``).join("\n");
    return `${prefix ? `Handles starting with "${prefix}"` : "Handles"} you can message${rows.length === LIST_MAX ? ` (the first ${LIST_MAX})` : ""}:\n${list}${more ? `\n${more.trim()}` : ""}`;
  }

  private async boardsList(prefix: string): Promise<string> {
    const boards = await this.bus.postable(prefix, LIST_MAX);
    if (!boards.length) return `No board you can post to starts with "${prefix}".`;
    // A purpose is any agent's text on an open board: escaped, so a <url|label> in it can't pass as the bridge's link.
    const list = boards.map((b) => `• #${b.name}${b.purpose ? `: ${escapeSlack(b.purpose)}` : ""}`).join("\n");
    return `Boards you can post to${prefix ? ` starting with "${prefix}"` : ""}${boards.length === LIST_MAX ? ` (the first ${LIST_MAX})` : ""}:\n${list}`;
  }

  // The bus's "no such board" points agents at board_list; the owner gets the
  // boards that exist and how to make this one.
  private async noBoard(board: string): Promise<string> {
    const r = await this.bus.call("board_list", {});
    const names = r.ok && Array.isArray(r.value) ? r.value.map((b: { name: string }) => `#${b.name}`).join(", ") : "";
    return `no board #${board}${names ? ` (boards: ${names})` : ""}. To make it: "new #${board} what it's for"`;
  }

  // Bridge status lines, as the bot itself, in a thread or (null) top level.
  // Failing to post one isn't worth more than a log line.
  private async say(threadTs: string | null, text: string): Promise<void> {
    try {
      await this.slack.call("chat.postMessage", { channel: this.o.channel, ...(threadTs ? { thread_ts: threadTs } : {}), markdown_text: text });
    } catch (e) {
      this.log(`slack: couldn't post a status reply: ${(e as Error).message}`);
    }
  }

  private async react(ts: string): Promise<void> {
    try {
      await this.slack.call("reactions.add", { channel: this.o.channel, timestamp: ts, name: CHECK });
    } catch (e) {
      this.log(`slack: couldn't add a reaction: ${(e as Error).message}`);
    }
  }
}


const outcomeOf = (o: Outcome): CommandRecord["outcome"] => (o.failed ? "failed" : o.ok ? "sent" : "refused");

// Text for a chat.postMessage `text` field: Slack reads &, < and > there as markup.
const escapeSlack = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Why Slack refused a file. Rethrows what a retry might fix (Slack
// unavailable) or nothing here can (a dead token); a missing files:write is a
// refusal, fixed by a reinstall.
function refusal(e: unknown): string {
  if (!(e instanceof SlackError) || (e.fatal && e.code !== "missing_scope")) throw e;
  return e.code === "missing_scope" ? "the Slack app lacks files:write (reinstall it from the current manifest)" : e.code;
}

const listRefused = (refused: Refused[]) => refused.map((r) => `${r.name}: ${r.why}`).join("; ");

function warning(refused: Refused[] | undefined): string | undefined {
  return refused?.length ? `⚠️ not delivered to Slack: ${listRefused(refused)}` : undefined;
}

/**
 * A grayboard item as Slack Markdown. The sender's handle leads in bold, so
 * attribution survives even if Slack ignores the username override. A child
 * writer (`via`, #523) follows it, labelled as the harness's claim. A new
 * thread from a board names the board. A handle with an email in it goes in a
 * code span, or Slack auto-links the address and shows it as "mailto:…".
 * A note (files that didn't make it) ends it, and the body is cut to fit.
 */
export function format(from: string, board: string | null, body: string, id: number, note?: string, via?: string): string {
  const name = (from.includes("@") ? `\`${from}\`` : `**${from}**`) + (via ? ` (${viaLabel(via)})` : "");
  const head = board ? `${name} · #${board} ·` : name;
  const tail = note ? `\n\n${note.length > MAX_NOTE ? `${note.slice(0, MAX_NOTE)}…` : note}` : "";
  const max = MAX_BODY - tail.length;
  const cut = body.length > max;
  const text = cut ? `${body.slice(0, max)}\n\n… (truncated; the full text is grayboard ${board ? "post" : "message"} ${id})` : body;
  return `${head}${text.includes("\n") ? "\n" : " "}${text}${tail}`;
}

// A parsed command's free text with decodeCommand's held Slack entities put back as @name/#name. Targets never hold one:
// the parser refuses those. A list prefix is matched as typed, so its leading @/# goes as the parser's does.
function restored(c: Command, restore: (s: string) => string): Command {
  switch (c.verb) {
    case "dm":
    case "post":
      return { ...c, text: restore(c.text) };
    case "new":
      return { ...c, purpose: restore(c.purpose) };
    case "boards":
    case "peers":
      return { ...c, prefix: restore(c.prefix).replace(/^[#@]/, "").toLowerCase() };
    case "help":
      return c.unknown === undefined ? c : { ...c, unknown: restore(c.unknown) };
    default:
      return c;
  }
}

// A reply in a mapped DM thread whose session can't receive it, worded for the
// Slack reader rather than in session ids and alias bookkeeping (#428). The
// detail's "it held …" clause (core/session_end.ts heldText) names the aliases
// that outlive the session; mail to one of them reaches its next holder.
export function threadBounce(r: { error: string; code?: string }): string | undefined {
  if (r.code === "not_found") return "⚠️ Your reply wasn't sent: the agent session this thread was with no longer exists, so replies here reach nobody. Start a new message to a named agent instead.";
  if (r.code !== "id_ended") return undefined;
  const at = /ended at (\S+?);/.exec(r.error)?.[1];
  const held = /it held (.+)$/.exec(r.error)?.[1];
  const names = held && held !== "no alias" ? held : undefined;
  return `⚠️ Your reply wasn't sent: the agent session this thread was with has ended${at ? ` (${at})` : ""}, so replies here reach nobody.${names ? ` Its names outlive it: message ${names} to reach whoever holds them now.` : " Start a new message to a named agent instead."}`;
}

/**
 * An envelope's answer that never rode its ack (SocketMode's onUnacked: the handler outlived the budget, or its
 * connection closed): a command's goes through its response_url, a submission's field errors to `to` by
 * chat.postEphemeral, so a refusal is never lost with the modal. A picker's late options have nowhere to go; the
 * socket has logged them. `to` is null when the bridge has nowhere to say it (an unlinked user): logged only.
 */
export async function lateAnswer(slack: SlackWeb, type: EnvelopeType, payload: Record<string, any>, answer: Record<string, unknown>, to: { channel: string; user: string } | null, log: (msg: string) => void): Promise<void> {
  try {
    if (type === "slash_commands") {
      if (typeof payload.response_url !== "string") return log("slack: a late command answer had no response_url; lost");
      await slack.respond(payload.response_url, answer);
      return;
    }
    const errors = answer.response_action === "errors" ? Object.values((answer.errors ?? {}) as Record<string, string>) : [];
    if (!errors.length) return;
    if (!to) return log(`slack: a late submission refusal had nowhere to go: ${errors.join("; ")}`);
    const text = errors.map((e) => (e.startsWith("⚠️") ? e : `⚠️ not sent: ${e}`)).join("\n");
    await slack.call("chat.postEphemeral", { channel: to.channel, user: to.user, text });
  } catch (e) {
    log(`slack: couldn't deliver a late ${type} answer: ${(e as Error).message}`);
  }
}
