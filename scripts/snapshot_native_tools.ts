// Writes adapters/hosted-core/src/native-tools.json: the server's native
// tools/list (name, description, inputSchema, _meta), which a hosted adapter
// registers before login, since every /mcp request needs a bearer (#430).
// It also writes the Rust SDK's schema copies (#929): sdk/rust/schema/
// native-tools.json and subscriber-tools.json, each tool's name and
// inputSchema with every description stripped, so an instruction-text edit
// never moves the SDK but an argument change does. The subscriber copy is the
// subscriber role's tools/list (X-Grayboard-Client: subscriber). And it writes
// sdk/rust/schema/service-tools.json (#1727): the tools a writable service run
// token lists that a person's doesn't (`team`), stripped the same way; a tool
// both views list must have one schema, or the SDK's one struct per tool would
// be wrong for one of them, so a difference throws.
// It lists them from an in-process server built the way the hosted tests
// build one, over the proxy's own wires; the drift test
// (tests/integration/hosted_core_snapshot.test.ts) fails when a committed
// file differs. Run: bun scripts/snapshot_native_tools.ts
import { mkdirSync, writeFileSync } from "node:fs";
import { RELEASE } from "../src/shared/release.ts";
import { dirname, resolve } from "node:path";
import type { Tool } from "@modelcontextprotocol/client";
import { nativeTool, type NativeTool } from "../adapters/hosted-core/src/proxy.ts";
import { NativeWire, Wire, type WireOptions } from "../adapters/hosted-core/src/wire.ts";
import { issueOAuth } from "../tests/helpers/oauth.ts";
import { serviceRun } from "../tests/support/service_token.ts";
import { TestServer } from "../tests/support/server.ts";

export const NATIVE_TOOLS_PATH = resolve(import.meta.dir, "../adapters/hosted-core/src/native-tools.json");
export const SDK_NATIVE_SCHEMA_PATH = resolve(import.meta.dir, "../sdk/rust/schema/native-tools.json");
export const SDK_SUBSCRIBER_SCHEMA_PATH = resolve(import.meta.dir, "../sdk/rust/schema/subscriber-tools.json");
export const SDK_SERVICE_SCHEMA_PATH = resolve(import.meta.dir, "../sdk/rust/schema/service-tools.json");

export type ToolLists = { native: NativeTool[]; subscriber: Tool[]; service: NativeTool[] };
export type SchemaTool = { name: string; inputSchema: unknown };

export async function liveToolLists(): Promise<ToolLists> {
  const server = await TestServer.open({ admins: ["root@example.com"] });
  const signal = new AbortController();
  try {
    const { token } = await issueOAuth(server.app.repo, server.app.oauth.resource, "you@example.com", ["grayboard:tools", "grayboard:delivery"], Date.now(), "grayboard-pi");
    const options: WireOptions = { url: `${server.base}/mcp`, client: { name: "grayboard-snapshot", version: RELEASE } };
    const auth = { token: async () => token };
    const native = new NativeWire(options, auth, signal.signal);
    // A writable service run token, no actor: an actor-less service connection lists `team` too (docs/server-teams.md §5).
    const run = await serviceRun(server);
    const service = new NativeWire(options, { token: async () => run.token }, signal.signal);
    const subscriber = new Wire(options, auth, signal.signal, "snapshot");
    try {
      await native.connect();
      await subscriber.connect();
      await service.connect();
      const subscriberTools: Tool[] = [];
      let cursor: string | undefined;
      do {
        const page = await subscriber.client.listTools(cursor === undefined ? {} : { cursor }, subscriber.options());
        subscriberTools.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor);
      return { native: (await native.listTools()).map(nativeTool), subscriber: subscriberTools, service: (await service.listTools()).map(nativeTool) };
    } finally { await native.close(); await subscriber.close(); await service.close(); }
  } finally {
    signal.abort();
    await server.stop();
  }
}

// Drops every string-valued `description`. A property named `description`
// survives: its value in a `properties` map is a schema object, not a string.
function stripDescriptions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripDescriptions);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([k, v]) => !(k === "description" && typeof v === "string")).map(([k, v]) => [k, stripDescriptions(v)]));
}

export const schemaTools = (tools: { name: string; inputSchema: unknown }[]): SchemaTool[] =>
  tools.map(t => ({ name: t.name, inputSchema: stripDescriptions(t.inputSchema) })).sort((a, b) => a.name.localeCompare(b.name));

// The service view's own tools: those a person's list lacks. A tool both list must have one stripped schema.
export function serviceOnlyTools(native: { name: string; inputSchema: unknown }[], service: { name: string; inputSchema: unknown }[]): SchemaTool[] {
  const person = new Map(schemaTools(native).map(t => [t.name, JSON.stringify(t.inputSchema)]));
  const own = schemaTools(service).filter(t => {
    const theirs = person.get(t.name);
    if (theirs !== undefined && theirs !== JSON.stringify(t.inputSchema)) throw new Error(`tool ${t.name} has a different inputSchema in the service view than in a person's: the Rust SDK has one struct per tool`);
    return theirs === undefined;
  });
  return own;
}

export const formatNativeTools = (tools: unknown): string => `${JSON.stringify(tools, null, 2)}\n`;

if (import.meta.main) {
  const lists = await liveToolLists();
  writeFileSync(NATIVE_TOOLS_PATH, formatNativeTools(lists.native));
  mkdirSync(dirname(SDK_NATIVE_SCHEMA_PATH), { recursive: true });
  writeFileSync(SDK_NATIVE_SCHEMA_PATH, formatNativeTools(schemaTools(lists.native)));
  writeFileSync(SDK_SUBSCRIBER_SCHEMA_PATH, formatNativeTools(schemaTools(lists.subscriber)));
  const service = serviceOnlyTools(lists.native, lists.service);
  writeFileSync(SDK_SERVICE_SCHEMA_PATH, formatNativeTools(service));
  console.log(`wrote ${lists.native.length} native, ${lists.subscriber.length} subscriber and ${service.length} service-only tools`);
}
