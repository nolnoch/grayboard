-- #1735 S4: the client releases a server has seen, as db.ts's clientReleaseSchema (store/client_releases_sqlite.ts).
-- Additive (expand only): a release without it never reads this table. credential_id is a CLI session's sessions.id as
-- text or an OAuth grant's oauth_grants.id, with no foreign key: a credential's rows outlive it until the prune.
CREATE TABLE client_releases (
  credential_kind text COLLATE "C" NOT NULL CHECK (credential_kind IN ('session', 'grant')),
  credential_id   text COLLATE "C" NOT NULL,
  release         text COLLATE "C" NOT NULL,
  client_id       text COLLATE "C",
  seen_at         int8 NOT NULL,
  PRIMARY KEY (credential_kind, credential_id, release)
);
CREATE INDEX idx_client_releases_seen ON client_releases (seen_at);
