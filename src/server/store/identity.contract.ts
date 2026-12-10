// The identity store's contract (#807 P3 C3, docs/future/postgres-server.md D9): users, sessions, principals, teams,
// roles and services, written once over a harness so SQLite runs it today and the Postgres store (C3b) runs the same
// rows. Not a *.test.ts file, so Bun doesn't discover it: a backend's test file registers it under a describe().
// The real grantRole, revokeRole and authorize run on the harness's groups (roles.ts RoleStores, policy.ts
// PolicyStores), so the role refusals and the decision reads are the contract's too.
//
// Portability rules the rows follow:
// - Each row opens a fresh store and asserts no absolute id: ids are compared to the rows the row itself made.
// - A refusal a caller catches and commits past (PrincipalTaken, LastOwner) is caught inside the write body, which
//   then commits: what the row checks is that the store's own savepoint undid the refused write, not that a
//   rejected write rolled back (every backend does that).
// - An error the store doesn't map is matched by a phrase both backends' messages carry (/unique/i, /foreign key/i).
// - Fixture writes the groups don't offer (a disabled user, a pre-F-13 issuer-only row, a session's ids row, a
//   policy no setter writes) and the raw reads (principal rows, audit rows) are the harness's, so no row touches a
//   connection. users.setDisabled isn't used here: what it ends is OAuth state, so oauth.contract.ts covers it and
//   sessions.revokeAllForUser on both backends.
// - Rows that force an interleaving with a SQLite trigger are registered on SQLite only (`sqliteOnly`), with their
//   reason. Postgres runs each as a two-connection race in pg/identity.pg.test.ts: T-C3-6 for the teams.create name
//   race, T-C3-5b for the sign-in link race below.
import { expect, test } from "bun:test";
import { grantRole, revokeRole, type Granter, type RoleSpec } from "../roles.ts";
import { authorize, type AuthzRequest } from "../policy.ts";
import { AuthorityLost, LastOwner, PrincipalTaken, TeamArchived } from "./errors.ts";
import { NO_MEMBER_AUTHORITY, type IdentityGroups, type MemberAuthority, type TeamPolicy, type TeamsStore, type User } from "./identity.ts";
import type { OAuthStore } from "../oauth-types.ts";
import type { Read, Tx } from "./tx_base.ts";

// One store, fresh per row.
export type IdentityStore = IdentityGroups & {
  // The credential writes services.rotateFor reads (#1699 S4b).
  oauth: Pick<OAuthStore, "addServiceCredential" | "revokeServiceCredential">;
  write<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  read: Read;
  // Fixture writes, each in its own transaction.
  disable(userId: number): Promise<void>;
  // Sets both IdP columns as an admin's SQL would; rejects as the store's unique index does.
  setIdp(userId: number, issuer: string | null, subject: string | null): Promise<void>;
  // A team's policy column, unchecked: a value no setter writes reads back as "open".
  setPolicyRaw(teamId: number, policy: string): Promise<void>;
  // A session's ids row naming its principal (what registerId writes).
  registerId(id: string, principal: string | null): Promise<void>;
  // An oauth_actors row (#1691) under a user, as an actor's first request writes it: last used at `lastUsedAt`, revoked
  // when `revokedAt` is given. Its client is a bare id: the table has no foreign key to a client.
  actor(id: string, userId: number, label: string, lastUsedAt: number, revokedAt?: number): Promise<void>;
  // Raw reads: every principal row in id order; an action's access_log rows in id order, detail parsed, with
  // detail_type the stored detail's JSON type as the database computes it (SQLite json_type, Postgres jsonb_typeof).
  // A stored object is "object" on both, so a detail written as a JSON string (a double stringify) fails a row that
  // asserts it, whatever the harness's parse makes of the value.
  principalRows(): Promise<{ kind: string; name: string; user_id: number | null; team_id: number | null }[]>;
  audits(action: string): Promise<{ actor: string | null; target: string | null; detail: unknown; detail_type: string | null }[]>;
  // SQLite only: runs a statement on the writer outside any transaction (a TEMP trigger).
  raw?(sql: string): void;
  close(): void | Promise<void>;
};

export type IdentityBackend = { kind: "sqlite" | "postgres"; open(): Promise<IdentityStore> };

const G = "https://accounts.google.com", OKTA = "https://example.okta.com";
const A = "a@example.com", B = "b@example.com", C = "c@example.com", D = "d@example.com";

export function identityContract(backend: IdentityBackend): void {
  const it = (name: string, fn: (h: IdentityStore) => Promise<void>) => test(name, async () => {
    const h = await backend.open();
    try { await fn(h); } finally { await h.close(); }
  });
  // A row whose interleaving only a SQLite trigger can force; `why` is in its name.
  const sqliteOnly = (name: string, why: string, fn: (h: IdentityStore) => Promise<void>) => {
    if (backend.kind === "sqlite") it(`${name} [SQLite only: ${why}]`, fn);
  };
  users(it, sqliteOnly);
  sessionsAndPrincipals(it);
  teams(it, sqliteOnly);
  roles(it);
  services(it);
  actorTeams(it);
}

type It = (name: string, fn: (h: IdentityStore) => Promise<void>) => void;

// #1247: a membership change names its authority, as a grant does. Compile-time only: `by` going optional again
// makes the parameter admit undefined, and these no longer typecheck.
type Admits<T, U> = [U] extends [T] ? true : false;
export const membershipAuthorityRequired: [Admits<Parameters<TeamsStore["addMember"]>[3], undefined>, Admits<Parameters<TeamsStore["removeMember"]>[3], undefined>] = [false, false];

const upsert = (h: IdentityStore, email: string, name: string | null = null) => h.write(tx => h.users.upsertByEmail(tx, email, name));
const signIn = (h: IdentityStore, issuer: string, subject: string, email: string, name: string | null) =>
  h.write(tx => h.users.signIn(tx, issuer, subject, email, name));
// The error a body's call rejects with, caught inside the body so the write commits.
async function caught(f: () => Promise<unknown>): Promise<unknown> {
  try { await f(); } catch (e) { return e; }
  return undefined;
}

function users(it: It, sqliteOnly: (name: string, why: string, fn: (h: IdentityStore) => Promise<void>) => void): void {
  it("users.upsertByEmail creates the user and its principal; a repeat renames it", async h => {
    const u = await upsert(h, A, "Ada");
    expect(u).toMatchObject({ email: A, display_name: "Ada", disabled_at: null, idp_issuer: null, idp_subject: null, kind: "user" });
    expect(typeof u.id).toBe("number");
    expect(await h.principalRows()).toEqual([{ kind: "user", name: A, user_id: u.id, team_id: null }]);
    expect(await upsert(h, A, "Ada B")).toMatchObject({ id: u.id, display_name: "Ada B" });
    expect(await h.users.findById(h.read, u.id)).toEqual({ ...u, display_name: "Ada B" });
    expect(await h.users.findByEmail(h.read, A)).toEqual({ ...u, display_name: "Ada B" });
    expect(await h.principalRows()).toHaveLength(1);
    expect(await h.users.findByEmail(h.read, B)).toBeUndefined();
    expect(await h.users.findById(h.read, u.id + 1000)).toBeUndefined();
  });

  it("users.upsertByEmail: a service's name is PrincipalTaken, and a caller that catches it commits no rename", async h => {
    await h.write(tx => h.services.create(tx, "ingest"));
    const e = await h.write(tx => caught(() => h.users.upsertByEmail(tx, "ingest", "Person")));
    expect(e).toBeInstanceOf(PrincipalTaken);
    expect(await h.users.findByEmail(h.read, "ingest")).toMatchObject({ display_name: null, kind: "service" });
    expect((await h.principalRows()).map(p => p.kind)).toEqual(["service"]);
  });

  // Security audit F-13, #928 D4: users are matched by (issuer, subject) first, so a reassigned email can't inherit an
  // account, and one IdP's account never signs into another IdP's by email.
  it("users.signIn D4 branch 1: this (issuer, subject)'s user signs in, or is refused when its email changed", async h => {
    const u = await signIn(h, G, "s-1", A, "A");
    expect(await signIn(h, G, "s-1", A, "A 2")).toMatchObject({ status: "ok", linked: false, user: { id: u.user.id, display_name: "A 2" } });
    expect(await h.users.findById(h.read, u.user.id)).toMatchObject({ display_name: "A 2" });
    // The same IdP account reporting another email is refused, and no user is created.
    expect(await signIn(h, G, "s-1", "renamed@example.com", null)).toMatchObject({ status: "email_changed", user: { id: u.user.id } });
    expect(await h.users.findByEmail(h.read, "renamed@example.com")).toBeUndefined();
  });

  it("users.signIn D4 branch 2: another subject under the same issuer is subject_mismatch, and nothing changes", async h => {
    const u = (await signIn(h, G, "s-1", A, null)).user;
    expect(await signIn(h, G, "s-intruder", A, null)).toEqual({ status: "subject_mismatch", user: u });
    expect(await h.users.findById(h.read, u.id)).toEqual(u);
  });

  it("users.signIn D4 branch 3: an email another issuer holds, with or without a subject, is issuer_mismatch naming the holder", async h => {
    const linked = (await signIn(h, G, "s-1", A, null)).user;
    expect(await signIn(h, OKTA, "o-1", A, null)).toEqual({ status: "issuer_mismatch", user: linked, issuer: G });
    // A pre-F-13 row: Google's issuer, no subject. Reserved for Google.
    const legacy = await upsert(h, "old@example.com");
    await h.setIdp(legacy.id, G, null);
    expect(await signIn(h, OKTA, "o-2", "old@example.com", null)).toMatchObject({ status: "issuer_mismatch", user: { id: legacy.id, idp_subject: null }, issuer: G });
    expect(await h.users.findById(h.read, legacy.id)).toMatchObject({ idp_issuer: G, idp_subject: null });
  });

  it("users.signIn D4 branch 4: this issuer's subjectless row links", async h => {
    const legacy = await upsert(h, "old@example.com");
    await h.setIdp(legacy.id, G, null);
    expect(await signIn(h, G, "s-old", "old@example.com", "Old")).toMatchObject({ status: "ok", linked: true, user: { id: legacy.id, idp_issuer: G, idp_subject: "s-old", display_name: "Old" } });
    expect(await h.users.findById(h.read, legacy.id)).toMatchObject({ idp_issuer: G, idp_subject: "s-old", display_name: "Old" });
  });

  it("users.signIn D4 branch 5: a row with neither links to whichever issuer signs in first, both columns set", async h => {
    const dev = await upsert(h, "dev@example.com");
    expect(dev).toMatchObject({ idp_issuer: null, idp_subject: null });
    expect(await signIn(h, OKTA, "o-1", "dev@example.com", null)).toMatchObject({ status: "ok", linked: true, user: { id: dev.id, idp_issuer: OKTA, idp_subject: "o-1" } });
    expect(await h.users.findById(h.read, dev.id)).toMatchObject({ idp_issuer: OKTA, idp_subject: "o-1" });
    expect(await signIn(h, G, "s-1", "dev@example.com", null)).toMatchObject({ status: "issuer_mismatch", issuer: OKTA });
  });

  it("users.signIn D4 branch 6: no row creates the user with issuer and subject, and its principal", async h => {
    const r = await signIn(h, G, "s-new", "new@example.com", "New");
    expect(r).toMatchObject({ status: "ok", linked: false, user: { email: "new@example.com", idp_issuer: G, idp_subject: "s-new", display_name: "New" } });
    expect(await h.users.findByEmail(h.read, "new@example.com")).toMatchObject({ idp_issuer: G, idp_subject: "s-new" });
    expect(await h.principalRows()).toEqual([{ kind: "user", name: "new@example.com", user_id: r.user.id, team_id: null }]);
  });

  it("users.signIn: a service's name is refused as service, whatever the issuer, and stays unlinked", async h => {
    const svc = await h.write(tx => h.services.create(tx, "ingest"));
    expect(await signIn(h, G, "s-1", "ingest", "Person")).toMatchObject({ status: "service", user: { id: svc.id, kind: "service" } });
    expect(await h.users.findById(h.read, svc.id)).toMatchObject({ idp_issuer: null, idp_subject: null, display_name: null });
  });

  it("users.signIn: the same sub under two issuers is two users; one issuer can't hold a sub twice", async h => {
    const a = (await signIn(h, G, "same", A, null)).user;
    const b = (await signIn(h, OKTA, "same", B, null)).user;
    expect(a.id).not.toBe(b.id);
    expect(await signIn(h, OKTA, "same", B, null)).toMatchObject({ status: "ok", user: { id: b.id } });
    expect(await signIn(h, G, "same", A, null)).toMatchObject({ status: "ok", user: { id: a.id } });
    const c = await upsert(h, C);
    await expect(h.setIdp(c.id, G, "same")).rejects.toThrow(/unique/i);
  });

  // #930: every verified sign-in stamps the user's IdP clock (create, link and by-subject paths), and the returned user
  // carries the stored stamp; a refusal leaves it; an upsert (dev login) has none; unlinking keeps it.
  it("users.signIn stamps idp_checked_at on every ok path, never on a refusal; clearSubject keeps it, or zeroes a missing one; stampIdpChecked stamps", async h => {
    const stamp = async (id: number) => (await h.users.findById(h.read, id))!.idp_checked_at;
    const created = await signIn(h, G, "s-1", A, null);
    expect(typeof created.user.idp_checked_at).toBe("number");
    expect(await stamp(created.user.id)).toBe(created.user.idp_checked_at);
    const again = await signIn(h, G, "s-1", A, null);
    expect(again.user.idp_checked_at!).toBeGreaterThanOrEqual(created.user.idp_checked_at!);
    expect(await stamp(created.user.id)).toBe(again.user.idp_checked_at);
    const dev = await upsert(h, B);
    expect(dev.idp_checked_at).toBeNull();
    const linked = await signIn(h, G, "s-2", B, null);
    expect(linked).toMatchObject({ status: "ok", linked: true });
    expect(await stamp(dev.id)).toBe(linked.user.idp_checked_at);
    expect(typeof linked.user.idp_checked_at).toBe("number");
    const before = await stamp(created.user.id);
    for (const r of [await signIn(h, G, "s-intruder", A, null), await signIn(h, OKTA, "o-1", A, null), await signIn(h, G, "s-1", "renamed@example.com", null)]) expect(r.status).not.toBe("ok");
    expect(await stamp(created.user.id)).toBe(before);
    await h.write(tx => h.users.clearSubject(tx, created.user.id));
    expect(await stamp(created.user.id)).toBe(before);
    // A row with no clock that loses its issuer would read as exempt (#930): it starts at 0, due at once.
    const bare = await upsert(h, "bare@example.com");
    await h.write(tx => h.users.clearSubject(tx, bare.id));
    expect(await stamp(bare.id)).toBe(0);
    await h.write(tx => h.users.stampIdpChecked(tx, bare.id));
    expect(await stamp(bare.id)).toBeGreaterThan(0);
  });

  it("users.clearSubject clears issuer and subject, so the next sign-in from any issuer takes the email", async h => {
    const u = (await signIn(h, G, "s-1", A, null)).user;
    await h.write(tx => h.users.clearSubject(tx, u.id));
    expect(await h.users.findById(h.read, u.id)).toMatchObject({ idp_issuer: null, idp_subject: null });
    expect(await signIn(h, OKTA, "o-1", A, null)).toMatchObject({ status: "ok", linked: true, user: { id: u.id, idp_issuer: OKTA, idp_subject: "o-1" } });
  });

  it("users.signIn: a disabled account without a subject isn't bound to whoever signs in", async h => {
    const departed = await upsert(h, "gone@example.com");
    await h.disable(departed.id);
    expect(await signIn(h, G, "s-hire", "gone@example.com", null)).toMatchObject({ status: "ok", linked: false, user: { id: departed.id } });
    expect(await h.users.findById(h.read, departed.id)).toMatchObject({ idp_issuer: null, idp_subject: null });
  });

  // D3: the link is a conditional write. A trigger links the row to another account between signIn's read and its
  // write (what a concurrent sign-in does on Postgres) and drops signIn's own update: signIn re-reads and refuses.
  // On Postgres, T-C3-5b (pg/identity.pg.test.ts) runs it with two connections (security audit F-13: one unlinked
  // email row, two sign-ins with different subjects), from the same issuer and from another.
  for (const [winner, status] of [[OKTA, "issuer_mismatch"], [G, "subject_mismatch"]] as const) {
    sqliteOnly(`users.signIn: a row linked between the read and the conditional write ends in ${status}, not a double link`, "a trigger forces the interleaving", async h => {
      const u = await upsert(h, "race@example.com");
      h.raw!(`CREATE TEMP TRIGGER race BEFORE UPDATE OF idp_subject ON users WHEN NEW.idp_subject = 's-mine' BEGIN
        UPDATE users SET idp_issuer = '${winner}', idp_subject = 's-theirs' WHERE id = OLD.id;
        SELECT RAISE(IGNORE);
      END`);
      expect(await signIn(h, G, "s-mine", "race@example.com", null)).toMatchObject({ status, user: { id: u.id, idp_issuer: winner, idp_subject: "s-theirs" } });
      expect(await h.users.findById(h.read, u.id)).toMatchObject({ idp_issuer: winner, idp_subject: "s-theirs" });
    });
  }
}

function sessionsAndPrincipals(it: It): void {
  it("sessions: create, find by token hash and id, revoke, touch", async h => {
    const { u, s } = await h.write(async tx => {
      const u = await h.users.upsertByEmail(tx, A, null);
      return { u, s: await h.sessions.create(tx, u.id, "hash123", "test") };
    });
    expect(s).toMatchObject({ user_id: u.id, token_hash: "hash123", label: "test", revoked_at: null });
    expect(typeof s.id).toBe("number");
    expect(await h.sessions.findByTokenHash(h.read, "hash123")).toEqual(s);
    expect(await h.sessions.findById(h.read, s.id)).toEqual(s);
    await h.write(tx => h.sessions.touch(tx, s.id, s.last_used_at + 5000));
    expect((await h.sessions.findById(h.read, s.id))?.last_used_at).toBe(s.last_used_at + 5000);
    await h.write(tx => h.sessions.revoke(tx, s.id));
    expect(await h.sessions.findByTokenHash(h.read, "hash123")).toBeUndefined();
    // By row, a revoked one still reads, with its revoked_at.
    expect((await h.sessions.findById(h.read, s.id))?.revoked_at).not.toBeNull();
    expect(await h.sessions.findById(h.read, s.id + 100)).toBeUndefined();
  });

  it("sessions.listLive lists one user's unrevoked sessions used after the cutoff, newest use first; revokeOwn revokes only the user's live one", async h => {
    const { a, b, s1, s2, s3, other } = await h.write(async tx => {
      const a = await h.users.upsertByEmail(tx, A, null), b = await h.users.upsertByEmail(tx, B, null);
      return { a, b, s1: await h.sessions.create(tx, a.id, "h1", "laptop"), s2: await h.sessions.create(tx, a.id, "h2", null),
        s3: await h.sessions.create(tx, a.id, "h3", "old"), other: await h.sessions.create(tx, b.id, "h4", null) };
    });
    const t = s1.last_used_at;
    await h.write(async tx => { await h.sessions.touch(tx, s1.id, t + 2000); await h.sessions.touch(tx, s2.id, t + 3000); await h.sessions.touch(tx, s3.id, t + 10); });
    const ids = async (after: number, limit = 10) => (await h.sessions.listLive(h.read, a.id, after, limit)).map(s => s.id);
    expect(await ids(0)).toEqual([s2.id, s1.id, s3.id]);
    expect((await h.sessions.listLive(h.read, a.id, 0, 10))[0]).toMatchObject({ user_id: a.id, token_hash: "h2", label: null, last_used_at: t + 3000 });
    // The cutoff is exclusive: a session last used at it is idle.
    expect(await ids(t + 10)).toEqual([s2.id, s1.id]);
    expect(await ids(0, 1)).toEqual([s2.id]);
    expect(await h.write(tx => h.sessions.revokeOwn(tx, b.id, s1.id))).toBe(false);
    expect(await h.write(tx => h.sessions.revokeOwn(tx, a.id, other.id))).toBe(false);
    expect(await h.write(tx => h.sessions.revokeOwn(tx, a.id, s1.id))).toBe(true);
    expect(await h.write(tx => h.sessions.revokeOwn(tx, a.id, s1.id))).toBe(false);
    expect(await h.sessions.findByTokenHash(h.read, "h1")).toBeUndefined();
    expect(await ids(0)).toEqual([s2.id, s3.id]);
    expect((await h.sessions.listLive(h.read, b.id, 0, 10)).map(s => s.id)).toEqual([other.id]);
  });

  it("sessions.revokeDev revokes only live dev-labelled sessions and counts them", async h => {
    await h.write(async tx => {
      const u = await h.users.upsertByEmail(tx, A, null);
      await h.sessions.create(tx, u.id, "dev-1", "dev");
      await h.sessions.create(tx, u.id, "dev-2", "dev");
      await h.sessions.create(tx, u.id, "cli", null);
    });
    expect(await h.write(tx => h.sessions.revokeDev(tx))).toBe(2);
    expect(await h.write(tx => h.sessions.revokeDev(tx))).toBe(0);
    expect(await h.sessions.findByTokenHash(h.read, "dev-1")).toBeUndefined();
    expect(await h.sessions.findByTokenHash(h.read, "dev-2")).toBeUndefined();
    expect(await h.sessions.findByTokenHash(h.read, "cli")).toMatchObject({ label: null, revoked_at: null });
  });

  it("principals.findByName reads users, teams and services, ids as numbers; principals.of resolves addresses", async h => {
    const { u, eng, svc } = await h.write(async tx => {
      const u = await h.users.upsertByEmail(tx, A, null);
      return { u, eng: await h.teams.create(tx, "eng", u.id), svc: await h.services.create(tx, "ingest") };
    });
    const user = await h.principals.findByName(h.read, A);
    expect(user).toMatchObject({ kind: "user", name: A, user_id: u.id, team_id: null, parent_id: null });
    expect(typeof user!.id).toBe("number");
    expect(typeof user!.created_at).toBe("number");
    const team = await h.principals.findByName(h.read, "eng");
    expect(team).toMatchObject({ kind: "team", user_id: null, team_id: eng.id });
    expect(typeof team!.id).toBe("number");
    expect(await h.principals.findByName(h.read, "ingest")).toMatchObject({ kind: "service", user_id: svc.id, team_id: null });
    expect(await h.principals.findByName(h.read, "ops")).toBeUndefined();

    const id = "id:0123456789abc";
    await h.registerId(id, A);
    await h.registerId("id:0123456789abd", null);
    expect(await h.principals.of(h.read, id)).toEqual({ kind: "user", name: A });
    expect(await h.principals.of(h.read, "id:0123456789abd")).toBeNull();
    expect(await h.principals.of(h.read, "id:0123456789abe")).toBeNull();
    expect(await h.principals.of(h.read, `${A}/fe`)).toEqual({ kind: "user", name: A });
    expect(await h.principals.of(h.read, "eng/be")).toEqual({ kind: "team", name: "eng" });
    expect(await h.principals.of(h.read, "team:eng")).toEqual({ kind: "team", name: "eng" });
    expect(await h.principals.of(h.read, "ingest/worker")).toEqual({ kind: "service", name: "ingest" });
    // team:x names a team, never a service; a bare name acts for no one.
    expect(await h.principals.of(h.read, "team:ingest")).toBeNull();
    expect(await h.principals.of(h.read, `${B}/fe`)).toBeNull();
    expect(await h.principals.of(h.read, "fe")).toBeNull();
    // A person scope (an email) is only a user's, and a user's principal is reached only through one: a team named
    // with an email, and a user row whose email isn't one (an upsert of a bare name), act for no one under a scope.
    await h.write(tx => h.teams.create(tx, C, u.id));
    expect(await h.principals.findByName(h.read, C)).toMatchObject({ kind: "team" });
    expect(await h.principals.of(h.read, `${C}/fe`)).toBeNull();
    await upsert(h, "legacy");
    expect(await h.principals.findByName(h.read, "legacy")).toMatchObject({ kind: "user" });
    expect(await h.principals.of(h.read, "legacy/fe")).toBeNull();
  });
}

function teams(it: It, sqliteOnly: (name: string, why: string, fn: (h: IdentityStore) => Promise<void>) => void): void {
  // #284 decision 5, #807 P2-3 (D3): teams.create reads nothing first; the UNIQUE names refuse a taken one.
  it("teams.create: a user's, a team's or a service's name is PrincipalTaken, and the transaction goes on without its rows", async h => {
    const u = await upsert(h, A);
    await h.write(tx => h.services.create(tx, "ingest"));
    const { taken, ops } = await h.write(async tx => {
      await h.teams.create(tx, "eng", u.id);
      const taken = [await caught(() => h.teams.create(tx, "eng", u.id)), await caught(() => h.teams.create(tx, A, u.id)), await caught(() => h.teams.create(tx, "ingest", u.id))];
      return { taken, ops: await h.teams.create(tx, "ops", u.id) };
    });
    for (const e of taken) expect(e).toBeInstanceOf(PrincipalTaken);
    expect(await h.teams.findByName(h.read, A)).toBeUndefined();
    expect(await h.teams.findByName(h.read, "ingest")).toBeUndefined();
    expect(await h.teams.findByName(h.read, "ops")).toEqual(ops);
    expect(ops).toMatchObject({ name: "ops", created_by: u.id, policy: "open" });
    expect(await h.principalRows()).toEqual([
      { kind: "user", name: A, user_id: u.id, team_id: null },
      { kind: "service", name: "ingest", user_id: expect.any(Number), team_id: null },
      { kind: "team", name: "eng", user_id: null, team_id: (await h.teams.findByName(h.read, "eng"))!.id },
      { kind: "team", name: "ops", user_id: null, team_id: ops.id },
    ]);
    // Any other constraint is the caller's error, not a taken name.
    const missing = await h.write(tx => caught(() => h.teams.create(tx, "qa", u.id + 1000))).catch(e => e);
    expect(missing).toBeInstanceOf(Error);
    expect(missing).not.toBeInstanceOf(PrincipalTaken);
    expect(String(missing)).toMatch(/foreign key/i);
    expect(await h.teams.findByName(h.read, "qa")).toBeUndefined();
  });

  sqliteOnly("teams.create refuses a name another principal takes mid-create", "a trigger lands the principal inside the create", async h => {
    const u = await upsert(h, A);
    h.raw!(`CREATE TEMP TRIGGER land_ingest AFTER INSERT ON teams WHEN NEW.name = 'ingest'
      BEGIN INSERT INTO principals (kind, name, created_at) VALUES ('service', 'ingest', 0); END`);
    expect(await h.write(tx => caught(() => h.teams.create(tx, "ingest", u.id)))).toBeInstanceOf(PrincipalTaken);
    expect(await h.teams.findByName(h.read, "ingest")).toBeUndefined();
    expect((await h.principalRows()).filter(p => p.name === "ingest")).toEqual([]);
  });

  it("teams: addMember once, isMember, and the list reads in id order whatever the insert order", async h => {
    const { us, ts } = await h.write(async tx => {
      const us: User[] = [];
      for (const e of [A, B, C]) us.push(await h.users.upsertByEmail(tx, e, null));
      const ts = [];
      for (const n of ["t1", "t2", "t3"]) ts.push(await h.teams.create(tx, n, us[0]!.id));
      return { us, ts };
    });
    const [u1, u2, u3] = us as [User, User, User];
    const added = await h.write(async tx => [
      await h.teams.addMember(tx, ts[0]!.id, u3.id, NO_MEMBER_AUTHORITY), await h.teams.addMember(tx, ts[0]!.id, u1.id, NO_MEMBER_AUTHORITY), await h.teams.addMember(tx, ts[0]!.id, u2.id, NO_MEMBER_AUTHORITY),
      await h.teams.addMember(tx, ts[2]!.id, u1.id, NO_MEMBER_AUTHORITY), await h.teams.addMember(tx, ts[1]!.id, u1.id, NO_MEMBER_AUTHORITY),
      await h.teams.addMember(tx, ts[0]!.id, u3.id, NO_MEMBER_AUTHORITY),
    ]);
    expect(added).toEqual([true, true, true, true, true, false]);
    // On Postgres an UPDATE writes the row's new version at the end of the heap, so a scan with no ORDER BY now meets
    // u1 and t1 last: the id order below must come from the reads' ORDER BY. SQLite updates in place.
    await h.write(async tx => { await h.users.upsertByEmail(tx, A, "Ada"); await h.teams.setPolicy(tx, ts[0]!.id, "open"); });
    expect(await h.teams.isMember(h.read, ts[0]!.id, u2.id)).toBe(true);
    expect(await h.teams.isMember(h.read, ts[1]!.id, u2.id)).toBe(false);
    expect((await h.teams.listForUser(h.read, u1.id)).map(t => t.id)).toEqual(ts.map(t => t.id));
    expect(await h.teams.listForUser(h.read, u1.id)).toEqual(ts);
    expect(await h.teams.listForUser(h.read, u2.id)).toEqual([ts[0]]);
    expect(await h.teams.listMemberUserIds(h.read, ts[0]!.id)).toEqual([u1.id, u2.id, u3.id]);
    expect(await h.teams.listMembers(h.read, ts[0]!.id)).toEqual([
      { user_id: u1.id, email: A, role: "member" }, { user_id: u2.id, email: B, role: "member" }, { user_id: u3.id, email: C, role: "member" },
    ]);
    // A member's role is the team_owner binding's on this team: u1 owning t2 is still a member of t1.
    await h.write(async tx => {
      await grantRole(h, tx, { holder: B, role: "team_owner", scope: "t1" }, { email: A, userId: u1.id, authority: "none" });
      await grantRole(h, tx, { holder: A, role: "team_owner", scope: "t2" }, { email: A, userId: u1.id, authority: "none" });
    });
    expect((await h.teams.listMembers(h.read, ts[0]!.id)).map(m => m.role)).toEqual(["member", "owner", "member"]);
    expect(await h.teams.listMembers(h.read, ts[1]!.id)).toEqual([{ user_id: u1.id, email: A, role: "owner" }]);
  });

  it("teams.setPolicy returns the previous policy (one no setter writes reads as open), null for no team", async h => {
    const t = await h.write(async tx => h.teams.create(tx, "eng", (await h.users.upsertByEmail(tx, A, null)).id));
    expect(await h.write(tx => h.teams.setPolicy(tx, t.id, "collaborative"))).toBe("open");
    expect(await h.write(tx => h.teams.setPolicy(tx, t.id, "delegating"))).toBe("collaborative");
    expect((await h.teams.findByName(h.read, "eng"))?.policy).toBe("delegating");
    await h.setPolicyRaw(t.id, "bogus");
    expect(await h.write(tx => h.teams.setPolicy(tx, t.id, "open"))).toBe("open");
    expect((await h.teams.findByName(h.read, "eng"))?.policy).toBe("open");
    expect(await h.write(tx => h.teams.setPolicy(tx, t.id + 1000, "open"))).toBeNull();
  });

  it("teams.shareAny and shareDelegating follow the shared team's policy; actorTeams.shareTeam names the policies", async h => {
    const { a, b, c, t } = await h.write(async tx => {
      const [a, b, c] = [await h.users.upsertByEmail(tx, A, null), await h.users.upsertByEmail(tx, B, null), await h.users.upsertByEmail(tx, C, null)];
      const t = await h.teams.create(tx, "eng", a.id);
      await h.teams.addMember(tx, t.id, a.id, NO_MEMBER_AUTHORITY);
      await h.teams.addMember(tx, t.id, b.id, NO_MEMBER_AUTHORITY);
      return { a, b, c, t };
    });
    const share = async (x: number, y: number) => [
      await h.teams.shareAny(h.read, x, y), await h.actorTeams.shareTeam(h.read, { user: x }, { user: y }, ["collaborative", "delegating"]), await h.teams.shareDelegating(h.read, x, y),
    ];
    expect(await share(a.id, b.id)).toEqual([true, false, false]);
    expect(await share(a.id, c.id)).toEqual([false, false, false]);
    await h.write(tx => h.teams.setPolicy(tx, t.id, "collaborative"));
    expect(await share(b.id, a.id)).toEqual([true, true, false]);
    await h.write(tx => h.teams.setPolicy(tx, t.id, "delegating"));
    expect(await share(a.id, b.id)).toEqual([true, true, true]);
    expect(await share(c.id, b.id)).toEqual([false, false, false]);
  });

  it("teams.removeMember revokes an owner's binding with its audit row; a non-owner goes with none", async h => {
    const { t, b } = await h.write(async tx => {
      const [a, b, c] = [await h.users.upsertByEmail(tx, A, null), await h.users.upsertByEmail(tx, B, null), await h.users.upsertByEmail(tx, C, null)];
      const t = await h.teams.create(tx, "eng", a.id);
      for (const u of [a, b, c]) await h.teams.addMember(tx, t.id, u.id, NO_MEMBER_AUTHORITY);
      for (const e of [A, B]) await grantRole(h, tx, { holder: e, role: "team_owner", scope: "eng" }, { email: A, userId: a.id, authority: "none" });
      return { t, b, c };
    });
    const before = await h.roles.find(h.read, B, "team_owner", "eng");
    const revoked = await h.write(tx => h.teams.removeMember(tx, t.id, b.id, { byUser: null, authority: "none", actor: A, audit: { via: "test" } }));
    expect(revoked).toEqual(before!);
    expect(await h.roles.find(h.read, B, "team_owner", "eng")).toBeUndefined();
    expect((await h.teams.listMembers(h.read, t.id)).map(m => m.email)).toEqual([A, C]);
    expect(await h.audits("role.revoked")).toEqual([{ actor: A, target: B, detail_type: "object", detail: expect.objectContaining({ binding: before!.id, role: "team_owner", principal: B, scope: "eng", via: "test" }) }]);
    const c = (await h.users.findByEmail(h.read, C))!;
    expect(await h.write(tx => h.teams.removeMember(tx, t.id, c.id, NO_MEMBER_AUTHORITY))).toBeNull();
    expect(await h.teams.listMemberUserIds(h.read, t.id)).toEqual([(await h.users.findByEmail(h.read, A))!.id]);
    expect(await h.audits("role.revoked")).toHaveLength(1);
    // A sole member may give up the last ownership: there's no one left to manage.
    const a = (await h.users.findByEmail(h.read, A))!;
    expect(await h.write(tx => h.teams.removeMember(tx, t.id, a.id, NO_MEMBER_AUTHORITY))).toMatchObject({ principal: A, role: "team_owner" });
    expect(await h.teams.listMembers(h.read, t.id)).toEqual([]);
  });

  it("teams.removeMember of the last owner with members left is LastOwner, and a caller that catches it commits neither delete", async h => {
    const { t, a } = await h.write(async tx => {
      const [a, b] = [await h.users.upsertByEmail(tx, A, null), await h.users.upsertByEmail(tx, B, null)];
      const t = await h.teams.create(tx, "eng", a.id);
      await h.teams.addMember(tx, t.id, a.id, NO_MEMBER_AUTHORITY);
      await h.teams.addMember(tx, t.id, b.id, NO_MEMBER_AUTHORITY);
      await grantRole(h, tx, { holder: A, role: "team_owner", scope: "eng" }, { email: A, userId: a.id, authority: "none" });
      return { t, a };
    });
    const e = await h.write(tx => caught(() => h.teams.removeMember(tx, t.id, a.id, NO_MEMBER_AUTHORITY)));
    expect(e).toBeInstanceOf(LastOwner);
    expect(e).toMatchObject({ scope: "eng", kind: "team" });
    expect(await h.teams.isMember(h.read, t.id, a.id)).toBe(true);
    expect(await h.roles.find(h.read, A, "team_owner", "eng")).toBeDefined();
    expect(await h.audits("role.revoked")).toEqual([]);
  });

  // Revocation is strict for membership (#807 P3 C3b audit M-1): the route decides before the write, and the store
  // re-checks the actor's binding in it. On Postgres T-C3-9 races the revoke against each.
  const asOwner = (u: User): MemberAuthority => ({ byUser: u.id, authority: "owner_or_admin" });
  const ownedEng = (h: IdentityStore) => h.write(async tx => {
    const us: User[] = [];
    for (const e of [A, B, C, D]) us.push(await h.users.upsertByEmail(tx, e, null));
    const [a, b, c] = us as [User, User, User];
    const t = await h.teams.create(tx, "eng", a.id);
    for (const u of [a, b, c]) await h.teams.addMember(tx, t.id, u.id, NO_MEMBER_AUTHORITY);
    for (const e of [A, B]) await grantRole(h, tx, { holder: e, role: "team_owner", scope: "eng" }, { email: A, userId: a.id, authority: "none" });
    return { t, us: us as [User, User, User, User] };
  });

  it("teams.addMember re-checks its actor's authority: an owner or an admin adds, one whose binding is gone is AuthorityLost and adds no one", async h => {
    const { t, us: [a, b, c, d] } = await ownedEng(h);
    expect(await h.write(tx => h.teams.addMember(tx, t.id, d.id, asOwner(b)))).toBe(true);
    expect(await h.write(tx => h.teams.addMember(tx, t.id, d.id, asOwner(b)))).toBe(false);
    await h.write(tx => revokeRole(h, tx, { holder: B, role: "team_owner", scope: "eng" }, { email: A, userId: a.id, authority: "none" }, false));
    await h.write(tx => h.teams.removeMember(tx, t.id, d.id, NO_MEMBER_AUTHORITY));
    // Caught in the body, which commits: a new member and an existing one alike.
    for (const u of [d, c]) expect(await h.write(tx => caught(() => h.teams.addMember(tx, t.id, u.id, asOwner(b))))).toBeInstanceOf(AuthorityLost);
    expect(await h.teams.listMemberUserIds(h.read, t.id)).toEqual([a.id, b.id, c.id]);
    // org_admin: refused while D holds none, then added once they do.
    const asAdmin: MemberAuthority = { byUser: d.id, authority: "org_admin" };
    expect(await h.write(tx => caught(() => h.teams.addMember(tx, t.id, d.id, asAdmin)))).toBeInstanceOf(AuthorityLost);
    await h.write(tx => grantRole(h, tx, { holder: D, role: "org_admin", scope: null }, { email: D, userId: d.id, authority: "none" }));
    expect(await h.write(tx => h.teams.addMember(tx, t.id, d.id, asAdmin))).toBe(true);
    expect(await h.write(tx => h.teams.addMember(tx, t.id, d.id, { byUser: d.id, authority: "owner_or_admin" }))).toBe(false);
  });

  it("teams.removeMember re-checks its actor's authority before any write: an owner may remove themselves, then is AuthorityLost and removes no one", async h => {
    const { t, us: [a, b, c] } = await ownedEng(h);
    // The revoke deletes the binding the authority rests on: read before it, the removal goes through.
    expect(await h.write(tx => h.teams.removeMember(tx, t.id, a.id, { ...asOwner(a), actor: A }))).toMatchObject({ principal: A, role: "team_owner" });
    expect(await h.teams.isMember(h.read, t.id, a.id)).toBe(false);
    for (const u of [b, c]) {
      expect(await h.write(tx => caught(() => h.teams.removeMember(tx, t.id, u.id, { ...asOwner(a), actor: A })))).toBeInstanceOf(AuthorityLost);
    }
    expect(await h.teams.listMemberUserIds(h.read, t.id)).toEqual([b.id, c.id]);
    expect(await h.roles.find(h.read, B, "team_owner", "eng")).toBeDefined();
    expect((await h.audits("role.revoked")).map(r => r.target)).toEqual([A]);
    expect(await h.write(tx => h.teams.removeMember(tx, t.id, c.id, { ...asOwner(b), actor: B }))).toBeNull();
    expect(await h.teams.listMemberUserIds(h.read, t.id)).toEqual([b.id]);
  });
}

// A fixture: an admin (org_admin through a bootstrap grant), alice and bob, team eng with alice a member.
async function cast(h: IdentityStore) {
  return h.write(async tx => {
    const admin = await h.users.upsertByEmail(tx, D, null);
    const alice = await h.users.upsertByEmail(tx, A, null);
    const bob = await h.users.upsertByEmail(tx, B, null);
    const eng = await h.teams.create(tx, "eng", admin.id);
    await h.teams.addMember(tx, eng.id, alice.id, NO_MEMBER_AUTHORITY);
    const boot: Granter = { email: D, userId: admin.id, authority: "none" };
    const org = await grantRole(h, tx, { holder: D, role: "org_admin", scope: null }, boot);
    if (!("binding" in org)) throw new Error("cast: org_admin not granted");
    return { admin, alice, bob, eng, org: org.binding, asAdmin: { email: D, userId: admin.id, authority: "org_admin" } as Granter };
  });
}
const spec = (holder: string, role: RoleSpec["role"], scope: string | null): RoleSpec => ({ holder, role, scope });

function roles(it: It): void {
  it("roles.grant writes the binding and a role.granted row whose detail is an object; a repeat changes nothing", async h => {
    const { admin, alice, eng, org, asAdmin } = await cast(h);
    expect(org).toMatchObject({ principal: D, role: "org_admin", scope: null, scope_id: null, granter: D });
    const out = await h.write(tx => grantRole(h, tx, spec(A, "team_owner", "eng"), asAdmin, { as_admin: true }));
    expect(out).toMatchObject({ changed: true, binding: { principal: A, role: "team_owner", scope: "eng", granter: D } });
    const b = "binding" in out ? out.binding : undefined;
    if (!b) throw new Error("grant refused");
    expect(typeof b!.id).toBe("number");
    expect(await h.roles.find(h.read, A, "team_owner", "eng")).toEqual(b);
    expect(await h.roles.find(h.read, D, "org_admin", null)).toEqual(org);
    expect(await h.roles.find(h.read, A, "org_admin", null)).toBeUndefined();
    expect(await h.roles.find(h.read, A, "team_owner", null)).toBeUndefined();
    expect(await h.roles.bindingOf(h.read, admin.id, "org_admin", null)).toBe(org.id);
    expect(await h.roles.bindingOf(h.read, alice.id, "team_owner", eng.id)).toBe(b!.id);
    expect(await h.roles.bindingOf(h.read, alice.id, "team_owner", null)).toBeUndefined();
    expect(await h.roles.bindingOf(h.read, admin.id, "team_owner", eng.id)).toBeUndefined();
    const audits = await h.audits("role.granted");
    expect(audits).toEqual([
      { actor: D, target: D, detail_type: "object", detail: { binding: org.id, role: "org_admin", principal: D, principal_id: org.principal_id, scope: null, scope_id: null, granted_by: org.granted_by, granter: D, granted_at: org.granted_at } },
      { actor: D, target: A, detail_type: "object", detail: { binding: b!.id, role: "team_owner", principal: A, principal_id: b!.principal_id, scope: "eng", scope_id: b!.scope_id, granted_by: b!.granted_by, granter: D, granted_at: b!.granted_at, as_admin: true } },
    ]);
    // Held already: the binding, unchanged, and no second row.
    expect(await h.write(tx => grantRole(h, tx, spec(A, "team_owner", "eng"), asAdmin))).toEqual({ binding: b, changed: false });
    expect(await h.audits("role.granted")).toHaveLength(2);
  });

  it("roles.grant refusals: no such name, a holder or scope of the wrong kind, authority gone, an owner who isn't a member", async h => {
    const { bob, asAdmin } = await cast(h);
    await h.write(tx => h.services.create(tx, "ingest"));
    const grant = (s: RoleSpec, g: Granter = asAdmin) => h.write(tx => grantRole(h, tx, s, g));
    const refused = async (s: RoleSpec, status: number, code: string, message: RegExp, g?: Granter) =>
      expect(await grant(s, g)).toMatchObject({ refused: { status, code, message: expect.stringMatching(message) } });
    await refused(spec("nobody@example.com", "team_owner", "eng"), 404, "not_found", /no principal named "nobody@example.com"/);
    await refused(spec(A, "team_owner", "nope"), 404, "not_found", /no team named "nope"/);
    await refused(spec(A, "service_owner", "eng"), 404, "not_found", /no service named "eng"/);
    await refused(spec("eng", "team_owner", "eng"), 400, "bad_request", /held by a user or a service, and "eng" is a team/);
    // A service owns a team only through an actor the binding names (#1698 §2), and only a service's binding names one.
    await refused(spec("ingest", "team_owner", "eng"), 400, "bad_request", /through one of its agents/);
    await refused({ ...spec(A, "team_owner", "eng"), holderActor: "act-1" }, 400, "bad_request", /only a service's binding names an agent/);
    // An org role has no membership precondition, so only the holder-kind check in the grant's statement refuses this.
    await refused(spec("eng", "org_admin", null), 400, "bad_request", /"eng" is a team/);
    // service_invoke is held on a service, by a user, a team or a service (#270 D6).
    await refused(spec(A, "service_invoke", "eng"), 404, "not_found", /no service named "eng"/);
    await refused(spec(A, "org_admin", null), 403, "forbidden", /no longer holds/, { email: B, userId: bob.id, authority: "org_admin" });
    await refused(spec(A, "team_owner", "eng"), 403, "forbidden", /no longer holds/, { email: B, userId: bob.id, authority: "owner_or_admin" });
    await refused(spec(B, "team_owner", "eng"), 409, "conflict", /isn't a member of team "eng"/);
    expect(await h.audits("role.granted")).toHaveLength(1);
    expect(await h.roles.list(h.read, {}, 0, 100)).toHaveLength(1);
    // A team owner's authority covers their own team.
    await grant(spec(A, "team_owner", "eng"));
    const alice = (await h.users.findByEmail(h.read, A))!;
    await h.write(async tx => h.teams.addMember(tx, (await h.teams.findByName(tx, "eng"))!.id, bob.id, NO_MEMBER_AUTHORITY));
    expect(await grant(spec(B, "team_owner", "eng"), { email: A, userId: alice.id, authority: "owner_or_admin" })).toMatchObject({ changed: true });
  });

  it("roles.invokeBinding: a principal's own service_invoke binding first, else a user's team's, read live", async h => {
    const { alice, bob, eng, asAdmin } = await cast(h);
    await h.write(async tx => {
      for (const s of ["ingest", "ci"]) await h.services.create(tx, s);
      const ops = await h.teams.create(tx, "ops", alice.id);
      await h.teams.addMember(tx, ops.id, alice.id, NO_MEMBER_AUTHORITY);
      await h.teams.addMember(tx, eng.id, bob.id, NO_MEMBER_AUTHORITY);
      for (const holder of ["ops", "eng", "ci"]) expect(await grantRole(h, tx, spec(holder, "service_invoke", "ingest"), asAdmin)).toMatchObject({ changed: true });
    });
    const id = async (holder: string) => (await h.roles.find(h.read, holder, "service_invoke", "ingest"))!.id;
    const user = (name: string) => ({ kind: "user" as const, name });
    // alice is in eng and ops: the lowest team name decides, every time.
    expect(await h.roles.invokeBinding(h.read, user(A), "ingest")).toEqual({ id: await id("eng"), team: "eng" });
    expect(await h.roles.invokeBinding(h.read, { kind: "team", name: "ops" }, "ingest")).toEqual({ id: await id("ops"), team: null });
    expect(await h.roles.invokeBinding(h.read, { kind: "service", name: "ci" }, "ingest")).toEqual({ id: await id("ci"), team: null });
    // A direct binding comes first.
    await h.write(tx => grantRole(h, tx, spec(A, "service_invoke", "ingest"), asAdmin));
    expect(await h.roles.invokeBinding(h.read, user(A), "ingest")).toEqual({ id: await id(A), team: null });
    // Membership is read live: bob's right ends with his membership.
    expect(await h.roles.invokeBinding(h.read, user(B), "ingest")).toEqual({ id: await id("eng"), team: "eng" });
    await h.write(tx => h.teams.removeMember(tx, eng.id, bob.id, NO_MEMBER_AUTHORITY));
    expect(await h.roles.invokeBinding(h.read, user(B), "ingest")).toBeUndefined();
    // Another service's scope, a team name read as a user, a service read as a user, and the admin: nothing.
    expect(await h.roles.invokeBinding(h.read, user(A), "ci")).toBeUndefined();
    expect(await h.roles.invokeBinding(h.read, user("eng"), "ingest")).toBeUndefined();
    expect(await h.roles.invokeBinding(h.read, user("ci"), "ingest")).toBeUndefined();
    expect(await h.roles.invokeBinding(h.read, user(D), "ingest")).toBeUndefined();
    expect(await h.roles.invokeBinding(h.read, user(A), "nope")).toBeUndefined();
  });

  it("roles.invokeBinding: the lowest team name is the bytewise lowest, on every backend", async h => {
    const { alice, asAdmin } = await cast(h);
    // Bytewise '-' (0x2d) < '_' (0x5f), so qa-z sorts before qa_b; a locale collation that skips punctuation
    // compares "qaz" with "qab" and picks qa_b.
    await h.write(async tx => {
      await h.services.create(tx, "ingest");
      for (const name of ["qa_b", "qa-z"]) {
        const t = await h.teams.create(tx, name, alice.id);
        await h.teams.addMember(tx, t.id, alice.id, NO_MEMBER_AUTHORITY);
        expect(await grantRole(h, tx, spec(name, "service_invoke", "ingest"), asAdmin)).toMatchObject({ changed: true });
      }
    });
    const want = (await h.roles.find(h.read, "qa-z", "service_invoke", "ingest"))!.id;
    expect(await h.roles.invokeBinding(h.read, { kind: "user", name: A }, "ingest")).toEqual({ id: want, team: "qa-z" });
  });

  it("roles.serviceOwnerBinding: a user's own service_owner binding on that service, read live; nothing else counts", async h => {
    const { admin, alice, bob, asAdmin } = await cast(h);
    await h.write(async tx => {
      for (const s of ["ingest", "ci"]) await h.services.create(tx, s);
      for (const holder of [A, B]) expect(await grantRole(h, tx, spec(holder, "service_owner", "ingest"), asAdmin)).toMatchObject({ changed: true });
      // A team's invoke binding and alice's own invoke binding on ci are not ownership.
      expect(await grantRole(h, tx, spec("eng", "service_invoke", "ci"), asAdmin)).toMatchObject({ changed: true });
      expect(await grantRole(h, tx, spec(A, "service_invoke", "ci"), asAdmin)).toMatchObject({ changed: true });
    });
    const id = async (holder: string) => (await h.roles.find(h.read, holder, "service_owner", "ingest"))!.id;
    expect(await h.roles.serviceOwnerBinding(h.read, alice.id, "ingest")).toBe(await id(A));
    expect(await h.roles.serviceOwnerBinding(h.read, bob.id, "ingest")).toBe(await id(B));
    // Another service, an unknown one, a team's name, and the org admin, who owns nothing: undefined.
    expect(await h.roles.serviceOwnerBinding(h.read, alice.id, "ci")).toBeUndefined();
    expect(await h.roles.serviceOwnerBinding(h.read, alice.id, "nope")).toBeUndefined();
    expect(await h.roles.serviceOwnerBinding(h.read, alice.id, "eng")).toBeUndefined();
    expect(await h.roles.serviceOwnerBinding(h.read, admin.id, "ingest")).toBeUndefined();
    // Read live: the revoke ends it.
    await h.write(tx => revokeRole(h, tx, spec(A, "service_owner", "ingest"), asAdmin, false));
    expect(await h.roles.serviceOwnerBinding(h.read, alice.id, "ingest")).toBeUndefined();
    expect(await h.roles.serviceOwnerBinding(h.read, bob.id, "ingest")).toBe(await id(B));
  });

  it("roles.hold: true for a live binding of an enabled holder inside the caller's transaction, false once it's revoked or the holder disabled", async h => {
    const { alice, bob, asAdmin } = await cast(h);
    await h.write(async tx => {
      await h.services.create(tx, "ingest");
      for (const holder of [A, B]) await grantRole(h, tx, spec(holder, "service_owner", "ingest"), asAdmin);
    });
    const held = (await h.roles.serviceOwnerBinding(h.read, alice.id, "ingest"))!;
    expect(await h.write(tx => h.roles.hold(tx, held))).toBe(true);
    await h.write(tx => revokeRole(h, tx, spec(A, "service_owner", "ingest"), asAdmin, false));
    expect(await h.write(tx => h.roles.hold(tx, held))).toBe(false);
    expect(await h.write(tx => h.roles.hold(tx, 0))).toBe(false);
    const bobs = (await h.roles.serviceOwnerBinding(h.read, bob.id, "ingest"))!;
    expect(await h.write(tx => h.roles.hold(tx, bobs))).toBe(true);
    await h.disable(bob.id);
    expect(await h.write(tx => h.roles.hold(tx, bobs))).toBe(false);
  });

  it("roles.revoke deletes the binding and writes a role.revoked row carrying all of it", async h => {
    const { bob, eng, asAdmin } = await cast(h);
    await h.write(async tx => {
      await h.teams.addMember(tx, eng.id, bob.id, NO_MEMBER_AUTHORITY);
      for (const e of [A, B]) await grantRole(h, tx, spec(e, "team_owner", "eng"), asAdmin);
    });
    const b = (await h.roles.find(h.read, B, "team_owner", "eng"))!;
    expect(await h.write(tx => revokeRole(h, tx, spec(B, "team_owner", "eng"), asAdmin, false, { as_admin: true }))).toEqual({ binding: b, changed: true });
    expect(await h.roles.find(h.read, B, "team_owner", "eng")).toBeUndefined();
    expect(await h.audits("role.revoked")).toEqual([{ actor: D, target: B, detail_type: "object", detail: {
      binding: b.id, role: "team_owner", principal: B, principal_id: b.principal_id, scope: "eng", scope_id: b.scope_id,
      granted_by: b.granted_by, granter: D, granted_at: b.granted_at, as_admin: true,
    } }]);
    expect(await h.write(tx => revokeRole(h, tx, spec(B, "team_owner", "eng"), asAdmin, false))).toMatchObject({ refused: { status: 404, code: "not_found" } });
    // The revoker's authority is re-checked in the write: bob holds no org_admin.
    expect(await h.write(tx => revokeRole(h, tx, spec(A, "team_owner", "eng"), { email: B, userId: bob.id, authority: "org_admin" }, false)))
      .toMatchObject({ refused: { status: 403, code: "forbidden" } });
    expect(await h.roles.find(h.read, A, "team_owner", "eng")).toBeDefined();
    expect(await h.write(tx => revokeRole(h, tx, spec(A, "team_owner", "nope"), asAdmin, false))).toMatchObject({ refused: { status: 404, message: expect.stringContaining("no team named") } });
    expect(await h.audits("role.revoked")).toHaveLength(1);
  });

  it("roles.revoke of a team's or service's last owner is LastOwner, and a caller that commits past it keeps the binding", async h => {
    const { bob, eng, asAdmin } = await cast(h);
    await h.write(async tx => {
      await h.teams.addMember(tx, eng.id, bob.id, NO_MEMBER_AUTHORITY);
      await grantRole(h, tx, spec(A, "team_owner", "eng"), asAdmin);
      await h.services.create(tx, "ingest");
      await grantRole(h, tx, spec(A, "service_owner", "ingest"), asAdmin);
    });
    expect(await h.write(tx => revokeRole(h, tx, spec(A, "team_owner", "eng"), asAdmin, false)))
      .toMatchObject({ refused: { status: 409, code: "conflict", message: expect.stringContaining('last owner of team "eng"') } });
    expect(await h.write(tx => revokeRole(h, tx, spec(A, "service_owner", "ingest"), asAdmin, false)))
      .toMatchObject({ refused: { status: 409, code: "conflict", message: expect.stringContaining('service "ingest" must keep an owner') } });
    // The store's own refusal, caught by a caller that commits.
    const e = await h.write(tx => caught(() => h.roles.revoke(tx, { holder: A, role: "service_owner", scope: "ingest", byUser: null, authority: "none", actor: D })));
    expect(e).toMatchObject({ scope: "ingest", kind: "service" });
    expect(e).toBeInstanceOf(LastOwner);
    expect(await h.roles.find(h.read, A, "team_owner", "eng")).toBeDefined();
    expect(await h.roles.find(h.read, A, "service_owner", "ingest")).toBeDefined();
    expect(await h.audits("role.revoked")).toEqual([]);
    // serviceOwnerBinding reads it by user and service name (#1698 §3); bob owns none, eng is a team, not a service.
    const alice = (await h.users.findByEmail(h.read, A))!;
    expect(await h.roles.serviceOwnerBinding(h.read, alice.id, "ingest")).toBe((await h.roles.find(h.read, A, "service_owner", "ingest"))!.id);
    expect(await h.roles.serviceOwnerBinding(h.read, bob.id, "ingest")).toBeUndefined();
    expect(await h.roles.serviceOwnerBinding(h.read, alice.id, "eng")).toBeUndefined();
  });

  it("roles.list filters by role, holder and scope name, in id order after a cursor, up to a limit", async h => {
    const { bob, eng, org, asAdmin } = await cast(h);
    await h.write(async tx => {
      await h.teams.addMember(tx, eng.id, bob.id, NO_MEMBER_AUTHORITY);
      await h.services.create(tx, "ingest");
      await grantRole(h, tx, spec(B, "team_owner", "eng"), asAdmin);
      await grantRole(h, tx, spec(A, "service_owner", "ingest"), asAdmin);
      await grantRole(h, tx, spec(A, "team_owner", "eng"), asAdmin);
    });
    const all = await h.roles.list(h.read, {}, 0, 100);
    expect(all.map(b => [b.principal, b.role, b.scope])).toEqual([
      [D, "org_admin", null], [B, "team_owner", "eng"], [A, "service_owner", "ingest"], [A, "team_owner", "eng"],
    ]);
    expect(all[0]).toEqual(org);
    const ids = all.map(b => b.id);
    expect(ids).toEqual([...ids].sort((x, y) => x - y));
    const names = (bs: { principal: string; role: string }[]) => bs.map(b => `${b.principal} ${b.role}`);
    expect(names(await h.roles.list(h.read, { role: "team_owner" }, 0, 100))).toEqual([`${B} team_owner`, `${A} team_owner`]);
    expect(names(await h.roles.list(h.read, { principal: A }, 0, 100))).toEqual([`${A} service_owner`, `${A} team_owner`]);
    expect(names(await h.roles.list(h.read, { scope: "eng" }, 0, 100))).toEqual([`${B} team_owner`, `${A} team_owner`]);
    expect(names(await h.roles.list(h.read, { role: "team_owner", principal: A, scope: "eng" }, 0, 100))).toEqual([`${A} team_owner`]);
    expect(await h.roles.list(h.read, { scope: "ingest", role: "team_owner" }, 0, 100)).toEqual([]);
    expect(await h.roles.list(h.read, {}, ids[1]!, 2)).toEqual(all.slice(2, 4));
    expect(await h.roles.list(h.read, {}, 0, 1)).toEqual([org]);
  });

  it("authorize reads the identity groups: team.manage, admin and msg.wake decision on bindings, membership and policy", async h => {
    const { admin, alice, bob, eng, org, asAdmin } = await cast(h);
    const owner = await h.write(async tx => {
      await h.teams.addMember(tx, eng.id, bob.id, NO_MEMBER_AUTHORITY);
      return grantRole(h, tx, spec(A, "team_owner", "eng"), asAdmin);
    });
    const ownerId = "binding" in owner ? owner.binding.id : -1;
    const team = (await h.teams.findByName(h.read, "eng"))!;
    const as = (u: User) => ({ id: u.id, email: u.email, kind: u.kind });
    const decision = (req: AuthzRequest) => authorize(h, h.read, {}, req);
    expect(await decision({ verb: "team.manage", user: as(alice), team })).toMatchObject({ allow: true, rule: "role.team_owner", binding: ownerId });
    expect(await decision({ verb: "team.manage", user: as(bob), team })).toMatchObject({ allow: false, rule: "role.team_owner", code: "forbidden" });
    expect(await decision({ verb: "team.manage", user: as(admin), team })).toMatchObject({ allow: true, rule: "role.org_admin", binding: org.id });
    expect(await decision({ verb: "admin", user: as(admin) })).toMatchObject({ allow: true, rule: "role.org_admin" });
    expect(await decision({ verb: "admin", user: as(alice) })).toMatchObject({ allow: false, code: "forbidden" });
    expect(await decision({ verb: "msg.wake", from_user: A, to_user: B })).toMatchObject({ allow: false, rule: "wake.cross_user" });
    await h.write(tx => h.teams.setPolicy(tx, eng.id, "collaborative"));
    expect(await decision({ verb: "msg.wake", from_user: A, to_user: B })).toMatchObject({ allow: true, rule: "wake.team_policy" });
  });
}

function services(it: It): void {
  it("services.create makes a service user and principal; a user's, team's or service's name is PrincipalTaken", async h => {
    const { u } = await h.write(async tx => {
      const u = await h.users.upsertByEmail(tx, A, null);
      await h.teams.create(tx, "eng", u.id);
      return { u };
    });
    const svc = await h.write(tx => h.services.create(tx, "ingest"));
    expect(svc).toMatchObject({ email: "ingest", display_name: null, disabled_at: null, idp_issuer: null, idp_subject: null, kind: "service" });
    expect(typeof svc.id).toBe("number");
    const { taken, other } = await h.write(async tx => ({
      taken: [await caught(() => h.services.create(tx, A)), await caught(() => h.services.create(tx, "eng")), await caught(() => h.services.create(tx, "ingest"))],
      other: await h.services.create(tx, "other"),
    }));
    for (const e of taken) expect(e).toBeInstanceOf(PrincipalTaken);
    expect(await h.users.findByEmail(h.read, "eng")).toBeUndefined();
    expect(await h.users.findByEmail(h.read, A)).toMatchObject({ id: u.id, kind: "user" });
    expect((await h.principalRows()).map(p => `${p.kind} ${p.name}`)).toEqual([`user ${A}`, "team eng", "service ingest", "service other"]);
    expect(await h.users.findById(h.read, other.id)).toEqual(other);
  });

  it("services.list shows owners in name order and disabled services; orphanedBy names services left with no enabled owner", async h => {
    const { alice, bob, asAdmin } = await cast(h);
    const [ingest, other] = await h.write(async tx => {
      const s = [await h.services.create(tx, "ingest"), await h.services.create(tx, "other")];
      await grantRole(h, tx, spec(B, "service_owner", "ingest"), asAdmin);
      await grantRole(h, tx, spec(A, "service_owner", "ingest"), asAdmin);
      await grantRole(h, tx, spec(A, "service_owner", "other"), asAdmin);
      return s;
    });
    const list = await h.services.list(h.read, 0, 100);
    expect(list).toEqual([
      { id: expect.any(Number), name: "ingest", created_at: ingest!.created_at, disabled_at: null, owners: [A, B] },
      { id: expect.any(Number), name: "other", created_at: other!.created_at, disabled_at: null, owners: [A] },
    ]);
    expect(list[0]!.id).toBeLessThan(list[1]!.id);
    expect(await h.services.list(h.read, list[0]!.id, 100)).toEqual([list[1]]);
    expect(await h.services.list(h.read, 0, 1)).toEqual([list[0]]);
    expect(await h.services.orphanedBy(h.read, alice.id)).toEqual([]);
    await h.disable(alice.id);
    expect(await h.services.orphanedBy(h.read, alice.id)).toEqual(["other"]);
    await h.disable(bob.id);
    expect(await h.services.orphanedBy(h.read, alice.id)).toEqual(["ingest", "other"]);
    expect(await h.services.orphanedBy(h.read, bob.id)).toEqual(["ingest"]);
    await h.disable(ingest!.id);
    expect((await h.services.list(h.read, 0, 100))[0]!.disabled_at).toEqual(expect.any(Number));
    // Read on a write's Tx too: the groups take either handle.
    expect(await h.write(tx => h.services.orphanedBy(tx, alice.id))).toEqual(["ingest", "other"]);
  });

  it("services.rotateFor names each service a user owns with its live client IDs in order", async h => {
    const { asAdmin } = await cast(h);
    const now = 1_800_000_000_000;
    const [ingest, other, third] = await h.write(async tx => {
      const s = [await h.services.create(tx, "ingest"), await h.services.create(tx, "other"), await h.services.create(tx, "third")];
      await grantRole(h, tx, spec(A, "service_owner", "ingest"), asAdmin);
      await grantRole(h, tx, spec(A, "service_owner", "other"), asAdmin);
      await grantRole(h, tx, spec(B, "service_owner", "third"), asAdmin);
      return s;
    });
    let n = 0;
    const add = (userId: number, clientId: string, expiresAt = now + 86_400_000) => h.write(async tx => {
      const r = await h.oauth.addServiceCredential(tx, { userId, clientId, grantId: `svcgrant_${String(++n).padStart(12, "0")}`, resource: "https://example.com/mcp",
        source: "generic", tokenSeconds: 3600, expiresAt, secretHash: String(n).repeat(64).slice(0, 64) }, now);
      if (r.status !== "ok") throw new Error(`addServiceCredential answered ${r.status}`);
    });
    const id = (c: string) => `svc_${c.repeat(32)}`;
    await add(ingest!.id, id("b"));
    await add(ingest!.id, id("a"));
    await add(ingest!.id, id("c"));
    await add(ingest!.id, id("d"), now + 5);
    await add(other!.id, id("e"));
    await add(third!.id, id("f"));
    await h.write(tx => h.oauth.revokeServiceCredential(tx, ingest!.id, id("c"), now));
    // Revoked and expired credentials aren't live; a service of B's isn't A's.
    expect(await h.services.rotateFor(h.read, A, now + 10)).toEqual([
      { service: "ingest", client_ids: [id("a"), id("b")] },
      { service: "other", client_ids: [id("e")] },
    ]);
    expect(await h.write(tx => h.services.rotateFor(tx, B, now + 10))).toEqual([{ service: "third", client_ids: [id("f")] }]);
    // A service with no live credential has nothing to rotate.
    await h.write(tx => h.oauth.revokeServiceCredential(tx, other!.id, id("e"), now));
    expect(await h.services.rotateFor(h.read, A, now + 10)).toEqual([{ service: "ingest", client_ids: [id("a"), id("b")] }]);
    expect(await h.services.rotateFor(h.read, C, now)).toEqual([]);
  });

  it("roles.revoke of a service_owner names the service's live client IDs, in the answer and the role.revoked row", async h => {
    const { asAdmin } = await cast(h);
    const ingest = await h.write(async tx => {
      const s = await h.services.create(tx, "ingest");
      for (const holder of [A, B, D]) await grantRole(h, tx, spec(holder, "service_owner", "ingest"), asAdmin);
      return s;
    });
    const live = Date.now() + 86_400_000;
    const id = (c: string) => `svc_${c.repeat(32)}`;
    let n = 0;
    const add = (clientId: string) => h.write(async tx => {
      const r = await h.oauth.addServiceCredential(tx, { userId: ingest.id, clientId, grantId: `svcgrant_${String(++n).padStart(12, "0")}`, resource: "https://example.com/mcp",
        source: "generic", tokenSeconds: 3600, expiresAt: live, secretHash: String(n).repeat(64).slice(0, 64) }, Date.now());
      if (r.status !== "ok") throw new Error(`addServiceCredential answered ${r.status}`);
    });
    // No live credential: nothing to rotate, and the row carries no rotate.
    expect(await h.write(tx => revokeRole(h, tx, spec(D, "service_owner", "ingest"), asAdmin, false))).not.toHaveProperty("rotate");
    for (const c of ["b", "a", "c"]) await add(id(c));
    await h.write(tx => h.oauth.revokeServiceCredential(tx, ingest.id, id("c"), Date.now()));
    const b = (await h.roles.find(h.read, B, "service_owner", "ingest"))!;
    const rotate = [{ service: "ingest", client_ids: [id("a"), id("b")] }];
    expect(await h.write(tx => revokeRole(h, tx, spec(B, "service_owner", "ingest"), asAdmin, false, { as_admin: true })))
      .toEqual({ binding: b, changed: true, rotate });
    const rows = await h.audits("role.revoked");
    expect(rows).toHaveLength(2);
    expect(rows[0]!.detail).not.toHaveProperty("rotate");
    expect(rows[1]!.detail).toMatchObject({ binding: b.id, role: "service_owner", scope: "ingest", rotate, as_admin: true });
  });
}

// #1698: a service's actors as team members. A fixture over cast(): services ingest and ci, ingest's actors i1, i2 and
// i3 and ci's c1, all used just now; alice owns eng (a person owner), so an actor's removal never trips LastOwner unless
// a row sets that up.
async function actorCast(h: IdentityStore) {
  const c = await cast(h);
  const [ingest, ci] = await h.write(async tx => {
    const s = [await h.services.create(tx, "ingest"), await h.services.create(tx, "ci")];
    expect(await grantRole(h, tx, spec(A, "team_owner", "eng"), c.asAdmin)).toMatchObject({ changed: true });
    return s as [User, User];
  });
  const now = Date.now();
  for (const [id, svc] of [["i1", ingest], ["i2", ingest], ["i3", ingest], ["c1", ci]] as const) await h.actor(id, svc.id, `${svc.email}-${id}`, now);
  const asAlice = { byUser: c.alice.id, authority: "owner_or_admin" } as const;
  const addBy = (by: MemberAuthority = asAlice) => ({ ...by, addedByUser: by.byUser ?? c.admin.id, addedByActor: by.byActor ?? null });
  const add = (actor: string, team = c.eng.id, by?: MemberAuthority) => h.write(tx => h.actorTeams.add(tx, team, actor, addBy(by)));
  const ownBy = (actor: string, scope = "eng", service = "ingest") =>
    h.write(tx => grantRole(h, tx, { ...spec(service, "team_owner", scope), holderActor: actor }, c.asAdmin));
  return { ...c, ingest, ci, now, asAlice, add, ownBy };
}

function actorTeams(it: It): void {
  it("actorTeams.add adds a service's actor under its adder's authority; isMember, teamsOf, members and count read it", async h => {
    const { eng, bob, alice, add, now } = await actorCast(h);
    expect(await add("i1")).toBe(true);
    expect(await add("i1")).toBe(false);
    // Authority re-checked in the write: bob owns nothing.
    expect(await h.write(tx => caught(() => h.actorTeams.add(tx, eng.id, "i2", { byUser: bob.id, authority: "owner_or_admin", addedByUser: bob.id, addedByActor: null }))))
      .toBeInstanceOf(AuthorityLost);
    // A person's actor isn't a service's: refused, and nothing written.
    await h.actor("p1", alice.id, "alice-laptop", now);
    expect(await h.write(tx => caught(() => h.actorTeams.add(tx, eng.id, "p1", { byUser: alice.id, authority: "owner_or_admin", addedByUser: alice.id, addedByActor: null }))))
      .toBeInstanceOf(Error);
    expect(await h.actorTeams.isMember(h.read, eng.id, "i1")).toBe(true);
    for (const a of ["i2", "p1", "nope"]) expect(await h.actorTeams.isMember(h.read, eng.id, a)).toBe(false);
    // lockMember is isMember by the team's name, in a body.
    expect(await h.write(async tx => [await h.actorTeams.lockMember(tx, "eng", "i1"), await h.actorTeams.lockMember(tx, "eng", "i2"), await h.actorTeams.lockMember(tx, "nope", "i1")]))
      .toEqual([true, false, false]);
    expect((await h.actorTeams.teamsOf(h.read, "i1")).map(t => t.name)).toEqual(["eng"]);
    expect(await h.actorTeams.teamsOf(h.read, "i2")).toEqual([]);
    expect(await h.actorTeams.members(h.read, eng.id)).toEqual([
      { actor_id: "i1", label: "ingest-i1", service: "ingest", owner: false, revoked: false, joined_at: expect.any(Number) },
    ]);
    expect(await h.actorTeams.count(h.read, eng.id)).toBe(1);
    // actor() names an actor by ID: its service, or null for a person's.
    expect(await h.actorTeams.actor(h.read, "i1")).toEqual({ id: "i1", label: "ingest-i1", userId: expect.any(Number), service: "ingest", revoked: false });
    expect(await h.actorTeams.actor(h.read, "p1")).toMatchObject({ id: "p1", userId: alice.id, service: null, revoked: false });
    expect(await h.actorTeams.actor(h.read, "nope")).toBeUndefined();
    // A person member of eng and the actor share nothing else: alice and bob's memberships are team_members'.
    expect(await h.teams.listMemberUserIds(h.read, eng.id)).toEqual([alice.id]);
  });

  it("an actor owns a team through its service's binding: one actor at a time, only as a member, and R8 holds both ways", async h => {
    const { eng, admin, add, ownBy, asAdmin } = await actorCast(h);
    await add("i1"); await add("i2"); await add("c1");
    expect(await ownBy("i3")).toMatchObject({ refused: { status: 409, code: "conflict", message: expect.stringMatching(/actor:i3 of ingest isn't a member/) } });
    // c1 is ci's actor: ingest's binding can't name it.
    expect(await ownBy("c1")).toMatchObject({ refused: { status: 409, code: "conflict" } });
    const out = await ownBy("i1");
    expect(out).toMatchObject({ changed: true, binding: { principal: "ingest", role: "team_owner", scope: "eng", actor_id: "i1" } });
    const b = "binding" in out ? out.binding : undefined;
    expect(await ownBy("i1")).toEqual({ binding: b!, changed: false });
    expect(await ownBy("i2")).toMatchObject({ refused: { status: 409, message: expect.stringMatching(/already owns team "eng" through another agent/) } });
    expect(await h.roles.actorRoleBinding(h.read, "i1", "team_owner", eng.id)).toBe(b!.id);
    for (const a of ["i2", "c1", "nope"]) expect(await h.roles.actorRoleBinding(h.read, a, "team_owner", eng.id)).toBeUndefined();
    // The credential's owned teams, as its revoke strands them (§9): every fixture actor is test-client's.
    expect(await h.actorTeams.ownedByClient(h.read, "test-client")).toEqual([{ team: "eng", actor_id: "i1", label: "ingest-i1" }]);
    expect(await h.actorTeams.ownedByClient(h.read, "other-client")).toEqual([]);
    expect((await h.actorTeams.members(h.read, eng.id)).map(m => [m.actor_id, m.owner])).toEqual([["c1", false], ["i1", true], ["i2", false]]);
    expect((await h.audits("role.granted")).at(-1)).toMatchObject({ target: "ingest", detail: { role: "team_owner", scope: "eng", actor_id: "i1" } });
    // R8: eng has an actor owner, so it holds no service_invoke; ops holds one, so no actor owns it.
    expect(await h.write(tx => grantRole(h, tx, spec("eng", "service_invoke", "ci"), asAdmin)))
      .toMatchObject({ refused: { status: 409, message: expect.stringMatching(/role\.actor_owned_team/) } });
    const ops = await h.write(async tx => {
      const t = await h.teams.create(tx, "ops", admin.id);
      expect(await grantRole(h, tx, spec("ops", "service_invoke", "ci"), asAdmin)).toMatchObject({ changed: true });
      return t;
    });
    await add("i1", ops.id, { byUser: admin.id, authority: "org_admin" });
    expect(await ownBy("i1", "ops")).toMatchObject({ refused: { status: 409, message: expect.stringMatching(/holds service_invoke, so an agent can't own it/) } });
    expect(await h.roles.find(h.read, "ingest", "team_owner", "ops")).toBeUndefined();
  });

  it("actorTeams.moveOwner moves the binding to another member actor of the same service, audited role.moved, voiding the old actor's invitations", async h => {
    const { eng, bob, alice, add, ownBy, now } = await actorCast(h);
    for (const a of ["i1", "i2", "c1"]) await add(a);
    const owned = await ownBy("i1");
    const b = "binding" in owned ? owned.binding : undefined;
    const inv = await h.write(tx => h.actorTeams.invite(tx, { teamId: eng.id, userId: bob.id, role: "member", byUser: alice.id, byActor: "i1", byLabel: "ingest-i1", expiresAt: now + 60_000 }));
    const by = { actor: "ingest" };
    // Not the named actor, another service's actor, a non-member: null, and nothing moves.
    expect(await h.write(tx => h.actorTeams.moveOwner(tx, eng.id, "i2", "i1", by))).toBeNull();
    expect(await h.write(tx => h.actorTeams.moveOwner(tx, eng.id, "i1", "c1", by))).toBeNull();
    expect(await h.write(tx => h.actorTeams.moveOwner(tx, eng.id, "i1", "i3", by))).toBeNull();
    expect(await h.actorTeams.pending(h.read, eng.id, bob.id)).toMatchObject({ id: inv.invitation.id, decision: null });
    const moved = await h.write(tx => h.actorTeams.moveOwner(tx, eng.id, "i1", "i2", by));
    expect(moved).toEqual({ ...b!, actor_id: "i2" });
    expect(await h.roles.actorRoleBinding(h.read, "i2", "team_owner", eng.id)).toBe(b!.id);
    expect(await h.roles.actorRoleBinding(h.read, "i1", "team_owner", eng.id)).toBeUndefined();
    expect(await h.audits("role.moved")).toEqual([{ actor: "ingest", target: "ingest", detail_type: "object", detail: expect.objectContaining({
      binding: b!.id, role: "team_owner", scope: "eng", actor_id: "i2", from_actor: "i1", from_label: "ingest-i1", to_actor: "i2", to_label: "ingest-i2",
    }) }]);
    expect(await h.actorTeams.pending(h.read, eng.id, bob.id)).toBeUndefined();
    expect((await h.audits("team.invitation_voided")).map(r => [r.actor, r.detail])).toEqual([["ingest", expect.objectContaining({ invitation: inv.invitation.id, reason: "inviter_lost_ownership" })]]);
    expect(await h.write(tx => h.actorTeams.moveOwner(tx, eng.id, "i1", "i2", by))).toBeNull();
  });

  it("actorTeams.remove revokes the binding naming the actor, voids its invitations and deletes its row; authority and LastOwner hold first", async h => {
    const { eng, admin, bob, alice, add, ownBy, now, asAlice } = await actorCast(h);
    for (const a of ["i1", "i2"]) await add(a);
    await ownBy("i1");
    // Authority re-checked in the write, before any: bob owns nothing.
    expect(await h.write(tx => caught(() => h.actorTeams.archive(tx, eng.id, { byUser: bob.id, authority: "owner_or_admin", actor: B })))).toBeInstanceOf(AuthorityLost);
    expect(await h.actorTeams.archivedAt(h.read, eng.id)).toBeNull();
    await h.write(tx => h.actorTeams.invite(tx, { teamId: eng.id, userId: bob.id, role: "member", byUser: alice.id, byActor: "i1", byLabel: "ingest-i1", expiresAt: now + 60_000 }));
    // bob holds nothing: refused before any write.
    expect(await h.write(tx => caught(() => h.actorTeams.remove(tx, eng.id, "i1", { byUser: bob.id, authority: "owner_or_admin", actor: B })))).toBeInstanceOf(AuthorityLost);
    expect(await h.actorTeams.count(h.read, eng.id)).toBe(2);
    const asAdmin = { byUser: admin.id, authority: "org_admin" as const, actor: D };
    expect(await h.write(tx => h.actorTeams.remove(tx, eng.id, "i1", asAdmin))).toMatchObject({ principal: "ingest", role: "team_owner", actor_id: "i1" });
    expect(await h.roles.find(h.read, "ingest", "team_owner", "eng")).toBeUndefined();
    expect((await h.audits("role.revoked")).map(r => [r.target, (r.detail as { actor_id?: string }).actor_id])).toEqual([["ingest", "i1"]]);
    expect(await h.actorTeams.pending(h.read, eng.id, bob.id)).toBeUndefined();
    expect(await h.write(tx => h.actorTeams.remove(tx, eng.id, "i2", asAdmin))).toBeNull();
    expect(await h.actorTeams.members(h.read, eng.id)).toEqual([]);
    expect(await h.roles.find(h.read, A, "team_owner", "eng")).toBeDefined();
    // The actor as a team's only owner, with a person member: LastOwner, and the store's savepoint keeps the row.
    const solo = await h.write(async tx => {
      const t = await h.teams.create(tx, "solo", admin.id);
      await h.teams.addMember(tx, t.id, bob.id, NO_MEMBER_AUTHORITY);
      return t;
    });
    await add("i3", solo.id, { byUser: admin.id, authority: "org_admin" });
    await ownBy("i3", "solo");
    expect(await h.write(tx => caught(() => h.actorTeams.remove(tx, solo.id, "i3", asAdmin)))).toBeInstanceOf(LastOwner);
    expect(await h.actorTeams.isMember(h.read, solo.id, "i3")).toBe(true);
    expect(await h.roles.actorRoleBinding(h.read, "i3", "team_owner", solo.id)).toBeDefined();
    // As its sole member too (§6: no sole-member exception for an agent owner): still LastOwner, with the agent's wording.
    await h.write(tx => h.teams.removeMember(tx, solo.id, bob.id, { byUser: admin.id, authority: "org_admin", actor: D }));
    const sole = await h.write(tx => caught(() => h.actorTeams.remove(tx, solo.id, "i3", asAdmin)));
    expect(sole).toBeInstanceOf(LastOwner);
    expect((sole as Error).message).toContain("is an agent");
    expect(await h.actorTeams.isMember(h.read, solo.id, "i3")).toBe(true);
  });

  it("actorTeams.archive removes every actor member and its ownership, voids invitations, keeps persons, and refuses new members and invitations", async h => {
    const { eng, admin, bob, alice, add, ownBy, now, asAlice } = await actorCast(h);
    for (const a of ["i1", "i2"]) await add(a);
    await ownBy("i1");
    // Authority re-checked in the write, before any: bob owns nothing.
    expect(await h.write(tx => caught(() => h.actorTeams.archive(tx, eng.id, { byUser: bob.id, authority: "owner_or_admin", actor: B })))).toBeInstanceOf(AuthorityLost);
    expect(await h.actorTeams.archivedAt(h.read, eng.id)).toBeNull();
    await h.write(tx => h.actorTeams.invite(tx, { teamId: eng.id, userId: bob.id, role: "owner", byUser: alice.id, byActor: null, byLabel: null, expiresAt: now + 60_000 }));
    expect(await h.write(tx => h.actorTeams.activeCreatedBy(tx, admin.id))).toBe(1);
    expect(await h.actorTeams.shareTeam(h.read, { user: alice.id }, { actor: "i2" }, ["open"])).toBe(true);
    expect((await h.actorTeams.ownedByClient(h.read, "test-client")).map(o => o.team)).toEqual(["eng"]);
    const removed = await h.write(tx => h.actorTeams.archive(tx, eng.id, { ...asAlice, actor: D }));
    expect(await h.actorTeams.ownedByClient(h.read, "test-client")).toEqual([]);
    expect(removed?.map(r => [r.team, r.actor_id, r.label]).sort()).toEqual([["eng", "i1", "ingest-i1"], ["eng", "i2", "ingest-i2"]]);
    expect(await h.actorTeams.archivedAt(h.read, eng.id)).toEqual(expect.any(Number));
    expect(await h.teams.findByName(h.read, "eng")).toMatchObject({ archived_by: D, archived_at: expect.any(Number) });
    expect(await h.write(tx => h.actorTeams.archive(tx, eng.id, { ...asAlice, actor: D }))).toBeNull();
    expect(await h.actorTeams.members(h.read, eng.id)).toEqual([]);
    expect(await h.actorTeams.teamsOf(h.read, "i1")).toEqual([]);
    expect(await h.roles.find(h.read, "ingest", "team_owner", "eng")).toBeUndefined();
    expect(await h.roles.find(h.read, A, "team_owner", "eng")).toBeDefined();
    expect(await h.teams.listMemberUserIds(h.read, eng.id)).toEqual([alice.id]);
    expect(await h.actorTeams.pending(h.read, eng.id, bob.id)).toBeUndefined();
    expect(await h.audits("team.invitation_voided")).toEqual([{ actor: D, target: "eng", detail_type: "object", detail: { invitation: expect.any(Number), email: B, role: "owner", reason: "team_archived" } }]);
    expect((await h.audits("role.revoked")).map(r => r.detail)).toEqual([expect.objectContaining({ principal: "ingest", actor_id: "i1", reason: "team_archived" })]);
    expect((await h.audits("team.member_removed")).map(r => r.detail).sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)))).toEqual([
      { member: "actor:i1", member_label: "ingest-i1", service: "ingest", reason: "team_archived" }, { member: "actor:i2", member_label: "ingest-i2", service: "ingest", reason: "team_archived" },
    ]);
    expect(await caught(() => add("i3"))).toBeInstanceOf(TeamArchived);
    expect(await h.write(tx => caught(() => h.actorTeams.invite(tx, { teamId: eng.id, userId: bob.id, role: "member", byUser: alice.id, byActor: null, byLabel: null, expiresAt: now + 60_000 }))))
      .toBeInstanceOf(TeamArchived);
    expect(await h.write(tx => h.actorTeams.activeCreatedBy(tx, admin.id))).toBe(0);
    expect(await h.actorTeams.shareTeam(h.read, { user: alice.id }, { user: alice.id }, ["open"])).toBe(false);
  });

  it("invitations: one pending per (team, person); listed while unexpired; decided once; expired and pruned by time", async h => {
    const { eng, admin, bob, alice, now, add, asAlice } = await actorCast(h);
    const ask = (userId: number, expiresAt: number) =>
      h.write(tx => h.actorTeams.invite(tx, { teamId: eng.id, userId, role: "member", byUser: alice.id, byActor: "i1", byLabel: "ingest-i1", expiresAt }));
    const first = await ask(bob.id, now + 60_000);
    expect(first).toMatchObject({ created: true, invitation: {
      team_id: eng.id, team: "eng", user_id: bob.id, email: B, role: "member", invited_by_user: alice.id, inviter: A,
      invited_by_actor: "i1", invited_by_label: "ingest-i1", expires_at: now + 60_000, decided_at: null, decision: null,
    } });
    expect(await ask(bob.id, now + 120_000)).toEqual({ created: false, invitation: first.invitation });
    const stale = await ask(admin.id, now - 1);
    expect(await h.actorTeams.pending(h.read, eng.id, bob.id)).toEqual(first.invitation);
    expect((await h.actorTeams.listForUser(h.read, bob.id, now)).map(i => i.id)).toEqual([first.invitation.id]);
    expect(await h.actorTeams.listForUser(h.read, admin.id, now)).toEqual([]);
    expect((await h.actorTeams.listForTeam(h.read, eng.id)).map(i => i.id)).toEqual([first.invitation.id, stale.invitation.id]);
    expect(await h.actorTeams.pendingForTeam(h.read, eng.id)).toBe(2);
    expect(await h.actorTeams.pendingForUser(h.read, bob.id)).toBe(1);
    expect(await h.write(tx => h.actorTeams.decideInvitation(tx, first.invitation.id, "accepted", now))).toMatchObject({ id: first.invitation.id, decision: "accepted", decided_at: now });
    expect(await h.write(tx => h.actorTeams.decideInvitation(tx, first.invitation.id, "declined", now))).toBeNull();
    expect(await h.write(tx => h.actorTeams.expire(tx, now))).toBe(1);
    expect(await h.actorTeams.pending(h.read, eng.id, admin.id)).toBeUndefined();
    expect(await h.actorTeams.pendingForTeam(h.read, eng.id)).toBe(0);
    // A decided invitation frees the slot for a new one.
    const again = await ask(bob.id, now + 60_000);
    expect(again.created).toBe(true);
    expect(again.invitation.id).not.toBe(first.invitation.id);
    // The inviter's removal voids its pending invitations (remove's voidByInviter).
    await add("i1");
    expect(await h.write(tx => h.actorTeams.remove(tx, eng.id, "i1", { ...asAlice, actor: "ingest" }))).toBeNull();
    // The store's own decisions are audited per invitation; decide's are the caller's.
    const via = { invited_by_actor: "i1", invited_by_label: "ingest-i1" };
    expect(await h.audits("team.invitation_expired")).toEqual([{ actor: null, target: "eng", detail_type: "object", detail: { invitation: stale.invitation.id, email: D, role: "member", ...via } }]);
    expect(await h.audits("team.invitation_voided")).toEqual([{ actor: "ingest", target: "eng", detail_type: "object",
      detail: { invitation: again.invitation.id, email: B, role: "member", ...via, reason: "inviter_lost_ownership" } }]);
    expect(await h.audits("team.invitation_accepted")).toEqual([]);
    expect(await h.write(tx => h.actorTeams.pruneDecided(tx, now))).toBe(0);
    expect(await h.write(tx => h.actorTeams.pruneDecided(tx, now + 1))).toBe(2);
    // The removal decided its void on the store's clock, after `now`.
    expect(await h.write(tx => h.actorTeams.pruneDecided(tx, Date.now() + 1))).toBe(1);
    expect(await h.actorTeams.listForTeam(h.read, eng.id)).toEqual([]);
  });

  it("actorTeams.removeInactive drops the memberships of inactive actors that hold no binding; a revoked or owning actor stays", async h => {
    const { eng, ingest, add, ownBy, now } = await actorCast(h);
    const old = now - 10 * 86_400_000;
    await h.actor("stale", ingest.id, "ingest-stale", old);
    await h.actor("stale-owner", ingest.id, "ingest-stale-owner", old);
    await h.actor("stale-revoked", ingest.id, "ingest-stale-revoked", old, old);
    for (const a of ["i1", "stale", "stale-owner", "stale-revoked"]) await add(a);
    await ownBy("stale-owner");
    const removed = await h.write(tx => h.actorTeams.removeInactive(tx, now - 86_400_000, now));
    expect(removed).toEqual([{ team_id: eng.id, team: "eng", actor_id: "stale", label: "ingest-stale", service: "ingest" }]);
    expect((await h.actorTeams.members(h.read, eng.id)).map(m => [m.actor_id, m.revoked])).toEqual([["i1", false], ["stale-owner", false], ["stale-revoked", true]]);
    expect(await h.audits("team.member_removed")).toEqual([{ actor: null, target: "eng", detail_type: "object", detail: { member: "actor:stale", member_label: "ingest-stale", service: "ingest", reason: "actor_inactive" } }]);
    expect(await h.write(tx => h.actorTeams.removeInactive(tx, now - 86_400_000, now))).toEqual([]);
  });

  it("actorTeams.shareTeam: persons and actors share an unarchived team of one of the policies", async h => {
    const { eng, admin, alice, bob, add } = await actorCast(h);
    await add("i1"); await add("c1");
    const share = (a: { user: number } | { actor: string }, b: { user: number } | { actor: string }, p: TeamPolicy[] = ["collaborative", "delegating"]) =>
      h.actorTeams.shareTeam(h.read, a, b, p);
    expect(await share({ user: alice.id }, { actor: "i1" })).toBe(false);
    expect(await share({ user: alice.id }, { actor: "i1" }, ["open"])).toBe(true);
    await h.write(tx => h.teams.setPolicy(tx, eng.id, "collaborative"));
    for (const [a, b] of [[{ user: alice.id }, { actor: "i1" }], [{ actor: "i1" }, { user: alice.id }], [{ actor: "i1" }, { actor: "c1" }]] as const) {
      expect(await share(a, b)).toBe(true);
    }
    expect(await share({ user: bob.id }, { actor: "i1" })).toBe(false);
    expect(await share({ actor: "i2" }, { actor: "i1" })).toBe(false);
    expect(await share({ user: admin.id }, { user: alice.id })).toBe(false);
  });
}
