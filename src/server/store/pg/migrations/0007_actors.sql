-- #1691 §2: actors, as db.ts initSchema's oauth_actors: one agent under one (user, client), named by its harness's
-- X-Grayboard-Actor label and created on first use. Unique per (user, client, label), revoked rows included, so a
-- revoked label stays refused until an explicit restore. Additive (expand only): a release without it never reads it.
CREATE TABLE oauth_actors (
  id           text COLLATE "C" PRIMARY KEY,
  user_id      int8 NOT NULL CONSTRAINT oauth_actors_user_id_fkey REFERENCES users (id),
  client_id    text COLLATE "C" NOT NULL,
  label        text COLLATE "C" NOT NULL,
  created_at   int8 NOT NULL,
  last_used_at int8 NOT NULL,
  revoked_at   int8,
  revoked_by   text COLLATE "C",
  CONSTRAINT oauth_actors_user_id_client_id_label_key UNIQUE (user_id, client_id, label)
);
-- The actor whose request minted a handle (#1691 §4), and the one-root lookup: an actor holds at most one live root.
ALTER TABLE hosted_handles ADD COLUMN actor_id text COLLATE "C";
CREATE UNIQUE INDEX idx_hosted_handles_actor_root ON hosted_handles (actor_id) WHERE actor_id IS NOT NULL AND ended_at IS NULL AND root_session_id IS NULL;
-- An actor's handles by end, for its latest ended root (actorRoot's fallback).
CREATE INDEX idx_hosted_handles_actor ON hosted_handles (actor_id, ended_at) WHERE actor_id IS NOT NULL;
-- The actor the request that wrote an audit row named (#1691 §2), as client_id is stamped.
ALTER TABLE access_log ADD COLUMN actor_id text COLLATE "C";
-- The auth generation (0001): the actor cache (store/auth_cache.ts) holds found rows, so a revoke, restore or prune
-- moves it; an insert doesn't (no cached answer is a miss), and neither does last_used_at's hourly write. A column
-- list can't take transition tables, so the update trigger compares old and new rows itself (by id, which no writer changes).
CREATE FUNCTION gb_actor_touched() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM changed_old o JOIN changed_new n ON n.id = o.id
             WHERE n.revoked_at IS DISTINCT FROM o.revoked_at OR n.revoked_by IS DISTINCT FROM o.revoked_by
               OR n.user_id <> o.user_id OR n.client_id <> o.client_id OR n.label <> o.label) THEN
    PERFORM set_config('gb.auth_touched', '1', true);
    PERFORM pg_notify('gb_auth', '');
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER oauth_actors_auth_upd AFTER UPDATE ON oauth_actors REFERENCING OLD TABLE AS changed_old NEW TABLE AS changed_new FOR EACH STATEMENT EXECUTE FUNCTION gb_actor_touched();
CREATE TRIGGER oauth_actors_auth_del AFTER DELETE ON oauth_actors REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION gb_auth_rows_touched();
CREATE TRIGGER oauth_actors_auth_trunc AFTER TRUNCATE ON oauth_actors FOR EACH STATEMENT EXECUTE FUNCTION gb_auth_touched();
ALTER TABLE oauth_actors ENABLE ALWAYS TRIGGER oauth_actors_auth_upd, ENABLE ALWAYS TRIGGER oauth_actors_auth_del, ENABLE ALWAYS TRIGGER oauth_actors_auth_trunc;
