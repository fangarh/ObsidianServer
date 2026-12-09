import { Pool } from "pg";
import { bootstrapPlatformAdmin } from "./PlatformAdmin.ts";

async function main() {
  const { DATABASE_URL, OIDC_ISSUER } = process.env;
  const [issuer, subject, ...extra] = process.argv.slice(2);
  if (!DATABASE_URL || !OIDC_ISSUER) throw new Error("DATABASE_URL and OIDC_ISSUER are required");
  if (!issuer || !subject || extra.length) throw new Error("Usage: npm run bootstrap-admin -- <issuer> <subject>");

  const pool = new Pool({ connectionString: DATABASE_URL });
  try {
    const identity = await bootstrapPlatformAdmin(pool, OIDC_ISSUER, { issuer, subject });
    console.log(JSON.stringify(identity));
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Administrator bootstrap failed");
  process.exitCode = 1;
});
