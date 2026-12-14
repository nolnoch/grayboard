// An adapter's own state under its state dir: atomic JSON files, the
// per-root KeyValueStorage, and the per-root delivery lock. OpenCode V2 uses
// its host's storage instead.
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { constants, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { acquire, tryAcquire, type Lock } from "./lock.js";
import type { KeyValueStorage } from "./port.js";

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

// Undefined when the file doesn't exist; a file that isn't JSON throws.
export async function readJson(path: string): Promise<unknown> {
  let text: string;
  try { text = await readFile(path, "utf8"); }
  catch (error) { if ((error as { code?: unknown }).code === "ENOENT") return undefined; throw error; }
  return JSON.parse(text);
}

// A file readSmallJson won't read; the message says why, never its content.
export class FileRefused extends Error {}
// readJson for a file another process may have planted: opened without
// following a symbolic link (one to a device would open it, and some
// devices' opens have side effects) or blocking (a FIFO's open would wait
// for a writer), refused unless it is a regular file of at most `maxBytes`,
// and read with one bounded read, so the caller never stalls on what it
// finds. Undefined when the file doesn't exist; a file that isn't JSON
// throws SyntaxError. Windows has neither flag.
export async function readSmallJson(path: string, maxBytes: number): Promise<unknown> {
  let file;
  try { file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); }
  catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === "ENOENT") return undefined;
    if (code === "ELOOP") throw new FileRefused("is a symbolic link");
    throw error;
  }
  try {
    if (!(await file.stat()).isFile()) throw new FileRefused("isn't a regular file");
    const buffer = Buffer.alloc(maxBytes + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead > maxBytes) throw new FileRefused(`is over ${maxBytes} bytes`);
    return JSON.parse(buffer.toString("utf8", 0, bytesRead));
  } finally { await file.close(); }
}

// Temp file (0600, exclusive create), fsync, rename, fsync the directory
// (0700): a reader sees the old file or the new one, never a torn write, and
// the rename survives a crash. Windows has no directory fsync; NTFS journals
// the rename.
export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const temp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const file = await open(temp, "wx", 0o600);
  try {
    try { await file.writeFile(JSON.stringify(value)); await file.sync(); } finally { await file.close(); }
    await rename(temp, path);
  } catch (error) { await rm(temp, { force: true }); throw error; }
  if (process.platform === "win32") return;
  const handle = await open(dir, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

// One root's files are keyed by the resource, the client id and the
// harness's raw root id, so two servers, two client ids or two roots in one
// state dir never collide.
export const rootKey = (resource: string, clientId: string, rawRootId: string) => sha256(`${resource}\n${clientId}\n${rawRootId}`);
export const sessionPath = (stateDir: string, resource: string, clientId: string, rawRootId: string) => join(stateDir, "sessions", `${rootKey(resource, clientId, rawRootId)}.json`);
export const deliveryPath = (stateDir: string, resource: string, clientId: string, rawRootId: string) => join(stateDir, "delivery", `${rootKey(resource, clientId, rawRootId)}.lock`);

// How long a state write waits for another process's write of the same file.
const STORAGE_LOCK_MS = 5_000;
// A root's session state file: one JSON object of storage keys.
const SessionState = z.record(z.string(), z.unknown());

// A root's KeyValueStorage: one JSON object per file. The delivery holder's
// Controller writes it, and so do other processes of the same root (a
// tools-only process, pi/omp subagent runtimes; #1690 §9): each
// read-modify-write runs under the file's own lock (`<path>.lock`), and
// writes in this process are serialized, so no write loses another's key.
export class FileStorage implements KeyValueStorage {
  private writes: Promise<void> = Promise.resolve();
  constructor(readonly path: string) {}
  async get(key: string): Promise<unknown> {
    await this.writes.catch(() => {});
    return (await this.read())[key];
  }
  set(key: string, value: unknown): Promise<void> {
    const write = this.writes.catch(() => {}).then(async () => {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      const lock = await acquire(`${this.path}.lock`, { deadlineMs: STORAGE_LOCK_MS });
      try {
        const next = await this.read();
        if (value === undefined) delete next[key]; else next[key] = value;
        await writeJsonAtomic(this.path, next);
      } finally { lock.release(); }
    });
    this.writes = write;
    return write;
  }
  private async read(): Promise<Record<string, unknown>> {
    const raw = await readJson(this.path);
    return raw === undefined ? {} : SessionState.parse(raw);
  }
}

// The root's delivery lock, held while a Controller runs that root: two
// processes on one harness session ID would otherwise share one lease (delivery_open
// returns the live capability for the same session and ownership) and both
// admit every item. Undefined when another process holds it; that process
// runs tools-only (DeliveryHeldElsewhere) and waits with waitDelivery.
export function tryDelivery(path: string, busyMs?: number): Lock | undefined {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  return tryAcquire(path, busyMs);
}
// Retries tryDelivery every `intervalMs` (5 s), with no busy wait, until it
// wins; rejects when `signal` aborts.
export async function waitDelivery(path: string, signal: AbortSignal, intervalMs = 5_000): Promise<Lock> {
  for (;;) {
    signal.throwIfAborted();
    const lock = tryDelivery(path, 0);
    if (lock) return lock;
    await sleep(intervalMs, undefined, { signal });
  }
}
