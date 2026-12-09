-- NULL keeps the session endpoint as the destination for existing pending logins.
ALTER TABLE app_oidc_logins ADD COLUMN return_to text;
