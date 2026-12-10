import { createHash, randomBytes, randomUUID } from "node:crypto";
import fastifyCookie from "@fastify/cookie";
import { ProjectId } from "@project-memory/contracts/ids";
import { DocumentKey, RevisionId } from "@project-memory/contracts/knowledge";
import type { FastifyInstance, FastifyRequest } from "fastify";
import * as oidc from "openid-client";
import type { Pool, PoolClient } from "pg";
import { inTransaction } from "../db/Pool.ts";
import { MAX_SEARCH_QUERY_LENGTH } from "../documents/ProjectSearch.ts";
import { trustedIssuerUrl, validSubject } from "./PlatformAdmin.ts";

export type IdentityConfig = {
  issuer: string;
  clientId: string;
  clientSecret: string;
  appOrigin: string;
  callbackUrl?: string;
};

type SessionPrincipal = { userId: string; platformAdmin: boolean };
type PendingLogin = { state: string; nonce: string; codeVerifier: string };

const loginCookie = "__Host-project_memory_login";
export const sessionCookie = "__Host-project_memory_session";
const browserCookie = "__Host-project_memory_browser";
const loginSeconds = 5 * 60;
const sessionSeconds = 30 * 60;
const callbackPath = "/auth/callback";
const sessionPath = "/api/v1/session";
const projectPathPrefix = "/projects/";
const projectId = ProjectId.length(36);
const revisionId = RevisionId.length(36);
const cookie = { httpOnly: true, secure: true, sameSite: "lax", path: "/" } as const;
const invalidLogin = { error: "Invalid login" };

function uiReturnPath(value: unknown): string | null {
  if (value === "/" || value === "/?access=platform" || value === "/?prompts=platform") return value;
  if (typeof value !== "string" || !value.startsWith(projectPathPrefix)) return null;

  const hashStart = value.indexOf("#");
  const address = hashStart === -1 ? value : value.slice(0, hashStart);
  const queryStart = address.indexOf("?");
  const path = queryStart === -1 ? address : address.slice(0, queryStart);
  if (!projectId.safeParse(path.slice(projectPathPrefix.length)).success) return null;
  if (queryStart === -1) return hashStart === -1 ? path : null;

  const query = new URLSearchParams(address.slice(queryStart));
  if (hashStart === -1 && query.size === 1 && query.get("access") === "project") return `${path}?access=project`;
  if (hashStart === -1 && query.size === 1 && query.get("prompts") === "project") return `${path}?prompts=project`;
  if (hashStart === -1 && query.size === 1 && query.get("skills") === "project") return `${path}?skills=project`;
  const search = query.get("q");
  if (search !== null) {
    const q = search.trim();
    if (hashStart !== -1 || query.size !== 1 || search.length > MAX_SEARCH_QUERY_LENGTH || !q || search.includes("\0")) return null;
    return `${path}?${new URLSearchParams({ q })}`;
  }
  const doc = DocumentKey.safeParse(query.get("doc"));
  const revision = query.get("revision")?.toLowerCase();
  if (!doc.success || query.size !== (revision === undefined ? 1 : 2)) return null;

  const documentQuery = new URLSearchParams({ doc: doc.data });
  if (revision !== undefined) {
    if (!revisionId.safeParse(revision).success) return null;
    documentQuery.set("revision", revision);
  }
  const documentPath = `${path}?${documentQuery}`;
  if (hashStart === -1) return documentPath;
  try {
    const fragment = decodeURIComponent(value.slice(hashStart + 1));
    if (!fragment || /[\u0000-\u001f\u007f]/u.test(fragment)) return null;
    return `${documentPath}#${encodeURIComponent(fragment)}`;
  } catch (error) {
    if (!(error instanceof URIError)) throw error;
    return null;
  }
}

function newCookieToken() {
  return randomBytes(32).toString("base64url");
}

function hashToken(token: string) {
  return createHash("sha256").update(token).digest();
}

function tokenHash(token: string | undefined) {
  return token && /^[A-Za-z0-9_-]{43}$/.test(token) ? hashToken(token) : null;
}

export function countSessionCookies(request: FastifyRequest): number {
  return request.headers.cookie?.split(";")
    .filter((entry) => entry.includes("=") && entry.slice(0, entry.indexOf("=")).trim() === sessionCookie).length ?? 0;
}

export function createIdentity(pool: Pool, config: IdentityConfig) {
  const { issuer, clientId, clientSecret, appOrigin } = config;
  const issuerUrl = trustedIssuerUrl(issuer);
  const appUrl = new URL(appOrigin);
  if (appUrl.protocol !== "https:" || (appOrigin !== appUrl.origin && appOrigin !== `${appUrl.origin}/`)) {
    throw new Error("APP_ORIGIN must be an HTTPS origin");
  }
  if (!clientId || !clientSecret) throw new Error("OIDC_CLIENT_ID and OIDC_CLIENT_SECRET are required");

  const callback = new URL(config.callbackUrl ?? callbackPath, appUrl.origin);
  if (callback.href !== `${appUrl.origin}${callbackPath}`) {
    throw new Error("OIDC callback must be /auth/callback on APP_ORIGIN");
  }

  let discovery: Promise<oidc.Configuration> | undefined;
  function discover() {
    discovery ??= oidc.discovery(issuerUrl, clientId, undefined, oidc.ClientSecretBasic(clientSecret), {
      execute: [oidc.enableNonRepudiationChecks],
    }).then((provider) => {
      if (provider.serverMetadata().issuer !== issuer) throw new Error("OIDC discovery issuer mismatch");
      return provider;
    }).catch((error: unknown) => {
      discovery = undefined;
      throw error;
    });
    return discovery;
  }

  async function resolve(request: FastifyRequest, client?: PoolClient): Promise<SessionPrincipal | null> {
    const session = tokenHash(request.cookies?.[sessionCookie]);
    if (!session) return null;
    const { rows } = await (client ?? pool).query<SessionPrincipal>(`
      WITH session AS (
        SELECT user_id, expires_at FROM app_sessions WHERE token_hash = $1
        ${client ? "FOR SHARE" : ""}
      )
      SELECT u.id AS "userId", a.singleton IS NOT NULL AS "platformAdmin"
      FROM session s JOIN app_users u ON u.id = s.user_id
      LEFT JOIN app_platform_admin a ON a.issuer = u.issuer AND a.subject = u.subject
      WHERE s.expires_at > ${client ? "clock_timestamp()" : "statement_timestamp()"} AND u.issuer = $2
    `, [session, issuer]);
    return rows[0] ?? null;
  }

  function register(app: FastifyInstance) {
    app.register(fastifyCookie);

    // Project returns can carry a document, its revision and section, or a search query.
    // Omission keeps the session endpoint as the destination. Unsupported values receive 400.
    app.get<{ Querystring: { returnTo?: string | string[] } }>("/auth/login", async (request, reply) => {
      reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer");
      const { returnTo } = request.query;
      const returnPath = uiReturnPath(returnTo);
      if (returnTo !== undefined && returnPath === null) {
        return reply.code(400).send({ error: "Invalid returnTo" });
      }
      let provider: oidc.Configuration;
      try {
        provider = await discover();
      } catch {
        request.log.warn("OIDC discovery failed");
        return reply.code(503).send({ error: "Sign in unavailable" });
      }

      const login = newCookieToken();
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      const verifier = oidc.randomPKCECodeVerifier();
      const destination = oidc.buildAuthorizationUrl(provider, {
        redirect_uri: callback.href,
        response_type: "code",
        scope: "openid",
        state,
        nonce,
        code_challenge_method: "S256",
        code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      });

      await pool.query(`
        DELETE FROM app_auth_browsers WHERE token_hash IN (
          SELECT token_hash FROM app_auth_browsers WHERE expires_at <= statement_timestamp()
          ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED
        )
      `);
      const browser = await inTransaction(pool, async (client) => {
        // A pre-upgrade session has a browser record keyed by its session cookie.
        const previousBrowser = request.cookies[browserCookie] ?? request.cookies[sessionCookie];
        const { rows: [existing] } = await client.query<{ token_hash: Buffer }>(`
          UPDATE app_auth_browsers
          SET expires_at = GREATEST(expires_at, transaction_timestamp() + $2 * interval '1 second')
          WHERE token_hash = $1 AND expires_at > statement_timestamp()
          RETURNING token_hash
        `, [tokenHash(previousBrowser), sessionSeconds]);
        const token = existing && previousBrowser ? previousBrowser : newCookieToken();
        const browserHash = existing?.token_hash ?? hashToken(token);
        if (!existing) {
          await client.query(`
            INSERT INTO app_auth_browsers (token_hash, expires_at)
            VALUES ($1, transaction_timestamp() + $2 * interval '1 second')
          `, [browserHash, sessionSeconds]);
        }

        await client.query("DELETE FROM app_oidc_logins WHERE browser_hash = $1", [browserHash]);
        await client.query(`
          INSERT INTO app_oidc_logins (token_hash, browser_hash, issuer, state, nonce, code_verifier, expires_at, return_to)
          VALUES ($1, $2, $3, $4, $5, $6, transaction_timestamp() + $7 * interval '1 second', $8)
        `, [hashToken(login), browserHash, issuer, state, nonce, verifier, loginSeconds, returnPath]);
        return token;
      });
      return reply.setCookie(browserCookie, browser, { ...cookie, maxAge: sessionSeconds })
        .setCookie(loginCookie, login, { ...cookie, maxAge: loginSeconds }).redirect(destination.href);
    });

    app.get(callbackPath, { logLevel: "silent" }, async (request, reply) => {
      reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer").clearCookie(loginCookie, cookie);
      const login = tokenHash(request.cookies[loginCookie]);
      const browser = request.cookies[browserCookie];
      const browserHash = tokenHash(browser);
      if (!login || !browser || !browserHash) return reply.code(400).send(invalidLogin);

      const { rows: [pending] } = await pool.query<PendingLogin>(`
        UPDATE app_oidc_logins SET claimed = true
        WHERE token_hash = $1 AND browser_hash = $2 AND issuer = $3
          AND NOT claimed AND expires_at > statement_timestamp()
        RETURNING state, nonce, code_verifier AS "codeVerifier"
      `, [login, browserHash, issuer]);
      if (!pending) return reply.code(400).send(invalidLogin);

      const queryStart = request.url.indexOf("?");
      const currentUrl = new URL(callback);
      if (queryStart !== -1) currentUrl.search = request.url.slice(queryStart);

      let claims: ReturnType<oidc.TokenEndpointResponseHelpers["claims"]>;
      try {
        const tokens = await oidc.authorizationCodeGrant(await discover(), currentUrl, {
          expectedState: pending.state,
          expectedNonce: pending.nonce,
          pkceCodeVerifier: pending.codeVerifier,
          idTokenExpected: true,
        });
        claims = tokens.claims();
      } catch {
        return reply.code(400).send(invalidLogin);
      }
      const subject = claims?.sub;
      if (claims?.iss !== issuer || !validSubject(subject)) return reply.code(400).send(invalidLogin);

      const session = newCookieToken();
      const saved = await inTransaction(pool, async (client) => {
        // Only the database is locked, after the provider exchange has completed.
        const current = await client.query("SELECT 1 FROM app_auth_browsers WHERE token_hash = $1 FOR UPDATE", [browserHash]);
        if (!current.rowCount) return null;
        const { rows: [claimed] } = await client.query<{ returnTo: string | null }>(`
          DELETE FROM app_oidc_logins WHERE token_hash = $1 AND browser_hash = $2
            AND claimed AND expires_at > statement_timestamp()
          RETURNING return_to AS "returnTo"
        `, [login, browserHash]);
        if (!claimed) return null;

        await client.query(`
          DELETE FROM app_sessions WHERE browser_hash = $1 OR (browser_hash IS NULL AND token_hash = $2)
        `, [browserHash, tokenHash(request.cookies[sessionCookie])]);
        await client.query(`
          WITH signed_in_user AS (
            INSERT INTO app_users (id, issuer, subject) VALUES ($1, $2, $3)
            ON CONFLICT (issuer, subject) DO UPDATE SET subject = EXCLUDED.subject
            RETURNING id
          ), renewed_browser AS (
            UPDATE app_auth_browsers SET expires_at = statement_timestamp() + $6 * interval '1 second'
            WHERE token_hash = $5 RETURNING expires_at
          )
          INSERT INTO app_sessions (token_hash, browser_hash, user_id, expires_at)
          SELECT $4, $5, id, expires_at FROM signed_in_user CROSS JOIN renewed_browser
        `, [randomUUID(), issuer, subject, hashToken(session), browserHash, sessionSeconds]);
        return claimed;
      });
      if (!saved) return reply.code(400).send(invalidLogin);

      const destination = uiReturnPath(saved.returnTo) ?? sessionPath;
      return reply.setCookie(browserCookie, browser, { ...cookie, maxAge: sessionSeconds })
        .setCookie(sessionCookie, session, { ...cookie, maxAge: sessionSeconds }).redirect(destination);
    });

    app.post("/auth/logout", async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      if (request.headers.origin !== appUrl.origin) return reply.code(403).send({ error: "Forbidden" });

      const sessionHash = tokenHash(request.cookies[sessionCookie]);
      await inTransaction(pool, async (client) => {
        await client.query(`
          DELETE FROM app_auth_browsers WHERE token_hash IN (
            SELECT $1::bytea UNION SELECT $2::bytea
            UNION SELECT browser_hash FROM app_oidc_logins WHERE token_hash = $3
            UNION SELECT browser_hash FROM app_sessions WHERE token_hash = $2
          )
        `, [tokenHash(request.cookies[browserCookie]), sessionHash, tokenHash(request.cookies[loginCookie])]);
        await client.query("DELETE FROM app_sessions WHERE token_hash = $1 AND browser_hash IS NULL", [sessionHash]);
      });
      return reply.clearCookie(browserCookie, cookie).clearCookie(loginCookie, cookie)
        .clearCookie(sessionCookie, cookie).code(204).send();
    });

    app.get(sessionPath, async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const principal = await resolve(request);
      if (!principal) return reply.code(401).send({ error: "Sign in required" });
      return principal;
    });
  }

  return { register, resolve };
}
