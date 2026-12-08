-- #1690 §2: a hosted session's handle, as db.ts initSchema's hosted_handles: the SHA-256 of the secret a call names its
-- session by, bound to the authContext (user_id, client_id) that minted it, with when it was first presented and when
-- and why its session ended. Additive (expand only): a release without it never reads it. idx_hosted_handles_ended
-- keeps the retention prune a range scan. idx_hosted_ownerships_session finds a session's ownership, the authContext
-- an ended root's address visibility is judged by once its handle is pruned (#1690 §5).
CREATE TABLE hosted_handles (
  handle_hash     text COLLATE "C" PRIMARY KEY,
  session_id      text COLLATE "C" NOT NULL CONSTRAINT hosted_handles_session_id_key UNIQUE,
  root_session_id text COLLATE "C",
  user_id         int8 NOT NULL CONSTRAINT hosted_handles_user_id_fkey REFERENCES users (id),
  client_id       text COLLATE "C" NOT NULL,
  created_at      int8 NOT NULL,
  presented_at    int8,
  ended_at        int8,
  end_reason      text COLLATE "C"
);
CREATE INDEX idx_hosted_handles_ended ON hosted_handles (ended_at);
CREATE INDEX idx_hosted_ownerships_session ON hosted_ownerships (session_id);
