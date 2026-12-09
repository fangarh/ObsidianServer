CREATE TABLE app_auth_browsers (
    token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash) = 32),
    expires_at timestamptz NOT NULL
);

CREATE INDEX app_auth_browsers_expiry ON app_auth_browsers (expires_at);

-- Active sessions can continue using their existing cookie until the next login.
INSERT INTO app_auth_browsers (token_hash, expires_at)
SELECT token_hash, expires_at FROM app_sessions;

ALTER TABLE app_sessions ADD COLUMN browser_hash bytea REFERENCES app_auth_browsers (token_hash) ON DELETE CASCADE;
UPDATE app_sessions SET browser_hash = token_hash;
CREATE UNIQUE INDEX app_sessions_browser ON app_sessions (browser_hash);

-- Earlier pending attempts have no browser association to carry forward.
DELETE FROM app_oidc_logins;
ALTER TABLE app_oidc_logins
    ADD COLUMN browser_hash bytea NOT NULL REFERENCES app_auth_browsers (token_hash) ON DELETE CASCADE,
    ADD COLUMN claimed boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX app_oidc_logins_browser ON app_oidc_logins (browser_hash);
