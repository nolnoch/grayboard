// The Rust SDK's response fixtures (sdk/rust/schema/responses/) are what a
// real server answers each native tool, each `team` op (`team.<op>`) and a
// service agent's `whoami` (`whoami.actor`) today (#1727). Re-recorded here, so a change to
// a tool's result (a renamed field, a text result turned JSON) fails this root
// test, with no cargo, until `bun scripts/record_rust_responses.ts` rewrites
// them and the crate's `every_recorded_response_reads` (scripts/e2e.sh
// rust-sdk) still reads each one (#929; docs/sdk-rust.md §3).
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { RESPONSES_DIR, recordResponses, serialize } from "../../scripts/record_rust_responses.ts";

const SNAPSHOT = join(import.meta.dir, "../../sdk/rust/schema/native-tools.json");
const SERVICE = join(import.meta.dir, "../../sdk/rust/schema/service-tools.json");

test("the Rust SDK's response fixtures match what a real server answers, one per native tool, team op and whoami.actor", async () => {
  const recorded = await recordResponses();
  const committed = Object.fromEntries(readdirSync(RESPONSES_DIR).map((f) => [f.replace(/\.json$/, ""), readFileSync(join(RESPONSES_DIR, f), "utf8")]));
  expect(Object.fromEntries(Object.entries(recorded).map(([tool, value]) => [tool, serialize(value)]))).toEqual(committed);
  const native = (JSON.parse(readFileSync(SNAPSHOT, "utf8")) as { name: string }[]).map((t) => t.name);
  const team = (JSON.parse(readFileSync(SERVICE, "utf8")) as { name: string; inputSchema: { properties: { op: { enum: string[] } } } }[]).find((t) => t.name === "team");
  const ops = team!.inputSchema.properties.op.enum.map((op) => `team.${op}`);
  expect(Object.keys(recorded).sort()).toEqual([...native, ...ops, "whoami.actor"].sort());
}, 30_000);
