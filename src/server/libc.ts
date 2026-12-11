// The libc calls the server's SQLite guards need (#1752), through bun:ffi: Bun binds neither flock(2) nor statfs(2).
// The server's targets are linux (x64, arm64; glibc, the image's distroless cc base included) and darwin (x64, arm64).
import { dlopen, ptr, read, type Pointer } from "bun:ffi";

export type FsKind = { os: "linux"; magic: number } | { os: "darwin"; local: boolean; name: string };

export type Libc = {
  // Returns 0, or the errno. A nonzero errno read after JS ran (the read is its own FFI call) could name the wrong
  // error, never turn a failure into a success: callers refuse on any nonzero return.
  flock(fd: number, op: number): number;
  // The filesystem holding `path` (which must exist), or the errno.
  statfs(path: string): FsKind | { errno: number };
  wouldBlock: number;
};

export const LOCK_EX = 2;
export const LOCK_NB = 4;
// struct statfs is 120 bytes on linux x64/arm64 and 2168 on darwin; one buffer covers both.
const STATFS_BYTES = 4096;
// darwin's struct statfs (64-bit inode layout): u32 f_bsize, i32 f_iosize, five u64 counts, fsid_t (8), uid_t f_owner,
// u32 f_type, then f_flags at 64, f_fssubtype at 68 and char f_fstypename[16] at 72.
const DARWIN_FLAGS = 64;
const DARWIN_TYPENAME = 72;
const MNT_LOCAL = 0x1000;

let loaded: Libc | undefined;
// A failed call's errno, never 0: an errno something cleared before the read still reports a failure.
const UNKNOWN_ERRNO = -1;
const failed = (errno: number) => errno === 0 ? UNKNOWN_ERRNO : errno;

export function libc(): Libc {
  if (loaded) return loaded;
  const cstr = (s: string) => Buffer.from(`${s}\0`);
  if (process.platform === "linux") {
    const lib = (() => {
      try {
        return dlopen("libc.so.6", {
          flock: { args: ["i32", "i32"], returns: "i32" },
          statfs: { args: ["ptr", "ptr"], returns: "i32" },
          __errno_location: { args: [], returns: "ptr" },
        });
      } catch (e) {
        // A Linux without glibc (musl, as on Alpine) isn't a server target; say so rather than a bare dlopen error.
        throw new Error(`grayboard-server's SQLite guards need glibc's libc.so.6, which this Linux system can't load`, { cause: e });
      }
    })();
    const errno = () => read.i32(lib.symbols.__errno_location() as Pointer, 0);
    loaded = {
      flock: (fd, op) => lib.symbols.flock(fd, op) === 0 ? 0 : failed(errno()),
      statfs: (path) => {
        const buf = new Uint8Array(STATFS_BYTES);
        if (lib.symbols.statfs(ptr(cstr(path)), ptr(buf)) !== 0) return { errno: failed(errno()) };
        // f_type is the first field, a long; filesystem magics fit in 32 bits.
        return { os: "linux", magic: new DataView(buf.buffer).getUint32(0, true) };
      },
      wouldBlock: 11,
    };
  } else if (process.platform === "darwin") {
    // x64 keeps the 32-bit-inode statfs under the plain name; the 64-bit layout is statfs$INODE64 there, plain on arm64.
    const statfsName = process.arch === "x64" ? "statfs$INODE64" : "statfs";
    const lib = dlopen("libSystem.B.dylib", {
      flock: { args: ["i32", "i32"], returns: "i32" },
      [statfsName]: { args: ["ptr", "ptr"], returns: "i32" },
      __error: { args: [], returns: "ptr" },
    });
    const errno = () => read.i32(lib.symbols.__error() as Pointer, 0);
    const statfs = lib.symbols[statfsName] as (path: Pointer, buf: Pointer) => number;
    loaded = {
      flock: (fd, op) => lib.symbols.flock(fd, op) === 0 ? 0 : failed(errno()),
      statfs: (path) => {
        const buf = new Uint8Array(STATFS_BYTES);
        if (statfs(ptr(cstr(path)), ptr(buf)) !== 0) return { errno: failed(errno()) };
        const flags = new DataView(buf.buffer).getUint32(DARWIN_FLAGS, true);
        const name = new TextDecoder().decode(buf.subarray(DARWIN_TYPENAME, DARWIN_TYPENAME + 16)).replace(/\0.*$/s, "");
        return { os: "darwin", local: (flags & MNT_LOCAL) !== 0, name };
      },
      wouldBlock: 35,
    };
  } else {
    throw new Error(`grayboard-server's SQLite guards need flock(2) and statfs(2), reached on linux and darwin only, not ${process.platform}`);
  }
  return loaded;
}
