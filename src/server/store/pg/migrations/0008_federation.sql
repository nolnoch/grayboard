-- #1691 §6b: federated workload identity, as db.ts initSchema's tables. A credential's federation rules: a workload
-- assertion from issuer (one the operator allows in GRAYBOARD_FEDERATION_ISSUERS) whose sub is subject and whose
-- claims include every entry of claims (JSON text, keys sorted, exact string matches) mints a run token as a secret
-- does. Additive (expand only): a release without it never reads it.
CREATE TABLE service_credential_federations (
  id            int8 GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  credential_id int8 NOT NULL CONSTRAINT service_credential_federations_credential_id_fkey REFERENCES service_credentials (id) ON DELETE CASCADE,
  issuer        text COLLATE "C" NOT NULL,
  subject       text COLLATE "C" NOT NULL,
  claims        text COLLATE "C" NOT NULL,
  created_at    int8 NOT NULL,
  revoked_at    int8
);
CREATE INDEX idx_service_credential_federations_credential ON service_credential_federations (credential_id);
-- A spent assertion's jti: unique per issuer until the assertion's exp, then pruned by the OAuth cleanup.
CREATE TABLE oauth_assertion_jtis (
  issuer     text COLLATE "C" NOT NULL,
  jti        text COLLATE "C" NOT NULL,
  expires_at int8 NOT NULL,
  CONSTRAINT oauth_assertion_jtis_pkey PRIMARY KEY (issuer, jti)
);
-- The rule a run token was minted under instead of a secret: revoking the rule revokes it.
ALTER TABLE oauth_tokens ADD COLUMN federation_id int8 CONSTRAINT oauth_tokens_federation_id_fkey REFERENCES service_credential_federations (id) ON DELETE CASCADE;
CREATE INDEX idx_oauth_tokens_federation ON oauth_tokens (federation_id);
-- The auth generation (0001): findActiveAccess joins the rule (revoked_at), as it joins a secret, so the rules table
-- gets the secrets table's triggers: a revoke whose token UPDATE matched no row (a mint racing it) changes only the rule.
CREATE TRIGGER service_credential_federations_auth_ins AFTER INSERT ON service_credential_federations REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION gb_auth_rows_touched();
CREATE TRIGGER service_credential_federations_auth_upd AFTER UPDATE ON service_credential_federations REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION gb_auth_rows_touched();
CREATE TRIGGER service_credential_federations_auth_del AFTER DELETE ON service_credential_federations REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION gb_auth_rows_touched();
CREATE TRIGGER service_credential_federations_auth_trunc AFTER TRUNCATE ON service_credential_federations FOR EACH STATEMENT EXECUTE FUNCTION gb_auth_touched();
ALTER TABLE service_credential_federations ENABLE ALWAYS TRIGGER service_credential_federations_auth_ins, ENABLE ALWAYS TRIGGER service_credential_federations_auth_upd, ENABLE ALWAYS TRIGGER service_credential_federations_auth_del, ENABLE ALWAYS TRIGGER service_credential_federations_auth_trunc;
