// A team's or service's names created and deleted by a manager (#347, #1695): the bodies the team routes, the admin
// service routes (http.ts) and the hosted `team` tool's create_alias/delete_alias (team_ops.ts, #1698 §3) share. The
// caller has decided its authority on `tx`; each answers an OpResult its surface renders.
import type { Repo } from "./db.ts";
import type { Config } from "./config.ts";
import type { Tx } from "./store/tx.ts";
import type { AliasTarget } from "./store/aliases.ts";
import type { AuditFields } from "./store/identity.ts";
import type { OpResult, Refusal } from "./roles.ts";
import { writeAudit } from "./audit.ts";
import { ALIAS_SCOPE_CAP, aliasCapRefusal } from "./alias_cap.ts";
import { onAliasCreated } from "./teams.ts";
import { aliasHeldText } from "../core/bindings.ts";
import { HUMAN_NAME, isValidIdentityName } from "../shared/addressing.ts";

const refused = (status: number, code: string, message: string): { refused: Refusal } => ({ refused: { status, code, message } });

// A team's or service's name from a manager's request, lowercased, or the refusal.
export function scopedName(raw: unknown, kind: "team" | "service"): string | { refused: Refusal } {
  if (typeof raw !== "string" || !raw) return refused(400, "bad_request", "name required");
  const name = raw.toLowerCase();
  if (name === HUMAN_NAME) return refused(400, "bad_request", `"${HUMAN_NAME}" is reserved in every scope; no ${kind} has one`);
  if (!isValidIdentityName(name)) return refused(400, "bad_request", "invalid name");
  return name;
}

// A team's or service's name, created before any session binds it (#1695): a routine's static address, which mail
// reaches under the existing alias.see rule. The cap is counted under the scope's lock and the follows run as a lazy
// bind's do (createLazily), so the first bind takes it as an existing name. An existing name is 409, as
// identityCreate's: it may be another routine's, and a provisioning script reads 409 as "already there".
export async function createScopedAlias(
  repo: Repo, tx: Tx, config: Pick<Config, "aliasScopeCap">, by: { email: string; userId: number }, target: AliasTarget, audit: AuditFields,
): Promise<OpResult> {
  const exists = () => refused(409, "conflict", `${target.scope_kind} "${target.scope_ref}" already has the name "${target.name}"`);
  if (await repo.aliases.find(tx, `${target.scope_ref}/${target.name}`)) return exists();
  const capped = await aliasCapRefusal(repo.aliases, tx, target, config.aliasScopeCap ?? ALIAS_SCOPE_CAP);
  if (capped) return refused(400, "bad_request", capped);
  // Null: a concurrent create of the name committed first (#807 P3 C5 decision 3).
  const alias = await repo.aliases.create(tx, target, by.email);
  if (!alias) return exists();
  writeAudit(repo, tx, "alias.created", by.email, alias.address, audit);
  await onAliasCreated(repo, tx, by.userId, alias.address);
  return { body: { created: alias.address, created_at: alias.created_at }, status: 201 };
}

// A team's or service's name no session is using, deleted, freeing a slot under the scope cap: refused while a session
// holds or writes as it, so no session outlives the name it acts as. Its queued mail and claims stay with the address,
// as on unbind, for a session that binds the name again. Locked before its holds are checked (#807 P3 C5 decision 2).
export async function deleteScopedAlias(repo: Repo, tx: Tx, by: string, target: AliasTarget, audit: AuditFields): Promise<OpResult> {
  const existing = await repo.aliases.lock(tx, `${target.scope_ref}/${target.name}`, "delete");
  if (!existing) return refused(404, "not_found", `${target.scope_kind} "${target.scope_ref}" has no name "${target.name}"`);
  const user = await repo.bindings.userOf(tx, existing.address);
  if (user) return refused(409, "alias_held", aliasHeldText(existing.address, `the session ${user}`, "end it, or have it unbind the name, first"));
  await repo.aliases.remove(tx, existing.address);
  await repo.boards.forget(tx, existing.address);
  writeAudit(repo, tx, "alias.deleted", by, existing.address, audit);
  return { body: { ok: true, deleted: existing.address } };
}
