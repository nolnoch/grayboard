// Granting and revoking a role binding (#927), for every writer: the admin role routes, `team add --role` and team
// creation (http.ts). The store's grant and revoke are one statement each, which re-checks the granter's authority and
// the binding's preconditions and writes the audit row (db.ts roles); when one writes nothing, the reads here say why.
import type { Repo } from "./db.ts";
import { ROLES, type Decision, type Role } from "./policy.ts";
import { LastOwner } from "./store/errors.ts";
import { writeAudit } from "./audit.ts";
import type { AuditFields, RevokedBinding, RoleAuthority, RoleBinding, RoleGrant, RotateEntry } from "./store/identity.ts";
import type { Tx } from "./store/tx_base.ts";

// holderActor: the actor a service holder's team_owner binding names (#1698 §2); absent for every other binding.
export type RoleSpec = { holder: string; role: Role; scope: string | null; holderActor?: string | null };
// Who grants or revokes: their user, and the authority their write re-checks. byActor: the caller's actor when the
// caller is a service (#1698 §3), whose team_owner authority is the service's binding only while it names that actor.
export type Granter = { email: string; userId: number; byActor?: string | null; authority: RoleAuthority };
// `rule`: a policy rule the store's statement enforces (R8's role.actor_owned_team), whose refusal the caller records
// as an authz.decision row (recordRuleRefusal) on the transaction that commits.
export type Refusal = { status: number; code: string; message: string; rule?: string };
// An operation's answer, for its surface to render (an HTTP response, a tool result): a body and its status (200 when
// absent), or the refusal.
export type OpResult = { body: unknown; status?: number } | { refused: Refusal };
// `rotate`: a service_owner revoke's live client IDs of the service (#1699 S4b), when it has any.
export type RoleOutcome = { binding: RoleBinding; changed: boolean; rotate?: RotateEntry[] } | { refused: Refusal };
// The store groups a grant or revoke reads and writes: a Repo's, or another backend's without one (#807 P3 C3a).
export type RoleStores = Pick<Repo, "roles" | "principals" | "teams">;

const refuse = (status: number, code: string, message: string): RoleOutcome => ({ refused: { status, code, message } });

// The authority a decision's allow carries into the write that follows it: a bootstrap admin's needs no check
// (the env list doesn't change at runtime), a binding's must still exist when the write runs.
export function authorityOf(d: Decision): RoleAuthority {
  if (d.rule === "role.org_admin") return "org_admin";
  if (d.rule === "role.team_owner") return "owner_or_admin";
  return "none";
}

// A request body's role, holder and scope, checked against the role table: the spec, or why not. Names are lowercased,
// as every principal's is stored.
export function roleSpec(body: { principal?: unknown; role?: unknown; scope?: unknown } | null): RoleSpec | Refusal {
  const role = body?.role;
  if (typeof role !== "string" || !Object.hasOwn(ROLES, role)) return { status: 400, code: "bad_request", message: `role must be one of ${Object.keys(ROLES).join(", ")}` };
  if (typeof body?.principal !== "string" || !body.principal) return { status: 400, code: "bad_request", message: "principal required: a user's email, or a team's or service's name" };
  const scopeKind = ROLES[role as Role].scope;
  const scope = body.scope === undefined || body.scope === null ? null : body.scope;
  if (scope !== null && (typeof scope !== "string" || !scope)) return { status: 400, code: "bad_request", message: "scope must be a name" };
  if (scopeKind === null && scope !== null) return { status: 400, code: "bad_request", message: `${role} is held on the whole server; it takes no scope` };
  if (scopeKind !== null && scope === null) return { status: 400, code: "bad_request", message: `${role} is held on a ${scopeKind}: name it with scope` };
  return { holder: body.principal.toLowerCase(), role: role as Role, scope: scope === null ? null : (scope as string).toLowerCase() };
}

// Whether the granter's authority still holds, read on the write's own transaction: the follow-up to a write that
// changed nothing.
async function authorityHolds(repo: RoleStores, tx: Tx, g: Granter, spec: RoleSpec): Promise<boolean> {
  if (g.authority === "none") return true;
  if ((await repo.roles.bindingOf(tx, g.userId, "org_admin", null)) !== undefined) return true;
  if (g.authority !== "owner_or_admin" || spec.scope === null) return false;
  const team = await repo.teams.findByName(tx, spec.scope);
  if (!team) return false;
  const owner = g.byActor ? await repo.roles.actorRoleBinding(tx, g.byActor, "team_owner", team.id) : await repo.roles.bindingOf(tx, g.userId, "team_owner", team.id);
  return owner !== undefined;
}

// The names' principals, or the 404 for the first missing one; a scope must be of the role's kind.
async function resolve(repo: RoleStores, tx: Tx, spec: RoleSpec): Promise<Refusal | null> {
  const kind = ROLES[spec.role].scope;
  if (!(await repo.principals.findByName(tx, spec.holder))) {
    return { status: 404, code: "not_found", message: `no principal named "${spec.holder}"; a user must sign in to grayboard once first` };
  }
  if (kind !== null && (await repo.principals.findByName(tx, spec.scope!))?.kind !== kind) {
    return { status: 404, code: "not_found", message: `no ${kind} named "${spec.scope}"` };
  }
  return null;
}

// R8 stays where it is (#1698 §3, rule role.actor_owned_team): a team with an actor owner holds no service_invoke, and
// a team holding service_invoke takes no actor owner, so only person owners extend a team's invoke right. The grant's
// statement enforces both; this read says which refused it.
async function actorOwnedTeam(repo: RoleStores, tx: Tx, spec: RoleSpec): Promise<Refusal | null> {
  if (spec.role === "service_invoke" && (await repo.principals.findByName(tx, spec.holder))?.kind === "team") {
    let actorOwned = false;
    for (let after = 0, page: RoleBinding[]; !actorOwned && (page = await repo.roles.list(tx, { role: "team_owner", scope: spec.holder }, after, 256)).length; after = page.at(-1)!.id) {
      actorOwned = page.some(b => b.actor_id !== null);
    }
    if (actorOwned) {
      return { status: 409, code: "conflict", message: `team "${spec.holder}" has an agent owner, so it can't hold service_invoke (role.actor_owned_team)`, rule: "role.actor_owned_team" };
    }
  }
  if (spec.role === "team_owner" && spec.holderActor && spec.scope !== null) {
    if ((await repo.roles.list(tx, { role: "service_invoke", principal: spec.scope }, 0, 1)).length) {
      return { status: 409, code: "conflict", message: `team "${spec.scope}" holds service_invoke, so an agent can't own it (role.actor_owned_team)`, rule: "role.actor_owned_team" };
    }
  }
  return null;
}

// A grant refused by a rule its statement enforces (Refusal.rule), as an authz.decision row (#1698 §8): verb
// role.grant, the rule, and the binding asked for. Written by the caller on a transaction that commits, outside any
// savepoint the refusal rolls back. No rule: nothing to record.
export function recordRuleRefusal(repo: Repo, tx: Tx, user: string, spec: RoleSpec, r: Refusal, extra: AuditFields = {}): void {
  if (!r.rule) return;
  const kind = ROLES[spec.role].scope;
  writeAudit(repo, tx, "authz.decision", user, kind !== null && spec.scope !== null ? `${kind}:${spec.scope}` : null, {
    verb: "role.grant", allow: false, rule: r.rule, code: r.code, reason: r.message, role: spec.role, scope: spec.scope, holder: spec.holder,
    ...(spec.holderActor ? { holder_actor: spec.holderActor } : {}), ...extra, user,
  });
}

// Grants the role: the new binding, or the one already held (changed false: no second role.granted row, as teamAdd
// answers an existing member), or the refusal.
export async function grantRole(repo: RoleStores, tx: Tx, spec: RoleSpec, g: Granter, audit: AuditFields = {}): Promise<RoleOutcome> {
  const role = ROLES[spec.role];
  const grant: RoleGrant = {
    holder: spec.holder, role: spec.role, scope: spec.scope, holderKinds: role.holders, scopeKind: role.scope,
    member: spec.role === "team_owner", by: g.email, byUser: g.userId, byActor: g.byActor ?? null, authority: g.authority,
    holderActor: spec.holderActor ?? null, actor: g.email, audit,
  };
  const b = await repo.roles.grant(tx, grant);
  if (b) return { binding: b, changed: true };
  const missing = await resolve(repo, tx, spec);
  if (missing) return { refused: missing };
  const holder = (await repo.principals.findByName(tx, spec.holder))!;
  if (!role.holders.includes(holder.kind)) {
    return refuse(400, "bad_request", role.holders.length ? `${spec.role} is held by a ${role.holders.join(" or a ")}, and "${spec.holder}" is a ${holder.kind}` : `no principal may hold ${spec.role} yet: its holders arrive with #270's invocation step`);
  }
  if (spec.role === "team_owner" && holder.kind === "service" && !spec.holderActor) {
    return refuse(400, "bad_request", `a service owns a team through one of its agents: name it actor:<id> (grayboard team add ${spec.scope} actor:<id> --role owner)`);
  }
  if (spec.holderActor && holder.kind !== "service") return refuse(400, "bad_request", `only a service's binding names an agent; "${spec.holder}" is a ${holder.kind}`);
  if (!(await authorityHolds(repo, tx, g, spec))) return refuse(403, "forbidden", `${g.email} no longer holds the role that allowed this grant`);
  const held = await repo.roles.find(tx, spec.holder, spec.role, spec.scope);
  // A service owns a team through one actor at a time (#1698 §2): a binding naming another actor moves by handover
  // (roles.moveOwner, role.moved), never by a second grant.
  if (held && held.actor_id !== (spec.holderActor ?? null)) {
    return refuse(409, "conflict", `${spec.holder} already owns team "${spec.scope}" through another agent; hand ownership over instead`);
  }
  if (held) return { binding: held, changed: false };
  const r8 = await actorOwnedTeam(repo, tx, spec);
  if (r8) return { refused: r8 };
  // Every read above found the grant's preconditions met. On Postgres (READ COMMITTED) each read is a newer snapshot
  // than the grant's statement, so a precondition that committed in between (the holder's sign-in, the scope's
  // creation; not a membership, whose write waits on the grant's role lock) passes here though the statement missed it
  // (#807 P3 C3 R6). One more attempt, a new
  // statement, sees it; SQLite's single writer makes it a no-op repeat.
  const again = await repo.roles.grant(tx, grant);
  if (again) return { binding: again, changed: true };
  if (spec.role === "team_owner" && spec.holderActor) {
    return refuse(409, "conflict", `agent actor:${spec.holderActor} of ${spec.holder} isn't a member of team "${spec.scope}"; add it first`);
  }
  if (spec.role === "team_owner") {
    return refuse(409, "conflict", `${spec.holder} isn't a member of team "${spec.scope}"; an owner is a member: add them first with grayboard team add ${spec.scope} ${spec.holder}`);
  }
  throw new Error(`grant of ${spec.role} to ${spec.holder} wrote nothing, for no reason a read finds`);
}

// Revokes the role: the deleted binding, or the refusal (404 when it isn't held, 409 for the last owner of a team
// with members). `bootstrap`: whether the holder is a GRAYBOARD_ADMINS email, whose org_admin no revoke removes.
export async function revokeRole(repo: RoleStores, tx: Tx, spec: RoleSpec, g: Granter, bootstrap: boolean, audit: AuditFields = {}): Promise<RoleOutcome> {
  let b: RevokedBinding | null;
  try {
    b = await repo.roles.revoke(tx, { holder: spec.holder, role: spec.role, scope: spec.scope, byUser: g.userId, byActor: g.byActor ?? null, authority: g.authority, actor: g.email, audit });
  } catch (e) {
    if (e instanceof LastOwner) return refuse(409, "conflict", e.message);
    throw e;
  }
  if (b) return { binding: b.binding, changed: true, ...(b.rotate.length ? { rotate: b.rotate } : {}) };
  if (!(await authorityHolds(repo, tx, g, spec))) return refuse(403, "forbidden", `${g.email} no longer holds the role that allowed this revoke`);
  if (bootstrap && spec.role === "org_admin") {
    return refuse(409, "conflict", `${spec.holder} is an admin by the server's GRAYBOARD_ADMINS, not by a binding; remove the email there and restart the server`);
  }
  const missing = await resolve(repo, tx, spec);
  if (missing) return { refused: missing };
  return refuse(404, "not_found", `${spec.holder} holds no ${spec.role}${spec.scope === null ? "" : ` on ${spec.scope}`}`);
}
