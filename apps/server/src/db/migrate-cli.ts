import { migrate } from "./Migrations.ts";
import { createPool, databaseUrl } from "./Pool.ts";

const pool = createPool(databaseUrl());
try {
  const applied = await migrate(pool);
  console.log(applied.length ? `Applied migrations: ${applied.join(", ")}` : "Database migrations are up to date");
} finally {
  await pool.end();
}
