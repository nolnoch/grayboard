// Published grayboard releases, for the upgrade tier and the mixed-version
// tests: which tag came before this tree, and that release's CLI and server binaries for this machine.
// Binaries are downloaded once into .e2e-cache/releases/<tag>/ and reused;
// each, cached or fresh, must match the sha256 GitHub lists for the asset, so
// a re-tagged release or a truncated file is fetched again, never trusted. A
// download that fails fails the test (no stand-in binary).
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import pkg from "../../package.json" with { type: "json" };
import { REPO, TARGET } from "../../src/cli/update.ts";
import { newer } from "../../src/shared/semver.ts";
import { ROOT } from "./paths.ts";
import { sha256Hex } from "../../src/shared/hash.ts";

export const CACHE = join(ROOT, ".e2e-cache");

// The support floor: older databases aren't expected to open under HEAD.
export const FLOOR = "v1.0.0";

// The first release whose `grayboard update` honours GRAYBOARD_RELEASES_URL
// is also the first signed by the real release key (#162; v1.10.0 was the
// last that ignored the URL). Such a release's update can run against a local
// release server, but it trusts only the real keys, so it refuses the
// test-signed build under test (#420). Before it, the update test runs a
// build of this tree versioned 0.0.0.
export const FIRST_SIGNED = "v2.0.0";

export const signedRelease = (tag: string): boolean => !newer(FIRST_SIGNED, tag);

type Asset = { name: string; digest: string | null };
type Release = { tag_name: string; draft: boolean; prerelease: boolean; assets: Asset[] };

let listed: Promise<Release[]> | undefined;

// Every release, all pages, once per process. CI passes GITHUB_TOKEN, which
// lifts the API's anonymous rate limit.
function listAll(): Promise<Release[]> {
  listed ??= (async () => {
    const headers: Record<string, string> = { accept: "application/vnd.github+json" };
    if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
    const all: Release[] = [];
    for (let url: string | undefined = `https://api.github.com/repos/${REPO}/releases?per_page=100`; url; ) {
      const r: Response = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
      if (!r.ok) throw new Error(`listing ${REPO} releases (${url}): HTTP ${r.status} ${await r.text()}`);
      all.push(...((await r.json()) as Release[]));
      url = /<([^>]+)>;\s*rel="next"/.exec(r.headers.get("link") ?? "")?.[1];
    }
    return all;
  })();
  return listed;
}

// Every published release at or above the floor, newest first.
export async function releases(): Promise<string[]> {
  return (await listAll())
    .filter((x) => !x.draft && !x.prerelease && !newer(FLOOR, x.tag_name))
    .map((x) => x.tag_name)
    .sort((a, b) => (newer(a, b) ? -1 : newer(b, a) ? 1 : 0));
}

// The newest release: what a user's databases were last written by. Between a
// release and the next version bump it carries this tree's own version.
export async function latestRelease(): Promise<string> {
  const [tag] = await releases();
  if (!tag) throw new Error(`no release at or above ${FLOOR}`);
  return tag;
}

// The newest 1.x release: the pre-#284 protocol and holding model, for the
// mixed-version tests (a 1.x session or server beside this tree).
export async function latestV1Release(): Promise<string> {
  const tag = (await releases()).find((t) => t.startsWith("v1."));
  if (!tag) throw new Error(`no v1.x release at or above ${FLOOR}`);
  return tag;
}

// The newest release other than this tree's own version: what `grayboard
// update` can update from to this tree.
export async function previousRelease(): Promise<string> {
  const tag = (await releases()).find((t) => t !== `v${pkg.version}`);
  if (!tag) throw new Error(`no release at or above ${FLOOR} other than v${pkg.version}`);
  return tag;
}

export type ReleaseBinaries = { tag: string; cli: string; server: string };

const sha256 = async (path: string): Promise<string> =>
  `sha256:${sha256Hex(await Bun.file(path).bytes())}`;

// The release's CLI and server for this platform, from the cache or downloaded.
export async function releaseBinaries(tag: string): Promise<ReleaseBinaries> {
  const release = (await listAll()).find((x) => x.tag_name === tag);
  if (!release) throw new Error(`${REPO} has no release ${tag}`);
  const dir = join(CACHE, "releases", tag);
  mkdirSync(dir, { recursive: true });
  const get = async (asset: string): Promise<string> => {
    const want = release.assets.find((a) => a.name === asset)?.digest;
    if (!want) throw new Error(`${tag} lists no sha256 for ${asset}`);
    const path = join(dir, asset);
    if (existsSync(path) && (await sha256(path)) === want) return path;
    const url = `https://github.com/${REPO}/releases/download/${tag}/${asset}`;
    const r = await fetch(url, { signal: AbortSignal.timeout(120_000) });
    if (!r.ok) throw new Error(`downloading ${url}: HTTP ${r.status}`);
    // Written aside, checked and renamed, so a bad download never looks cached.
    const part = `${path}.${process.pid}.part`;
    writeFileSync(part, new Uint8Array(await r.arrayBuffer()));
    const got = await sha256(part);
    if (got !== want) throw new Error(`${url}: ${got}, but the release lists ${want}`);
    chmodSync(part, 0o755);
    renameSync(part, path);
    return path;
  };
  const [cli, server] = await Promise.all([get(`grayboard-${TARGET}`), get(`grayboard-server-${TARGET}`)]);
  return { tag, cli, server };
}

// A release's own source tree, limited to `paths` (`adapters/hosted-core` and the `src` it imports), for a test that
// drives a released module no binary ships (#1735: a released hosted adapter's wire). Taken once from the tag's source
// archive into .e2e-cache/source/<tag>/, under the repo so its imports resolve to this tree's node_modules; returns that
// root. The tag names an immutable release; each path is extracted to a scratch directory and renamed in, so a failed
// fetch never looks cached.
export async function releaseSource(tag: string, paths: string[]): Promise<string> {
  const root = join(CACHE, "source", tag);
  const missing = paths.filter(path => !existsSync(join(root, path)));
  if (missing.length === 0) return root;
  const url = `https://codeload.github.com/${REPO}/tar.gz/refs/tags/${tag}`;
  const r = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!r.ok) throw new Error(`downloading ${url}: HTTP ${r.status}`);
  const part = join(CACHE, "source", `.${tag}.${process.pid}.part`);
  rmSync(part, { recursive: true, force: true });
  mkdirSync(part, { recursive: true });
  try {
    const tar = Bun.spawn(["tar", "-xz", "-C", part, "--strip-components=1", "--wildcards", ...missing.map(path => `*/${path}`)], { stdin: new Uint8Array(await r.arrayBuffer()), stderr: "pipe" });
    if (await tar.exited !== 0) throw new Error(`extracting ${missing.join(", ")} from ${url}: ${await new Response(tar.stderr).text()}`);
    for (const path of missing) {
      const want = join(root, path);
      mkdirSync(dirname(want), { recursive: true });
      // Another test file under --parallel may have renamed its copy in first: keep that one.
      try { renameSync(join(part, path), want); } catch (error) { if (!existsSync(want)) throw error; }
    }
  } finally { rmSync(part, { recursive: true, force: true }); }
  return root;
}
