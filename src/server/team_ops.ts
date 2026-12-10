// The team operations (#1698 §4-§6a): one body per op, shared by the HTTP team routes (http.ts), which render them as
// responses, and the hosted `team` tool, which renders them as tool results. Every gate runs authorize() and
// recordDecision on the op's own transaction, so an owner removed before the write acts on nothing. A person, a
// service with no actor (an HTTP caller) and a service's actor (a hosted session under X-Grayboard-Actor) all go
// through the same ops; a service's membership and ownership are its actor's.
import { AuthorityLost, LastOwner, NO_MEMBER_AUTHORITY, PrincipalTaken, TEAM_POLICIES, TeamArchived, type Repo, type Team, type TeamPolicy } from "./db.ts";
import type { Config } from "./config.ts";
import { authorize, byAdmin, recordDecision, type AuthzRequest, type Decision, type SignedIn } from "./policy.ts";
import { authorityOf, grantRole, recordRuleRefusal, revokeRole, type Granter, type OpResult, type Refusal } from "./roles.ts";
import { actorDetail, type RequestActor } from "./actors.ts";
import { writeAudit } from "./audit.ts";
import { RateLimiter, rowBudget } from "./rate_limit.ts";
import { ensureTeamBoard, onActorTeamJoined, onActorTeamLeft, onTeamJoined, onTeamLeft, teamScope } from "./teams.ts";
import { createScopedAlias, deleteScopedAlias, scopedName } from "./scoped_alias.ts";
import { DEFAULT_ACTOR_TEAM_LIMITS, PENDING_PER_INVITEE, PENDING_PER_TEAM, invitationAudit, type ActorRef, type InvitationRole } from "./store/actor_teams.ts";
import type { Read, Tx } from "./store/tx.ts";
import { isValidIdentityName } from "../shared/addressing.ts";
import { testPauseAsync } from "../shared/testpause.ts";

// Who acts on a team: the signed-in principal, and its actor when it is a service's agent (#1698 §3), whose
// membership and ownership are the actor's. A person, or a service with no actor (an HTTP caller), has none.
export type TeamCaller = { user: SignedIn; actor: RequestActor | null };

export type OwnedTeam = { team: Team; audit: { as_admin?: true }; decision: Decision };

// A gate's refusal, in OpResult's shape: each surface renders it (an HTTP error, a tool error).
export type GateRefused = { refused: Refusal };
const refused = (status: number, code: string, message: string): GateRefused => ({ refused: { status, code, message } });
const NOT_FOUND: GateRefused = refused(404, "not_found", "not found");

const refusal = (d: Extract<Decision, { allow: false }>): GateRefused =>
  d.code === "not_found" ? NOT_FOUND : refused(403, "forbidden", d.reason);

// A team the caller is in, for a leave: one it isn't in reads as not found, like its board; an admin can't leave a
// team it isn't in. A refusal is recorded (policy.ts).
export async function memberTeam(repo: Repo, h: Read, caller: TeamCaller, teamName: string): Promise<Team | GateRefused> {
  const req: AuthzRequest = { verb: "team.leave", user: caller.user, team: await repo.teams.findByName(h, teamName.toLowerCase()), actor: caller.actor?.id ?? null };
  const d = await authorize(repo, h, {}, req);
  if (!d.allow) {
    recordDecision(repo, h, { user: caller.user.email }, req, d, { team_requested: teamName.toLowerCase() });
    return NOT_FOUND;
  }
  return req.team!;
}

// Owners change their team's membership; admins can change any team's, e.g. one whose last member left or whose
// creator left before roles existed (security audit F-02: a member could remove the creator, then bind the team names
// the creator lost). as_admin marks an admin acting without owning. A non-member still reads not found; a member who
// isn't an owner is refused, naming who can. Every decision is recorded (policy.ts).
export async function ownedTeam(repo: Repo, h: Read, caller: TeamCaller, teamName: string, admins: string[]): Promise<OwnedTeam | GateRefused> {
  const req: AuthzRequest = { verb: "team.manage", user: caller.user, team: await repo.teams.findByName(h, teamName.toLowerCase()), actor: caller.actor?.id ?? null };
  const d = await authorize(repo, h, { admins }, req);
  recordDecision(repo, h, { user: caller.user.email }, req, d, { team_requested: teamName.toLowerCase() });
  if (!d.allow) return refusal(d);
  return { team: req.team!, audit: byAdmin(d) ? { as_admin: true } : {}, decision: d };
}

// The authority a team write re-checks in its own statement (#927): the decision's, and the caller's actor, so a
// non-owner actor never passes on its service's single binding.
export const granterOf = (caller: TeamCaller, d: Decision): Granter =>
  ({ email: caller.user.email, userId: caller.user.id, byActor: caller.actor?.id ?? null, authority: authorityOf(d) });

// Members read their team's roster; admins (by GRAYBOARD_ADMINS or an org_admin binding) can read any team's. A
// denial is recorded and reads as not found; so is an admin's read, an exercise of admin authority (#927). A
// member's read isn't.
async function readableTeam(repo: Repo, h: Read, caller: TeamCaller, teamName: string, admins: string[]): Promise<Team | null> {
  const req: AuthzRequest = { verb: "team.read", user: caller.user, team: await repo.teams.findByName(h, teamName.toLowerCase()), actor: caller.actor?.id ?? null };
  const d = await authorize(repo, h, { admins }, req);
  if (!d.allow || byAdmin(d)) recordDecision(repo, h, { user: caller.user.email }, req, d, { team_requested: teamName.toLowerCase() });
  return d.allow ? req.team! : null;
}

// A member a caller names (§5): a service's actor (by `actor:<id>`, or the address its live root holds), or a person
// by email. `miss` is a refusal the op answers only after its gate, so a non-owner learns nothing about IDs.
type Named = { actor: ActorRef & { service: string } } | { email: string } | { miss: GateRefused };

const ACTOR_PREFIX = "actor:";
export const actorMember = (id: string) => `${ACTOR_PREFIX}${id}`;

async function nameMember(repo: Repo, tx: Tx, raw: string): Promise<Named> {
  if (raw.startsWith(ACTOR_PREFIX)) {
    const id = raw.slice(ACTOR_PREFIX.length);
    const a = await repo.actorTeams.actor(tx, id);
    if (!a) return { miss: refused(404, "not_found", `no agent ${raw}`) };
    if (a.service === null) return { miss: refused(400, "bad_request", `${raw} is a person's agent; name the person by email`) };
    return { actor: { ...a, service: a.service } };
  }
  if (raw.includes("/")) {
    const address = raw.toLowerCase();
    const session = await repo.bindings.holderOf(tx, address);
    if (!session) return { miss: refused(404, "not_found", `no live session holds ${address}`) };
    const actorId = (await repo.hosted.actorsOf(tx, [session])).get(session);
    const a = actorId ? await repo.actorTeams.actor(tx, actorId) : undefined;
    if (a?.service) return { actor: { ...a, service: a.service } };
    const principal = a ? null : (await repo.bindings.idRow(tx, session))?.principal ?? null;
    const holder = principal ? await repo.users.findByEmail(tx, principal) : undefined;
    if (a || holder?.kind !== "service") return { miss: refused(400, "bad_request", `${address} is held by a person's session; name the person by email`) };
    return { miss: refused(400, "bad_request", `${address}'s session sends no agent identity`) };
  }
  return { email: raw.toLowerCase() };
}

// A refusal that rolls back what its savepoint wrote (a member added before their ownership's grant was refused).
class Refused extends Error { constructor(readonly result: GateRefused) { super("refused"); } }

const NEEDS_ACTOR = "team membership needs an agent identity; this run token sends no X-Grayboard-Actor";
const lastOwner = (e: LastOwner): GateRefused => refused(409, "conflict", e.message);
// The refusal when the binding a decision rested on was revoked before the write, which the store re-checks under
// every role write (AuthorityLost): the 403 the decision gives a member who isn't an owner.
const authorityLost = (team: Team): GateRefused =>
  refused(403, "forbidden", `only an owner of team "${team.name}" (or an admin) can add or remove members; \`grayboard team members ${team.name}\` lists its owners`);
const archived = (e: TeamArchived): GateRefused => refused(409, "conflict", e.message);

// The store refusals a membership write can reject with, as the op's answer; anything else is a fault.
function storeRefusal(e: unknown, team: Team): GateRefused {
  if (e instanceof LastOwner) return lastOwner(e);
  if (e instanceof AuthorityLost) return authorityLost(team);
  if (e instanceof TeamArchived) return archived(e);
  if (e instanceof Refused) return e.result;
  throw e;
}

// What the ops read of the server config.
export type TeamOpsConfig = Pick<Config, "admins" | "teamCreate" | "actorTeams" | "aliasScopeCap">;
export type TeamOpsDeps = {
  repo: Repo; config: TeamOpsConfig;
  // The application's session re-check (application.ts accessChanged): `actor` limits it to that actor's sessions.
  accessChanged: (h: Read, principal: string, by: string, actor?: string) => Promise<void>;
  now: () => number;
};
export type TeamRole = "owner" | "member";
export type TeamOps = ReturnType<typeof createTeamOps>;

export function createTeamOps({ repo, config, accessChanged, now }: TeamOpsDeps) {
  const limits = config.actorTeams ?? DEFAULT_ACTOR_TEAM_LIMITS;
  const perMinute = (n: number) => new RateLimiter({ burst: n, perSec: n / 60 }, { start() {}, end() {} }, now);
  const creates = perMinute(limits.createsPerMinute);
  const invites = perMinute(limits.invitesPerMinute);
  // One team.rate_limited row per (limit, key) per window: a looping agent writes no row per refusal.
  const budget = rowBudget(now);
  const limited = (tx: Tx, caller: TeamCaller, limit: string, key: string, team: string | null, detail: Record<string, unknown> = {}): GateRefused => {
    if (budget(`${limit}\0${key}`)) writeAudit(repo, tx, "team.rate_limited", caller.user.email, team, { limit, ...detail, ...actorDetail(caller) });
    return refused(429, "rate_limited", `team ${limit.replace(/_/g, " ")} limit reached; try again later`);
  };
  const ok = (body: unknown, status?: number): OpResult => (status === undefined ? { body } : { body, status });
  const isService = (c: TeamCaller) => c.user.kind === "service";

  async function create(caller: TeamCaller, rawName: unknown): Promise<OpResult> {
    if (isService(caller) && !caller.actor) return refused(403, "forbidden", NEEDS_ACTOR);
    if (config.teamCreate === "admins") {
      // GRAYBOARD_TEAM_CREATE=admins (#1667): the admin verb decides, so org_admin role holders count as GRAYBOARD_ADMINS
      // do; a service is never one (#1698 §4).
      const gate: AuthzRequest = { verb: "admin", user: caller.user };
      const decision = await authorize(repo, repo.read, { admins: config.admins }, gate);
      if (!decision.allow) {
        recordDecision(repo, repo.read, { user: caller.user.email }, gate, decision, { route: "/api/teams" });
        return refused(403, "forbidden", caller.actor
          ? `on this server only org admins create teams; an admin can create it and add this agent as an owner (\`grayboard team add <team> ${actorMember(caller.actor.id)} --role owner\`)`
          : "on this server only org admins create teams; ask one to create it, or post on a board instead");
      }
    }
    if (typeof rawName !== "string" || !rawName) return refused(400, "bad_request", "name required");
    const name = rawName.toLowerCase();
    if (!isValidIdentityName(name)) return refused(400, "bad_request", "invalid team name");
    return repo.write(async (tx): Promise<OpResult> => {
      const actor = caller.actor;
      if (actor) {
        if (!creates.take(caller.user.email).ok) return limited(tx, caller, "team_creates", caller.user.email, name);
        if (await repo.actorTeams.activeCreatedBy(tx, caller.user.id) >= limits.teamsPerService) {
          return limited(tx, caller, "teams_per_service", caller.user.email, name, { cap: limits.teamsPerService });
        }
      }
      // A taken name answers one way whatever holds it, a private team included (#1280): teams, users and services
      // share one namespace, so create can say the name is taken (as board names are, #1257) and nothing about its holder.
      const taken = refused(409, "conflict", `the name "${name}" belongs to another user, team or service`);
      if (await repo.teams.findByName(tx, name)) return taken;
      // The team's board shares its name, so the name must be free as a board too.
      const boardTaken = refused(409, "conflict", `a board named "#${name}" already exists`);
      if (await repo.boards.get(tx, name)) return boardTaken;
      let team: Team;
      try {
        // The check above reads before the insert, and on Postgres a board_create of the name can commit between them
        // (#1069): ensure's ON CONFLICT DO NOTHING would then hand the team a board it doesn't scope (public, or another
        // team's). ensure's false means that board_create won: refuse as the check would, and roll the team back.
        team = await tx.savepoint(async sp => {
          const t = await repo.teams.create(sp, name, caller.user.id);
          if (!(await ensureTeamBoard(repo, sp, t, caller.user.email))) throw new Refused(boardTaken);
          return t;
        });
      } catch (e) {
        if (e instanceof PrincipalTaken) return taken;
        if (e instanceof Refused) return e.result;
        throw e;
      }
      const writer = actorDetail(caller);
      writeAudit(repo, tx, "team.created", caller.user.email, name, writer);
      // Its creator is its first owner (#927): a team_owner binding granted to itself, with its role.granted row; a
      // service's names the creating actor (§2).
      if (actor) {
        await repo.actorTeams.add(tx, team.id, actor.id, { byUser: null, authority: "none", addedByUser: caller.user.id, addedByActor: actor.id });
        await onActorTeamJoined(repo, tx, team, actor.id, caller.user.email);
        writeAudit(repo, tx, "team.member_added", caller.user.email, name, { member: actorMember(actor.id), member_label: actor.label, service: caller.user.email, ...writer });
      } else {
        await repo.teams.addMember(tx, team.id, caller.user.id, NO_MEMBER_AUTHORITY);
        await onTeamJoined(repo, tx, team, caller.user.email);
        writeAudit(repo, tx, "team.member_added", caller.user.email, name, { member: caller.user.email });
      }
      const owner = await grantRole(repo, tx, { holder: caller.user.email, role: "team_owner", scope: team.name, holderActor: actor?.id ?? null },
        { email: caller.user.email, userId: caller.user.id, byActor: actor?.id ?? null, authority: "none" }, writer);
      if ("refused" in owner) throw new Error(`team ${team.name}: its creator's ownership was refused: ${owner.refused.message}`);
      return ok({ name: team.name, created_at: team.created_at }, 201);
    });
  }

  // A person not yet a member into a team with an actor member (§5): an invitation, whoever asks, since what needs
  // consent is being in reach of a service's agents.
  async function invitePerson(tx: Tx, caller: TeamCaller, team: Team, userId: number, email: string, role: InvitationRole, audit: Record<string, unknown>): Promise<OpResult> {
    const existing = await repo.actorTeams.pending(tx, team.id, userId);
    if (existing && existing.expires_at > now()) return ok({ invited: true, expires_at: existing.expires_at });
    if (isService(caller) && !invites.take(caller.user.email).ok) return limited(tx, caller, "invites", caller.user.email, team.name);
    if (await repo.actorTeams.pendingForTeam(tx, team.id) >= PENDING_PER_TEAM) return limited(tx, caller, "pending_per_team", team.name, team.name, { cap: PENDING_PER_TEAM });
    if (await repo.actorTeams.pendingForUser(tx, userId) >= PENDING_PER_INVITEE) return limited(tx, caller, "pending_per_invitee", email, team.name, { cap: PENDING_PER_INVITEE });
    // An expired one still pending (cleanup hasn't run) is decided first, so the new one isn't its repeat.
    if (existing) {
      const gone = await repo.actorTeams.decideInvitation(tx, existing.id, "expired", now());
      if (gone) writeAudit(repo, tx, "team.invitation_expired", null, team.name, invitationAudit(gone));
    }
    const { invitation, created } = await repo.actorTeams.invite(tx, {
      teamId: team.id, userId, role, byUser: caller.user.id, byActor: caller.actor?.id ?? null, byLabel: caller.actor?.label ?? null,
      expiresAt: now() + limits.invitationSeconds * 1000,
    });
    if (created) writeAudit(repo, tx, "team.invited", caller.user.email, team.name, { ...invitationAudit(invitation), ...audit, ...actorDetail(caller) });
    return ok({ invited: true, expires_at: invitation.expires_at });
  }

  // A person added directly (#927's owner check) into a team with no actor member, or a member's role changed.
  async function addPerson(tx: Tx, caller: TeamCaller, managed: OwnedTeam, userId: number, email: string, role: TeamRole | undefined): Promise<OpResult> {
    const { team } = managed;
    // Ownership is a team_owner binding (#927), granted and revoked by the same store calls as the admin route's,
    // re-checking the caller's authority in the write. A refused grant takes the membership it followed with it.
    const granter = granterOf(caller, managed.decision);
    const spec = { holder: email, role: "team_owner" as const, scope: team.name };
    const audit = { ...managed.audit, ...actorDetail(caller) };
    return tx.savepoint(async (sp) => {
      if (await repo.teams.addMember(sp, team.id, userId, { byUser: granter.userId, byActor: granter.byActor ?? null, authority: granter.authority })) {
        await onTeamJoined(repo, sp, team, email);
        writeAudit(repo, sp, "team.member_added", caller.user.email, team.name, { member: email, ...audit });
      }
      // A role changes only when one is asked for; a new member is a member unless made an owner.
      if (role === "owner") {
        const out = await grantRole(repo, sp, spec, granter, managed.audit);
        if ("refused" in out) throw new Refused(out);
      } else if (role === "member") {
        const out = await revokeRole(repo, sp, spec, granter, false, managed.audit);
        // Not an owner already: nothing to change.
        if ("refused" in out && out.refused.status !== 404) throw new Refused(out);
      }
      return ok({ ok: true });
    });
  }

  // A service's actor added (§5), or made T's owner (§6's handover: the service's one binding moves to it).
  async function addActor(tx: Tx, caller: TeamCaller, teamName: string, target: ActorRef & { service: string }, role: TeamRole | undefined): Promise<OpResult> {
    const team = await repo.teams.findByName(tx, teamName.toLowerCase());
    const binding = team ? await repo.roles.find(tx, target.service, "team_owner", team.name) : undefined;
    const handover = role === "owner" && !!binding?.actor_id && binding.actor_id !== target.id;
    const req: AuthzRequest = { verb: "team.add_actor", user: caller.user, team, actor: caller.actor?.id ?? null, target: { actor: target.id, service: target.service, ...(handover ? { handover: true as const } : {}) } };
    const d = await authorize(repo, tx, { admins: config.admins }, req);
    recordDecision(repo, tx, { user: caller.user.email }, req, d, { team_requested: teamName.toLowerCase() });
    if (!d.allow) return refusal(d);
    const t = team!;
    const asAdmin = byAdmin(d) ? { as_admin: true as const } : {};
    const writer = { ...asAdmin, ...actorDetail(caller) };
    const member = { member: actorMember(target.id), member_label: target.label, service: target.service };
    const ownerSpec = { holder: target.service, role: "team_owner" as const, scope: t.name, holderActor: target.id };
    // Before the savepoint, whose rollback would take the rate-limit row with it.
    if (!(await repo.actorTeams.isMember(tx, t.id, target.id)) && await repo.actorTeams.count(tx, t.id) >= limits.actorMembersPerTeam) {
      return limited(tx, caller, "actor_members", t.name, t.name, { cap: limits.actorMembersPerTeam });
    }
    try {
      return await tx.savepoint(async (sp): Promise<OpResult> => {
        const by = { byUser: caller.user.id, byActor: caller.actor?.id ?? null, authority: authorityOf(d) };
        if (await repo.actorTeams.add(sp, t.id, target.id, { ...by, addedByUser: caller.user.id, addedByActor: caller.actor?.id ?? null })) {
          await onActorTeamJoined(repo, sp, t, target.id, caller.user.email);
          writeAudit(repo, sp, "team.member_added", caller.user.email, t.name, { ...member, ...writer });
        }
        if (role === "owner") {
          const current = await repo.roles.find(sp, target.service, "team_owner", t.name);
          if (current?.actor_id && current.actor_id !== target.id) {
            const moved = await repo.actorTeams.moveOwner(sp, t.id, current.actor_id, target.id, { actor: caller.user.email, audit: writer });
            if (!moved) throw new Refused(refused(409, "conflict", `the ownership of team "${t.name}" changed while it was being handed over; try again`));
          } else if (!current) {
            const out = await grantRole(repo, sp, ownerSpec, { ...by, email: caller.user.email, userId: caller.user.id }, writer);
            if ("refused" in out) throw new Refused(out);
          }
        } else if (role === "member") {
          const current = await repo.roles.find(sp, target.service, "team_owner", t.name);
          if (current?.actor_id === target.id) {
            const out = await revokeRole(repo, sp, { holder: target.service, role: "team_owner", scope: t.name }, { ...by, email: caller.user.email, userId: caller.user.id }, false, writer);
            if ("refused" in out && out.refused.status !== 404) throw new Refused(out);
          }
        }
        await accessChanged(sp, target.service, caller.user.email, target.id);
        return ok({ ok: true });
      });
    } catch (e) {
      if (e instanceof Refused) recordRuleRefusal(repo, tx, caller.user.email, ownerSpec, e.result.refused, writer);
      return storeRefusal(e, t);
    }
  }

  async function add(caller: TeamCaller, teamName: string, rawMember: unknown, rawRole: unknown, opts: { inviteOnly?: boolean } = {}): Promise<OpResult> {
    if (isService(caller) && !caller.actor) return refused(403, "forbidden", NEEDS_ACTOR);
    if (rawRole !== undefined && rawRole !== null && rawRole !== "owner" && rawRole !== "member") return refused(400, "bad_request", `role must be "owner" or "member"`);
    const role = (rawRole ?? undefined) as TeamRole | undefined;
    return repo.write(async (tx): Promise<OpResult> => {
      if (typeof rawMember !== "string" || !rawMember) {
        const gate = await ownedTeam(repo, tx, caller, teamName, config.admins);
        return "refused" in gate ? gate : refused(400, "bad_request", "member required: a person's email, actor:<id>, or an agent's address");
      }
      const named = await nameMember(repo, tx, rawMember);
      if ("miss" in named || "actor" in named) {
        if (opts.inviteOnly && "actor" in named) {
          const gate = await ownedTeam(repo, tx, caller, teamName, config.admins);
          return "refused" in gate ? gate : refused(400, "bad_request", "invite names a person; add an agent with op add");
        }
        if ("actor" in named) return addActor(tx, caller, teamName, named.actor, role);
        const gate = await ownedTeam(repo, tx, caller, teamName, config.admins);
        return "refused" in gate ? gate : named.miss;
      }
      const managed = await ownedTeam(repo, tx, caller, teamName, config.admins);
      if ("refused" in managed) return managed;
      const { team } = managed;
      const user = await repo.users.findByEmail(tx, named.email);
      if (!user) return refused(404, "not_found", `${named.email} has never signed in to grayboard; they need to run grayboard login first`);
      if (user.kind === "service") return refused(400, "bad_request", `${named.email} is a service; name one of its agents actor:<id>`);
      // Under the role lock, which an actor's add and an archive take: the consent check below (an actor member means
      // an invitation) reads what they change, and a person added directly must not join a team an actor just entered.
      await repo.actorTeams.lockRoles(tx);
      if (await repo.actorTeams.archivedAt(tx, team.id) !== null) return archived(new TeamArchived(team.name));
      try {
        // An existing member is already in reach: a role change needs no consent, so it goes through addPerson.
        const member = await repo.teams.isMember(tx, team.id, user.id);
        if (!member && (opts.inviteOnly || await repo.actorTeams.count(tx, team.id) > 0)) {
          return await invitePerson(tx, caller, team, user.id, named.email, role ?? "member", managed.audit);
        }
        if (member && opts.inviteOnly) return ok({ ok: true });
        return await addPerson(tx, caller, managed, user.id, named.email, role);
      } catch (e) {
        return storeRefusal(e, team);
      }
    });
  }

  async function remove(caller: TeamCaller, teamName: string, rawMember: unknown): Promise<OpResult> {
    if (isService(caller) && !caller.actor) return refused(403, "forbidden", NEEDS_ACTOR);
    return repo.write(async (tx): Promise<OpResult> => {
      const named = typeof rawMember === "string" && rawMember ? await nameMember(repo, tx, rawMember) : null;
      if (named && "actor" in named) {
        const target = named.actor;
        const team = await repo.teams.findByName(tx, teamName.toLowerCase());
        const req: AuthzRequest = { verb: "team.remove_actor", user: caller.user, team, actor: caller.actor?.id ?? null, target: { actor: target.id, service: target.service } };
        const d = await authorize(repo, tx, { admins: config.admins }, req);
        recordDecision(repo, tx, { user: caller.user.email }, req, d, { team_requested: teamName.toLowerCase() });
        if (!d.allow) return refusal(d);
        const t = team!;
        if (!(await repo.actorTeams.isMember(tx, t.id, target.id))) return refused(404, "not_found", `${actorMember(target.id)} is not a member of team "${t.name}"`);
        const writer = { ...(byAdmin(d) ? { as_admin: true as const } : {}), ...actorDetail(caller) };
        try {
          await repo.actorTeams.remove(tx, t.id, target.id, { byUser: caller.user.id, byActor: caller.actor?.id ?? null, authority: authorityOf(d), actor: caller.user.email, audit: writer });
        } catch (e) {
          return storeRefusal(e, t);
        }
        await onActorTeamLeft(repo, tx, t, target.id);
        await accessChanged(tx, target.service, caller.user.email, target.id);
        writeAudit(repo, tx, "team.member_removed", caller.user.email, t.name, { member: actorMember(target.id), member_label: target.label, service: target.service, ...writer });
        return ok({ ok: true });
      }
      const managed = await ownedTeam(repo, tx, caller, teamName, config.admins);
      if ("refused" in managed) return managed;
      if (!named) return refused(400, "bad_request", "member required: a person's email, actor:<id>, or an agent's address");
      if ("miss" in named) return named.miss;
      const { team } = managed;
      const user = await repo.users.findByEmail(tx, named.email);
      if (!user || !(await repo.teams.isMember(tx, team.id, user.id))) return refused(404, "not_found", `${named.email} is not a member of team "${team.name}"`);
      const writer = { ...managed.audit, ...actorDetail(caller) };
      try {
        await repo.teams.removeMember(tx, team.id, user.id, { byUser: caller.user.id, byActor: caller.actor?.id ?? null, authority: authorityOf(managed.decision), actor: caller.user.email, audit: managed.audit });
      } catch (e) {
        return storeRefusal(e, team);
      }
      await onTeamLeft(repo, tx, team, named.email);
      await accessChanged(tx, named.email, caller.user.email);
      writeAudit(repo, tx, "team.member_removed", caller.user.email, team.name, { member: named.email, ...writer });
      return ok({ ok: true });
    });
  }

  async function leave(caller: TeamCaller, teamName: string): Promise<OpResult> {
    if (isService(caller) && !caller.actor) return refused(403, "forbidden", NEEDS_ACTOR);
    return repo.write(async (tx): Promise<OpResult> => {
      const team = await memberTeam(repo, tx, caller, teamName);
      if ("refused" in team) return team;
      const actor = caller.actor;
      try {
        if (actor) await repo.actorTeams.remove(tx, team.id, actor.id, { byUser: null, authority: "none", actor: caller.user.email, audit: actorDetail(caller) });
        else await repo.teams.removeMember(tx, team.id, caller.user.id, { byUser: null, authority: "none", actor: caller.user.email });
      } catch (e) {
        return storeRefusal(e, team);
      }
      if (actor) {
        await onActorTeamLeft(repo, tx, team, actor.id);
        await accessChanged(tx, caller.user.email, caller.user.email, actor.id);
        writeAudit(repo, tx, "team.member_removed", caller.user.email, team.name, { member: actorMember(actor.id), member_label: actor.label, service: caller.user.email, ...actorDetail(caller) });
      } else {
        await onTeamLeft(repo, tx, team, caller.user.email);
        await accessChanged(tx, caller.user.email, caller.user.email);
        writeAudit(repo, tx, "team.member_removed", caller.user.email, team.name, { member: caller.user.email });
      }
      return ok({ ok: true });
    });
  }

  // A team's wake policy (#806): whether members' agents may wake each other's across users ('collaborative';
  // 'delegating' adds delegation to each other's launchers, #256) or not ('open', the default). Owners and admins set
  // it, like membership; audited with before and after.
  async function policy(caller: TeamCaller, teamName: string, raw: unknown): Promise<OpResult> {
    return repo.write(async (tx): Promise<OpResult> => {
      const managed = await ownedTeam(repo, tx, caller, teamName, config.admins);
      if ("refused" in managed) return managed;
      if (typeof raw !== "string" || !(TEAM_POLICIES as readonly string[]).includes(raw)) return refused(400, "bad_request", `policy must be one of ${TEAM_POLICIES.map(p => `"${p}"`).join(", ")}`);
      const from = await repo.teams.setPolicy(tx, managed.team.id, raw as TeamPolicy);
      if (from === null) return NOT_FOUND;
      if (from !== raw) writeAudit(repo, tx, "team.policy_set", caller.user.email, managed.team.name, { from, to: raw, ...managed.audit, ...actorDetail(caller) });
      return ok({ ok: true, team: managed.team.name, policy: raw, previous: from });
    });
  }

  // The roster is read before the gate decides (#807 P3 A7f1): a member removed between the two reads is refused,
  // where gate-first would hand the roster to someone removed while it was being read. One added between them sees
  // the roster from just before they joined.
  async function members(caller: TeamCaller, teamName: string): Promise<OpResult> {
    const r = repo.read;
    const team = await repo.teams.findByName(r, teamName.toLowerCase());
    const [people, actors, invitations] = team
      ? await Promise.all([repo.teams.listMembers(r, team.id), repo.actorTeams.members(r, team.id), repo.actorTeams.listForTeam(r, team.id)])
      : [[], [], []];
    await testPauseAsync("http:team-members:between");
    const readable = await readableTeam(repo, r, caller, teamName, config.admins);
    if (!readable || readable.id !== team?.id) return NOT_FOUND;
    return ok({
      members: people.map(m => ({ email: m.email, owner: m.role === "owner" })),
      actors: actors.map(a => ({ actor: actorMember(a.actor_id), label: a.label, service: a.service, owner: a.owner, revoked: a.revoked })),
      invitations: invitations.map(i => ({ email: i.email, role: i.role, invited_by: i.inviter, invited_by_label: i.invited_by_label, expires_at: i.expires_at })),
    });
  }

  async function withdraw(caller: TeamCaller, teamName: string, rawEmail: unknown): Promise<OpResult> {
    return repo.write(async (tx): Promise<OpResult> => {
      const managed = await ownedTeam(repo, tx, caller, teamName, config.admins);
      if ("refused" in managed) return managed;
      if (typeof rawEmail !== "string" || !rawEmail) return refused(400, "bad_request", "member required: the invited person's email");
      const email = rawEmail.toLowerCase();
      const user = await repo.users.findByEmail(tx, email);
      const pending = user ? await repo.actorTeams.pending(tx, managed.team.id, user.id) : undefined;
      const decided = pending ? await repo.actorTeams.decideInvitation(tx, pending.id, "withdrawn", now()) : null;
      if (!decided) return refused(404, "not_found", `${email} has no pending invitation into team "${managed.team.name}"`);
      writeAudit(repo, tx, "team.invitation_withdrawn", caller.user.email, managed.team.name, { ...invitationAudit(decided), ...managed.audit, ...actorDetail(caller) });
      return ok({ ok: true });
    });
  }

  // Archive (§6a): the team keeps its name, board history and person members, and loses its actors, their ownership
  // and its pending invitations; its boards are archived.
  async function archive(caller: TeamCaller, teamName: string): Promise<OpResult> {
    return repo.write(async (tx): Promise<OpResult> => {
      const managed = await ownedTeam(repo, tx, caller, teamName, config.admins);
      if ("refused" in managed) return managed;
      const { team } = managed;
      let removed;
      try {
        removed = await repo.actorTeams.archive(tx, team.id, { byUser: caller.user.id, byActor: caller.actor?.id ?? null, authority: authorityOf(managed.decision), actor: caller.user.email });
      } catch (e) {
        return storeRefusal(e, team);
      }
      if (removed === null) return refused(409, "conflict", `team "${team.name}" is already archived`);
      const boards = await repo.boards.archiveScope(tx, teamScope(team.name), caller.user.email, now());
      for (const r of removed) {
        await onActorTeamLeft(repo, tx, team, r.actor_id);
        await accessChanged(tx, r.service, caller.user.email, r.actor_id);
      }
      writeAudit(repo, tx, "team.archived", caller.user.email, team.name, { boards, actors: removed.length, ...managed.audit, ...actorDetail(caller) });
      return ok({ ok: true, team: team.name, boards, actors_removed: removed.length });
    });
  }

  async function createAlias(caller: TeamCaller, teamName: string, rawName: unknown): Promise<OpResult> {
    return repo.write(async (tx): Promise<OpResult> => {
      const managed = await ownedTeam(repo, tx, caller, teamName, config.admins);
      if ("refused" in managed) return managed;
      const name = scopedName(rawName, "team");
      if (typeof name !== "string") return name;
      return createScopedAlias(repo, tx, config, { email: caller.user.email, userId: caller.user.id },
        { scope_kind: "team", scope_ref: managed.team.name, name }, { team: managed.team.name, ...managed.audit, ...actorDetail(caller) });
    });
  }

  async function deleteAlias(caller: TeamCaller, teamName: string, rawName: unknown): Promise<OpResult> {
    return repo.write(async (tx): Promise<OpResult> => {
      const managed = await ownedTeam(repo, tx, caller, teamName, config.admins);
      if ("refused" in managed) return managed;
      const name = scopedName(rawName, "team");
      if (typeof name !== "string") return name;
      return deleteScopedAlias(repo, tx, caller.user.email, { scope_kind: "team", scope_ref: managed.team.name, name }, { team: managed.team.name, ...managed.audit, ...actorDetail(caller) });
    });
  }

  // ── the invitee's side (§5): a person's CLI or browser session, never a hosted grant ──

  // A person's pending invitations, as `team invitations`, `team list` and `whoami` show them.
  async function pending(user: SignedIn) {
    const list = await repo.actorTeams.listForUser(repo.read, user.id, now());
    return list.map(i => ({ team: i.team, role: i.role, invited_by: i.inviter, invited_by_label: i.invited_by_label, expires_at: i.expires_at }));
  }
  async function invitations(user: SignedIn): Promise<OpResult> {
    return ok(await pending(user));
  }

  // The inviter's authority, re-checked as the invitee accepts: an actor inviter still named on T's team_owner
  // binding, or a person inviter still an owner (a member holding team_owner) or an admin.
  async function inviterHolds(tx: Tx, team: Team, i: { invited_by_user: number; inviter: string; invited_by_actor: string | null }): Promise<boolean> {
    if (i.invited_by_actor !== null) return (await repo.roles.actorRoleBinding(tx, i.invited_by_actor, "team_owner", team.id)) !== undefined;
    if (config.admins.includes(i.inviter)) return true;
    if ((await repo.roles.bindingOf(tx, i.invited_by_user, "org_admin", null)) !== undefined) return true;
    return await repo.teams.isMember(tx, team.id, i.invited_by_user) && (await repo.roles.bindingOf(tx, i.invited_by_user, "team_owner", team.id)) !== undefined;
  }

  async function answerInvitation(user: SignedIn, teamName: string, answer: "accept" | "decline"): Promise<OpResult> {
    if (user.kind === "service") return refused(403, "forbidden", "invitations are a person's; a service's agents are added, not invited");
    return repo.write(async (tx): Promise<OpResult> => {
      const team = await repo.teams.findByName(tx, teamName.toLowerCase());
      const pending = team ? await repo.actorTeams.pending(tx, team.id, user.id) : undefined;
      const none = refused(404, "not_found", `you have no pending invitation into team "${teamName.toLowerCase()}"`);
      if (!team || !pending) return none;
      if (pending.expires_at <= now()) {
        const gone = await repo.actorTeams.decideInvitation(tx, pending.id, "expired", now());
        if (gone) writeAudit(repo, tx, "team.invitation_expired", null, team.name, invitationAudit(gone));
        return refused(409, "conflict", `your invitation into team "${team.name}" expired; ask an owner to invite you again`);
      }
      if (answer === "decline") {
        const d = await repo.actorTeams.decideInvitation(tx, pending.id, "declined", now());
        if (!d) return none;
        writeAudit(repo, tx, "team.invitation_declined", user.email, team.name, invitationAudit(d));
        return ok({ ok: true });
      }
      // The inviter's ownership is read under the role lock its revocation takes, so a revoke in flight is seen.
      await repo.actorTeams.lockRoles(tx);
      if (!(await inviterHolds(tx, team, pending))) {
        const v = await repo.actorTeams.decideInvitation(tx, pending.id, "voided", now());
        // Decided while this waited on the lock (an inviter's removal voids its own): nothing pending, as for any.
        if (!v) return none;
        writeAudit(repo, tx, "team.invitation_voided", user.email, team.name, invitationAudit(v, "inviter_lost_ownership"));
        return refused(409, "conflict", "the invitation's sender no longer owns this team");
      }
      const d = await repo.actorTeams.decideInvitation(tx, pending.id, "accepted", now());
      if (!d) return none;
      try {
        await repo.teams.addMember(tx, team.id, user.id, NO_MEMBER_AUTHORITY);
      } catch (e) {
        return storeRefusal(e, team);
      }
      await onTeamJoined(repo, tx, team, user.email);
      writeAudit(repo, tx, "team.invitation_accepted", user.email, team.name, invitationAudit(d));
      writeAudit(repo, tx, "team.member_added", user.email, team.name, { member: user.email, invitation: d.id });
      if (d.role === "owner") {
        const out = await grantRole(repo, tx, { holder: user.email, role: "team_owner", scope: team.name }, { email: user.email, userId: user.id, authority: "none" }, { invitation: d.id });
        if ("refused" in out) throw new Error(`team ${team.name}: an accepted owner invitation's grant was refused: ${out.refused.message}`);
      }
      return ok({ ok: true, team: team.name, role: d.role });
    });
  }

  return {
    create, add, remove, leave, policy, members, withdraw, archive, createAlias, deleteAlias, invitations, pending,
    invite: (caller: TeamCaller, team: string, member: unknown, role: unknown) => add(caller, team, member, role, { inviteOnly: true }),
    accept: (user: SignedIn, team: string) => answerInvitation(user, team, "accept"),
    decline: (user: SignedIn, team: string) => answerInvitation(user, team, "decline"),
  };
}
