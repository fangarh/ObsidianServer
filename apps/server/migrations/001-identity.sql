CREATE TABLE app_users (
    id uuid PRIMARY KEY,
    issuer text COLLATE "C" NOT NULL,
    subject text COLLATE "C" NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 255),
    UNIQUE (issuer, subject)
);

-- The operator can assign the account before its first verified sign-in.
CREATE TABLE app_platform_admin (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    issuer text COLLATE "C" NOT NULL,
    subject text COLLATE "C" NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 255)
);

CREATE TABLE app_oidc_logins (
    token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash) = 32),
    issuer text COLLATE "C" NOT NULL,
    state text NOT NULL,
    nonce text NOT NULL,
    code_verifier text NOT NULL,
    expires_at timestamptz NOT NULL
);

CREATE INDEX app_oidc_logins_expiry ON app_oidc_logins (expires_at);

CREATE TABLE app_sessions (
    token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash) = 32),
    user_id uuid NOT NULL REFERENCES app_users (id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
);

CREATE INDEX app_sessions_expiry ON app_sessions (expires_at);
