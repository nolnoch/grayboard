import { randomBytes } from "node:crypto";
import { DEFAULT_HOSTED_CAPS, type HostedCaps } from "./config.ts";
import type { SnapshotOptions } from "../core/boards.ts";
import { ApplicationError, type Application, type ApplicationSession } from "./application.ts";
import { CoreError } from "../core/errors.ts";
import { hostedFailure } from "./hosted-diagnostics.ts";
import { countRefusal } from "./metrics.ts";
import { testPauseAsync } from "../shared/testpause.ts";
import type { Read } from "./store/tx.ts";
import { EventsRefusal, authorizeSource, boardResourceUri, parseBoardResourceUri, parseSource, type Source } from "./events.ts";

export type ResourceHooks = {
  changed(): void | Promise<void>;
  closed?(): void | Promise<void>;
};
export type ResourceOptions = {
  // Trusted boundary rechecks the session's grant/scopes; never derive a principal here.
  // `r`: the body's Tx when the check runs inside one (`list`, `read` inside hosted `run`); else the pool.
  isAuthorized(session: ApplicationSession, r?: Read): boolean | Promise<boolean>;
  // The check's part that reads no token, synchronous: the session still has a live principal of its own user. A
  // `watch` whose caller already checked the token runs only this (#807 P3 A7d2c).
  isCurrent(session: ApplicationSession): boolean;
  caps?: HostedCaps["watches"];
};
type Watch = {
  id: string;
  session: ApplicationSession;
  // One of docs/server-events.md §1's sources.
  source: Source;
  hooks: ResourceHooks;
  unsubscribe?: () => void;
};
function notify(operation: "resources.changed" | "resources.closed", callback?: () => void | Promise<void>) {
  try { void Promise.resolve(callback?.()).catch(e => hostedFailure(operation, e)); } catch (e) { hostedFailure(operation, e); }
}

export function createResources(application: Application, options: ResourceOptions) {
  const caps = options.caps ?? DEFAULT_HOSTED_CAPS.watches;
  const watches = new Map<string, Watch>();
  // Each session's watches, so a session's close and its capacity check don't scan every watch (#805).
  const bySession = new Map<ApplicationSession, Set<Watch>>();
  let stopped = false;
  function drop(watch: Watch): boolean {
    if (!watches.delete(watch.id)) return false;
    const own = bySession.get(watch.session);
    own?.delete(watch);
    if (own && !own.size) bySession.delete(watch.session);
    return true;
  }
  function finish(watch: Watch) {
    if (!drop(watch)) return;
    try { watch.unsubscribe?.(); } finally { notify("resources.closed", watch.hooks.closed); }
  }
  function finishQuietly(watch: Watch) {
    try { finish(watch); } catch (e) { hostedFailure("resources.finish", e); }
  }
  const unauthenticated = (error: unknown) => error instanceof ApplicationError && error.code === "unauthenticated";
  // The checks that read nothing: not stopped, the session current and its binding (revalidateNow; its user is
  // `authorized`'s, or the checked watch's caller's, #807 P3 A7u1).
  function current(session: ApplicationSession, allowUnbound = false): boolean {
    try {
      if (stopped || !options.isCurrent(session)) return false;
      application.revalidateNow(session, allowUnbound);
      return true;
    } catch (error) {
      if (unauthenticated(error)) return false;
      throw error;
    }
  }
  // The token check and the session's user check, then `current` after their awaits: a stop or a session change that
  // landed meanwhile refuses (#807 P3 A7d2c, A7u1). A failed read rejects, never authorizes.
  async function authorized(session: ApplicationSession, allowUnbound = false, r?: Read): Promise<boolean> {
    try {
      if (stopped || !await options.isAuthorized(session, r)) return false;
      if (stopped || !options.isCurrent(session)) return false;
      await application.revalidateSession(session, allowUnbound, r);
    } catch (error) {
      if (unauthenticated(error)) return false;
      throw error;
    }
    return current(session, allowUnbound);
  }
  function refuse(session: ApplicationSession): never {
    for (const watch of [...bySession.get(session) ?? []]) finishQuietly(watch);
    throw new ApplicationError("unauthenticated", "resource session is closed or unauthorized");
  }
  async function requireSession(session: ApplicationSession, allowUnbound = false, r?: Read) {
    if (!await authorized(session, allowUnbound, r)) refuse(session);
  }
  // Runs from a source change (the watch's `changed`, as the background pass "resource watch check"), so a server's stop()
  // waits for its reads before it closes the store (#1504, #1506). revalidate() runs it too, untracked: only tests call
  // that. A watch finished while the check awaited stays finished, and gets no notification (#807 P3 A7d2c).
  async function live(watch: Watch): Promise<boolean> {
    if (!watches.has(watch.id)) return false;
    // Background faults close the watch without failing a committed mutation.
    try {
      const ok = await authorized(watch.session, true);
      await testPauseAsync("resources:live:checked");
      // The source's read is the last await: the session and the watch are judged with none since (#807 P3 B5a2).
      const visible = ok && watches.has(watch.id) && (await sourcesVisible(watch.session, [watch.source.uri])).get(watch.source.uri) === true;
      if (visible && watches.has(watch.id) && current(watch.session, true)) return true;
    } catch (e) { hostedFailure("resources.authorize", e); }
    finishQuietly(watch);
    return false;
  }
  // Of `uris` (each a §1 source's shape: `isSourceUri`), which the session may see now, by the events view's read rule
  // (docs/server-events.md §1), on one reader: Forbidden is false, any other failure rejects. The caller has checked
  // the session's token and user (`authorized`, mcp's authorize), so this adds only the sources' reads (#899).
  async function sourcesVisible(session: ApplicationSession, uris: Iterable<string>): Promise<Map<string, boolean>> {
    const r = application.repo.read, reader = application.eventReaderNow(session), out = new Map<string, boolean>();
    await Promise.all([...new Set(uris)].map(async uri => {
      try { await authorizeSource(application.eventDeps, r, reader, parseSource(uri)); out.set(uri, true); }
      catch (e) { if (e instanceof EventsRefusal) out.set(uri, false); else throw e; }
    }));
    return out;
  }
  const service = {
    sourcesVisible,
    get activeWatchCount() { return watches.size; },
    async list(r: Read, session: ApplicationSession, after?: string) {
      await requireSession(session, true, r);
      const page = await application.boardCatalog(r, session, after);
      return { resources: page.boards.map(board => ({ uri: boardResourceUri(board.name), board })), next_after: page.next_after };
    },
    async read(r: Read, session: ApplicationSession, uri: string, options: SnapshotOptions = {}) {
      await requireSession(session, true, r);
      const board = parseBoardResourceUri(uri);
      return { uri: boardResourceUri(board), ...await application.boardSnapshot(r, session, board, options) };
    },
    // Synchronous, for a caller that has just checked the session's token, with no await since, and read the source's
    // visibility for it before the hosted row (mcp's makeLive and its legacy control, after `authorize`): `visible` is that read's answer
    // (`Checked.sources`, `sourcesVisible`, #807 P3 B5a2), and only `current` runs here. A caller with no answer passes
    // false: the watch is refused, never left unchecked (#807 P3 A7d2c). Any §1 source (docs/server-events.md), for a
    // bound or an unbound session, judged as its events are.
    watch(session: ApplicationSession, uri: string, hooks: ResourceHooks, visible: boolean): string {
      if (!current(session, true)) refuse(session);
      const source = watchSource(uri);
      // As a content read refuses a board it can't see: as missing, so its existence doesn't leak.
      if (visible !== true) {
        if (source.kind === "board") throw new CoreError(`no such board #${source.board}; see board_list`);
        throw new ApplicationError("not_found", "resource not found");
      }
      if (watches.size >= caps.global || (bySession.get(session)?.size ?? 0) >= caps.perSession) {
        countRefusal("resource_watch");
        throw new ApplicationError("bad_request", "resource watch capacity reached");
      }
      const watch: Watch = { id: randomBytes(32).toString("base64url"), session, source, hooks };
      watches.set(watch.id, watch);
      let own = bySession.get(session);
      if (!own) bySession.set(session, own = new Set());
      own.add(watch);
      try {
        watch.unsubscribe = application.observe(session, source.uri, {
          // Called from a commit's flush, which doesn't wait for it: the check and its hint are background work
          // a server's stop() tracks, bounds by its drain deadline, and skips once stopping (#1506).
          changed: () => application.runBackground("resource watch check", async halted => {
            if (await live(watch) && watches.has(watch.id) && !stopped && !halted()) notify("resources.changed", () => hooks.changed());
          }),
          closed: () => finishQuietly(watch),
        });
      } catch (error) { drop(watch); throw error; }
      return watch.id;
    },
    async unwatch(session: ApplicationSession, id: string): Promise<void> {
      await requireSession(session);
      const watch = watches.get(id);
      if (!watch) return;
      if (watch.session !== session) throw new ApplicationError("not_found", "resource watch not found");
      finish(watch);
    },
    // Closes every watch whose session or source visibility no longer holds. No timer runs it: every watch belongs to a
    // hosted MCP live (mcp.ts addWatch), whose stream timer rechecks the same token and source visibility each second and
    // stops the live, which ends its session and with it the watch (#807 P3 A7d2c).
    async revalidate(): Promise<void> { await Promise.all([...watches.values()].map(live)); },
    // A check already running is the server's background work: its stop() waits for it (#1506).
    close(): void {
      stopped = true;
      for (const watch of [...watches.values()]) finishQuietly(watch);
    },
  };
  return service;
}
export type Resources = ReturnType<typeof createResources>;

// A watchable URI as its source, or not_found: a URI of no source's shape names nothing to watch.
function watchSource(uri: string): Source {
  try { return parseSource(uri); } catch (e) {
    if (e instanceof EventsRefusal) throw new ApplicationError("not_found", "resource not found");
    throw e;
  }
}

