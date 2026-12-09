import type { Pool } from "pg";

export type AccountIdentity = { issuer: string; subject: string };

export function trustedIssuerUrl(issuer: string): URL {
  const url = new URL(issuer);
  if (url.protocol !== "https:" || url.username || url.password || issuer.includes("?") || issuer.includes("#")) {
    throw new Error("OIDC_ISSUER must be an HTTPS issuer URL without credentials, query, or fragment");
  }
  return url;
}

export function validSubject(subject: unknown): subject is string {
  return typeof subject === "string" && /^[\x01-\x7f]{1,255}$/.test(subject);
}

export async function bootstrapPlatformAdmin(
  pool: Pool,
  trustedIssuer: string,
  identity: AccountIdentity,
): Promise<AccountIdentity> {
  trustedIssuerUrl(trustedIssuer);
  if (identity.issuer !== trustedIssuer) throw new Error("Administrator issuer must match OIDC_ISSUER");
  if (!validSubject(identity.subject)) throw new Error("An OIDC subject of 1–255 ASCII characters is required");

  const { rows } = await pool.query<AccountIdentity>(`
    INSERT INTO app_platform_admin (issuer, subject) VALUES ($1, $2)
    ON CONFLICT (singleton) DO UPDATE SET subject = EXCLUDED.subject
    WHERE app_platform_admin.issuer = EXCLUDED.issuer AND app_platform_admin.subject = EXCLUDED.subject
    RETURNING issuer, subject
  `, [identity.issuer, identity.subject]);

  if (!rows[0]) throw new Error("A different platform administrator was already bootstrapped");
  return rows[0];
}
