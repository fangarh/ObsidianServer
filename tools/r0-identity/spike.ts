import { randomBytes } from "node:crypto";
import type { Server, ServerOptions } from "node:https";
import fastifyCookie from "@fastify/cookie";
import Fastify from "fastify";
import type { FastifyReply, FastifyRequest, RouteGenericInterface } from "fastify";
import * as oidc from "openid-client";
import { z } from "zod";
import { ProjectId, RepositoryIdentity } from "@project-memory/contracts/ids";
import type { ProjectRole } from "@project-memory/contracts/access";
import { repositoryLocator, SpikeRepositoryBinding } from "./repository.ts";
import type { MetadataSource } from "./repository.ts";
import { createProjects, identityKey } from "./projects.ts";
import type { Identity, IdentityKey } from "./projects.ts";

const identitySchema = z.strictObject({ issuer: z.url(), subject: z.string().min(1) });
const roleChange = z.strictObject({ member: identitySchema, role: z.enum(["reader", "commenter"]).nullable() });
const replacement = z.strictObject({ previous: identitySchema, next: identitySchema });
const hiddenProject = { error: "Not found" };
const invalidLogin = { error: "Invalid login" };
const loginTime = 300_000;
export const sessionTime = 1_800_000;
const opaqueKey = () => randomBytes(32).toString("base64url");

type Login = { name: string; state: string; nonce: string; verifier: string; expires: number };
type Session = { identity: Identity; key: IdentityKey; expires: number };
type Reply = FastifyReply<RouteGenericInterface, Server>;

export async function startSpike(source: MetadataSource, now = Date.now, tls?: ServerOptions, port = 0) {
  const app = Fastify({ https: tls ?? null, http2: false });
  const cookie = { httpOnly: true, sameSite: "lax", path: "/", secure: tls !== undefined } as const;
  const identity = source.provider === "gitea" ? SpikeRepositoryBinding.pick({ provider: true, repositoryId: true }) : RepositoryIdentity;
  const registration = identity.extend({ locator: repositoryLocator, maintainer: identitySchema });
  await app.register(fastifyCookie);
  const store = createProjects();
  const issuers = new Map<string, oidc.Configuration>();
  const logins = new Map<string, Login>();
  const sessions = new Map<string, Session>();
  let origin: string;

  function readSession(request: FastifyRequest) {
    const id = request.cookies.r0_session;
    const session = id ? sessions.get(id) : undefined;
    if (session && session.expires > now()) return session;
    if (id) sessions.delete(id);
    return undefined;
  }

  function requireSession(request: FastifyRequest, reply: Reply) {
    reply.header("Cache-Control", "no-store");
    const session = readSession(request);
    if (!session) reply.code(401).send({ error: "Sign in required" });
    return session;
  }

  function mutationAllowed(request: FastifyRequest, reply: Reply) {
    const session = requireSession(request, reply);
    if (!session) return;
    if (request.headers.origin === origin) return session;
    reply.code(403).send({ error: "Forbidden" });
  }

  app.get<{ Params: { issuer: string } }>("/login/:issuer", async (request, reply) => {
    const name = request.params.issuer;
    const config = issuers.get(name);
    if (!config) return reply.code(404).send(hiddenProject);
    const id = opaqueKey();
    const login = {
      name, state: oidc.randomState(), nonce: oidc.randomNonce(),
      verifier: oidc.randomPKCECodeVerifier(), expires: now() + loginTime,
    };
    const destination = oidc.buildAuthorizationUrl(config, {
      redirect_uri: `${origin}/oidc/callback/${name}`,
      response_type: "code",
      scope: "openid email",
      code_challenge_method: "S256",
      code_challenge: await oidc.calculatePKCECodeChallenge(login.verifier),
      state: login.state,
      nonce: login.nonce,
    });
    if (request.cookies.r0_login) logins.delete(request.cookies.r0_login);
    logins.set(id, login);
    return reply.header("Cache-Control", "no-store")
      .setCookie("r0_login", id, { ...cookie, maxAge: loginTime / 1000 })
      .redirect(destination.href);
  });

  app.get<{ Params: { issuer: string } }>("/oidc/callback/:issuer", async (request, reply) => {
    const name = request.params.issuer;
    const config = issuers.get(name);
    const id = request.cookies.r0_login;
    const login = id ? logins.get(id) : undefined;
    if (id) logins.delete(id);
    reply.header("Cache-Control", "no-store").clearCookie("r0_login", cookie);
    if (!config || !login || login.name !== name || login.expires <= now()) {
      return reply.code(400).send(invalidLogin);
    }

    let tokens;
    try {
      tokens = await oidc.authorizationCodeGrant(config, new URL(request.url, origin), {
        expectedState: login.state,
        expectedNonce: login.nonce,
        pkceCodeVerifier: login.verifier,
        idTokenExpected: true,
      });
    } catch (error) {
      request.log.debug({ code: error instanceof Error && "code" in error ? error.code : undefined }, "OIDC login rejected");
      return reply.code(400).send(invalidLogin);
    }
    const claims = tokens.claims();
    if (!claims || claims.iss !== config.serverMetadata().issuer || !claims.sub) {
      return reply.code(400).send(invalidLogin);
    }
    const identity = { issuer: claims.iss, subject: claims.sub };
    const key = store.recordLogin(identity);
    const sessionId = opaqueKey();
    if (request.cookies.r0_session) sessions.delete(request.cookies.r0_session);
    sessions.set(sessionId, { identity, key, expires: now() + sessionTime });
    return reply.setCookie("r0_session", sessionId, { ...cookie, maxAge: sessionTime / 1000 })
      .redirect("/api/v1/session");
  });

  app.get("/api/v1/session", (request, reply) => {
    const session = requireSession(request, reply);
    if (!session) return;
    return { identity: session.identity, administrator: store.isAdmin(session.key) };
  });

  const projectsPath = "/api/v1/projects";
  app.get(projectsPath, (request, reply) => {
    const session = requireSession(request, reply);
    if (!session) return;
    return store.principal(session.key).memberships.map(({ projectId, role }) => ({
      projectId, name: store.get(projectId)!.binding.name, role,
    }));
  });

  app.get<{ Params: { id: string } }>(`${projectsPath}/:id`, (request, reply) => {
    const session = requireSession(request, reply);
    if (!session) return;
    const id = ProjectId.safeParse(request.params.id);
    const project = id.success ? store.get(id.data) : undefined;
    const role = project?.memberships.get(session.key);
    if (!project || !role) return reply.code(404).send(hiddenProject);
    return { projectId: project.binding.projectId, name: project.binding.name, role };
  });

  app.post(projectsPath, async (request, reply) => {
    const session = mutationAllowed(request, reply);
    if (!session) return;
    if (!store.isAdmin(session.key)) return reply.code(403).send({ error: "Forbidden" });
    const body = registration.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "Invalid registration" });
    const { maintainer, provider, repositoryId, locator } = body.data;

    let metadata;
    try {
      if (provider === source.provider) ({ metadata } = await source.resolve(locator));
    } catch {
      return reply.code(503).send({ error: "Repository metadata unavailable" });
    }
    if (!metadata || metadata.provider !== provider || metadata.repositoryId !== repositoryId) {
      return reply.code(422).send({ error: "Unconfirmed repository binding" });
    }
    const result = store.register(metadata, identityKey(maintainer));
    if (!result) return reply.code(422).send({ error: "Unknown maintainer" });
    return reply.code(result.created ? 201 : 200).send(result.binding);
  });

  app.put<{ Params: { id: string } }>(`${projectsPath}/:id/member`, (request, reply) => {
    const session = mutationAllowed(request, reply);
    if (!session) return;
    const id = ProjectId.safeParse(request.params.id);
    const project = id.success ? store.get(id.data) : undefined;
    const actor = project?.memberships.get(session.key);
    if (!project || !actor) return reply.code(404).send(hiddenProject);
    if (actor !== "maintainer") return reply.code(403).send({ error: "Forbidden" });
    const body = roleChange.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "Invalid role change" });
    const key = identityKey(body.data.member);
    if (!store.isKnownUser(key)) return reply.code(422).send({ error: "Unknown member" });
    if (project.memberships.get(key) === "maintainer") {
      return reply.code(409).send({ error: "Use maintainer replacement" });
    }
    const role: ProjectRole | null = body.data.role;
    if (role) project.memberships.set(key, role);
    else project.memberships.delete(key);
    return reply.code(204).send();
  });

  app.put<{ Params: { id: string } }>(`${projectsPath}/:id/maintainer`, (request, reply) => {
    const session = mutationAllowed(request, reply);
    if (!session) return;
    if (!store.isAdmin(session.key)) return reply.code(403).send({ error: "Forbidden" });
    const id = ProjectId.safeParse(request.params.id);
    const project = id.success ? store.get(id.data) : undefined;
    if (!project) return reply.code(404).send(hiddenProject);
    const body = replacement.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: "Invalid replacement" });
    const previous = identityKey(body.data.previous);
    const next = identityKey(body.data.next);
    if (project.memberships.get(previous) !== "maintainer") {
      return reply.code(409).send({ error: "Maintainer changed" });
    }
    if (!store.isKnownUser(next)) return reply.code(422).send({ error: "Unknown maintainer" });
    project.memberships.delete(previous);
    project.memberships.set(next, "maintainer");
    return reply.code(204).send();
  });

  origin = await app.listen({ host: "127.0.0.1", port });
  return {
    origin,
    addIssuer(name: string, config: oidc.Configuration) {
      issuers.set(name, config);
    },
    // Called by the synthetic operator in-process, outside the browser API.
    bootstrap(identity: Identity) {
      if (![...issuers.values()].some((config) => config.serverMetadata().issuer === identity.issuer)) {
        throw new Error("Unconfigured issuer");
      }
      return store.bootstrap(identitySchema.parse(identity));
    },
    close: () => app.close(),
  };
}
