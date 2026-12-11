-- #1754: the Postgres instance lock's holder (store/pg/instance_lock.ts). One row, written only by a statement that
-- runs on the backend holding the instance advisory lock, before that server serves: a refused server names the
-- holder from it, and a server re-taking the lock after its connection dropped resumes only while it still names that
-- server. Postgres-only: a SQLite server's holder lives in its `<db>.lock` file (#1752). started_at and taken_at are
-- epoch milliseconds; backend_start is pg_stat_activity's own value, which with backend_pid names the holding backend.
CREATE TABLE server_instance (
  id            int2 PRIMARY KEY CHECK (id = 1),
  instance_id   text COLLATE "C" NOT NULL,
  pid           int4 NOT NULL,
  host          text COLLATE "C" NOT NULL,
  release       text COLLATE "C" NOT NULL,
  started_at    int8 NOT NULL,
  backend_pid   int4 NOT NULL,
  backend_start timestamptz NOT NULL,
  taken_at      int8 NOT NULL
);
