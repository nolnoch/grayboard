-- #1784: one paired observation, not a credential or a history of requests.
CREATE TABLE user_activity (
  user_id int8 PRIMARY KEY CONSTRAINT user_activity_user_id_fkey REFERENCES users(id) ON DELETE CASCADE,
  last_activity_at int8 NOT NULL,
  client_version text COLLATE "C"
);
