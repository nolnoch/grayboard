// Teams are access groups for boards. Each team has a members-only board of
// the same name; members' aliases follow it in digest mode by default.
import { addressParts } from "../core/addresses.ts";
import { CoreError } from "../core/errors.ts";
import { boardAccess } from "./access.ts";
import type { Repo, Team } from "./db.ts";
import type { Tx } from "./store/tx.ts";

export const teamScope = (name: string) => `team:${name}`;

// Each takes the `Tx` of the write body that changed a membership or created
// an alias, and writes through repo.boards on it.
// ensureTeamBoard: false when a board of the name already existed (nothing written). Join and alias creation ignore
// it; team create treats it as a refusal (#1069).
export async function ensureTeamBoard(repo: Repo, tx: Tx, team: Team, createdBy: string): Promise<boolean> {
  return repo.boards.ensure(tx, team.name, `Team ${team.name}`, teamScope(team.name), createdBy);
}

// Never overrides a mode the agent chose (including a past unsubscribe that
// happened while still a member: this only runs on join and alias creation).
// A board the handle can't see is refused as core's subscribe refuses it; the
// callers have just made it visible, so that is a broken invariant, not a user error.
async function follow(repo: Repo, tx: Tx, handle: string, team: Team): Promise<void> {
  if (await repo.boards.isSubscribed(tx, handle, team.name)) return;
  const board = await repo.boards.get(tx, team.name);
  // Visibility doesn't depend on the human-reach setting, so the default access judges it.
  if (!board || !(await boardAccess(repo).canSee(tx, handle, board))) throw new CoreError(`no such board #${team.name}; see board_list`);
  await repo.boards.setSubscription(tx, handle, team.name, "digest");
}

export async function onTeamJoined(repo: Repo, tx: Tx, team: Team, email: string): Promise<void> {
  await ensureTeamBoard(repo, tx, team, email);
  for (const alias of await repo.aliases.listForScope(tx, "person", email)) await follow(repo, tx, alias.address, team);
}

export async function onTeamLeft(repo: Repo, tx: Tx, team: Team, email: string): Promise<void> {
  for (const alias of await repo.aliases.listForScope(tx, "person", email)) await repo.boards.unsubscribeScope(tx, alias.address, teamScope(team.name));
}

// A person's alias follows each of its user's teams; a team's alias follows
// only its own team (#284 S9), whoever created it.
export async function onAliasCreated(repo: Repo, tx: Tx, userId: number, handle: string): Promise<void> {
  const creator = (await repo.users.findById(tx, userId))?.email;
  if (!creator) return;
  const p = addressParts(handle);
  if (p?.kind !== "alias") return;
  const teams = p.scopeKind === "person" ? await repo.teams.listForUser(tx, userId) : [await repo.teams.findByName(tx, p.scope)].filter((t): t is Team => !!t);
  for (const team of teams) {
    await ensureTeamBoard(repo, tx, team, creator);
    await follow(repo, tx, handle, team);
  }
}

// A service actor's equivalents (#1698 §5): the addresses its live root holds follow the team's board in digest mode
// on a join, and drop it on a leave or removal. A dormant actor holds nothing; what it binds later follows through
// onActorBound. An address that has since moved delivers nothing: canSee is re-decided at delivery with its holder.
async function actorAddresses(repo: Repo, tx: Tx, actorId: string): Promise<string[]> {
  const root = await repo.hosted.actorRoot(tx, actorId);
  return root?.session ? repo.bindings.holdsOf(tx, root.handle.session_id) : [];
}

export async function onActorTeamJoined(repo: Repo, tx: Tx, team: Team, actorId: string, by: string): Promise<void> {
  await ensureTeamBoard(repo, tx, team, by);
  for (const address of await actorAddresses(repo, tx, actorId)) await follow(repo, tx, address, team);
}

export async function onActorTeamLeft(repo: Repo, tx: Tx, team: { name: string }, actorId: string): Promise<void> {
  for (const address of await actorAddresses(repo, tx, actorId)) await repo.boards.unsubscribeScope(tx, address, teamScope(team.name));
}

// A member service actor's address bound after its join (#1698 §5): it follows each of the actor's teams' boards, as
// a join would have made it. `by`: the binding user, recorded as the board's creator if this is its first use.
export async function onActorBound(repo: Repo, tx: Tx, actorId: string, address: string, by: string): Promise<void> {
  for (const team of await repo.actorTeams.teamsOf(tx, actorId)) {
    await ensureTeamBoard(repo, tx, team, by);
    await follow(repo, tx, address, team);
  }
}
