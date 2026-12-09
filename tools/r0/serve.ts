import { readFile } from "node:fs/promises";
import { startDemo } from "./server.ts";

const { R0_BIND_HOST, R0_ALLOWED_HOST, R0_POSTGRES_HOST, PGDATABASE, PGUSER, PGPASSWORD, PGSSLROOTCERT } = process.env;
const postgres = R0_POSTGRES_HOST && PGDATABASE && PGUSER && PGPASSWORD && PGSSLROOTCERT
  ? {
    host: R0_POSTGRES_HOST, database: PGDATABASE, user: PGUSER, password: PGPASSWORD,
    ssl: { ca: await readFile(PGSSLROOTCERT, "utf8"), rejectUnauthorized: true },
    max: 4, connectionTimeoutMillis: 5_000, application_name: "r0_demo_app",
  }
  : undefined;
if (R0_POSTGRES_HOST && !postgres) {
  throw new Error("R0_POSTGRES_HOST requires PGDATABASE, PGUSER, PGPASSWORD and PGSSLROOTCERT");
}
const server = await startDemo(Number(process.argv[2] ?? "38742"), (event) => {
  console.log("MCP", JSON.stringify(event));
}, {
  postgres, host: R0_BIND_HOST, allowedHosts: R0_ALLOWED_HOST ? [R0_ALLOWED_HOST] : undefined,
});
function stop() {
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
  void server.close().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
console.log(server.base);
console.log(server.version);
