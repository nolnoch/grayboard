// The sessions of a process that holds no Controller (#1690 §9): a tools-only root (root.ts), and pi/omp's subagent
// and unattributed sessions (pi-family). Handles live in the root's state file (root.ts's sessionPath), which the
// root's delivery holder (this process's Controller, or another process's) writes too, so each call reads it.
//
// The root's handle is read per call and never minted here except by a bind this process forwarded. A child
// registers once under the root's current handle (session_register), or under its actor's live root when no handle
// is stored (ACTOR_ROOT, #1691 §4), and keeps its own handle until that changes; concurrent calls share one registration (a repeat register replaces the child server-side). A refused
// handle is recovered only by re-reading (a root's) or registering again (a child's): no rebind. A session ended
// for good (its harness shut it down; an idle end registers again at the next call) never registers again: a call that outlived the shutdown's wait meets its ended handle and stays refused,
// leaving no child row its end can't reach. Facts go by
// session_update on a short-lived wire when they differ from the last sent; a root's only while `declares()` says
// this process speaks for it (no other process holds its delivery).
//
// Not vendored to OpenCode V2 (scripts/sync_hosted_core.ts): it imports client.ts.
import { endFailedText, message, type HostedClient } from "./client.js";
import { end, register, rootless } from "./children.js";
import { FactsSync, type ChildHandle, type FactsSource, type Handles, type SessionSource } from "./handles.js";
import { accessExpiry, Refusal } from "./model.js";
import { SessionEnded } from "./wire.js";

export type Placement = { root: string; via: string[] };

export class StoredSessions implements SessionSource {
  private readonly registering = new Map<string, { root: string; done: Promise<ChildHandle | undefined> }>();
  private readonly ended = new Set<string>();
  private readonly facts: FactsSync;
  private said: string | undefined;
  constructor(private readonly client: HostedClient, private readonly place: () => Placement, private readonly handles: (root: string) => Handles,
    source: FactsSource, private readonly declares: () => boolean) {
    this.facts = new FactsSync(source, error => this.warn(`couldn't send this session's facts to the server: ${message(error)}`));
  }
  async handle(sessionID: string, tool: string): Promise<string | undefined> {
    const at = this.place(), handles = this.handles(at.root);
    if (sessionID === at.root) {
      const root = await handles.get(at.root);
      if (root && this.declares()) await this.sync(sessionID, root, true);
      return root;
    }
    const child = await this.child(sessionID, at, await handles.under(at.root));
    if (!child) {
      if (tool === "bind" || tool === "unbind") throw new Refusal("root", "A subagent acts under its root's names; bind in the root session");
      return undefined;
    }
    await this.sync(sessionID, child.handle, false);
    return child.handle;
  }
  // Every session here acts under its root's agent: a loose session is its own root.
  actor(_sessionID: string): string { return this.client.actor(this.place().root); }
  private temporary() { return this.client.temporary(this.client.actor(this.place().root)); }
  async minted(sessionID: string, handle: string): Promise<void> {
    const at = this.place();
    if (sessionID !== at.root) return;
    await this.handles(at.root).set(sessionID, handle);
    if (this.declares()) await this.sync(sessionID, handle, true);
  }
  async recover(sessionID: string, handle: string): Promise<string | undefined> {
    const at = this.place(), handles = this.handles(at.root);
    if (sessionID === at.root) {
      await handles.drop(sessionID, handle);
      return handles.get(sessionID);
    }
    await handles.dropChild(sessionID, handle);
    if (this.ended.has(sessionID)) return undefined;
    // The root's handle ended too: the refusal stands.
    const child = await this.child(sessionID, at, await handles.under(at.root)).catch(() => undefined);
    return child && child.handle !== handle ? child.handle : undefined;
  }
  // `sessionID`'s session ends now, not at the server's idle sweep: a root's over its handle, a child's over its
  // root's handle when it registered under the current one (under an earlier one, that root session ended and its
  // children with it). Either way its handle is forgotten. Nothing stored: nothing to end. Every failure is said.
  // `final`: the harness shut the session down, so it never registers again.
  async end(sessionID: string, final = false): Promise<void> {
    const at = this.place(), handles = this.handles(at.root);
    if (final && sessionID !== at.root) this.ended.add(sessionID);
    try {
      if (sessionID === at.root) {
        const handle = await handles.get(sessionID);
        await this.client.endSession(handle, sessionID, this.client.actor(at.root));
        if (handle) await handles.drop(sessionID, handle);
        return;
      }
      await this.registering.get(sessionID)?.done.catch(() => {});
      const [child, root] = [await handles.child(sessionID), await handles.under(at.root)];
      if (!child) return;
      if (child.root === root) await end(this.temporary(), root, child.id);
      await handles.dropChild(sessionID, child.handle);
    } catch (error) { this.client.options.log(endFailedText(sessionID, error), "warning"); }
  }
  // Undefined: the root isn't bound (no handle, and its actor has no live root), so it has no children.
  private async child(sessionID: string, at: Placement, root: string): Promise<ChildHandle | undefined> {
    const handles = this.handles(at.root), stored = await handles.child(sessionID);
    if (stored?.root === root) return stored;
    if (this.ended.has(sessionID)) throw new Refusal("paused", "this session has ended");
    let pending = this.registering.get(sessionID);
    if (pending?.root !== root) {
      const done = register(this.temporary(), root, { via: at.via, child: sessionID }).then(async registered => {
        const child = { handle: registered.handle, id: registered.id, root };
        await handles.setChild(sessionID, child);
        return child;
      }, (error: unknown) => { if (rootless(root, error)) return undefined; throw error; }).finally(() => { if (this.registering.get(sessionID)?.done === done) this.registering.delete(sessionID); });
      this.registering.set(sessionID, pending = { root, done });
    }
    return pending.done;
  }
  private async sync(sessionID: string, handle: string, root: boolean): Promise<void> {
    if (!this.facts.pending(sessionID, handle, root)) return;
    // An ended handle is the call's to recover: its own dispatch is refused the same way.
    await this.temporary()(handle, wire => this.facts.sync(sessionID, wire, root))
      .catch(error => { if (!(error instanceof SessionEnded) && !accessExpiry(error)) this.warn(`couldn't send this session's facts to the server: ${message(error)}`); });
  }
  // Said once per distinct text: a failure that repeats on every call says it once.
  private warn(text: string) {
    if (text === this.said) return;
    this.said = text;
    this.client.options.log(text, "warning");
  }
}
