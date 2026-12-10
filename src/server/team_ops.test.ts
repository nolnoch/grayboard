// The team ops' refusal of a service with no actor (#1698 §5): the hosted team tool refuses such a call before the op
// (`not_service_actor`) and no CLI token is a service's, so no surface reaches these today; the ops still refuse it
// themselves, so a later auth change can't make a service's own principal a team member or owner.
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./db.ts";
import { createTeamOps, type TeamOpsConfig } from "./team_ops.ts";
import { scratchDbPath } from "../../tests/support/scratch_db.ts";
import { seed } from "../../tests/support/seed.ts";

test("every membership op refuses a service with no actor, and writes nothing", async () => {
  const { repo } = openDatabase(scratchDbPath(), { blobDir: mkdtempSync(join(tmpdir(), "gb-blobs-")) });
  const svc = await seed(repo, tx => repo.services.create(tx, "ingest"));
  const ops = createTeamOps({ repo, config: { admins: [] } as unknown as TeamOpsConfig, accessChanged: async () => {}, now: Date.now });
  const caller = { user: { id: svc.id, email: svc.email, kind: "service" as const }, actor: null };
  const refusal = { refused: { status: 403, code: "forbidden", message: "team membership needs an agent identity; this run token sends no X-Grayboard-Actor" } };
  expect(await ops.create(caller, "squad")).toEqual(refusal);
  expect(await ops.add(caller, "squad", "bob@example.com", undefined)).toEqual(refusal);
  expect(await ops.invite(caller, "squad", "bob@example.com", undefined)).toEqual(refusal);
  expect(await ops.remove(caller, "squad", "bob@example.com")).toEqual(refusal);
  expect(await ops.leave(caller, "squad")).toEqual(refusal);
  expect(await repo.teams.findByName(repo.read, "squad")).toBeUndefined();
});
