-- #1698 §2: a service's actors as team members, as db.ts actorTeamSchema. Additive (expand only): a release without it
-- never reads these tables or columns. No auth-generation trigger: membership is read live by a primary-key probe.
ALTER TABLE teams ADD COLUMN archived_at int8;
ALTER TABLE teams ADD COLUMN archived_by text COLLATE "C";
ALTER TABLE role_bindings ADD COLUMN actor_id text COLLATE "C" CONSTRAINT role_bindings_actor_id_fkey REFERENCES oauth_actors (id);
ALTER TABLE messages ADD COLUMN sender_actor text COLLATE "C";
ALTER TABLE posts ADD COLUMN author_actor text COLLATE "C";
CREATE TABLE team_actor_members (
  team_id        int8 NOT NULL CONSTRAINT team_actor_members_team_id_fkey REFERENCES teams (id),
  actor_id       text COLLATE "C" NOT NULL CONSTRAINT team_actor_members_actor_id_fkey REFERENCES oauth_actors (id),
  added_by_user  int8 NOT NULL CONSTRAINT team_actor_members_added_by_user_fkey REFERENCES users (id),
  added_by_actor text COLLATE "C",
  joined_at      int8 NOT NULL,
  PRIMARY KEY (team_id, actor_id)
);
CREATE INDEX idx_team_actor_members_actor ON team_actor_members (actor_id);
-- invited_by_actor has no foreign key, and the row carries the inviter's label: an invitation pins no actor.
CREATE TABLE team_invitations (
  id               int8 GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  team_id          int8 NOT NULL CONSTRAINT team_invitations_team_id_fkey REFERENCES teams (id),
  user_id          int8 NOT NULL CONSTRAINT team_invitations_user_id_fkey REFERENCES users (id),
  role             text COLLATE "C" NOT NULL CHECK (role IN ('member', 'owner')),
  invited_by_user  int8 NOT NULL CONSTRAINT team_invitations_invited_by_user_fkey REFERENCES users (id),
  invited_by_actor text COLLATE "C",
  invited_by_label text COLLATE "C",
  created_at       int8 NOT NULL,
  expires_at       int8 NOT NULL,
  decided_at       int8,
  decision         text COLLATE "C" CHECK (decision IN ('accepted', 'declined', 'expired', 'withdrawn', 'voided'))
);
CREATE UNIQUE INDEX idx_team_invitations_pending ON team_invitations (team_id, user_id) WHERE decided_at IS NULL;
CREATE INDEX idx_team_invitations_user ON team_invitations (user_id) WHERE decided_at IS NULL;
CREATE INDEX idx_team_invitations_expiry ON team_invitations (expires_at) WHERE decided_at IS NULL;
CREATE INDEX idx_team_invitations_decided ON team_invitations (decided_at) WHERE decided_at IS NOT NULL;
-- GRAYBOARD_TEAMS_PER_SERVICE counts a creator's unarchived teams.
CREATE INDEX idx_teams_creator ON teams (created_by) WHERE archived_at IS NULL;
-- A team's archive archives every board in its scope.
CREATE INDEX idx_boards_scope ON boards (scope) WHERE scope IS NOT NULL;
