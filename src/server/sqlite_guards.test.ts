import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../../package.json" with { type: "json" };
import { InstanceLockHeld, lockPath, networkFilesystem, refuseNetworkFilesystem, takeInstanceLock } from "./sqlite_guards.ts";
import { openDatabase } from "./db.ts";

let dir = "";
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });
// Real paths, so a symlinked tmpdir (macOS's /var) doesn't change the lock path the messages name.
const scratch = () => (dir = realpathSync(mkdtempSync(join(tmpdir(), "gb-guard-"))));

// A child process that takes the lock on `db`, prints "held" and waits to be killed.
async function holder(db: string) {
  const script = `const { takeInstanceLock } = await import(${JSON.stringify(join(import.meta.dir, "sqlite_guards.ts"))}); takeInstanceLock(${JSON.stringify(db)}); console.log("held"); await Bun.sleep(60_000);`;
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "inherit" });
  const { value } = await child.stdout.getReader().read();
  expect(new TextDecoder().decode(value)).toBe("held\n");
  return child;
}

test("a second process is refused, naming the holder; a killed holder's lock frees itself", async () => {
  const db = join(scratch(), "bus.db");
  const child = await holder(db);
  try {
    let refused: unknown;
    try { takeInstanceLock(db); } catch (e) { refused = e; }
    expect(refused).toBeInstanceOf(InstanceLockHeld);
    expect((refused as InstanceLockHeld).holder).toEqual({ pid: child.pid, host: hostname(), started_at: expect.any(String), release: pkg.version });
    expect((refused as Error).message).toContain(`another grayboard-server holds ${db}.lock (pid ${child.pid} on ${hostname()}, release ${pkg.version}, since `);
    // The refused take left the holder's record as it was.
    expect(JSON.parse(readFileSync(`${db}.lock`, "utf8")).pid).toBe(child.pid);
  } finally {
    // SIGKILL: nothing in the holder runs, the kernel drops the lock with its file description.
    child.kill("SIGKILL");
    await child.exited;
  }
  const lock = takeInstanceLock(db);
  expect(JSON.parse(readFileSync(`${db}.lock`, "utf8")).pid).toBe(process.pid);
  lock.release();
});

test("a second take in the same process is refused until the first releases", () => {
  const db = join(scratch(), "bus.db");
  const first = takeInstanceLock(db);
  expect(() => takeInstanceLock(db)).toThrow(InstanceLockHeld);
  first.release();
  first.release();
  takeInstanceLock(db).release();
});

test("a symlinked directory or a relative path locks the same file", () => {
  const real = join(scratch(), "data");
  mkdirSync(real);
  symlinkSync(real, join(dir, "link"));
  expect(lockPath(join(dir, "link", "bus.db"))).toBe(join(real, "bus.db.lock"));
  const first = takeInstanceLock(join(real, "bus.db"));
  try {
    expect(() => takeInstanceLock(join(dir, "link", "bus.db"))).toThrow(InstanceLockHeld);
    const cwd = process.cwd();
    process.chdir(dir);
    try { expect(() => takeInstanceLock("data/../link/bus.db")).toThrow(InstanceLockHeld); } finally { process.chdir(cwd); }
  } finally { first.release(); }
});

test("a lock file the server's user can't open refuses the start, naming its owner", () => {
  if (process.getuid?.() === 0) return; // root opens it anyway
  const db = join(scratch(), "bus.db");
  takeInstanceLock(db).release();
  chmodSync(`${db}.lock`, 0o000);
  expect(() => takeInstanceLock(db)).toThrow(`can't open the instance lock ${db}.lock (owned by uid ${process.getuid!()}, this server runs as uid ${process.getuid!()})`);
});

test("networkFilesystem names network filesystems and passes local ones", () => {
  expect(networkFilesystem({ os: "linux", magic: 0x6969 })).toBe("nfs");
  expect(networkFilesystem({ os: "linux", magic: 0xff534d42 })).toBe("cifs");
  expect(networkFilesystem({ os: "linux", magic: 0x65735546 })).toBe("fuse");
  expect(networkFilesystem({ os: "linux", magic: 0xef53 })).toBeUndefined(); // ext4
  expect(networkFilesystem({ os: "linux", magic: 0x01021994 })).toBeUndefined(); // tmpfs
  expect(networkFilesystem({ os: "darwin", local: true, name: "apfs" })).toBeUndefined();
  expect(networkFilesystem({ os: "darwin", local: false, name: "nfs" })).toBe("nfs");
});

test("refuseNetworkFilesystem reads this host's filesystem through statfs and passes a local scratch dir", () => {
  refuseNetworkFilesystem(join(scratch(), "bus.db"));
  expect(() => refuseNetworkFilesystem(join(dir, "missing", "bus.db"))).toThrow(`statfs on ${join(dir, "missing")} failed with errno 2`);
});

test("openDatabase with instanceLock holds it until repo.close(), and a refused open never reaches SQLite", async () => {
  const path = join(scratch(), "bus.db");
  const opts = { blobDir: join(dir, "blobs"), instanceLock: true };
  const first = openDatabase(path, opts);
  const refusedPath = join(dir, "data", "bus.db");
  mkdirSync(join(dir, "data"));
  symlinkSync(path, refusedPath);
  expect(() => openDatabase(refusedPath, opts)).toThrow(InstanceLockHeld);
  // Without the option (a test child beside a server) the open goes ahead.
  const beside = openDatabase(path, { blobDir: opts.blobDir });
  await beside.repo.close();
  await first.repo.close();
  const again = openDatabase(path, opts);
  await again.repo.close();
  // A refused open never reaches SQLite: a held lock on a new path leaves no database file.
  const fresh = join(dir, "fresh.db");
  const held = takeInstanceLock(fresh);
  try {
    expect(() => openDatabase(fresh, opts)).toThrow(InstanceLockHeld);
    expect(existsSync(fresh)).toBe(false);
  } finally { held.release(); }
});
