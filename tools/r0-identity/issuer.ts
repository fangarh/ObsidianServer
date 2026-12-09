import { generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { ServerOptions } from "node:https";
import { promisify } from "node:util";
import { Provider } from "oidc-provider";
import * as oidc from "openid-client";

export async function startIssuer(redirectUri: string, subjects: ReadonlySet<string>, tls?: ServerOptions) {
  const secret = randomBytes(32).toString("base64url");
  const running = await listenIssuer({ redirectUri, subjects, tls, secret });
  try {
    return { ...running, config: await discoverIssuer(running.issuer, secret) };
  } catch (error) {
    await running.close();
    throw error;
  }
}

const clientId = "r0-identity";

export async function discoverIssuer(issuer: string, secret: string) {
  const config = await oidc.discovery(new URL(issuer), clientId, {
    id_token_signed_response_alg: "RS256",
  }, oidc.ClientSecretBasic(secret), {
    execute: issuer.startsWith("https:")
      ? [oidc.enableNonRepudiationChecks]
      : [oidc.allowInsecureRequests, oidc.enableNonRepudiationChecks],
  });
  if (config.serverMetadata().issuer !== issuer) throw new Error("Discovery issuer mismatch");
  return config;
}

type ListenerOptions = {
  redirectUri: string;
  subjects: ReadonlySet<string>;
  tls?: ServerOptions;
  secret: string;
  host?: string;
  port?: number;
  publicHost?: string;
};

export async function listenIssuer({
  redirectUri, subjects, tls, secret, host = "127.0.0.1", port = 0, publicHost = host,
}: ListenerOptions) {
  const listener = tls ? createHttpsServer(tls) : createHttpServer();
  listener.listen(port, host);
  await once(listener, "listening");
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("Missing issuer TCP address");
  const issuer = `${tls ? "https" : "http"}://${publicHost}:${address.port}`;
  const close = promisify(listener.close.bind(listener));

  try {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const provider = new Provider(issuer, {
      clients: [{
        client_id: clientId,
        client_secret: secret,
        redirect_uris: [redirectUri],
        response_types: ["code"],
        grant_types: ["authorization_code"],
        token_endpoint_auth_method: "client_secret_basic",
      }],
      cookies: { keys: [randomBytes(32).toString("base64url")] },
      jwks: { keys: [{ ...privateKey.export({ format: "jwk" }), use: "sig", alg: "RS256" }] },
      features: { devInteractions: { enabled: true } },
      pkce: { required: () => true },
      claims: { email: ["email", "email_verified"] },
      findAccount(_context, subject) {
        return subjects.has(subject) ? {
          accountId: subject,
          claims: () => ({ sub: subject, email: "shared@example.invalid", email_verified: true }),
        } : undefined;
      },
    });
    provider.on("server_error", (_context, error) => console.error("Synthetic issuer error:", error.message));
    const requests: string[] = [];
    if (host === "127.0.0.1") {
      listener.on("request", (request) => {
        requests.push(`${request.method} ${request.url?.split("?")[0]}`);
      });
    }
    listener.on("request", provider.callback());
    return { issuer, close, requests };
  } catch (error) {
    await close();
    throw error;
  }
}
