#!/bin/sh
set -eu
psql -v ON_ERROR_STOP=1 --username postgres --dbname postgres \
  -v app="$PLATFORM_DB_PASSWORD" -v ci="$JENKINS_DB_PASSWORD" -v git="$GITEA_DB_PASSWORD" <<'SQL'
CREATE USER platform PASSWORD :'app';
CREATE USER product_ci PASSWORD :'ci';
CREATE USER gitea PASSWORD :'git';
CREATE DATABASE platform OWNER platform;
CREATE DATABASE product OWNER product_ci;
CREATE DATABASE gitea OWNER gitea;
REVOKE CONNECT ON DATABASE platform FROM PUBLIC;
REVOKE CONNECT ON DATABASE product FROM PUBLIC;
REVOKE CONNECT ON DATABASE gitea FROM PUBLIC;
SQL
