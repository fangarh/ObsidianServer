import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import type { PoolConfig, QueryResultRow } from "pg";

export type Connection = {
  query<Row extends QueryResultRow>(sql: string, values?: unknown[]): Promise<{ rows: Row[] }>;
  exec(sql: string): Promise<unknown>;
};

type Database = Connection & {
  transaction<T>(work: (connection: Connection) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};

export function openDatabase(postgres?: PoolConfig): Database {
  if (!postgres) return new PGlite();

  const pool = new pg.Pool(postgres);
  pool.on("error", (error) => console.error("R0 idle PostgreSQL connection failed", error.message));
  return {
    query: <Row extends QueryResultRow>(sql: string, values?: unknown[]) => pool.query<Row>(sql, values),
    exec: (sql) => pool.query(sql),
    async transaction(work) {
      const client = await pool.connect();
      let discard = false;
      try {
        await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        const result = await work({
          query: <Row extends QueryResultRow>(sql: string, values?: unknown[]) => client.query<Row>(sql, values),
          exec: (sql) => client.query(sql),
        });
        await client.query("COMMIT");
        return result;
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          discard = true;
        }
        throw error;
      } finally {
        client.release(discard);
      }
    },
    close: () => pool.end(),
  };
}
