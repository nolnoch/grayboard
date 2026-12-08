-- #1683 B: when a hosted row's grant expires, in ms since the epoch, written wherever grant_id is. The sweep ends a root
-- past it once the root is also idle past the window (reason grant_expired). Every
-- existing row is backfilled once from its grant, or with the cutover time for a row whose grant cleanup already deleted
-- (grant_id has no foreign key), so that row ends once idle. The index keeps the sweep's candidate read a range scan.
-- Additive (expand only): a release without it never reads the column, and a row it inserts meanwhile has a null
-- expiry, which the sweep never selects; each call is still refused once its grant is gone (grantLive).
ALTER TABLE hosted_sessions ADD COLUMN grant_expires_at int8;
UPDATE hosted_sessions h SET grant_expires_at = COALESCE((SELECT g.expires_at FROM oauth_grants g WHERE g.id = h.grant_id),
  (extract(epoch FROM clock_timestamp()) * 1000)::int8);
CREATE INDEX idx_hosted_grant_expiry ON hosted_sessions (grant_expires_at);
