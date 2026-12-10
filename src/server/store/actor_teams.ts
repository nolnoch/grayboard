// The actor team store's group interface (#1698 §2, §5, §6): a service's actors (#1691 oauth_actors) as team members,
// the move of a service's team_owner binding between its actors, team archive, and person invitations into a team
// with an actor member. Repo (db.ts) composes it and the Postgres store (pg/identity.ts) implements it, beside the
// teams and roles groups whose role lock and last-owner guard it shares. Type-only imports, so a module under pg/ may
// import it (pg/isolation.test.ts).
import type { MemberAuthority, MemberRemoval, RoleBinding, Team, TeamPolicy } from "./identity.ts";
import type { Read, Tx } from "./tx_base.ts";

// An actor member as the roster shows it (§5): its service, whether the service's team_owner binding names it, and
// whether it's revoked (#1691), so a revoked actor shows as revoked rather than disappearing.
export type ActorMember = { actor_id: string; label: string; service: string; owner: boolean; revoked: boolean; joined_at: number };
// Who adds an actor: the authority the write re-checks (as teams.addMember), and the added_by columns.
export type ActorAddition = MemberAuthority & { addedByUser: number; addedByActor: string | null };
// A removal the store made on its own (archive, the inactive sweep): the team and actor, for the caller's
// accessChanged and unsubscribes.
// An actor by its public ID (#1691 §4), as the team tool names one: its service's name, null for a person's actor.
export type ActorRef = { id: string; label: string; userId: number; service: string | null; revoked: boolean };
export type RemovedActor = { team_id: number; team: string; actor_id: string; label: string; service: string };
// A team its service owns through one actor (ownedByClient).
export type OwnedTeam = { team: string; actor_id: string; label: string };

export type InvitationRole = "member" | "owner";
export type InvitationDecision = "accepted" | "declined" | "expired" | "withdrawn" | "voided";
// A person's invitation into a team (§5). invited_by_actor is the inviting actor's ID with no foreign key, and the row
// carries its label, so an invitation pins no actor.
export type Invitation = {
  id: number; team_id: number; team: string; user_id: number; email: string; role: InvitationRole;
  invited_by_user: number; inviter: string; invited_by_actor: string | null; invited_by_label: string | null;
  created_at: number; expires_at: number; decided_at: number | null; decision: InvitationDecision | null;
};
export type InvitationRequest = {
  teamId: number; userId: number; role: InvitationRole;
  byUser: number; byActor: string | null; byLabel: string | null; expiresAt: number;
};
// A side of msg.wake's team step (§3): a person by user, or a service's actor.
export type WakeSide = { user: number } | { actor: string };
// The audit row's actor and the fields its detail carries.
export type StoreAudit = { actor: string | null; audit?: Record<string, unknown> };
// An invitation's audit detail (team.invited, team.invitation_<decision>), target the team's name.
export const invitationAudit = (i: Invitation, reason?: string) =>
  ({ invitation: i.id, email: i.email, role: i.role, ...(i.invited_by_actor === null ? {} : { invited_by_actor: i.invited_by_actor, invited_by_label: i.invited_by_label }), ...(reason ? { reason } : {}) });

// The actor-team bounds (#1698 §4, §5; principle 13): GRAYBOARD_TEAMS_PER_SERVICE (a service's unarchived created
// teams), GRAYBOARD_SERVICE_TEAM_CREATES_PER_MINUTE, GRAYBOARD_ACTOR_MEMBERS_PER_TEAM, GRAYBOARD_SERVICE_INVITES_PER_MINUTE
// and GRAYBOARD_TEAM_INVITATION_SECONDS (an invitation's lifetime).
export type ActorTeamLimits = { teamsPerService: number; createsPerMinute: number; actorMembersPerTeam: number; invitesPerMinute: number; invitationSeconds: number };
export const DEFAULT_ACTOR_TEAM_LIMITS: ActorTeamLimits = Object.freeze({
  teamsPerService: 1000, createsPerMinute: 10, actorMembersPerTeam: 1024, invitesPerMinute: 60, invitationSeconds: 7 * 24 * 60 * 60,
});
// Pending invitations a team, and an invitee, may have at once (§5); fixed, not configured.
export const PENDING_PER_TEAM = 256;
export const PENDING_PER_INVITEE = 64;

export interface ActorTeamsStore {
  // An actor by its public ID, revoked or not.
  actor(r: Read, actorId: string): Promise<ActorRef | undefined>;
  // Whether the actor is a member of the team and the team isn't archived: scope.actor_member's one primary-key probe.
  isMember(r: Read, teamId: number, actorId: string): Promise<boolean>;
  // isMember by the team's name, its membership row locked until the body ends against a removal (Postgres: FOR KEY
  // SHARE, which the removal's DELETE waits on; SQLite: a plain read, its single writer already orders them): board_post's
  // gate reads an actor's team membership through it, so a post past the gate lands before the removal commits, and a
  // gate behind a removal reads it gone (#1698 §11.12).
  lockMember(tx: Tx, team: string, actorId: string): Promise<boolean>;
  // The unarchived teams the actor is a member of, in team id order.
  teamsOf(r: Read, actorId: string): Promise<Team[]>;
  // The unarchived teams a credential's actors own (their service's team_owner binding names one), in team id order:
  // what a revoke of that credential strands until a service owner or an admin hands them over (§9).
  ownedByClient(r: Read, clientId: string): Promise<OwnedTeam[]>;
  // Adds the actor under the role lock, conditional on `by`'s authority in its own statement (as teams.addMember) and
  // on the team being unarchived and the actor being a service's: false for an existing member. Rejects with
  // AuthorityLost when the authority no longer holds, TeamArchived when the team is archived.
  add(tx: Tx, teamId: number, actorId: string, by: ActorAddition): Promise<boolean>;
  // Removes the actor: the service's team_owner binding first when it names this actor (through the roles revoke,
  // whose LastOwner guard counts actor members), then its pending invitations are voided (each audited
  // team.invitation_voided {reason: "inviter_lost_ownership"} as by.actor; moveOwner voids the old owner's the same way)
  // and its row deleted. Rejects
  // with AuthorityLost before any write when `by`'s authority no longer holds. The revoked binding, or null.
  remove(tx: Tx, teamId: number, actorId: string, by: MemberRemoval): Promise<RoleBinding | null>;
  // The team's actor members, in actor id order.
  members(r: Read, teamId: number): Promise<ActorMember[]>;
  count(r: Read, teamId: number): Promise<number>;
  // Moves the service's team_owner binding on the team from one of its actors to another that is a member (§6), in
  // one UPDATE under the role lock, audited role.moved {from_actor, from_label, to_actor, to_label}; voids the old
  // actor's pending invitations. The moved binding, or null when `from` isn't the actor it names or `to` isn't a
  // member actor of the same service.
  moveOwner(tx: Tx, teamId: number, fromActor: string, toActor: string, by: StoreAudit): Promise<RoleBinding | null>;
  // Archives the team (§6a) in the caller's transaction: archived_at/by, every actor membership removed (audited
  // team.member_removed {reason: "team_archived"}), pending invitations voided, the actors' team_owner bindings
  // revoked (role.revoked). Under the role lock, conditional on `by`'s authority (AuthorityLost before any write, as
  // remove), and on Postgres the team's boards locked FOR UPDATE before any membership is deleted: a post locks its
  // board, then the actor's membership, so the same order here can't deadlock with one. Null when the team was already
  // archived or is gone. The caller archives the boards.
  archive(tx: Tx, teamId: number, by: MemberRemoval & { actor: string }): Promise<RemovedActor[] | null>;
  // Takes the role-write lock to the transaction's end (Postgres; SQLite's one writer already serializes): a caller
  // that reads what a role or membership write changes (an inviter's ownership, a team's actor count, its archive)
  // and then writes on it reads it under the lock those writes take.
  lockRoles(tx: Tx): Promise<void>;
  // Whether the team is archived, read on the caller's handle.
  archivedAt(r: Read, teamId: number): Promise<number | null>;
  // The unarchived teams a user (a service) created: GRAYBOARD_TEAMS_PER_SERVICE's count, under a lock on the creator
  // held to the transaction's end (Postgres; SQLite's one writer serializes), so concurrent creates admit at most the cap.
  activeCreatedBy(tx: Tx, userId: number): Promise<number>;

  // A pending invitation, or the one already pending for that (team, person) (created false).
  invite(tx: Tx, req: InvitationRequest): Promise<{ invitation: Invitation; created: boolean }>;
  // The pending invitation of a person into a team, expired or not.
  pending(r: Read, teamId: number, userId: number): Promise<Invitation | undefined>;
  // A person's pending, unexpired invitations as of `now`, in id order.
  listForUser(r: Read, userId: number, now: number): Promise<Invitation[]>;
  // A team's pending invitations, in id order.
  listForTeam(r: Read, teamId: number): Promise<Invitation[]>;
  // Decides a pending invitation in one conditional UPDATE: the decided row, or null when it was no longer pending. Takes
  // the role-write lock first (Postgres), the order every other invitation writer holds it in.
  // The caller audits it (team.invitation_<decision>): it knows who decided.
  decideInvitation(tx: Tx, id: number, decision: InvitationDecision, now: number): Promise<Invitation | null>;
  // Marks every pending invitation past its expiry `expired`, each audited team.invitation_expired with no actor: how
  // many. Prunes decided invitations older than `decidedBefore`: how many.
  expire(tx: Tx, now: number): Promise<number>;
  pruneDecided(tx: Tx, decidedBefore: number): Promise<number>;
  pendingForTeam(r: Read, teamId: number): Promise<number>;
  pendingForUser(r: Read, userId: number): Promise<number>;

  // Deletes the memberships of every actor inactive since `activeSince` (#1691's activeActor) that holds no role
  // binding, each audited team.member_removed {member: "actor:<id>", member_label, service, reason: "actor_inactive"}: the rows
  // removed, for the caller's unsubscribes. Runs before oauth.pruneActors.
  removeInactive(tx: Tx, activeSince: number, now: number): Promise<RemovedActor[]>;
  // Whether two sides share an unarchived team of one of `policies` (msg.wake's team step): one statement, a union
  // over team_members and team_actor_members, bounded by the two sides' own memberships.
  shareTeam(r: Read, a: WakeSide, b: WakeSide, policies: readonly TeamPolicy[]): Promise<boolean>;
}
