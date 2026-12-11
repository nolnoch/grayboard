// A SQLite server's two start-time guards (#1752), beside openSqlite's WAL refusal:
// - the database's directory is on a local filesystem: on a network one (NFS and EFS, SMB, 9p, FUSE mounts such as
//   s3fs or gcsfuse) SQLite's locks and WAL's shared memory aren't safe across clients, and on Linux NFS the WAL
//   pragma even succeeds, so the journal-mode check alone can't catch it;
// - one server per file: the server holds an exclusive flock(2) on `<db>.lock` for its lifetime, and a second server
//   is refused naming the first. The kernel drops the lock with the holder's file description, so a killed server
//   leaves nothing to clean up; the file stays, and only the flock means held. A server before this release takes no
//   lock, so the guard holds between servers from #1752 on.
import { closeSync, constants, fstatSync, fsyncSync, ftruncateSync, lstatSync, openSync, readFileSync, realpathSync, statSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import pkg from "../../package.json" with { type: "json" };
import { LOCK_EX, LOCK_NB, libc, type FsKind } from "./libc.ts";

// Linux f_type magics (linux/magic.h, fs/*/): filesystems where several hosts share the file.
const NETWORK_MAGICS: ReadonlyMap<number, string> = new Map([
  [0x6969, "nfs"], [0x517b, "smb"], [0xff534d42, "cifs"], [0xfe534d42, "smb2"], [0x01021997, "9p"],
  [0x00c36400, "ceph"], [0x5346414f, "afs"], [0x73757245, "coda"], [0x564c, "ncp"], [0x65735546, "fuse"],
]);

// The filesystem's name when it's a network one, else undefined.
export function networkFilesystem(kind: FsKind): string | undefined {
  if (kind.os === "linux") return NETWORK_MAGICS.get(kind.magic);
  return kind.local ? undefined : kind.name || "non-local";
}

// The file the database path names, through any symlink, so the filesystem check and the lock see the file SQLite
// opens: a symlinked database or directory, or a relative path. Its directory must exist. A symlink to a missing file is
// refused: SQLite would create its target, and a later server would lock the target's path, a different lock file.
export function resolveDatabasePath(dbPath: string): string {
  try { return realpathSync(dbPath); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  if (lstatSync(dbPath, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${dbPath} is a symlink to a missing file: point GRAYBOARD_DB_PATH at the database file itself, or create the target first`);
  return join(realpathSync(dirname(dbPath)), basename(dbPath));
}

// Throws when the database at `dbPath` (its directory must exist) is on a network filesystem.
export function refuseNetworkFilesystem(dbPath: string): void {
  const dir = dirname(resolveDatabasePath(dbPath));
  const kind = libc().statfs(dir);
  if ("errno" in kind) throw new Error(`statfs on ${dir} failed with errno ${kind.errno}: can't tell whether the database is on a local filesystem`);
  const network = networkFilesystem(kind);
  if (network) throw new Error(`${dbPath} is on a ${network} filesystem: a server's SQLite database must be on local or block storage, where SQLite's locks and WAL hold`);
}

// What the lock file records about its holder, so a refused server can name it.
export type LockHolder = { pid: number; host: string; started_at: string; release: string };

export class InstanceLockHeld extends Error {
  constructor(readonly path: string, readonly holder: LockHolder | undefined) {
    super(`another grayboard-server holds ${path} (${describeHolder(holder)}): one server per database file; stop it before starting another`);
    this.name = "InstanceLockHeld";
  }
}

export type InstanceLock = { path: string; release(): void };

// `<db>.lock` for the file the path names: a symlinked database or directory, or a relative path, locks the same file.
export function lockPath(dbPath: string): string {
  return `${resolveDatabasePath(dbPath)}.lock`;
}

// The lock beside `dbPath`. Throws InstanceLockHeld when another file description holds it (another process, or another
// take in this one), and refuses on any other failure: a server that can't show it's alone doesn't start.
export function takeInstanceLock(dbPath: string): InstanceLock {
  const path = lockPath(dbPath);
  const { flock, wouldBlock } = libc();
  let fd: number;
  try {
    // Never through a symlink: a server run as root would otherwise truncate and write whatever file one placed there names.
    fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ELOOP") throw new Error(`the instance lock ${path} is a symlink: remove it while no server runs`, { cause: e });
    if ((e as NodeJS.ErrnoException).code !== "EACCES") throw e;
    const owner = (() => { try { return ` (owned by uid ${statSync(path).uid}, this server runs as uid ${process.getuid?.()})`; } catch { return ""; } })();
    throw new Error(`can't open the instance lock ${path}${owner}: give it to the server's user, or remove it while no server runs`, { cause: e });
  }
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`the instance lock ${path} isn't a regular file: remove it while no server runs`);
    const code = flock(fd, LOCK_EX | LOCK_NB);
    if (code === wouldBlock) throw new InstanceLockHeld(path, readHolder(path));
    if (code !== 0) throw new Error(`flock on ${path} failed with errno ${code} (${describeHolder(readHolder(path))}): the database's filesystem must support file locks (local or block storage)`);
    const holder: LockHolder = { pid: process.pid, host: hostname(), started_at: new Date().toISOString(), release: pkg.version };
    ftruncateSync(fd, 0);
    writeSync(fd, `${JSON.stringify(holder)}\n`);
    fsyncSync(fd);
  } catch (e) {
    closeSync(fd);
    throw e;
  }
  let open = true;
  return { path, release: () => { if (open) { open = false; closeSync(fd); } } };
}

function describeHolder(holder: LockHolder | undefined): string {
  return holder ? `pid ${holder.pid} on ${holder.host}, release ${holder.release}, since ${holder.started_at}` : "holder unknown";
}

function readHolder(path: string): LockHolder | undefined {
  try {
    const h = JSON.parse(readFileSync(path, "utf8")) as Partial<LockHolder>;
    return typeof h.pid === "number" && typeof h.host === "string" && typeof h.started_at === "string" && typeof h.release === "string"
      ? { pid: h.pid, host: h.host, started_at: h.started_at, release: h.release } : undefined;
  } catch {
    return undefined;
  }
}
