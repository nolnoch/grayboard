// Store refusals shared by the SQLite store (db.ts) and the Postgres store (store/pg/), so the Postgres store never
// imports db.ts, which imports bun:sqlite and goes when the SQLite server store is deleted (#808).
import { CoreError, notAPostText } from "../../core/errors.ts";

// A revoke that would leave a team with members and no owner, or a service with no owner at all (#270 D1: every
// service has an owner binding held by a user). `scope` is the team's or service's name.
export class LastOwner extends Error {
  // `agent`: the last owner is an agent's binding, which keeps the team even as its sole member (#1698 §6).
  constructor(readonly scope: string, readonly kind: "team" | "service", agent = false) {
    super(kind === "service"
      ? `service "${scope}" must keep an owner; grant another first: grayboard admin role grant service_owner <email> --scope ${scope}`
      : agent
        ? `the last owner of team "${scope}" is an agent, and stays its owner until it hands over or the team is archived: grayboard team add ${scope} <member> --role owner, or grayboard team archive ${scope}`
        : `the last owner of team "${scope}" can't leave while others remain; make another member an owner first: grayboard team add ${scope} <email> --role owner`);
  }
}

export class PrincipalTaken extends Error {
  constructor(readonly name: string) {
    super(`the name "${name}" belongs to another team or service principal`);
  }
}

// A membership change whose actor no longer holds the authority the route's decision found (their team_owner or
// org_admin binding), re-checked in the store under the role write (#807 P3 C3b): revocation is strict for
// membership as for grants, so an owner revoked mid-request adds or removes no one.
export class AuthorityLost extends Error {
  constructor() {
    super("the role that allowed this membership change is no longer held");
  }
}

// A membership or invitation write into an archived team (#1698 §6a): an archived team takes no new members.
export class TeamArchived extends Error {
  constructor(readonly team: string) {
    super(`team "${team}" is archived; it takes no new members or invitations`);
  }
}

// A post insert whose parent_id names no post (#807 P3 C10e-a): pruned after board_post's gate read it (C10e2 P1),
// or never there. Answered with the gate's own refusal, never as a constraint failure.
export class MissingPost extends CoreError {
  constructor(readonly parentId: number, readonly board: string) {
    super(notAPostText(parentId, board));
  }
}

// A message insert whose parent_id names no message (#807 P3 C5 decision 5): retracted or pruned after the send's
// check, or never there. The send answers it as the missing parent it is, never as a constraint failure.
export class MissingParent extends Error {
  constructor(readonly parentId: number) {
    super(`parent_id ${parentId} is not a message you sent or received`);
  }
}
