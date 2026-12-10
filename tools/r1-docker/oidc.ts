import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { listenIssuer } from "../r0-identity/issuer.ts";

const issuer = new URL(process.env.OIDC_ISSUER!);

if (process.argv[2] === "--health") {
  const response = await fetch(new URL("/.well-known/openid-configuration", issuer), {
    signal: AbortSignal.timeout(3000),
  });
  assert.ok(response.ok, `OIDC discovery returned HTTP ${response.status}`);
  assert.equal((await response.json()).issuer, issuer.origin);
} else {
  const { APP_ORIGIN, OIDC_CLIENT_SECRET } = process.env;
  assert.ok(APP_ORIGIN && OIDC_CLIENT_SECRET, "Missing synthetic OIDC client configuration");
  const listener = await listenIssuer({
    host: "0.0.0.0",
    publicHost: issuer.hostname,
    port: Number(issuer.port),
    tls: {
      cert: await readFile("/r1-tls/server.pem"),
      key: await readFile("/r1-tls/server.key"),
    },
    secret: OIDC_CLIENT_SECRET,
    subjects: new Set(["r1-admin", "r1-member", "r1-outsider"]),
    redirectUri: new URL("/auth/callback", APP_ORIGIN).href,
  });
  assert.equal(listener.issuer, issuer.origin);
  console.log(`R1 synthetic issuer listening at ${listener.issuer}`);
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => { void listener.close(); });
  }
}
